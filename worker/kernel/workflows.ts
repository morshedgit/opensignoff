// Durable execution (pillar 3): three Cloudflare Workflows.
//
// - TicketWorkflow: one per approval ticket (instance id = approval id). It
//   notifies the approvers, waits for the decision with waitForEvent until the
//   ticket expires, expires it when nobody answered, then calls the plugin's
//   approvalDecided handler.
// - PluginWorkflow: runs the steps a plugin's manifest declares (`sleep`,
//   `call`). It never pauses for an approval (owner decision 2026-12-02,
//   "Count from the visit"): a call that sends gets its own gated ticket, and
//   the run goes on to its next step.
// - EventWorkflow: one per event; delivers it to every subscriber.
//
// Local runtime notes (docs/spike.md, issue #10): a parked instance reports
// "running", and a wait timeout arrives as a plain Error whose message is
// "WorkflowTimeoutError: ...". The kernel keeps its own `phase` for plugin
// runs and accepts both timeout shapes (time.ts isWaitTimeout).
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import type { WorkflowStatus } from "../../contract/v0/types.ts";
import { effectiveScopes } from "../../contract/v0/validate.ts";
import { reveal } from "../../src/shell/visible.ts";
import { approvalQueue, CORE_REQUESTER, isKernelScope, MARKETER_SCOPES, toStatus, type TicketParams } from "./approvals.ts";
import { CONTACT_DELETED_EVENT, recordConfirmations } from "./deletion.ts";
import { errorMessage, plugins, sha256, type KernelEnv } from "./env.ts";
import { loadEvent, pluginLog, pluginText, noticeWithheld, recordEcho, subscribersOf, type Cause, type EventParams, type StoredEvent } from "./events.ts";
import { getUser, listUsers, type Role } from "./identity.ts";
import { notifyUsers } from "./team.ts";
import { installedPlugins } from "./registry.ts";
import { guardSteps, isRestoreStop, lastRestoreRemoval } from "./restore-guard.ts";
import { database } from "./schema.ts";
import { cronMatches, isWaitTimeout, MAX_WAIT_MS, parseDuration, sleepFromMs, sleepFromProblem, testSleepMs } from "./time.ts";
import { endGateTicket } from "./sends.ts";
import { runFlow, startFlowsFor, type FlowRunParams } from "./flows.ts";
import { notifyTeamFor } from "./internal.ts";
import type { FlowOutcome } from "./flow-walk.ts";

export { isWaitTimeout };

// Steps that cause effects (run a plugin action) are not retried after a
// failure: a retry could repeat the effect.
const ONCE: WorkflowStepConfig = { retries: { limit: 0, delay: 1000 } };
// Issue #427: a step whose effect is all or nothing (one guarded UPDATE, one
// batch of notices) is safe to repeat, so a passing D1 error is tried again
// a few times before the step fails.
const SAFE_AGAIN: WorkflowStepConfig = { retries: { limit: 3, delay: 1000, backoff: "exponential" } };

// Test-only (test routes): the next notices to approvers fail this many
// times, as a D1 error would (issue #427).
let noticeFailures = 0;
export function failTicketNoticesForTest(n: number): void {
  noticeFailures = n;
}

const waitMs = (until: string) => Math.max(1000, Math.min(MAX_WAIT_MS, Date.parse(until) - Date.now()));

// ---------------------------------------------------------------------------
// Approval tickets
// ---------------------------------------------------------------------------

async function adHocTitle(env: KernelEnv, userId: string | undefined): Promise<string> {
  if (!userId) return "Sign-off requested by a workspace user";
  const u = await getUser(env, userId);
  const one = (x: string) => reveal(x, { newlines: false });
  return `Sign-off requested by workspace user ${one(u?.email ?? userId)}${u?.disabled ? " (this user is now disabled)" : ""}`;
}

