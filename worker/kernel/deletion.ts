// Contact deletion on request (issue #163, contract 0.3; owner 2026-12-11,
// design review Q10). docs/kernel.md section 20.
//
// An Owner deletes a contact when the person asks. The kernel:
// 1. lists a one-way fingerprint of the contact's email and phone on the
//    do-not-contact list (do-not-contact.ts), so the address cannot be made
//    marketable again by an import, a plugin or a form;
// 2. in one D1 batch (one transaction) deletes the contact, its timeline, its
//    consent records, its deals, its contact field values and tag rows
//    (issue #168), and replaces its id, email and phone in
//    every other kernel table that can hold them (other contacts' timeline
//    entries, events, the plugin log, notifications, workflow outcomes) with
//    a neutral marker; an event whose payload names the contact gets a
//    payload of only the marker;
// 3. in the approval queue, withdraws every pending ticket that holds the
//    contact's data and removes that data from every ticket, decided or not;
// 4. records the deletion with no personal detail (who, when, counts) and,
//    per plugin that could hold the contact's data, whether it confirmed;
// 5. emits the core event crm.contact.deleted ({ contactId, deletionId,
//    dealIds }). A plugin confirms by handling it without an error; one that
//    does not subscribe, or whose handler fails, is listed as not confirmed
//    and gets an attention line in its log.
// Companies are not touched: they hold no data about the person.
import { effectiveScopes } from "../../contract/v0/validate.ts";
import { approvalQueue, DEFERRED_CONTACT_DELETED_REASON, deferredFailure, signalTicket } from "./approvals.ts";
import { listStatements } from "./do-not-contact.ts";
import { defaultCountryCode, phoneForms } from "./phone.ts";
import { errorMessage, type KernelEnv } from "./env.ts";
import { emitEvent, pluginLog, subscribersOf } from "./events.ts";
import { installedPlugins, keptPluginData } from "./registry.ts";
import { database } from "./schema.ts";

export const CONTACT_DELETED_EVENT = "crm.contact.deleted";
// What replaces the contact's id, email and phone wherever they stay
// mentioned. No quote or backslash, so it is safe inside stored JSON.
export const DELETED_MARKER = "[deleted contact]";

// A plugin holding any of these could keep data about a contact, so it is
// expected to confirm a deletion: every CRM scope, a contact message, and
// events (another plugin's event can carry contact data).
const CONTACT_SCOPES = ["crm.contacts.read", "crm.contacts.write", "crm.timeline.read", "crm.timeline.write", "crm.consent.write", "crm.fields.write", "crm.deals.read", "crm.deals.write", "notify.contact", "events.subscribe"];

export type DeletionPluginStatus = "waiting" | "confirmed" | "failed" | "not_subscribed" | "kept_data";
export type DeletionCounts = { timelineEntries: number; deals: number; consentRecords: number; approvalsWithdrawn: number; sendsEnded: number; approvalsCleaned: number };
export type ContactDeletion = {
  id: string;
  deletedBy: string;
  deletedAt: string;
  eventId: string | null;
  counts: DeletionCounts;
  plugins: { plugin: string; status: DeletionPluginStatus; updatedAt: string }[];
  // Only in the answer to the deletion itself, never stored.
  warning?: string;
};

export class DeletionError extends Error {}

type ContactRow = { id: string; email: string | null; phone: string | null };

