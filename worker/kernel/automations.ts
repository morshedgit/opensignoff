// Automations approved as a whole (issue #167, contract 0.4; owner decision
// 2026-12-11, design review Q6: "the approval should be for the automation
// not individual actions right?", then "yes").
//
// A plugin declares an automation in its manifest: one of its workflows,
// what starts that workflow (trigger), and the exact text of every message
// its call steps send. Declaring one turns nothing on. An Owner or a
// Marketer asks for it to be turned on with a daily cap and an end date
// (the shell's plugin page, or MCP request_automation); that becomes a
// `kernel.automation` ticket whose card shows the trigger, every step with
// its timing, every exact text, the cap and the end date. An Owner or a
// Marketer approves it (Q7; who asked does not matter, issue #213). From then on
// a NOTIFY.contact call that names the automation is sent without a ticket
// of its own when, and only when:
//   - the call is a call step of the automation's workflow, in a run its
//     trigger started (the kernel records both; nothing the plugin passes);
//   - the channel, subject, body and messageClass are byte for byte one of
//     the declared messages of that step, or carry byte for byte its
//     declared template with no blank from values (`matchMessage`, #159);
//   - the approval is active (not paused, stopped or ended), before its end
//     date, and the definition installed now (declaration, workflow steps,
//     the transactional classes it names) is the one that was approved;
//   - for a marketing message, the contact's consent does not count only
//     because of a record made through an MCP client (issue #214; the
//     manager's working decision of 2026-12-12, which the owner has not
//     reviewed yet): consent recorded in the app or through a form, and a
//     plugin's implied consent, are covered as before;
//   - its own daily cap is not reached, and this run step has not already
//     sent this message to this contact.
// The message is then checked and sent exactly like an approved ticket:
// prepareContactMessage (consent, suppression, do-not-contact, address) and
// deliverContactMessage (all of it again, plus the daily sending limit and
// the channel). Every other message that names an automation gets its own
// ticket, as without it, and the ticket says why it was not covered.
import { automationDefinition, automationDefinitionJson, type AutomationDefinition, type AutomationMessage, type AutomationTrigger, type Manifest } from "../../contract/v0/validate.ts";
import type { AutomatedSend } from "../../contract/v0/types.ts";
import { approvalQueue, AUTOMATION_SCOPE, FAILURE_NOTICE_QUIET_MS, type Approval } from "./approvals.ts";
import { consentOnlyThroughMcp } from "./consent.ts";
import { errorMessage, plugins, type KernelEnv } from "./env.ts";
import { pluginLog } from "./events.ts";
import { getUser, listUsers } from "./identity.ts";
import { deliverContactMessage, notifyUsers, type StoredContactMessage } from "./notify.ts";
import { database } from "./schema.ts";
import { SendDeferred, utcDay } from "./send-limits.ts";
import { DAY_MS } from "./time.ts";
import { AutomationInputError, checkCap, checkEndsAt, kernelBlanksOnly, matchMessage, recipientProblem, repeatReason, stepsMatch, triggerMatches, type RunStep } from "./automation-rules.ts";
export { AutomationInputError, checkEndsAt, eventEntry, matchMessage, MAX_AUTOMATION_DAYS, MAX_DAILY_CAP, triggerMatches, type RunStep, type RunTrigger } from "./automation-rules.ts";

export type AutomationState = "active" | "paused" | "stopped" | "ended";
type Row = {
  id: string;
  plugin: string;
  name: string;
  definition: string;
  daily_cap: number;
  ends_at: string;
  state: AutomationState;
  requested_by: string | null;
  approved_by: string;
  approved_at: string;
  changed_at: string | null;
  changed_by: string | null;
  reason: string | null;
};

// What a kernel.automation ticket stores: the definition as installed when
// it was asked for, and what the person asked for.
export type AutomationRequest = { automation: string; definition: AutomationDefinition; dailyCap: number; endsAt: string; pluginVersion: string; displayName: string };

// ---------------------------------------------------------------------------
// Asking for one to be turned on
// ---------------------------------------------------------------------------

export type AutomationRequestResult = { ok: true; ticket: { status: "pending_approval"; approvalId: string } } | { ok: false; status: 400 | 404 | 409; error: string };