export class TicketWorkflow extends WorkflowEntrypoint<KernelEnv, TicketParams> {
  async run(event: WorkflowEvent<TicketParams>, unguarded: WorkflowStep): Promise<{ state: string }> {
    // Issue #433: a step waits while a restore runs. A ticket goes on after
    // one (each step reads the ticket, and a restore withdraws the tickets
    // it brings back), so it is left out of the rule for older instances.
    const step = guardSteps(this.env, event, unguarded, { after: false });
    const { approvalId } = event.payload;
    const queue = approvalQueue(this.env);

    // Issue #427: a notice that cannot be written, even after the retries,
    // never ends the ticket's Workflow: the ticket still waits in the inbox,
    // expires, and its plugin is told. The notices go in one batch, so a
    // retry never doubles them.
    try {
      await step.do("notify approvers", SAFE_AGAIN, async () => {
        if (noticeFailures > 0) {
          noticeFailures--;
          throw new Error("D1_ERROR: the notices could not be written (test)");
        }
        const a = await queue.get(approvalId);
        if (!a || a.state !== "pending") return 0;
        // Owners, and for a send a Marketer may decide (issue #165) the active
        // Marketers too.
        const roles: Role[] = MARKETER_SCOPES.includes(a.scope) ? ["owner", "marketer"] : ["owner"];
        const to = a.approver
          ? [a.approver.userId]
          : (await listUsers(this.env, { roles }))
              .filter((u) => u.active)
              .map((u) => u.id);
        // Kernel-written text only: the plugin name (validated) and the scope.
        // The plugin's own title is shown in the inbox, labelled as the
        // plugin's.
        return notifyUsers(this.env, "core", to, {
          // A ticket a workspace user asked for over MCP has plugin "core".
          // The requester is named the way the inbox card names them (issue
          // #31): by email, or the user id if the user is gone, with hidden
          // characters shown. Plain text; nothing the user typed as a name.
          title: a.plugin === CORE_REQUESTER ? await adHocTitle(this.env, a.requestedBy?.userId) : `Sign-off requested by plugin ${a.plugin}`,
          body: `Permission used: ${a.scope}. Open the approval inbox to see exactly what it asks for.`,
          link: "#/approvals",
        });
      });
    } catch (err) {
      if (isRestoreStop(err)) throw err;
      console.error(`ticket ${approvalId}: the approvers could not be told: ${errorMessage(err)}`);
    }

    // Computed inside a step so a replay of run() uses the same value.
    const timeout = await step.do("wait time", async () => waitMs(event.payload.expiresAt));
    // A ticket decided before the wait (a Workflow restarted by the sweep
    // below, issue #427) does not wait for a signal already sent.
    const open = await step.do("still pending", async () => (await queue.get(approvalId))?.state === "pending");
    if (open) {
      try {
        await step.waitForEvent("wait for decision", { type: "decided", timeout });
      } catch (err) {
        if (!isWaitTimeout(err)) throw err;
        await step.do("expire", async () => (await queue.expire(approvalId)).changed);
      }
    }

    // The queue's state decides what happens next, never the event payload.
    const state = await step.do("read outcome", async () => (await queue.get(approvalId))?.state ?? "missing");

    // An item approval whose ticket ended without a yes ends too. One
    // guarded UPDATE, so safe to try again.
    await step.do("end send", SAFE_AGAIN, async () => {
      const a = await queue.get(approvalId);
      if (a) await endGateTicket(this.env, a);
      return true;
    });

    await step.do("tell plugin", ONCE, async () => {
      const a = await queue.get(approvalId);
      if (!a || a.state === "pending" || isKernelScope(a.scope) || a.plugin === CORE_REQUESTER) return { called: false };
      try {
        return { called: await plugins(this.env, a.plugin).approvalDecided(toStatus(a)) };
      } catch (err) {
        // Issue #427: a failing handler is an attention line, and the
        // Owners are told (pluginLog). The step is not retried, so the line
        // is written once.
        await runLog(this.env, a.plugin, "approval.handler_failed", `The plugin's approvalDecided handler failed for sign-off ${approvalId} (${a.state}), so it was not told of the decision. The error is in the details.`, { approvalId, state: a.state, error: pluginText(errorMessage(err)) });
        return { called: false, error: errorMessage(err) };
      }
    });
    return { state };
  }
}