// Owner only (api.ts). Returns the deletion record; the plugins' answers
// arrive later through the event (recordConfirmations).
export async function deleteContact(env: KernelEnv, contactId: unknown, by: { userId: string }): Promise<ContactDeletion | null> {
  if (typeof contactId !== "string" || contactId === "") throw new DeletionError("contactId must be a string");
  const db = await database(env);
  const contact = await db.prepare("SELECT id, email, phone FROM contacts WHERE id = ?").bind(contactId).first<ContactRow>();
  if (!contact) return null;
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  // Fingerprints first: without VAULT_KEY this throws and nothing is deleted.
  const listing = await listStatements(db, env, [{ channel: "email", value: contact.email }, { channel: "sms", value: contact.phone }], now);

  // Who is expected to confirm, decided now.
  const subscribers = new Set(await subscribersOf(env, CONTACT_DELETED_EVENT));
  const expected = (await installedPlugins(env))
    .filter((p) => subscribers.has(p.name) || effectiveScopes(p.manifest.scopes).some((s) => CONTACT_SCOPES.includes(s)))
    .map((p) => ({ plugin: p.name, status: (subscribers.has(p.name) ? "waiting" : "not_subscribed") as DeletionPluginStatus }));
  // Uninstalled plugins whose database is kept (issue #166) run no code, so
  // they cannot be told; a reinstall that restores the data lists what they
  // missed (missedDeletions).
  for (const k of await keptPluginData(env)) {
    if (!expected.some((e) => e.plugin === k.name)) expected.push({ plugin: k.name, status: "kept_data" });
  }

  const counts = async (table: string) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE contact_id = ?`).bind(contact.id).first<{ n: number }>())!.n;
  const dealIds = (await db.prepare("SELECT id FROM deals WHERE contact_id = ?").bind(contact.id).all<{ id: string }>()).results.map((r) => r.id);
  const timelineEntries = await counts("timeline");
  const consentRecords = await counts("contact_consents");

  // The text the contact can still be found by elsewhere. The name is not
  // swept: a short name would match unrelated text (docs/kernel.md section 20).
  // The phone in every form it may have been written in (issue #183).
  const phoneNeedles = contact.phone === null ? [] : [contact.phone, ...phoneForms(contact.phone, await defaultCountryCode(env))];
  // Longest first: the short form of a number is inside its long forms.
  const needles = [...new Set([contact.id, contact.email, ...phoneNeedles].filter((n): n is string => n !== null && n !== ""))].sort((a, b) => b.length - a.length);
  const sweep = (table: string, cols: string[]) =>
    needles.map((n) =>
      db
        .prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = CASE WHEN ${c} IS NULL THEN NULL ELSE replace(${c}, ?1, ?2) END`).join(", ")} WHERE ${cols.map((c) => `instr(COALESCE(${c}, ''), ?1) > 0`).join(" OR ")}`)
        .bind(n, DELETED_MARKER),
    );
  await db.batch([
    ...listing,
    db.prepare("DELETE FROM timeline WHERE contact_id = ?").bind(contact.id),
    db.prepare("DELETE FROM consents WHERE contact_id = ?").bind(contact.id),
    db.prepare("DELETE FROM contact_consents WHERE contact_id = ?").bind(contact.id),
    db.prepare("DELETE FROM deals WHERE contact_id = ?").bind(contact.id),
    // Plugin-declared field values and the tag index (issue #168).
    db.prepare("DELETE FROM contact_field_values WHERE contact_id = ?").bind(contact.id),
    db.prepare("DELETE FROM contact_tags WHERE contact_id = ?").bind(contact.id),
    db.prepare("DELETE FROM contacts WHERE id = ?").bind(contact.id),
    // An event about the contact keeps only the marker.
    db.prepare("UPDATE events SET payload = ? WHERE instr(payload, ?) > 0").bind(JSON.stringify({ deletedContact: DELETED_MARKER }), contact.id),
    ...sweep("timeline", ["summary", "data"]),
    ...sweep("contact_field_values", ["text_value"]),
    ...sweep("events", ["payload"]),
    ...sweep("plugin_log", ["message", "data"]),
    ...sweep("notifications", ["title", "body"]),
    ...sweep("workflow_runs", ["outcome"]),
    // Issue #167: the automation send record keeps its place in the daily
    // cap, but no longer names the contact (the row id keeps it unique).
    db.prepare("UPDATE automation_sends SET contact_id = ? || ' ' || id WHERE contact_id = ?").bind(DELETED_MARKER, contact.id),
    // Issue #160: the contact leaves every campaign's frozen list (its
    // address and name with it), whatever the campaign's state, so a
    // campaign waiting for sign-off or still sending never reaches it.
    db.prepare("DELETE FROM campaign_recipients WHERE contact_id = ?").bind(contact.id),
    db.prepare("INSERT INTO contact_deletions (id, deleted_by, deleted_at, event_id, counts) VALUES (?, ?, ?, NULL, ?)").bind(id, by.userId, now, JSON.stringify({ timelineEntries, deals: dealIds.length, consentRecords, approvalsWithdrawn: 0, sendsEnded: 0, approvalsCleaned: 0 })),
    ...expected.map((e) => db.prepare("INSERT INTO contact_deletion_plugins (deletion_id, plugin, status, updated_at) VALUES (?, ?, ?, ?)").bind(id, e.plugin, e.status, now)),
  ]);

  // The approval queue. The contact is gone from D1, so no new ticket can
  // name it (prepareContactMessage refuses an unknown contact).
  let approvalsWithdrawn = 0;
  let approvalsCleaned = 0;
  let sendsEnded = 0;
  let warning: string | undefined;
  try {
    const reason = `The contact this request was about was deleted on request (deletion ${id}), so it was withdrawn and nothing was performed.`;
    // An approved message still waiting for the daily limit ends with kernel
    // text and is never sent. Ended here, not by the performer, so no
    // approval.failed notice reaches the approver.
    const r = await approvalQueue(env).forgetContact(contact.id, needles, DELETED_MARKER, reason, deferredFailure(DEFERRED_CONTACT_DELETED_REASON));
    approvalsWithdrawn = r.withdrawn.length;
    approvalsCleaned = r.scrubbed;
    sendsEnded = r.ended.length;
    for (const t of [...r.withdrawn, ...r.ended]) await signalTicket(env, t);
  } catch (err) {
    // The contact is already gone, so a waiting message to it can no longer
    // be sent (the performer finds no contact); only the stored text stays.
    console.error(`contact deletion ${id}: the approval queue could not be cleaned: ${errorMessage(err)}`);
    warning = "The contact was deleted, but its details could not be removed from the approval inbox. A waiting message to it can no longer be sent.";
  } finally {
    await db
      .prepare("UPDATE contact_deletions SET counts = ? WHERE id = ?")
      .bind(JSON.stringify({ timelineEntries, deals: dealIds.length, consentRecords, approvalsWithdrawn, sendsEnded, approvalsCleaned }), id)
      .run();
  }

  for (const e of expected) {
    if (e.status === "not_subscribed") {
      await logSafe(env, e.plugin, "contact.deletion.unconfirmed", `A contact was deleted on request (deletion ${id}), and plugin ${e.plugin} was not told, because it does not handle the ${CONTACT_DELETED_EVENT} event. Data it keeps about that contact may remain.`, { deletionId: id, reason: "not subscribed" });
    } else if (e.status === "kept_data") {
      await logSafe(env, e.plugin, "contact.deletion.unconfirmed", `A contact was deleted on request (deletion ${id}), and plugin ${e.plugin} was not told, because it is uninstalled and its database is kept. Data it keeps about that contact may remain; a reinstall that restores the data lists this deletion.`, { deletionId: id, reason: "uninstalled, data kept" });
    }
  }

  // Told last, with no cause and no plugin to charge, so the event is never
  // cut by a rate limit or a hop limit.
  try {
    const ev = await emitEvent(env, "core", CONTACT_DELETED_EVENT, { contactId: contact.id, deletionId: id, dealIds }, null, null);
    await db.prepare("UPDATE contact_deletions SET event_id = ? WHERE id = ?").bind(ev.eventId, id).run();
  } catch (err) {
    // The waiting plugins stay "waiting", which reads as not confirmed.
    console.error(`contact deletion ${id}: the ${CONTACT_DELETED_EVENT} event was not emitted: ${errorMessage(err)}`);
  }
  const done = (await getDeletion(env, id))!;
  return warning ? { ...done, warning } : done;
}

async function logSafe(env: KernelEnv, plugin: string, kind: string, message: string, data: unknown): Promise<void> {
  try {
    await pluginLog(env, plugin, kind, message, data);
  } catch (err) {
    console.error(`could not log a contact deletion for ${plugin}: ${errorMessage(err)}`);
  }
}

// Called by EventWorkflow once the crm.contact.deleted event was delivered:
// `confirmed` handled it without an error, `failed` did not, and
// `notDelivered` were not given it (no longer subscribed, or refused by the
// scope check at delivery).
export async function recordConfirmations(env: KernelEnv, deletionId: unknown, confirmed: readonly string[], failed: readonly string[], notDelivered: readonly string[] = []): Promise<void> {
  if (typeof deletionId !== "string") return;
  const db = await database(env);
  if (!(await db.prepare("SELECT 1 FROM contact_deletions WHERE id = ?").bind(deletionId).first())) return;
  const now = new Date().toISOString();
  const set = (plugin: string, status: DeletionPluginStatus) =>
    db
      .prepare("INSERT INTO contact_deletion_plugins (deletion_id, plugin, status, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (deletion_id, plugin) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at")
      .bind(deletionId, plugin, status, now);
  if (confirmed.length + failed.length + notDelivered.length > 0) await db.batch([...confirmed.map((p) => set(p, "confirmed")), ...failed.map((p) => set(p, "failed")), ...notDelivered.map((p) => set(p, "not_subscribed"))]);
  for (const p of notDelivered) {
    await logSafe(env, p, "contact.deletion.unconfirmed", `A contact was deleted on request (deletion ${deletionId}), and plugin ${p} was not told: the ${CONTACT_DELETED_EVENT} event was not delivered to it (it no longer subscribes, or it lacks the read scope). Data it keeps about that contact may remain.`, { deletionId, reason: "not delivered" });
  }
  for (const p of confirmed) await logSafe(env, p, "contact.deletion.confirmed", `Plugin ${p} confirmed that it handled the deletion of a contact (deletion ${deletionId}).`, { deletionId });
  for (const p of failed) {
    await logSafe(env, p, "contact.deletion.unconfirmed", `A contact was deleted on request (deletion ${deletionId}), and plugin ${p} did not confirm it: its ${CONTACT_DELETED_EVENT} handler failed. Data it keeps about that contact may remain.`, { deletionId, reason: "handler failed" });
  }
}

// Issue #163 with #166: the contact deletions an uninstalled plugin with
// kept data missed since `since` (its uninstall), for the reinstall card.
// Dates only, no personal detail. Newest first, at most 50 dates.
export async function missedDeletions(env: KernelEnv, plugin: string, since: string): Promise<{ count: number; dates: string[] }> {
  const db = await database(env);
  const rows = (
    await db
      .prepare("SELECT d.deleted_at AS at FROM contact_deletion_plugins p JOIN contact_deletions d ON d.id = p.deletion_id WHERE p.plugin = ? AND p.status = 'kept_data' AND d.deleted_at >= ? ORDER BY d.deleted_at DESC")
      .bind(plugin, since)
      .all<{ at: string }>()
  ).results;
  return { count: rows.length, dates: rows.slice(0, 50).map((r) => r.at) };
}

type DeletionRow = { id: string; deleted_by: string; deleted_at: string; event_id: string | null; counts: string };

async function withPlugins(env: KernelEnv, rows: DeletionRow[]): Promise<ContactDeletion[]> {
  if (rows.length === 0) return [];
  const db = await database(env);
  const out: ContactDeletion[] = [];
  for (const r of rows) {
    const plugins = (
      await db.prepare("SELECT plugin, status, updated_at FROM contact_deletion_plugins WHERE deletion_id = ? ORDER BY plugin").bind(r.id).all<{ plugin: string; status: DeletionPluginStatus; updated_at: string }>()
    ).results.map((p) => ({ plugin: p.plugin, status: p.status, updatedAt: p.updated_at }));
    out.push({ id: r.id, deletedBy: r.deleted_by, deletedAt: r.deleted_at, eventId: r.event_id, counts: JSON.parse(r.counts) as DeletionCounts, plugins });
  }
  return out;
}

export async function getDeletion(env: KernelEnv, id: string): Promise<ContactDeletion | null> {
  const db = await database(env);
  const r = await db.prepare("SELECT * FROM contact_deletions WHERE id = ?").bind(id).first<DeletionRow>();
  return r ? (await withPlugins(env, [r]))[0] : null;
}

// Newest first, at most 50.
export async function listDeletions(env: KernelEnv): Promise<ContactDeletion[]> {
  const db = await database(env);
  return withPlugins(env, (await db.prepare("SELECT * FROM contact_deletions ORDER BY deleted_at DESC, id DESC LIMIT 50").all<DeletionRow>()).results);
}