// `via`: "shell" records the person as run_by; "mcp" records them as
// requested_by. Neither stops them approving it (issue #213).
export async function requestAutomation(env: KernelEnv, plugin: string, name: string, input: { dailyCap?: unknown; endsAt?: unknown }, by: { userId: string; via: "shell" | "mcp" }): Promise<AutomationRequestResult> {
  const installed = await plugins(env, plugin).installed();
  if (!installed) return { ok: false, status: 404, error: "plugin is not installed" };
  const manifest = JSON.parse(installed.bundle["manifest.json"]) as Manifest & { displayName?: string };
  const definition = automationDefinition(manifest, name);
  if (!definition) return { ok: false, status: 404, error: `plugin ${plugin} declares no automation ${name}` };
  let dailyCap: number;
  let endsAt: string;
  try {
    dailyCap = checkCap(input.dailyCap);
    endsAt = checkEndsAt(input.endsAt);
  } catch (err) {
    if (err instanceof AutomationInputError) return { ok: false, status: 400, error: err.message };
    throw err;
  }
  const queue = approvalQueue(env);
  if ((await queue.list({ plugin, state: "pending", limit: 500 })).some((a) => a.scope === AUTOMATION_SCOPE && (a.request as AutomationRequest).automation === name)) {
    return { ok: false, status: 409, error: `turning on automation ${name} of ${plugin} is already waiting for sign-off` };
  }
  const request: AutomationRequest = { automation: name, definition, dailyCap, endsAt, pluginVersion: installed.version, displayName: manifest.displayName ?? plugin };
  const ticket = await queue.create({
    plugin,
    scope: AUTOMATION_SCOPE,
    title: `Turn on automation ${name} of plugin ${plugin}`,
    request,
    ...(by.via === "mcp" ? { requestedBy: by.userId } : { runBy: by.userId }),
  });
  return { ok: true, ticket };
}

async function activeRow(env: KernelEnv, plugin: string, name: string): Promise<Row | null> {
  const db = await database(env);
  return db.prepare("SELECT * FROM automations WHERE plugin = ? AND name = ? AND state IN ('active', 'paused') ORDER BY approved_at DESC LIMIT 1").bind(plugin, name).first<Row>();
}

// The card (docs/shell.md section 4). Everything the approval covers comes
// from the stored request, so the digest binds the approval to every text,
// the trigger, the steps, the cap and the end date. While the ticket waits,
// `sameAsInstalled` says whether the plugin installed now still declares
// exactly this; the shell withholds Approve when it does not, and the
// performer refuses it anyway. `replaces`: the approval it would stop.
export async function automationPayload(env: KernelEnv, a: Approval): Promise<Record<string, unknown>> {
  const req = a.request as AutomationRequest;
  const d = req.definition;
  const base = {
    kind: "automation",
    automation: d.automation.name,
    title: d.automation.title,
    description: d.automation.description,
    workflow: d.automation.workflow,
    trigger: d.automation.trigger,
    steps: d.steps,
    messages: d.automation.messages,
    messageClasses: d.messageClasses,
    dailyCap: req.dailyCap,
    endsAt: req.endsAt,
    pluginVersion: req.pluginVersion,
  };
  if (a.state !== "pending") return base;
  const manifest = await plugins(env, a.plugin).manifest();
  const now = manifest ? automationDefinition(manifest, req.automation) : null;
  const current = await activeRow(env, a.plugin, req.automation);
  return {
    ...base,
    sameAsInstalled: now !== null && automationDefinitionJson(now) === automationDefinitionJson(d),
    ...(current ? { replaces: { approvalId: current.id, state: current.state, dailyCap: current.daily_cap, endsAt: current.ends_at } } : {}),
  };
}

const failed = (reason: string) => ({ ok: false, error: reason, reason });