// Issue #427: a pending ticket whose Workflow is not running (it failed,
// was stopped, or was never there) would never notify, expire or tell its
// plugin. The cron starts it again: the restarted Workflow notifies the
// approvers, and waits only while the ticket is pending. Tickets asked for
// in the last few minutes are left alone (their Workflow may still be
// starting), and at most SWEEP_TICKETS are looked at per run, oldest first.
export const SWEEP_TICKETS = 25;
const SWEEP_AFTER_MS = 5 * 60_000;
const NOT_RUNNING = ["errored", "terminated", "complete", "unknown"];
export async function sweepTickets(env: KernelEnv, now = Date.now()): Promise<string[]> {
  const restarted: string[] = [];
  // A different SWEEP_TICKETS of them each sweep (one every 10 minutes).
  const turn = Math.floor(now / (10 * 60_000));
  for (const t of await approvalQueue(env).pendingBefore(new Date(now - SWEEP_AFTER_MS).toISOString(), SWEEP_TICKETS, turn)) {
    try {
      let instance: WorkflowInstance | null = null;
      try {
        instance = await env.TICKETS.get(t.id);
      } catch {
        instance = null;
      }
      if (!instance) {
        await env.TICKETS.create({ id: t.id, params: { approvalId: t.id, expiresAt: t.expiresAt } });
      } else if (NOT_RUNNING.includes((await instance.status()).status)) {
        await instance.restart();
      } else continue;
      restarted.push(t.id);
      console.error(`ticket ${t.id} was pending with no running Workflow; it was started again`);
    } catch (err) {
      console.error(`ticket ${t.id}: its Workflow could not be started again: ${errorMessage(err)}`);
    }
  }
  return restarted;
}

// ---------------------------------------------------------------------------
// Plugin workflows
// ---------------------------------------------------------------------------

export type Step = { sleep: string } | { sleepFrom: string } | { call: string };
// The most a call step's result may be, as JSON, to pass on as the next
// call's `_prev`: well under a Workflow step's 1 MiB result, with room for
// the run's input (16384 characters) beside it.
export const PREV_MAX_CHARS = 64 * 1024;
// `cause` is set when an event handler started the run: every call step then
// carries the handler's causation chain (events.ts).
// `startedBy` is the workspace user whose action started the run (issue
// #165): its call steps' gated sends record them as run_by. Absent for runs
// an event handler or a cron started, and for runs started before this.
export type PluginRunParams = { plugin: string; workflow: string; steps: Step[]; input: Record<string, unknown>; cause?: Cause | null; startedBy?: string | null };
// Issue #307: the same Workflow class also runs one person's flow (flows.ts),
// so a flow's waits are durable the way plugin workflow sleeps are.
export type PluginWorkflowParams = PluginRunParams | FlowRunParams;
type Phase = "running" | "sleeping" | "done";

async function setPhase(env: KernelEnv, id: string, phase: Phase, outcome?: unknown): Promise<void> {
  const db = await database(env);
  await db
    // A run the kernel ended (an uninstall, issue #166) stays done: a step
    // still in flight cannot write "running" or "sleeping" over it.
    .prepare(`UPDATE workflow_runs SET phase = ?, outcome = COALESCE(?, outcome), updated_at = ? WHERE instance_id = ?${phase === "done" ? "" : " AND phase != 'done'"}`)
    .bind(phase, outcome === undefined ? null : JSON.stringify(outcome), new Date().toISOString(), id)
    .run();
}

// A run stopped by a restore (issue #433) has no step number: it stopped
// before whichever step came next.
export type RunOutput = { outcome: "complete" } | { outcome: "stopped"; step: number | null; byRestore?: true; reason: string } | { outcome: "failed"; step: number; error: string };

