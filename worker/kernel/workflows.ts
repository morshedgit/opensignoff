// Durable execution (pillar 3): three Cloudflare Workflows.
//
// - TicketWorkflow: one per approval ticket (instance id = approval id). It
//   notifies the approvers, waits for the decision with waitForEvent until the
//   ticket expires, expires it when nobody answered, then tells waiting plugin
//   workflow runs and the plugin's approvalDecided handler.
// - PluginWorkflow: runs the steps a plugin's manifest declares (`sleep`,
//   `call`). When a `call` returns the id of an approval ticket the plugin
//   created, the run waits for that ticket's decision and continues only if
//   it was approved.
// - EventWorkflow: one per event; delivers it to every subscriber.
//
// Local runtime notes (docs/spike.md, issue #10): a parked instance reports
// "running", and a wait timeout arrives as a plain Error whose message is
// "WorkflowTimeoutError: ...". The kernel keeps its own `phase` for plugin
// runs and accepts both timeout shapes.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import type { PluginEvent, WorkflowStatus } from "../../contract/v0/types.ts";
import { approvalQueue, isKernelScope, toStatus, type TicketParams } from "./approvals.ts";
import { errorMessage, plugins, sha256, type KernelEnv } from "./env.ts";
import { loadEvent, subscribersOf, type EventParams } from "./events.ts";
import { listUsers } from "./identity.ts";
import { notifyUsers } from "./notify.ts";
import { installedPlugins } from "./registry.ts";
import { database } from "./schema.ts";
import { cronMatches, MAX_WAIT_MS, parseDuration } from "./time.ts";

// Steps that cause effects (send a notification, run a plugin action) run at
// most once: a retry could repeat the effect.
const ONCE: WorkflowStepConfig = { retries: { limit: 0, delay: 1000 } };

// Local runtime (wrangler 4.170.0) throws an error named "Error" whose message
// is "WorkflowTimeoutError: Execution timed out after <n>ms". Accept that or a
// proper WorkflowTimeoutError name, and nothing else (issue #10 stays open).
export function isWaitTimeout(err: unknown): boolean {
  const e = err as { name?: unknown; message?: unknown } | null;
  if (typeof e?.message !== "string") return false;
  return e.name === "WorkflowTimeoutError" || /^WorkflowTimeoutError: Execution timed out after \d+ms$/.test(e.message);
}

const waitMs = (until: string) => Math.max(1000, Math.min(MAX_WAIT_MS, Date.parse(until) - Date.now()));

// ---------------------------------------------------------------------------
// Approval tickets
// ---------------------------------------------------------------------------

export class TicketWorkflow extends WorkflowEntrypoint<KernelEnv, TicketParams> {
  async run(event: WorkflowEvent<TicketParams>, step: WorkflowStep): Promise<{ state: string }> {
    const { approvalId } = event.payload;
    const queue = approvalQueue(this.env);

    await step.do("notify approvers", ONCE, async () => {
      const a = await queue.get(approvalId);
      if (!a || a.state !== "pending") return 0;
      const to = a.approver ? [a.approver.userId] : (await listUsers(this.env, { roles: ["owner"] })).filter((u) => u.active).map((u) => u.id);
      // Kernel-written text only: the plugin name (validated) and the scope.
      // The plugin's own title is shown in the inbox, labelled as the
      // plugin's.
      return notifyUsers(this.env, "core", to, {
        title: `Sign-off requested by plugin ${a.plugin}`,
        body: `Permission used: ${a.scope}. Open the approval inbox to see exactly what it asks for.`,
        link: "#/approvals",
      });
    });

    // Computed inside a step so a replay of run() uses the same value.
    const timeout = await step.do("wait time", async () => waitMs(event.payload.expiresAt));
    try {
      await step.waitForEvent("wait for decision", { type: "decided", timeout });
    } catch (err) {
      if (!isWaitTimeout(err)) throw err;
      await step.do("expire", async () => (await queue.expire(approvalId)).changed);
    }

    // The queue's state decides what happens next, never the event payload.
    const state = await step.do("tell waiting runs", async () => {
      const a = await queue.get(approvalId);
      if (!a || a.state === "pending") return a?.state ?? "missing";
      for (const w of await queue.waiters(approvalId)) {
        try {
          await (await this.env.PLUGIN_WORKFLOWS.get(w.instanceId)).sendEvent({ type: w.eventType, payload: { approvalId, state: a.state } });
        } catch (err) {
          console.error(`could not tell run ${w.instanceId} about ${approvalId}: ${errorMessage(err)}`);
        }
      }
      return a.state;
    });

    await step.do("tell plugin", ONCE, async () => {
      const a = await queue.get(approvalId);
      if (!a || a.state === "pending" || isKernelScope(a.scope)) return { called: false };
      try {
        return { called: await plugins(this.env, a.plugin).approvalDecided(toStatus(a)) };
      } catch (err) {
        return { called: false, error: errorMessage(err) };
      }
    });
    return { state };
  }
}

// ---------------------------------------------------------------------------
// Plugin workflows
// ---------------------------------------------------------------------------