// The performer of an approved kernel.automation ticket: the new approval
// replaces any earlier one of the same automation, in one batch.
export async function performAutomation(env: KernelEnv, a: Approval): Promise<unknown> {
  const req = a.request as AutomationRequest;
  const manifest = await plugins(env, a.plugin).manifest();
  if (!manifest) return failed(`Plugin ${a.plugin} is not installed any more, so automation ${req.automation} was not turned on.`);
  const now = automationDefinition(manifest, req.automation);
  if (!now || automationDefinitionJson(now) !== automationDefinitionJson(req.definition)) {
    return failed(`Plugin ${a.plugin} was updated after this was asked for and automation ${req.automation} is not the one shown, so it was not turned on. Ask again to see the new version.`);
  }
  if (Date.parse(req.endsAt) <= Date.now()) return failed(`The end date passed before this was approved, so automation ${req.automation} was not turned on.`);
  const db = await database(env);
  const at = new Date().toISOString();
  const by = a.decidedBy?.userId ?? "unknown";
  await db.batch([
    db
      .prepare("UPDATE automations SET state = 'stopped', changed_at = ?, changed_by = ?, reason = ? WHERE plugin = ? AND name = ? AND state IN ('active', 'paused')")
      .bind(at, by, `Replaced by the approval ${a.approvalId}.`, a.plugin, req.automation),
    db
      .prepare("INSERT INTO automations (id, plugin, name, definition, daily_cap, ends_at, state, requested_by, approved_by, approved_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)")
      .bind(a.approvalId, a.plugin, req.automation, automationDefinitionJson(req.definition), req.dailyCap, req.endsAt, a.runBy?.userId ?? a.requestedBy?.userId ?? null, by, at),
  ]);
  await log(env, a.plugin, "automation.on", `Automation ${req.automation} was turned on in sign-off ${a.approvalId}: at most ${req.dailyCap} messages a day until ${req.endsAt} (UTC).`, { approvalId: a.approvalId, automation: req.automation });
  return { ok: true, automation: req.automation, dailyCap: req.dailyCap, endsAt: req.endsAt };
}

async function log(env: KernelEnv, plugin: string, kind: string, message: string, data: Record<string, unknown>): Promise<void> {
  try {
    await pluginLog(env, plugin, kind, message, data);
  } catch (err) {
    console.error(`could not write the automation log of ${plugin}: ${errorMessage(err)}`);
  }
}

// ---------------------------------------------------------------------------
// Listing, pausing, resuming, stopping
// ---------------------------------------------------------------------------

export type AutomationView = {
  name: string;
  title: string;
  description: string;
  workflow: string;
  trigger: AutomationTrigger;
  steps: AutomationDefinition["steps"];
  messages: AutomationMessage[];
  // The approval in force (active or paused), if any. `covers`: whether a
  // matching send would go out under it now (active, before its end date,
  // and the installed definition is the approved one).
  current: { approvalId: string; state: AutomationState; dailyCap: number; endsAt: string; approvedBy: string; approvedAt: string; sentToday: number; sameAsInstalled: boolean; covers: boolean } | null;
  // A ticket asking to turn it on that waits for sign-off.
  pendingApprovalId: string | null;
};

export async function listAutomations(env: KernelEnv, plugin: string): Promise<AutomationView[] | null> {
  const manifest = await plugins(env, plugin).manifest();
  if (!manifest) return null;
  const pending = (await approvalQueue(env).list({ plugin, state: "pending", limit: 500 })).filter((a) => a.scope === AUTOMATION_SCOPE);
  const db = await database(env);
  const out: AutomationView[] = [];
  for (const a of manifest.automations ?? []) {
    const d = automationDefinition(manifest, a.name)!;
    const row = await activeRow(env, plugin, a.name);
    let current: AutomationView["current"] = null;
    if (row) {
      const same = row.definition === automationDefinitionJson(d);
      const sent = await db.prepare("SELECT COUNT(*) AS n FROM automation_sends WHERE automation_id = ? AND day = ? AND counted = 1").bind(row.id, utcDay(Date.now())).first<{ n: number }>();
      current = { approvalId: row.id, state: row.state, dailyCap: row.daily_cap, endsAt: row.ends_at, approvedBy: row.approved_by, approvedAt: row.approved_at, sentToday: sent?.n ?? 0, sameAsInstalled: same, covers: same && row.state === "active" && Date.parse(row.ends_at) > Date.now() };
    }
    out.push({ name: a.name, title: a.title, description: a.description, workflow: a.workflow, trigger: a.trigger, steps: d.steps, messages: a.messages, current, pendingApprovalId: pending.find((t) => (t.request as AutomationRequest).automation === a.name)?.approvalId ?? null });
  }
  return out;
}

export type StateChange = "pause" | "resume" | "stop";
const CHANGE: Record<StateChange, { from: AutomationState[]; to: AutomationState; verb: string }> = {
  pause: { from: ["active"], to: "paused", verb: "paused" },
  resume: { from: ["paused"], to: "active", verb: "resumed" },
  stop: { from: ["active", "paused"], to: "stopped", verb: "stopped" },
};