// Before each step: the run may go on only while the installed plugin still
// holds workflows.run and still declares this workflow. An upgrade the owner
// approved that removes either stops old runs.
// Also stops a run the kernel already marked done (an uninstall, issue #166,
// whose terminate did not reach the instance): a reinstall of the same name
// must not wake an old run.
async function stillAllowed(env: KernelEnv, plugin: string, workflow: string, instanceId: string): Promise<string | null> {
  const db = await database(env);
  const run = await db.prepare("SELECT phase FROM workflow_runs WHERE instance_id = ?").bind(instanceId).first<{ phase: Phase }>();
  if (run?.phase === "done") return "the kernel already ended this run";
  const m = await plugins(env, plugin).manifest();
  if (!m) return `plugin ${plugin} is not installed`;
  if (!effectiveScopes(m.scopes).includes("workflows.run")) return `plugin ${plugin} no longer holds workflows.run`;
  if (!(m.workflows ?? []).some((w) => w.name === workflow)) return `plugin ${plugin} no longer declares workflow ${workflow}`;
  return null;
}

// The run log (CLAUDE.md risk 1): one plain-English line in the plugin's log
// (GET /api/plugins/:name/log, Owner only) for each thing a run does. Kernel
// text only: the workflow and action names are manifest identifiers the
// validator checked, and the sleep is the manifest's own duration ("24
// hours"), never the test time scale. Each line is written inside its own
// step, so a replay of run() after a sleep does not write it twice, and a
// failure to write it never fails the run.
async function runLog(env: KernelEnv, plugin: string, kind: string, message: string, data: Record<string, unknown>): Promise<void> {
  try {
    await pluginLog(env, plugin, kind, message, data);
  } catch (err) {
    console.error(`could not write the run log of ${plugin}: ${errorMessage(err)}`);
  }
}

export class PluginWorkflow extends WorkflowEntrypoint<KernelEnv, PluginWorkflowParams> {
  async run(event: WorkflowEvent<PluginWorkflowParams>, unguarded: WorkflowStep): Promise<RunOutput | FlowOutcome> {
    // Issue #433: a step waits while a restore runs, and an instance that
    // started before the last restore that removed data stops.
    const step = guardSteps(this.env, event, unguarded);
    if ("flowRun" in event.payload) return runFlow(this.env, event as WorkflowEvent<FlowRunParams>, step);
    try {
      return await this.runSteps(event as WorkflowEvent<PluginRunParams>, step);
    } catch (err) {
      if (!isRestoreStop(err)) throw err;
      // The restore is over (a stop comes only after one), so the run is
      // recorded as stopped, with a routine line in its plugin's log.
      const { plugin, workflow } = event.payload as PluginRunParams;
      const reason = "the workspace was restored from a backup after it started";
      const out = { outcome: "stopped" as const, step: null, byRestore: true as const, reason };
      await unguarded.do("stopped by a restore", async () => {
        await setPhase(this.env, event.instanceId, "done", out);
        await runLog(this.env, plugin, "workflow.stopped", `Workflow ${workflow} stopped, because ${reason}.`, { instanceId: event.instanceId, workflow });
        return true;
      });
      return out;
    }
  }

