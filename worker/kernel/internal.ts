// Internal notifications (issue #367, docs/kernel.md section 35): the
// kernel tells the workspace's own team about its events. An item of a kind
// with purpose "internal" was asked for (sends.ts askInternal: who is told
// and its subject and text frozen in item_approvals.team) and approved by an
// Owner. Each event the event delivery (workflows.ts EventWorkflow) brings
// is matched here against the active internal approvals, as a flow's
// trigger is (flows.ts):
//
// - the event came after the approval, matches the frozen trigger
//   (triggers.ts triggerContact) and the plugin could receive it now
//   (itemMayFire);
// - the approval still holds (sends.ts approvalHolds: the item unchanged,
//   the plugin installed with gate.send, the business and sender as
//   approved);
// - the recipients are only the frozen list: its fixed addresses, and the
//   active users holding its roles now. Nothing in the event, the contact
//   or the plugin can add, change or remove one;
// - the email is plain text, the frozen subject and text with the event's
//   values filled in as data (contract/v0/internal.ts renderInternal);
// - each recipient is claimed in team_sends before the email goes, unique
//   on the approval, event and address, in the one statement that checks
//   the item's daily limit: an event delivered twice tells no one twice,
//   and a flood of events stops at the limit;
// - each email takes a place in the workspace's daily sending limit and
//   goes through the suppression check (a hard bounce stops it); there is
//   no consent check, no unsubscribe link, no tracking and no timeline entry.
//   An event that says emailTyped: false still tells the team: the rule
//   protects the contact's stored address, and this goes to the team.
import { eventMayCarryVisitorText, INTERNAL_EMAILS_PER_ITEM_DAILY, INTERNAL_PER_ITEM_DAILY, renderInternal, TEAM_RECIPIENTS_MAX, usesEventFields } from "../../contract/v0/internal.ts";
import type { FrozenTrigger } from "../../contract/v0/types.ts";
import { triggerText } from "../../contract/v0/validate.ts";
import * as crm from "./crm.ts";
import { errorMessage, type KernelEnv } from "./env.ts";
import { logOnce, pluginLog, type StoredEvent } from "./events.ts";
import { itemMayFire } from "./flows.ts";
import { resolveChannel } from "./outbound.ts";
import { installedPlugins } from "./registry.ts";
import { database } from "./schema.ts";
import { SendDeferred, takeSendSlot, utcDay } from "./send-limits.ts";
import { approvalHolds, roleHolders, type FrozenInternal } from "./sends.ts";
import { triggerContact } from "./triggers.ts";

type Row = { id: string; item_id: string; plugin: string; on_trigger: string; team: string; approved_at: string };

async function log(env: KernelEnv, plugin: string, kind: string, message: string, data: Record<string, unknown>): Promise<void> {
  try {
    await pluginLog(env, plugin, kind, message, data);
  } catch (err) {
    console.error(`could not write the ${kind} log line of ${plugin}: ${errorMessage(err)}`);
  }
}

// The team one notice goes to now: the fixed addresses, then each active
// user holding one of the roles, each address once, at most
// TEAM_RECIPIENTS_MAX (the rest are counted as left out).
export async function teamNow(env: KernelEnv, frozen: FrozenInternal): Promise<{ to: { address: string; userId: string | null }[]; leftOut: number }> {
  const all: { address: string; userId: string | null }[] = frozen.team.addresses.map((address) => ({ address, userId: null }));
  for (const u of await roleHolders(env, frozen.team.roles)) {
    const address = u.email.trim().toLowerCase();
    if (!all.some((x) => x.address === address)) all.push({ address, userId: u.id });
  }
  return { to: all.slice(0, TEAM_RECIPIENTS_MAX), leftOut: Math.max(0, all.length - TEAM_RECIPIENTS_MAX) };
}