// An Owner or a Marketer (api.ts). Pausing and stopping take effect at the
// next send. Resuming needs no new approval (the approved definition, cap and
// end date are unchanged), but only while the installed definition is still
// the approved one and the end date has not passed. A stopped approval
// cannot be resumed: turning it on again needs a new approval.
export async function changeAutomationState(env: KernelEnv, approvalId: string, change: StateChange, by: { userId: string }): Promise<{ ok: true; state: AutomationState } | { ok: false; status: 404 | 409; error: string }> {
  const db = await database(env);
  const row = await db.prepare("SELECT * FROM automations WHERE id = ?").bind(approvalId).first<Row>();
  if (!row) return { ok: false, status: 404, error: "No such automation approval." };
  const c = CHANGE[change];
  if (!c.from.includes(row.state)) return { ok: false, status: 409, error: `This automation is ${row.state}, so it cannot be ${c.verb}.` };
  if (change === "resume") {
    const manifest = await plugins(env, row.plugin).manifest();
    const d = manifest ? automationDefinition(manifest, row.name) : null;
    if (!d || automationDefinitionJson(d) !== row.definition) return { ok: false, status: 409, error: "The plugin was updated and this automation changed since it was approved, so it needs a new approval." };
    if (Date.parse(row.ends_at) <= Date.now()) return { ok: false, status: 409, error: "Its end date has passed, so it needs a new approval." };
  }
  const at = new Date().toISOString();
  const r = await db
    .prepare(`UPDATE automations SET state = ?, changed_at = ?, changed_by = ?, reason = NULL WHERE id = ? AND state IN (${c.from.map(() => "?").join(", ")})`)
    .bind(c.to, at, by.userId, approvalId, ...c.from)
    .run();
  if (r.meta.changes === 0) return { ok: false, status: 409, error: "This automation changed at the same time. Reload and try again." };
  await log(env, row.plugin, `automation.${change}`, `Automation ${row.name} (approval ${row.id}) was ${c.verb} by a workspace user.`, { approvalId: row.id, automation: row.name, by: by.userId });
  return { ok: true, state: c.to };
}

// Ends every approval in force of a plugin (an uninstall, issue #166), or of
// the automations an upgrade changed (`names`). Kernel text as the reason.
export async function endAutomations(env: KernelEnv, plugin: string, reason: string, names?: readonly string[]): Promise<number> {
  if (names && names.length === 0) return 0;
  const db = await database(env);
  const at = new Date().toISOString();
  const r = await db
    .prepare(`UPDATE automations SET state = 'ended', changed_at = ?, changed_by = NULL, reason = ? WHERE plugin = ? AND state IN ('active', 'paused')${names ? ` AND name IN (${names.map(() => "?").join(", ")})` : ""}`)
    .bind(at, reason, plugin, ...(names ?? []))
    .run();
  if (r.meta.changes > 0) await log(env, plugin, "automation.ended", `${r.meta.changes} automation approval${r.meta.changes === 1 ? "" : "s"} ended: ${reason}`, { names: names ?? null });
  return r.meta.changes;
}

// After an approved upgrade: the automations whose definition changed (or
// that the new version removed) need a new approval.
export async function endChangedAutomations(env: KernelEnv, plugin: string): Promise<number> {
  const manifest = await plugins(env, plugin).manifest();
  const db = await database(env);
  const rows = (await db.prepare("SELECT * FROM automations WHERE plugin = ? AND state IN ('active', 'paused')").bind(plugin).all<Row>()).results;
  const changed = rows.filter((r) => {
    const d = manifest ? automationDefinition(manifest, r.name) : null;
    return !d || automationDefinitionJson(d) !== r.definition;
  });
  return endAutomations(env, plugin, "the plugin was updated and these automations changed, so each needs a new approval.", [...new Set(changed.map((r) => r.name))]);
}

// ---------------------------------------------------------------------------
// Sending under an approval
// ---------------------------------------------------------------------------

// Why a message that names an automation was not covered: kernel text, shown
// on its own ticket. Null when it is covered.
export type Coverage = { covered: true; row: Row; messageIndex: number } | { covered: false; reason: string };