export type Step = { sleep: string } | { call: string };
export type PluginRunParams = { plugin: string; workflow: string; steps: Step[]; input: Record<string, unknown> };
type Phase = "running" | "sleeping" | "waiting_approval" | "done";

async function setPhase(env: KernelEnv, id: string, phase: Phase, outcome?: unknown): Promise<void> {
  const db = await database(env);
  await db
    .prepare("UPDATE workflow_runs SET phase = ?, outcome = COALESCE(?, outcome), updated_at = ? WHERE instance_id = ?")
    .bind(phase, outcome === undefined ? null : JSON.stringify(outcome), new Date().toISOString(), id)
    .run();
}

// The approval a `call` step's result points to: a ticket, or an object with
// an `approvalId` string (salon-walkin returns `{ approvalId }`).
function ticketIdOf(result: unknown): string | null {
  if (typeof result !== "object" || result === null) return null;
  const id = (result as { approvalId?: unknown }).approvalId;
  return typeof id === "string" ? id : null;
}

export type RunOutput =
  | { outcome: "complete" }
  | { outcome: "stopped"; step: number; approvalId: string; state: string }
  | { outcome: "failed"; step: number; error: string };

export class PluginWorkflow extends WorkflowEntrypoint<KernelEnv, PluginRunParams> {
  async run(event: WorkflowEvent<PluginRunParams>, step: WorkflowStep): Promise<RunOutput> {
    const { plugin, steps, input } = event.payload;
    const id = event.instanceId;
    const queue = approvalQueue(this.env);
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if ("sleep" in s) {
        await step.do(`phase ${i} sleeping`, async () => setPhase(this.env, id, "sleeping"));
        await step.sleep(`sleep ${i}`, parseDuration(s.sleep) ?? 1000);
        continue;
      }
      const r = await step.do(`call ${i} ${s.call}`, ONCE, async (): Promise<{ failed?: string; approvalId?: string; expiresAt?: string }> => {
        await setPhase(this.env, id, "running");
        let res;
        try {
          res = await plugins(this.env, plugin).callAction(s.call, input, { origin: "workflow" });
        } catch (err) {
          return { failed: errorMessage(err) };
        }
        if (!res.ok) return { failed: res.error };
        const ticket = ticketIdOf(res.result);
        if (!ticket) return {};
        const a = await queue.get(ticket);
        // Only a ticket this plugin's own call created is waited for.
        if (!a || a.plugin !== plugin || isKernelScope(a.scope)) return {};
        await queue.addWaiter(ticket, id, `approval-${i}`);
        return { approvalId: ticket, expiresAt: a.expiresAt };
      });
      if (r.failed !== undefined) {
        const out = { outcome: "failed" as const, step: i, error: r.failed };
        await step.do(`phase ${i} failed`, async () => setPhase(this.env, id, "done", out));
        return out;
      }
      if (!r.approvalId) continue;
      const approvalId = r.approvalId;
      const check = await step.do(`check ${i}`, async () => {
        const a = await queue.get(approvalId);
        if (a?.state !== "pending") return { pending: false, timeout: 0 };
        await setPhase(this.env, id, "waiting_approval");
        // A minute past the ticket's expiry, so the ticket's own Workflow
        // normally expires it first.
        return { pending: true, timeout: Math.min(MAX_WAIT_MS, waitMs(r.expiresAt!) + 60_000) };
      });
      if (check.pending) {
        try {
          await step.waitForEvent(`approval ${i}`, { type: `approval-${i}`, timeout: check.timeout });
        } catch (err) {
          if (!isWaitTimeout(err)) throw err;
          await step.do(`expire ${i}`, async () => (await queue.expire(approvalId)).changed);
        }
      }
      const state = await step.do(`outcome ${i}`, async () => (await queue.get(approvalId))?.state ?? "missing");
      if (state !== "approved") {
        const out = { outcome: "stopped" as const, step: i, approvalId, state };
        await step.do(`phase ${i} stopped`, async () => setPhase(this.env, id, "done", out));
        return out;
      }
    }
    await step.do("phase done", async () => setPhase(this.env, id, "done", { outcome: "complete" }));
    return { outcome: "complete" };
  }
}

export class WorkflowInputError extends Error {}