  private async runSteps(event: WorkflowEvent<PluginRunParams>, step: WorkflowStep): Promise<RunOutput> {
    const p = event.payload;
    const { plugin, workflow, steps, input } = p;
    const cause = p.cause ?? null;
    const startedBy = p.startedBy ?? null;
    const id = event.instanceId;
    const n = steps.length;
    const where = (i: number) => `Workflow ${workflow}, step ${i + 1} of ${n}`;
    const log = (name: string, kind: string, message: string, data: Record<string, unknown> = {}) =>
      step.do(name, async () => runLog(this.env, plugin, kind, message, { instanceId: id, workflow, ...data }));
    await log("log start", "workflow.started", `Workflow ${workflow} started with ${n} steps.`);
      // The last call's result, for a next call whose action declares _prev
      // (or how long it was, when too long to pass on).
      let prev: unknown = undefined;
      let prevTooLarge = 0;
      for (let i = 0; i < steps.length; i++) {
        const s = steps[i];
        const blocked = await step.do(`check ${i}`, async () => stillAllowed(this.env, plugin, workflow, id));
        if (blocked !== null) {
          const out = { outcome: "stopped" as const, step: i, reason: blocked };
          await step.do(`phase ${i} stopped`, async () => setPhase(this.env, id, "done", out));
          await log(`log ${i} stopped`, "workflow.stopped", `${where(i)}: stopped, because ${blocked}.`, { step: i + 1 });
          return out;
        }
        if ("sleep" in s) {
          await step.do(`phase ${i} sleeping`, async () => setPhase(this.env, id, "sleeping"));
          await log(`log ${i} sleep`, "workflow.waiting", `${where(i)}: waiting ${s.sleep}.`, { step: i + 1 });
          await step.sleep(`sleep ${i}`, testSleepMs(Math.min(MAX_WAIT_MS, parseDuration(s.sleep) ?? 1000), this.env));
          continue;
        }
        if ("sleepFrom" in s) {
          // WORKFLOWS.start refused an input without a duration or a time
          // here (sleepFromProblem). Worked out once, in a step, so a replay
          // after the sleep waits the same.
          const raw = input[s.sleepFrom];
          const ms = await step.do(`wait ${i}`, async () => sleepFromMs(raw) ?? 1000);
          await step.do(`phase ${i} sleeping`, async () => setPhase(this.env, id, "sleeping"));
          await log(`log ${i} sleep`, "workflow.waiting", `${where(i)}: waiting ${parseDuration(raw) !== null ? String(raw) : `until ${String(raw)}`}${ms === MAX_WAIT_MS ? " (365 days at most)" : ""}.`, { step: i + 1 });
          await step.sleep(`sleep ${i}`, testSleepMs(ms, this.env));
          continue;
        }
        // A call that sends gets a gated ticket and returns; the run does not
        // wait for the ticket's decision.
        const stepInput = prev;
        const tooLarge = prevTooLarge;
        const r = await step.do(`call ${i} ${s.call}`, ONCE, async (): Promise<{ failed?: string; resultJson?: string; resultTooLarge?: number; prevRefused?: true }> => {
          await setPhase(this.env, id, "running");
          try {
            const m = await plugins(this.env, plugin).manifest();
            const act = m?.actions.find((a) => a.name === s.call);
            const declaresPrev = !!act && Object.hasOwn((act.inputSchema?.properties ?? {}) as Record<string, unknown>, "_prev");
            // The step before returned more than a step passes on: the action
            // that asked for it does not run without it.
            if (declaresPrev && tooLarge > 0) return { prevRefused: true };
            const payload = declaresPrev && stepInput !== undefined ? { ...input, _prev: stepInput } : input;
            const res = await plugins(this.env, plugin).callAction(s.call, payload, { origin: "workflow" }, cause, startedBy);
            if (!res.ok) return { failed: res.error };
            if (res.result === undefined) return {};
            const json = JSON.stringify(res.result);
            // A step's result is kept by Workflows, at most 1 MiB; a result
            // over PREV_MAX_CHARS is not kept, so it never fails the step.
            return json.length > PREV_MAX_CHARS ? { resultTooLarge: json.length } : { resultJson: json };
          } catch (err) {
            return { failed: errorMessage(err) };
          }
        });
        if (r.prevRefused) {
          const error = `the step before returned ${tooLarge} characters as JSON, more than the ${PREV_MAX_CHARS} a workflow passes on as _prev`;
          const out = { outcome: "failed" as const, step: i, error };
          await step.do(`phase ${i} failed`, async () => setPhase(this.env, id, "done", out));
          await log(`log ${i} failed`, "workflow.failed", `${where(i)}: action ${s.call} did not run, so the workflow ended: ${error}.`, { step: i + 1 });
          return out;
        }
        if (r.failed !== undefined) {
          const out = { outcome: "failed" as const, step: i, error: r.failed };
          await step.do(`phase ${i} failed`, async () => setPhase(this.env, id, "done", out));
          // The error text can come from the plugin, so it stays in the
          // details, not in the kernel's sentence, wrapped as the plugin's text
          // and cut (issue #25).
          await log(`log ${i} failed`, "workflow.failed", `${where(i)}: action ${s.call} failed, so the workflow ended. The error is in the details.`, { step: i + 1, error: pluginText(r.failed) });
          return out;
        }
        prev = r.resultJson !== undefined ? JSON.parse(r.resultJson) : undefined;
        prevTooLarge = r.resultTooLarge ?? 0;
        await log(`log ${i} call`, "workflow.ran", `${where(i)}: ran action ${s.call}.`, { step: i + 1, action: s.call });
      }
    await step.do("phase done", async () => setPhase(this.env, id, "done", { outcome: "complete" }));
    await log("log done", "workflow.finished", `Workflow ${workflow} finished.`);
    return { outcome: "complete" };
  }
}