// `name` is the automation the plugin named; `stored` the prepared message
// (rendered, if it came from a template).
export async function coverage(env: KernelEnv, plugin: string, manifest: Manifest | null, name: string, stored: StoredContactMessage, run: RunStep | null): Promise<Coverage> {
  const no = (reason: string): Coverage => ({ covered: false, reason });
  const d = manifest ? automationDefinition(manifest, name) : null;
  if (!d) return no(`The plugin declares no automation ${name}.`);
  if (!run || run.workflow !== d.automation.workflow) return no(`It was not sent from a step of workflow ${d.automation.workflow}, the workflow of automation ${name}.`);
  if (!triggerMatches(d.automation.trigger, run.trigger)) return no(`The run sending it was not started the way automation ${name} says it starts.`);
  if (!stepsMatch(d, run)) return no(`The run sending it was started with other steps or timing than automation ${name} was approved with (it began before an update, or before this version).`);
  if (!kernelBlanksOnly(stored)) return no(`It fills a blank of its template with text the plugin writes (values or contact fields), which automation ${name} never sends without a sign-off of its own.`);
  const messageIndex = matchMessage(d.automation.messages, run.action, stored);
  if (messageIndex < 0) return no(`Its text, template, subject, channel or class is not exactly one of the messages approved for this step of automation ${name}.`);
  const other = recipientProblem(run, stored.recipient.contactId);
  if (other) return no(`${other}, so automation ${name} does not cover it.`);
  const row = await activeRow(env, plugin, name);
  if (!row) return no(`Automation ${name} is not turned on.`);
  if (row.definition !== automationDefinitionJson(d)) return no(`Automation ${name} changed in an update since it was approved, so its approval no longer covers it.`);
  if (row.state === "paused") return no(`Automation ${name} is paused.`);
  if (Date.parse(row.ends_at) <= Date.now()) return no(`The end date of automation ${name} (${row.ends_at}) has passed.`);
  // Issue #214 (the manager's working decision of 2026-12-12, which the
  // owner has not reviewed yet): consent that counts only because an MCP
  // client recorded it is a workspace user's word as an AI client passed it
  // on. So a marketing message that relies on it is not sent under the
  // automation's approval: a person signs off on that message, and its card
  // names the record and who made it. Consent recorded in the app or through
  // a form, and a plugin's implied consent, are covered as before. A
  // transactional message relies on no consent.
  if ((stored.purpose?.kind ?? "marketing") === "marketing" && (await consentOnlyThroughMcp(env, stored.recipient.contactId, stored.message.channel))) {
    return no(`This contact's consent to marketing ${stored.message.channel === "sms" ? "text messages" : "email"} counts only because a workspace user recorded it through an MCP client, and automation ${name} never sends on that without a sign-off of its own.`);
  }
  return { covered: true, row, messageIndex };
}