// Tells the team of each active internal approval this event fires. Returns
// how many emails went. A failure for one approval is logged and does not
// stop the others.
export async function notifyTeamFor(env: KernelEnv, ev: StoredEvent): Promise<number> {
  const db = await database(env);
  const rows = (await db
    .prepare("SELECT id, item_id, plugin, on_trigger, team, approved_at FROM item_approvals WHERE state = 'active' AND purpose = 'internal' AND team IS NOT NULL AND json_extract(on_trigger, '$.event') = ?")
    .bind(ev.event.type)
    .all<Row>()).results;
  if (rows.length === 0) return 0;
  const payload = ev.event.payload.value as Record<string, unknown>;
  const installed = await installedPlugins(env);
  let sent = 0;
  for (const r of rows) {
    try {
      const trigger = JSON.parse(r.on_trigger) as FrozenTrigger;
      if (ev.event.occurredAt < r.approved_at) continue;
      if (!(await itemMayFire(env, r.plugin, ev, installed))) continue;
      const contactId = await triggerContact(env, trigger, payload, ev.causedBy);
      if (!contactId) continue;
      sent += await tellTeam(env, r, trigger, ev, payload, contactId);
    } catch (err) {
      console.error(`could not tell the team under approval ${r.id}: ${errorMessage(err)}`);
      await log(env, r.plugin, "internal.failed", "An email to your team could not be sent for an event. The error is in the details.", { item: r.item_id, approvalId: r.id, eventId: ev.event.eventId, error: errorMessage(err).slice(0, 500) });
    }
  }
  return sent;
}

async function tellTeam(env: KernelEnv, r: Row, trigger: FrozenTrigger, ev: StoredEvent, payload: Record<string, unknown>, contactId: string): Promise<number> {
  const holds = await approvalHolds(env, r.id);
  if ("stop" in holds) {
    await logOnce(env, r.plugin, "internal.skipped", `An email to your team was not sent: ${holds.stop}`, { item: r.item_id, approvalId: r.id, eventId: ev.event.eventId });
    return 0;
  }
  const frozen = JSON.parse(r.team) as FrozenInternal;
  const { to, leftOut } = await teamNow(env, frozen);
  if (to.length === 0) {
    await logOnce(env, r.plugin, "internal.skipped", "An email to your team was not sent: no one holds the roles it names now, and it names no fixed address.", { item: r.item_id, approvalId: r.id, eventId: ev.event.eventId });
    return 0;
  }
  // Claim every recipient in one statement, only while the item has told
  // the team about fewer than INTERNAL_PER_ITEM_DAILY other events today
  // (UTC) and these emails keep it within INTERNAL_EMAILS_PER_ITEM_DAILY.
  // A repeat of this event claims nothing new.
  const db = await database(env);
  const now = Date.now();
  const at = new Date(now).toISOString();
  const day = new Date(utcDay(now)).toISOString();
  const claims = to.map((x) => [crypto.randomUUID(), x.address, x.userId]);
  const claimed = (await db
    .prepare(
      `INSERT OR IGNORE INTO team_sends (id, approval_id, item_id, plugin, event_id, address, user_id, status, created_at)
       SELECT json_extract(value, '$[0]'), ?, ?, ?, ?, json_extract(value, '$[1]'), json_extract(value, '$[2]'), 'sending', ? FROM json_each(?)
       WHERE (SELECT COUNT(DISTINCT event_id) FROM team_sends WHERE item_id = ? AND created_at >= ? AND event_id <> ?) < ?
         AND (SELECT COUNT(*) FROM team_sends WHERE item_id = ? AND created_at >= ?) + ? <= ?
       RETURNING id, address`,
    )
    .bind(r.id, r.item_id, r.plugin, ev.event.eventId, at, JSON.stringify(claims), r.item_id, day, ev.event.eventId, INTERNAL_PER_ITEM_DAILY, r.item_id, day, claims.length, INTERNAL_EMAILS_PER_ITEM_DAILY)
    .all<{ id: string; address: string }>()).results;
  if (claimed.length === 0) {
    const seen = await db.prepare("SELECT 1 AS x FROM team_sends WHERE approval_id = ? AND event_id = ? LIMIT 1").bind(r.id, ev.event.eventId).first();
    if (!seen) {
      await logOnce(env, r.plugin, "internal.limit", `Emails to your team about ${triggerText(trigger)} were not sent for the rest of the day (UTC): this item already told the team about ${INTERNAL_PER_ITEM_DAILY} events or sent ${INTERNAL_EMAILS_PER_ITEM_DAILY} emails today, the most one item may.`, { item: r.item_id, approvalId: r.id, day });
    }
    return 0;
  }
  const settle = (id: string, status: string, reason: string | null, ref: string | null = null) =>
    db.prepare("UPDATE team_sends SET status = ?, reason = ?, provider_ref = ?, at = ? WHERE id = ? AND status = 'sending'").bind(status, reason, ref, new Date().toISOString(), id).run();
  let sent = 0;
  try {
    sent = await sendClaimed(env, r, ev, payload, contactId, frozen, holds.sender, claimed, settle);
  } finally {
    // Whatever broke off, no claim stays "sending": it ends as unknown, and
    // is never sent again.
    await db
      .prepare("UPDATE team_sends SET status = 'unknown', reason = ?, at = ? WHERE id IN (SELECT value FROM json_each(?)) AND status = 'sending'")
      .bind("Something broke off before the kernel knew how this email ended, so it may not have been sent. It is not sent again.", new Date().toISOString(), JSON.stringify(claimed.map((c) => c.id)))
      .run()
      .catch((err) => console.error(`could not settle the team sends of event ${ev.event.eventId}: ${errorMessage(err)}`));
  }
  await log(env, r.plugin, "internal.sent", `Told your team (${sent} of ${claimed.length} email${claimed.length === 1 ? "" : "s"} sent) because ${triggerText(trigger)}.${leftOut ? ` ${leftOut} more people were left out: one notice goes to at most ${TEAM_RECIPIENTS_MAX}.` : ""}`, { item: r.item_id, approvalId: r.id, eventId: ev.event.eventId, sent, claimed: claimed.length, leftOut });
  return sent;
}