export class WorkflowInputError extends Error {}

// The run a key names (issues #433, #439), when the key's first id (a hash of
// plugin, workflow and key) already has a row. A key names one run. Only a
// run that a restore over this workspace ended unfinished passes the key on,
// to the next id in a chain (a hash of the id before it), so the same key
// starts once more after that restore; a key passed on stays passed on. Such
// a run either was stopped by a restore (its outcome says `byRestore`: the
// restore's `empty` stage or the restore guard stopped it), or has not ended
// and started before the last restore that removed data
// (backup_settings.restore_removed_at), so the guard stops it at its next
// step. A run that ended any other way (complete, failed, cancelled, stopped
// by an uninstall) keeps its key, so a keyed run that finished before a
// restore is never started again. Returns an id with a run that stays, or
// the first id in the chain with no row.
async function keyedRunId(env: KernelEnv, db: D1Database, first: string): Promise<string> {
  const removed = await lastRestoreRemoval(env);
  for (let id = first; ; ) {
    const next = `w-${await sha256(`${id}\nagain`)}`;
    const rows = (await db.prepare("SELECT instance_id, phase, outcome, started_at FROM workflow_runs WHERE instance_id IN (?, ?)").bind(id, next).all<{ instance_id: string; phase: Phase; outcome: string | null; started_at: string }>()).results;
    const row = rows.find((r) => r.instance_id === id);
    if (!row) return id;
    const byRestore = row.outcome !== null && (JSON.parse(row.outcome) as { byRestore?: unknown }).byRestore === true;
    const willStop = row.phase !== "done" && removed !== null && row.started_at < removed;
    // An earlier restore already passed the key on, or this run is ended by one.
    if (!rows.some((r) => r.instance_id === next) && !byRestore && !willStop) return id;
    id = next;
  }
}