// The send itself, for a covered message. Returns the contract's
// AutomatedSend, or `{ ticket: reason }` when it must get its own ticket after
// all (its daily cap, or the workspace's daily sending limit, is reached).
export async function sendUnderAutomation(env: KernelEnv, plugin: string, stored: StoredContactMessage, cov: Extract<Coverage, { covered: true }>, run: RunStep, manifest: Manifest): Promise<AutomatedSend | { ticket: string }> {
  const { row, messageIndex } = cov;
  const db = await database(env);
  const now = Date.now();
  const day = utcDay(now);
  const id = crypto.randomUUID();
  const contactId = stored.recipient.contactId;
  const eventId = run.trigger?.kind === "event" && run.trigger.eventId ? run.trigger.eventId : "";
  const out = (status: AutomatedSend["status"], reason?: string): AutomatedSend => ({ status, approvalId: row.id, automation: row.name, ...(reason ? { reason } : {}) });
  // One place in the cap, and one contact per run step and message (manager
  // decision on PR #193: a covered message goes to one person per run): a
  // single statement, so two sends cannot both take the last place.
  const claim = await db
    .prepare(
      `INSERT OR IGNORE INTO automation_sends (id, automation_id, day, run_id, step, message, contact_id, counted, status, at, event_id)
       SELECT ?, ?, ?, ?, ?, ?, ?, 1, 'sending', ?, ? WHERE (SELECT COUNT(*) FROM automation_sends WHERE automation_id = ? AND day = ? AND counted = 1) < ?`,
    )
    .bind(id, row.id, day, run.instanceId, run.step, messageIndex, contactId, new Date(now).toISOString(), eventId, row.id, day, row.daily_cap)
    .run();
  if (claim.meta.changes === 0) {
    const was = await db
      .prepare("SELECT contact_id, status FROM automation_sends WHERE automation_id = ? AND run_id = ? AND step = ? AND message = ?")
      .bind(row.id, run.instanceId, run.step, messageIndex)
      .first<{ contact_id: string; status: string }>();
    if (was && was.contact_id !== contactId) return { ticket: `Automation ${row.name} covers this message for one contact per run, and this step already used it for another contact, so this one needs its own sign-off.` };
    // The same contact: a step that ran again. One that was sent (or tried)
    // is not sent twice; one that became a ticket becomes a ticket again.
    if (was && was.status !== "ticketed") return out("not_sent", repeatReason(was.status, false));
    if (was) return { ticket: `This message already needed its own sign-off when this step first ran, so it needs one again.` };
    // Another run started by the same event (a second delivery, issue #194):
    // the first delivery decided, so this one reports how that ended.
    if (eventId) {
      const dup = await db
        .prepare("SELECT status FROM automation_sends WHERE automation_id = ? AND message = ? AND contact_id = ? AND event_id = ?")
        .bind(row.id, messageIndex, contactId, eventId)
        .first<{ status: string }>();
      if (dup) return out("not_sent", repeatReason(dup.status, true));
    }
    return { ticket: `Automation ${row.name} reached its daily cap of ${row.daily_cap} messages (UTC day), so this message needs its own sign-off.` };
  }
  const settle = (status: "sent" | "not_sent" | "ticketed", counted: 0 | 1) => db.prepare("UPDATE automation_sends SET status = ?, counted = ? WHERE id = ?").bind(status, counted, id).run();
  let res: { ok: boolean; reason?: string; error?: string };
  try {
    res = (await deliverContactMessage(env, plugin, row.id, stored, manifest, { automation: row.name })) as typeof res;
  } catch (err) {
    if (err instanceof SendDeferred) {
      await settle("ticketed", 0);
      return { ticket: `The workspace's daily sending limit (${err.limit} messages a day, UTC) was reached, so this message needs its own sign-off; once approved it waits for the next day.` };
    }
    // The contact or its address changed since the call checked it: kernel
    // text from deliverContactMessage.
    res = { ok: false, reason: `It was not sent: ${errorMessage(err)}.` };
  }
  if (res.ok) {
    await settle("sent", 1);
    await log(env, plugin, "automation.sent", `Automation ${row.name} sent message ${messageIndex + 1} (${stored.message.channel}) under sign-off ${row.id}.`, { approvalId: row.id, automation: row.name, instanceId: run.instanceId, step: run.step + 1, contactId });
    return out("sent");
  }
  await settle("not_sent", 0);
  const reason = typeof res.reason === "string" ? res.reason : "The channel did not send it.";
  await log(env, plugin, "automation.failed", `Automation ${row.name} did not send message ${messageIndex + 1} (${stored.message.channel}): ${reason}`, { approvalId: row.id, automation: row.name, instanceId: run.instanceId, step: run.step + 1, contactId });
  await noticeFailure(env, plugin, row, reason);
  return out("not_sent", reason);
}

// At most one notice per plugin every 10 minutes, as for an approved ticket
// that fails (approvals.ts): to the Owners and the person who approved it.
// Kernel text only.
async function noticeFailure(env: KernelEnv, plugin: string, row: Row, reason: string): Promise<void> {
  try {
    const db = await database(env);
    const title = `An automated message of plugin ${plugin} did not go through`;
    const since = new Date(Date.now() - FAILURE_NOTICE_QUIET_MS).toISOString();
    if (await db.prepare("SELECT 1 FROM notifications WHERE source = 'core' AND title = ? AND created_at > ? LIMIT 1").bind(title, since).first()) return;
    const owners = (await listUsers(env, { roles: ["owner"] })).filter((u) => u.active).map((u) => u.id);
    const approver = await getUser(env, row.approved_by);
    const to = [...new Set([...owners, ...(approver?.active ? [approver.id] : [])])];
    await notifyUsers(env, "core", to, {
      title,
      body: `Automation ${row.name} (approved in sign-off ${row.id}) did not send a message: ${reason} Nothing will retry it. Further failures of the same plugin in the next 10 minutes are only in the plugin's log.`,
      link: null,
    });
  } catch (err) {
    console.error(`could not notify about a failed automated message of ${plugin}: ${errorMessage(err)}`);
  }
}
