// Automation flows (issue #307, docs/kernel.md section 30). An approvable
// item whose kind declares `approval.flow` holds a small graph of steps
// (contract/v0/flow.ts); the ask freezes it (sends.ts), and once approved the
// kernel runs it for each person its trigger fires for:
//
// - start (startFlowsFor): the event delivery (workflows.ts EventWorkflow)
//   finds the active flow approvals whose frozen trigger the event matches,
//   posted after the approval, that the plugin may still receive, and starts
//   one run per item, event and person. The run's row is unique on those
//   three and the Workflow instance id is derived from them, so an event
//   delivered twice starts one run.
// - run (runFlow): a PluginWorkflow instance with a flow's params walks the
//   flow (flow-walk.ts). Waits are step.sleep, as plugin workflows wait, so
//   they are durable and the test time scale shortens them.
// - exits (stopReason): before every step, the run stops for good when the
//   approval no longer holds (withdrawn, changed, replaced, the plugin
//   uninstalled or without gate.send: a pause), the contact was deleted or
//   has no address, the address is on the suppression list (a bounce, or a
//   complaint for marketing), the person unsubscribed or withdrew consent
//   (a standing stop), a marketing flow's person has no valid consent, or
//   an exit event the flow declares was recorded for them since the run
//   started.
// - send (sendFlowStep in sends.ts): the step's email as the card showed it.
import type { WorkflowEvent, WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import type { FrozenTrigger } from "../../contract/v0/types.ts";
import { effectiveScopes, eventReadScopes, holdsOwnScope, triggerText } from "../../contract/v0/validate.ts";
import type { FlowCondition, FrozenFlowSteps } from "../../contract/v0/flow.ts";
import { consentFor, standingStop } from "./consent.ts";
import { contactEventSince } from "./contact-events.ts";
import { getOwnFields } from "./contact-fields.ts";
import * as crm from "./crm.ts";
import { errorMessage, plugins, sha256, type KernelEnv } from "./env.ts";
import { lineageKey, parseLineage, pluginLog, withPair, type Cause, type StoredEvent } from "./events.ts";
import { walkFlow, type FlowOutcome } from "./flow-walk.ts";
import { database } from "./schema.ts";
import { installedPlugins } from "./registry.ts";
import { approvalHolds, sendFlowStep, type FlowRunRef, type FrozenFlow } from "./sends.ts";
import { triggerContact } from "./triggers.ts";
import { activeSuppression } from "./suppression.ts";
import { testSleepMs } from "./time.ts";

export type FlowRunParams = { flowRun: string };

type RunRow = { id: string; approval_id: string; item_id: string; plugin: string; contact_id: string; event_id: string; state: string; lineage: string };

const ONCE: WorkflowStepConfig = { retries: { limit: 0, delay: 1000 } };
// A running run older than its flow's longest path plus this is stale: its
// Workflow is gone without settling the row (a crash the finally could not
// record), so it no longer keeps the person out of the flow.
const STALE_MARGIN_MS = 2 * 86_400_000;

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

// The runs this event starts, one per active flow approval it fires: the
// event came after the approval, the plugin still holds gate.send, the
// frozen trigger matches (triggers.ts, triggerContact: for form.sent a path
// it names on a page still live from its plugin; otherwise its filter) and
// gives the contact. The plugin need not subscribe: the kernel runs the
// flow. It must still be one that could receive the event: for form.sent,
// the page's own plugin or one holding forms.read and crm.contacts.read;
// otherwise the event's read scopes. Any trigger may start it, its own
// plugin's events included; cycle detection (issue #322, events.ts
// "Lineage") refuses only a run of this item for a person whose run or
// email of this item is already on the event's cause chain.
export async function startFlowsFor(env: KernelEnv, ev: StoredEvent): Promise<string[]> {
  const db = await database(env);
  const rows = (await db.prepare("SELECT id, item_id, plugin, on_trigger, flow, approved_at FROM item_approvals WHERE state = 'active' AND flow IS NOT NULL AND on_trigger IS NOT NULL").all<{ id: string; item_id: string; plugin: string; on_trigger: string; flow: string; approved_at: string }>()).results;
  const started: string[] = [];
  if (rows.length === 0) return started;
  const payload = ev.event.payload.value as Record<string, unknown>;
  const installed = await installedPlugins(env);
  for (const r of rows) {
    let contactId: string | null = null;
    try {
      const trigger = JSON.parse(r.on_trigger) as FrozenTrigger;
      if (trigger.event !== ev.event.type || ev.event.occurredAt < r.approved_at) continue;
      const m = await plugins(env, r.plugin).manifest();
      const scopes = m ? effectiveScopes(m.scopes) : [];
      if (!scopes.includes("gate.send")) continue;
      if (ev.event.type === "form.sent") {
        if (ev.causedBy !== r.plugin && !(scopes.includes("forms.read") && scopes.includes("crm.contacts.read"))) continue;
      } else {
        const ownAllowed = ev.causedBy === r.plugin && holdsOwnScope(scopes, ev.event.type);
        if (!ownAllowed && !eventReadScopes(ev.event.type, installed.map((p) => p.manifest)).every((s) => scopes.includes(s))) continue;
      }
      contactId = await triggerContact(env, trigger, payload, ev.causedBy);
      if (!contactId) continue;
      if (ev.lineage.includes(lineageKey(r.item_id, contactId))) {
        await logCycleOnce(env, r.plugin, r.item_id, contactId, ev.event.eventId, ev.event.type);
        continue;
      }
      const frozen = JSON.parse(r.flow) as FrozenFlow;
      const id = await startFlowRun(env, { approvalId: r.id, itemId: r.item_id, plugin: r.plugin, contactId, eventId: ev.event.eventId, lineage: withPair(ev.lineage, r.item_id, contactId) }, trigger, frozen.maxDays, frozen.flow.reentry);
      if (id) started.push(id);
    } catch (err) {
      console.error(`could not start the flow of approval ${r.id}: ${errorMessage(err)}`);
      await log(env, r.plugin, "flow.start_failed", "A flow could not start for a contact, so they got none of its emails. The error is in the details.", { item: r.item_id, approvalId: r.id, contactId, eventId: ev.event.eventId, error: errorMessage(err).slice(0, 500) });
    }
  }
  return started;
}

// The Cause of a tag step's write (issue #322): the triggering event's chain
// with the run's plugin on it, and the run's lineage, so the tag events it
// raises keep the chain (another flow they start, and one that tags back,
// is seen as the cycle it is).
async function tagCause(env: KernelEnv, run: RunRow, lineage: string[]): Promise<Cause> {
  const db = await database(env);
  const ev = await db.prepare("SELECT root_id, depth, chain FROM events WHERE id = ?").bind(run.event_id).first<{ root_id: string; depth: number; chain: string }>();
  const chain = ev ? (JSON.parse(ev.chain) as string[]) : [];
  return { rootId: ev?.root_id ?? run.event_id, depth: ev?.depth ?? 0, chain: chain.includes(run.plugin) ? chain : [...chain, run.plugin], eventId: run.event_id, lineage };
}

// One plain line per refused start; an event delivered twice logs it once.
async function logCycleOnce(env: KernelEnv, plugin: string, item: string, contactId: string, eventId: string, type: string): Promise<void> {
  try {
    const db = await database(env);
    const data = { item, contactId, eventId };
    const told = await db.prepare("SELECT 1 AS x FROM plugin_log WHERE plugin = ? AND kind = 'flow.cycle' AND data = ? LIMIT 1").bind(plugin, JSON.stringify(data)).first();
    if (told) return;
    await log(env, plugin, "flow.cycle", `A flow did not start for a contact: the ${type} event that would start it was caused by this flow's own earlier run or email for the same person, so starting it again would be a loop.`, data);
  } catch (err) {
    console.error(`could not log a refused flow start of ${plugin}: ${errorMessage(err)}`);
  }
}

// One run: the row first (unique on item, event and person, and one running
// per item and person), then the Workflow instance. A conflict means the run
// exists, or the person is already in this flow: null.
export async function startFlowRun(env: KernelEnv, ref: FlowRunRef, trigger: FrozenTrigger, maxDays: number, reentry: "active" | "once" = "active"): Promise<string | null> {
  const id = `f-${await sha256(`${ref.itemId}\n${ref.eventId}\n${ref.contactId}`)}`;
  const db = await database(env);
  if (reentry === "once") {
    const prior = await db.prepare("SELECT 1 AS x FROM flow_runs WHERE item_id = ? AND contact_id = ? LIMIT 1").bind(ref.itemId, ref.contactId).first();
    if (prior) return null;
  }
  const now = new Date().toISOString();
  const staleBefore = new Date(Date.now() - maxDays * 86_400_000 - STALE_MARGIN_MS).toISOString();
  await db
    .prepare("UPDATE flow_runs SET state = 'exited', reason = 'the run stopped without finishing (stale)', updated_at = ? WHERE item_id = ? AND contact_id = ? AND state IN ('running', 'waiting') AND started_at < ?")
    .bind(now, ref.itemId, ref.contactId, staleBefore)
    .run();
  const ins = await db
    .prepare("INSERT OR IGNORE INTO flow_runs (id, approval_id, item_id, plugin, contact_id, event_id, state, started_at, updated_at, lineage) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)")
    .bind(id, ref.approvalId, ref.itemId, ref.plugin, ref.contactId, ref.eventId, now, now, JSON.stringify(ref.lineage))
    .run();
  if ((ins.meta.changes ?? 0) === 0) return null;
  try {
    await env.PLUGIN_WORKFLOWS.create({ id, params: { flowRun: id } });
  } catch (err) {
    if (/already_exists|already exists/i.test(errorMessage(err))) return null;
    await db.prepare("DELETE FROM flow_runs WHERE id = ?").bind(id).run();
    throw err;
  }
  await log(env, ref.plugin, "flow.started", `A flow started for a contact, when someone sent ${triggerText(trigger)}.`, { run: id, item: ref.itemId, approvalId: ref.approvalId, contactId: ref.contactId });
  return id;
}

async function log(env: KernelEnv, plugin: string, kind: string, message: string, data: Record<string, unknown>): Promise<void> {
  try {
    await pluginLog(env, plugin, kind, message, data);
  } catch (err) {
    console.error(`could not write the flow log of ${plugin}: ${errorMessage(err)}`);
  }
}

// ---------------------------------------------------------------------------
// Exits and conditions
// ---------------------------------------------------------------------------

async function setRun(env: KernelEnv, id: string, state: "running" | "waiting" | "done" | "exited", step: string | null, reason: string | null = null): Promise<void> {
  const db = await database(env);
  await db.prepare("UPDATE flow_runs SET state = ?, step = COALESCE(?, step), reason = COALESCE(?, reason), updated_at = ? WHERE id = ? AND state NOT IN ('done', 'exited')").bind(state, step, reason, new Date().toISOString(), id).run();
}

// Why the run must stop before `step`, in the kernel's words, or null.
export async function stopReason(env: KernelEnv, run: RunRow, flow: FrozenFlowSteps, step: string, since: string): Promise<string | null> {
  const holds = await approvalHolds(env, run.approval_id);
  if ("stop" in holds) return `the approval no longer holds (paused): ${holds.stop}`;
  const db = await database(env);
  const purpose = (await db.prepare("SELECT purpose FROM item_approvals WHERE id = ?").bind(run.approval_id).first<{ purpose: "marketing" | "transactional" }>())?.purpose ?? "marketing";
  const contact = await crm.getContact(env, run.contact_id);
  if (!contact) return "the contact was deleted";
  if (!contact.email) return "the contact has no email address";
  const suppressed = await activeSuppression(env, "email", contact.email, purpose);
  if (suppressed) return `the address is on the suppression list (${suppressed === "complaint" ? "a complaint" : "a bounce"})`;
  if (await standingStop(env, contact.id, "email")) return "the person unsubscribed or withdrew consent";
  if (purpose === "marketing" && !(await consentFor(env, contact.id, "email")).valid) return "the person has not agreed to marketing email";
  for (const x of flow.exits ?? []) {
    if (await contactEventSince(env, contact.id, x.event, since, x.thisFlow ? run.item_id : undefined)) return `an exit event of the flow happened (${x.event})`;
  }
  await setRun(env, run.id, "running", step);
  return null;
}

// Whether a condition holds for the run's person.
export async function conditionHolds(env: KernelEnv, run: RunRow, c: FlowCondition, since: string, sinceOf?: (stepId?: string) => string): Promise<boolean> {
  if ("not" in c) return !(await conditionHolds(env, run, c.not, since, sinceOf));
  if ("all" in c) {
    for (const sub of c.all) if (!(await conditionHolds(env, run, sub, since, sinceOf))) return false;
    return true;
  }
  if ("any" in c) {
    for (const sub of c.any) if (await conditionHolds(env, run, sub, since, sinceOf)) return true;
    return false;
  }
  if ("event" in c) {
    const s = sinceOf ? sinceOf(c.since) : since;
    return contactEventSince(env, run.contact_id, c.event, s, c.thisFlow ? run.item_id : undefined);
  }
  const contact = await crm.getContact(env, run.contact_id);
  if (!contact) return false;
  if ("tag" in c) return contact.tags.includes(c.tag);
  let v: string | number | boolean | null | undefined;
  if (c.field === "name") v = contact.name?.text ?? null;
  else if (c.field === "email") v = contact.email;
  else if (c.field === "phone") v = contact.phone;
  else if (c.field === "notes") v = contact.notes?.text ?? null;
  else {
    const dot = c.field.indexOf(".");
    if (dot <= 0) return false;
    const fieldPlugin = c.field.slice(0, dot);
    const fieldName = c.field.slice(dot + 1);
    if (fieldPlugin !== run.plugin) {
      const rm = await plugins(env, run.plugin).manifest();
      if (!rm || !effectiveScopes(rm.scopes).includes("crm.contacts.read")) return false;
    }
    const fm = await plugins(env, fieldPlugin).manifest();
    if (!fm) return false;
    const values = (await getOwnFields(env, fm, contact.id)) ?? {};
    v = values[fieldName];
  }
  if (v === undefined || v === null || v === "") return false;
  if ("in" in c && c.in) return c.in.includes(v as never);
  if ("is" in c && c.is !== undefined) return v === c.is;
  if (c.gt !== undefined && !(v > c.gt)) return false;
  if (c.gte !== undefined && !(v >= c.gte)) return false;
  if (c.lt !== undefined && !(v < c.lt)) return false;
  if (c.lte !== undefined && !(v <= c.lte)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

// The run, with its row settled however it ends: a run that throws anywhere
// (loading, a step out of retries, the last write) is marked exited with an
// attention line, so it never stays "running" and keeps the person out.
//
// A wait does not end a run here. The Workflows docs ("Rules of Workflows",
// checked 2026-12-14) say an instance may hibernate during a sleep and lose
// its in-memory state, and that run() is replayed from the start with each
// finished step's result kept; they document no exception thrown into run()
// for a sleep, waitForEvent or hibernation. An evicted isolate runs no
// finally, and a replay reaches the same steps again, so `settled` is only
// false here when run() really threw. scripts/automation-flows.test.ts runs
// flows through two waits each to "done", which would fail if a sleep threw
// into this finally. Re-check if the Workflows engine changes.
export async function runFlow(env: KernelEnv, event: WorkflowEvent<FlowRunParams>, step: WorkflowStep): Promise<FlowOutcome> {
  const id = event.payload.flowRun;
  let settled = false;
  try {
    const out = await runFlowSteps(env, id, step);
    settled = true;
    return out;
  } finally {
    if (!settled) {
      try {
        const db = await database(env);
        const run = await db.prepare("SELECT plugin, item_id FROM flow_runs WHERE id = ?").bind(id).first<{ plugin: string; item_id: string }>();
        await setRun(env, id, "exited", null, "the run failed before it finished");
        if (run) await log(env, run.plugin, "flow.failed", "A flow failed for a contact before it finished, so it stopped.", { run: id, item: run.item_id });
      } catch (err) {
        console.error(`could not settle flow run ${id}: ${errorMessage(err)}`);
      }
    }
  }
}

async function runFlowSteps(env: KernelEnv, id: string, step: WorkflowStep): Promise<FlowOutcome> {
  const loaded = await step.do("load run", async () => {
    const db = await database(env);
    const run = await db.prepare("SELECT * FROM flow_runs WHERE id = ?").bind(id).first<RunRow>();
    const a = run ? await db.prepare("SELECT flow FROM item_approvals WHERE id = ?").bind(run.approval_id).first<{ flow: string | null }>() : null;
    return run && a?.flow ? JSON.stringify({ run, flow: (JSON.parse(a.flow) as FrozenFlow).flow }) : null;
  });
  if (!loaded) return { outcome: "exited", step: "", reason: "the run or its approval is gone", sent: 0 };
  const { run, flow } = JSON.parse(loaded) as { run: RunRow; flow: FrozenFlowSteps };
  const ref: FlowRunRef = { approvalId: run.approval_id, itemId: run.item_id, plugin: run.plugin, contactId: run.contact_id, eventId: run.event_id, lineage: parseLineage(run.lineage) };
  // A send is never retried (a retry could send twice); a check or a
  // condition is, as plugin workflows retry their own checks. A run that
  // fails anyway is recorded as stopped, with a line that needs attention.
  let out: FlowOutcome;
  try {
    out = await walk();
  } catch (err) {
    out = { outcome: "exited", step: "", reason: "the run failed before it finished", sent: 0 };
    await step.do("record failure", async () => {
      await log(env, run.plugin, "flow.failed", "A flow failed for a contact before it finished, so it stopped. The error is in the details.", { run: id, item: run.item_id, error: errorMessage(err).slice(0, 500) });
      return true;
    });
  }
  async function walk(): Promise<FlowOutcome> {
  return walkFlow(flow, {
    once: <T>(name: string, fn: () => Promise<T>) => (name.startsWith("send ") ? step.do(name, ONCE, fn as () => Promise<never>) : step.do(name, fn as () => Promise<never>)) as Promise<T>,
    sleep: async (name, ms) => {
      await step.do(`${name} waiting`, async () => setRun(env, id, "waiting", null));
      await step.sleep(name, testSleepMs(ms, env));
    },
    now: () => new Date().toISOString(),
    stopReason: (s, since) => stopReason(env, run, flow, s, since),
    send: async (s, pass) => {
      // A send that throws is logged and counted as not sent; the run goes
      // on (its row, if one was made, is settled by delivery).
      const r = await sendFlowStep(env, ref, s.send, pass).catch((err) => ({ status: "failed" as const, reason: errorMessage(err) }));
      if (r.status !== "sent" && r.status !== "queued" && r.status !== "duplicate") {
        await log(env, run.plugin, "flow.step", `A flow email at step ${pass} was not sent (${r.status}).`, { run: id, step: pass, status: r.status, reason: r.reason ?? null });
      }
      return true as never;
    },
    tag: async (action) => {
      const m = await plugins(env, run.plugin).manifest();
      if (!m || !effectiveScopes(m.scopes).includes("crm.contacts.write")) return;
      const contact = await crm.getContact(env, run.contact_id);
      if (!contact || (!contact.email && !contact.phone)) return;
      await crm.upsertContact(
        env,
        run.plugin,
        { ...(contact.email ? { email: contact.email } : { phone: contact.phone! }), ...(action.add ? { tags: action.add } : {}), ...(action.remove ? { removeTags: action.remove } : {}) },
        await tagCause(env, run, ref.lineage),
      );
    },
    holds: (c, since, sinceOf) => conditionHolds(env, run, c, since, sinceOf),
  });
  }
  await step.do("finish", async () => {
    if (out.outcome === "done") {
      await setRun(env, id, "done", null);
      await log(env, run.plugin, "flow.finished", `A flow finished for a contact after ${out.sent} email${out.sent === 1 ? "" : "s"}.`, { run: id, item: run.item_id });
    } else {
      await setRun(env, id, "exited", out.step || null, out.reason);
      await log(env, run.plugin, "flow.exited", `A flow stopped for a contact at step ${out.step}, because ${out.reason}.`, { run: id, item: run.item_id, step: out.step });
    }
    return true;
  });
  return out;
}