// WORKFLOWS.start. `key` makes it idempotent: the instance id is derived from
// plugin, workflow and key, and a second start returns the same run (until a
// restore ends it unfinished, keyedRunId).
export async function startRun(env: KernelEnv, plugin: string, declared: { name: string; steps: Step[] }[], name: string, input: unknown, options?: { key?: unknown }, cause: Cause | null = null, startedBy: string | null = null): Promise<{ instanceId: string }> {
  const wf = declared.find((w) => w.name === name);
  if (!wf) throw new WorkflowInputError(`workflow ${name} is not declared in the manifest of plugin ${plugin}`);
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new WorkflowInputError("input must be an object");
  if (JSON.stringify(input).length > 16_384) throw new WorkflowInputError("input must be at most 16384 characters as JSON");
  const waits = sleepFromProblem(wf.steps, input as Record<string, unknown>);
  if (waits) throw new WorkflowInputError(waits);
  if (options?.key !== undefined && (typeof options.key !== "string" || options.key === "" || options.key.length > 200)) throw new WorkflowInputError("key must be 1 to 200 characters");
  const db = await database(env);
  let instanceId = options?.key !== undefined ? `w-${await sha256(`${plugin}\n${name}\n${options.key}`)}` : `w-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  // The row first, so a run never exists without its owner recorded. With a
  // key, an existing row (same plugin, same key) means the run exists, unless
  // a restore passed the key on (keyedRunId); only then is the chain read.
  const insert = (id: string) =>
    db.prepare("INSERT OR IGNORE INTO workflow_runs (instance_id, plugin, workflow, phase, started_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?)").bind(id, plugin, name, now, now).run();
  let ins = await insert(instanceId);
  if (options?.key !== undefined && ins.meta.changes === 0) {
    const id = await keyedRunId(env, db, instanceId);
    if (id !== instanceId) {
      instanceId = id;
      ins = await insert(id);
    }
  }
  if (ins.meta.changes === 0) return { instanceId };
  try {
    await env.PLUGIN_WORKFLOWS.create({ id: instanceId, params: { plugin, workflow: name, steps: wf.steps, input: input as Record<string, unknown>, cause, ...(startedBy ? { startedBy } : {}) } });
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
// kernel's phase, because the local runtime says "running" while parked. A
// run that ended "failed" or "stopped" is reported as "errored", not
// "complete".
export async function runStatus(env: KernelEnv, plugin: string, instanceId: unknown): Promise<(WorkflowStatus & { outcome?: unknown }) | null> {
  const row = await ownRun(env, plugin, instanceId);
  if (!row) return null;
  const st = (await (await env.PLUGIN_WORKFLOWS.get(row.instance_id)).status()).status;
  const parked = row.phase === "sleeping";
  const outcome = row.outcome === null ? null : (JSON.parse(row.outcome) as { outcome?: string });
  const endedBadly = outcome?.outcome === "failed" || outcome?.outcome === "stopped";
  const state: WorkflowStatus["state"] =
    st === "complete" ? (endedBadly ? "errored" : "complete") : st === "errored" ? "errored" : st === "terminated" ? "cancelled" : parked ? "waiting" : "running";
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
  await runLog(env, plugin, "workflow.cancelled", `Workflow ${row.workflow} was cancelled by the plugin.`, { instanceId: row.instance_id, workflow: row.workflow });
}

// Issue #166: ends every run of an uninstalled plugin that has not ended.
// Each instance is terminated (a sleeping run never wakes, even after a
// reinstall of the same name) and marked done, with a line in the log. If a
// terminate fails, the run still stops at its next step: the plugin is not
// installed, and the step check also refuses a run marked done. Returns how
// many runs were ended.
// `byRestore`: a restore stops them, so their keys start again (keyedRunId).
export async function stopRunsOf(env: KernelEnv, plugin: string, reason: string, opts: { byRestore?: boolean } = {}): Promise<number> {
  const db = await database(env);
  const rows = (await db.prepare("SELECT * FROM workflow_runs WHERE plugin = ? AND phase != 'done'").bind(plugin).all<RunRow>()).results;
  for (const row of rows) {
    try {
      await (await env.PLUGIN_WORKFLOWS.get(row.instance_id)).terminate();
    } catch (err) {
      console.error(`could not terminate workflow run ${row.instance_id} of ${plugin}: ${errorMessage(err)}`);
    }
    await setPhase(env, row.instance_id, "done", { outcome: "stopped", ...(opts.byRestore ? { byRestore: true } : {}), reason });
    await runLog(env, plugin, "workflow.stopped", `Workflow ${row.workflow} was stopped, because ${reason}.`, { instanceId: row.instance_id, workflow: row.workflow });
  }
  return rows.length;
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export class EventWorkflow extends WorkflowEntrypoint<KernelEnv, EventParams> {
  async run(event: WorkflowEvent<EventParams>, unguarded: WorkflowStep): Promise<{ delivered: string[]; failed: string[] }> {
    // Issue #433: no step during a restore, nor after one that started later.
    const step = guardSteps(this.env, event, unguarded);
    // Kept as JSON text in the step result (the payload type is recursive).
    const text = await step.do("load event", async () => JSON.stringify(await loadEvent(this.env, event.payload.eventId)));
    const ev = JSON.parse(text) as StoredEvent | null;
    if (!ev) return { delivered: [], failed: [] };
    // No echo: plugins whose handlers are already on the chain are left out,
    // and that is written to their log as a routine line, with no
    // notification (issue #23).
    // Issue #307: the flows this event fires start before any plugin hears
    // of it. A run is unique on item, event and person, so a retry or a
    // second delivery starts none again.
    await step.do("start flows", async () => (await startFlowsFor(this.env, ev)).length);
    // Issue #367: the internal items this event fires tell the team. Each
    // recipient is claimed before its email goes, so the step is not
    // retried (a retry would find the claims and send nothing more).
    // A failure here never stops the event: subscribers still get it.
    await step.do("tell the team", { retries: { limit: 0, delay: 1000 } }, async () => {
      try {
        return await notifyTeamFor(this.env, ev);
      } catch (err) {
        console.error(`could not tell the team about event ${ev.event.eventId}: ${errorMessage(err)}`);
        return 0;
      }
    });
    const subs = await step.do("find subscribers", async () => {
      // form.sent goes to plugins holding forms.read, and to the plugin
      // whose page the form is on (issue #276).
      const all = await subscribersOf(this.env, ev.event.type, [], ev.causedBy);
      await noticeWithheld(this.env, ev.event.type);
      const echo = all.filter((n) => ev.chain.includes(n));
      for (const n of echo) await recordEcho(this.env, n, { type: ev.event.type, eventId: ev.event.eventId, rootId: ev.rootId, chain: ev.chain });
      return all.filter((n) => !ev.chain.includes(n));
    });
    const delivered: string[] = [];
    const failed: string[] = [];
    const errors: Record<string, string> = {};
    // Plugins whose handler ran to the end (deliverEvent answers false when
    // the plugin no longer subscribes): a contact deletion counts only these
    // as confirmed (issue #163).
    const handled: string[] = [];
    for (const name of subs) {
      // A failing handler is retried twice, then given up on; other
      // subscribers still get the event.
      try {
        const r = await step.do(`deliver to ${name}`, { retries: { limit: 2, delay: 1000, backoff: "constant" } }, async () => (await plugins(this.env, name).deliverEvent(ev)).delivered);
        if (r) delivered.push(name);
        if (r) handled.push(name);
      } catch (err) {
        if (isRestoreStop(err)) throw err;
        failed.push(name);
        errors[name] = errorMessage(err);
      }
    }
    // Issue #427: a handler that failed after its retries is an attention
    // line in its plugin's log, and the Owners are told (pluginLog).
    if (failed.length) {
      await step.do("log failed handlers", async () => {
        for (const name of failed) await runLog(this.env, name, "event.failed", `The plugin's handler of event ${ev.event.type} failed three times, so it did not handle this event. The error is in the details.`, { eventId: ev.event.eventId, type: ev.event.type, error: pluginText(errors[name] ?? "") });
        return failed.length;
      });
    }
    if (ev.event.type === CONTACT_DELETED_EVENT) {
      const deletionId = (ev.event.payload.value as { deletionId?: unknown }).deletionId;
      // A subscriber the scope recheck refused, or one that no longer
      // subscribes, is in neither list and counts as not handled.
      const notDelivered = subs.filter((n) => !handled.includes(n) && !failed.includes(n));
      await step.do("record the deletion confirmations", async () => {
        await recordConfirmations(this.env, deletionId, handled, failed, notDelivered);
        return true;
      });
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
        // Issue #427: an attention line, and the Owners are told.
        await runLog(env, p.name, "cron.failed", `Cron ${c.name} failed. The error is in the details.`, { cron: c.name, error: pluginText(errorMessage(err)) });
      }
    }
  }
  return out;
}