// WORKFLOWS.start. `key` makes it idempotent: the instance id is derived from
// plugin, workflow and key, and a second start returns the same run.
export async function startRun(env: KernelEnv, plugin: string, declared: { name: string; steps: Step[] }[], name: string, input: unknown, options?: { key?: unknown }): Promise<{ instanceId: string }> {
  const wf = declared.find((w) => w.name === name);
  if (!wf) throw new WorkflowInputError(`workflow ${name} is not declared in the manifest of plugin ${plugin}`);
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new WorkflowInputError("input must be an object");
  if (JSON.stringify(input).length > 16_384) throw new WorkflowInputError("input must be at most 16384 characters as JSON");
  if (options?.key !== undefined && (typeof options.key !== "string" || options.key === "" || options.key.length > 200)) throw new WorkflowInputError("key must be 1 to 200 characters");
  const instanceId = options?.key !== undefined ? `w-${await sha256(`${plugin}\n${name}\n${options.key}`)}` : `w-${crypto.randomUUID()}`;
  const db = await database(env);
  const now = new Date().toISOString();
  // The row first, so a run never exists without its owner recorded. With a
  // key, an existing row (same plugin, same key) means the run exists.
  const ins = await db
    .prepare("INSERT OR IGNORE INTO workflow_runs (instance_id, plugin, workflow, phase, started_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?)")
    .bind(instanceId, plugin, name, now, now)
    .run();
  if (ins.meta.changes === 0) return { instanceId };
  try {
    await env.PLUGIN_WORKFLOWS.create({ id: instanceId, params: { plugin, workflow: name, steps: wf.steps, input: input as Record<string, unknown> } });
  } catch (err) {
    if (/already_exists|already exists/i.test(errorMessage(err))) return { instanceId };
    await db.prepare("DELETE FROM workflow_runs WHERE instance_id = ?").bind(instanceId).run();
    throw err;
  }
  return { instanceId };
}

type RunRow = { instance_id: string; plugin: string; workflow: string; phase: Phase; outcome: string | null; started_at: string };

async function ownRun(env: KernelEnv, plugin: string, instanceId: unknown): Promise<RunRow | null> {
  if (typeof instanceId !== "string") return null;
  const db = await database(env);
  return db.prepare("SELECT * FROM workflow_runs WHERE instance_id = ? AND plugin = ?").bind(instanceId, plugin).first<RunRow>();
}

// WORKFLOWS.get: only the plugin's own runs. "waiting" comes from the
// kernel's phase, because the local runtime says "running" while parked.
export async function runStatus(env: KernelEnv, plugin: string, instanceId: unknown): Promise<(WorkflowStatus & { outcome?: unknown }) | null> {
  const row = await ownRun(env, plugin, instanceId);
  if (!row) return null;
  const st = (await (await env.PLUGIN_WORKFLOWS.get(row.instance_id)).status()).status;
  const parked = row.phase === "sleeping" || row.phase === "waiting_approval";
  const state: WorkflowStatus["state"] =
    st === "complete" ? "complete" : st === "errored" ? "errored" : st === "terminated" ? "cancelled" : parked ? "waiting" : "running";
  return {
    instanceId: row.instance_id,
    workflow: row.workflow,
    state,
    startedAt: row.started_at,
    ...(row.outcome !== null ? { outcome: JSON.parse(row.outcome) } : {}),
  };
}

export async function cancelRun(env: KernelEnv, plugin: string, instanceId: unknown): Promise<void> {
  const row = await ownRun(env, plugin, instanceId);
  if (!row) throw new WorkflowInputError("no such workflow run for this plugin");
  await (await env.PLUGIN_WORKFLOWS.get(row.instance_id)).terminate();
  await setPhase(env, row.instance_id, "done", { outcome: "cancelled" });
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export class EventWorkflow extends WorkflowEntrypoint<KernelEnv, EventParams> {
  async run(event: WorkflowEvent<EventParams>, step: WorkflowStep): Promise<{ delivered: string[]; failed: string[] }> {
    // Kept as JSON text in the step result (the payload type is recursive).
    const text = await step.do("load event", async () => JSON.stringify(await loadEvent(this.env, event.payload.eventId)));
    const ev = JSON.parse(text) as PluginEvent | null;
    if (!ev) return { delivered: [], failed: [] };
    const subs = await step.do("find subscribers", async () => subscribersOf(this.env, ev.type));
    const delivered: string[] = [];
    const failed: string[] = [];
    for (const name of subs) {
      // A failing handler is retried twice, then given up on; other
      // subscribers still get the event.
      try {
        await step.do(`deliver to ${name}`, { retries: { limit: 2, delay: 1000, backoff: "constant" } }, async () => {
          await plugins(this.env, name).deliverEvent(ev);
          return true;
        });
        delivered.push(name);
      } catch {
        failed.push(name);
      }
    }
    return { delivered, failed };
  }
}

// ---------------------------------------------------------------------------
// Cron
// ---------------------------------------------------------------------------

// Called by the Worker's `scheduled` handler every minute (wrangler.jsonc
// triggers.crons). Runs every installed plugin cron whose schedule matches the
// minute of `at`, in UTC.
export async function runCrons(env: KernelEnv, at: Date): Promise<{ plugin: string; cron: string; ok: boolean; error?: string }[]> {
  const out: { plugin: string; cron: string; ok: boolean; error?: string }[] = [];
  for (const p of await installedPlugins(env)) {
    for (const c of p.manifest.crons ?? []) {
      if (!cronMatches(c.schedule, at)) continue;
      try {
        await plugins(env, p.name).runCron(c.name);
        out.push({ plugin: p.name, cron: c.name, ok: true });
      } catch (err) {
        out.push({ plugin: p.name, cron: c.name, ok: false, error: errorMessage(err) });
      }
    }
  }
  return out;
}