async function sendClaimed(
  env: KernelEnv,
  r: Row,
  ev: StoredEvent,
  payload: Record<string, unknown>,
  contactId: string,
  frozen: FrozenInternal,
  sender: { address: string; name: string | null; replyTo: string | null } | null,
  claimed: { id: string; address: string }[],
  settle: (id: string, status: string, reason: string | null, ref?: string | null) => Promise<unknown>,
): Promise<number> {
  const contact = await crm.getContact(env, contactId);
  const visitor = usesEventFields(frozen.template) && eventMayCarryVisitorText(ev.event.type);
  const email = renderInternal(frozen.template, payload, contact ? { name: contact.name?.text ?? null, email: contact.email, phone: contact.phone } : null, visitor);
  const ch = await resolveChannel(env);
  let sent = 0;
  for (const c of claimed) {
    if (!ch.ok) {
      await settle(c.id, "skipped", ch.reason);
      continue;
    }
    let slot;
    try {
      slot = await takeSendSlot(env, ch.channel);
    } catch (err) {
      if (!(err instanceof SendDeferred)) throw err;
      await settle(c.id, "skipped", `The daily sending limit of ${err.limit} messages is reached, so this email to your team was not sent.`);
      continue;
    }
    let res;
    try {
      res = await ch.channel.send(c.address, { contactId: "", subject: email.subject, body: email.text }, { approvalId: r.id, plugin: r.plugin, purpose: "internal", ...(sender ? { sender: { address: sender.address, name: sender.name, replyTo: sender.replyTo } } : {}) });
    } catch (err) {
      console.error(`team send ${c.id}: the channel threw: ${errorMessage(err)}`);
      await settle(c.id, "unknown", "The send broke off before the kernel knew how it ended, so it may have been sent. It is not sent again.");
      continue;
    }
    if (!res.ok) {
      await slot.release();
      await settle(c.id, res.suppressed ? "skipped" : "failed", res.reason ?? "The channel did not send it.");
      continue;
    }
    await settle(c.id, "sent", null, res.providerRef);
    sent++;
  }
  return sent;
}
