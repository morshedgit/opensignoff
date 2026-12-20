// Merging two contacts (issue #297, docs/kernel.md section 29): a core
// operation. A plugin's contact editor only asks for it; the app shows its
// own dialog with both contacts as the kernel has them, and the person
// confirms. Then POST /api/contacts/:id/merge (an Owner or a Marketer).
//
// The contact `keep` stays; `other` goes, and what it held moves to `keep`:
// - its timeline and its sends (as history). Its places in frozen
//   audiences do not move, and its queued emails are cancelled: each was
//   approved for its address and its consent, not for `keep`'s (PR #305
//   review);
// - its tags (added) and its plugins' contact field values (where `keep`
//   has none);
// - its name, email, phone and notes, only where `keep` has none. A
//   different email or phone of `other` is not kept on `keep` (each is
//   unique to one contact); the timeline entry records it;
// - a stop (a withdrawal of consent) moves, so the merge never makes
//   marketing to anyone possible that was stopped; the records keep their
//   dates. When `keep` had no email and takes `other`'s, and `other` stood
//   withdrawn, `keep` also gets a withdrawal dated at the merge: an
//   agreement `keep` gave without that address never opens it. An
//   agreement `keep` gave for its own address stays as it is. An agreement
//   never moves: a merge never creates consent. Form consent records of
//   `other` go with it.
// One D1 batch, so it happens whole or not at all, and only while both
// contacts are as they were read (issue #427). Then one timeline entry
// on `keep`, crm.contact.updated for it, and its contact events (issue
// #308): the tags and the fields it gained. No event is raised for the
// other contact.
import { CORE_REQUESTER } from "./approvals.ts";
import { standingStop } from "./consent.ts";
import type { Contact } from "../../contract/v0/types.ts";
import * as crm from "./crm.ts";
import type { KernelEnv } from "./env.ts";
import { database } from "./schema.ts";

export class MergeInputError extends Error {
  readonly status: 400 | 404;
  constructor(message: string, status: 400 | 404 = 400) {
    super(message);
    this.status = status;
  }
}

type Row = { id: string; name: string | null; email: string | null; phone: string | null; notes: string | null; tags: string };
export type MergeBy = { userId: string; plugin?: string; experience?: string };
export type MergeResult = { contact: Contact; merged: { id: string; name: string | null; email: string | null; phone: string | null }; moved: { timeline: number; stops: number } };

export async function mergeContacts(env: KernelEnv, keepId: string, otherId: unknown, by: MergeBy): Promise<MergeResult> {
  if (typeof otherId !== "string" || otherId === "") throw new MergeInputError("other must be the id of the contact to merge into this one.");
  if (otherId === keepId) throw new MergeInputError("A contact cannot be merged with itself.");
  // Issue #427: either contact changed by another writer between the reads
  // and the batch: the batch writes nothing and the merge runs again.
  return crm.onceMore(() => mergeOnce(env, keepId, otherId, by));
}

async function mergeOnce(env: KernelEnv, keepId: string, otherId: string, by: MergeBy): Promise<MergeResult> {
  const db = await database(env);
  const keep = await db.prepare("SELECT id, name, email, phone, notes, tags FROM contacts WHERE id = ?").bind(keepId).first<Row>();
  const other = await db.prepare("SELECT id, name, email, phone, notes, tags FROM contacts WHERE id = ?").bind(otherId).first<Row>();
  if (!keep || !other) throw new MergeInputError("No such contact.", 404);
  const tags = [...new Set([...(JSON.parse(keep.tags) as string[]), ...(JSON.parse(other.tags) as string[])])].slice(0, 40);
  const next = { name: keep.name ?? other.name, email: keep.email ?? other.email, phone: keep.phone ?? other.phone, notes: keep.notes ?? other.notes };
  const now = new Date().toISOString();
  const timeline = (await db.prepare("SELECT COUNT(*) AS n FROM timeline WHERE contact_id = ?").bind(other.id).first<{ n: number }>())!.n;
  const stops = (await db.prepare("SELECT COUNT(*) AS n FROM contact_consents WHERE contact_id = ? AND basis = 'withdrawn'").bind(other.id).first<{ n: number }>())!.n;
  // The kept contact takes the other's address only when it has none.
  const takesStoppedAddress = !keep.email && !!other.email && (await standingStop(env, other.id, "email")) !== null;
  // Issue #308: what `keep` gains, for its contact events: the other's
  // plugin field values where it has none.
  const valueKeys = (await db.prepare("SELECT contact_id, plugin, field FROM contact_field_values WHERE contact_id IN (?, ?)").bind(keep.id, other.id).all<{ contact_id: string; plugin: string; field: string }>()).results;
  const keptKeys = new Set(valueKeys.filter((v) => v.contact_id === keep.id).map((v) => `${v.plugin}.${v.field}`));
  const gainedFields = [
    ...(["name", "email", "phone", "notes"] as const).filter((f) => next[f] !== keep[f]),
    ...valueKeys.filter((v) => v.contact_id === other.id && !keptKeys.has(`${v.plugin}.${v.field}`)).map((v) => `${v.plugin}.${v.field}`),
  ];
  const keepTags = JSON.parse(keep.tags) as string[];
  const MERGED = "The contact was merged into another after this was approved, so its email was not sent.";
  const r = await db.batch([
    crm.unchanged(db, keep),
    crm.unchanged(db, other),
    db.prepare("UPDATE timeline SET contact_id = ? WHERE contact_id = ?").bind(keep.id, other.id),
    db.prepare("UPDATE contact_consents SET contact_id = ? WHERE contact_id = ? AND basis = 'withdrawn'").bind(keep.id, other.id),
    ...(takesStoppedAddress
      ? [
          db
            .prepare("INSERT INTO contact_consents (id, contact_id, purpose, channel, basis, reason, source, recorded_by, given_at, created_at, address) VALUES (?, ?, 'marketing', 'email', 'withdrawn', ?, 'core', ?, ?, ?, ?)")
            .bind(crypto.randomUUID(), keep.id, "carried over: a contact merged into this one had withdrawn consent", by.userId, now, now, other.email),
        ]
      : []),
    db.prepare("DELETE FROM contact_consents WHERE contact_id = ?").bind(other.id),
    db.prepare("DELETE FROM consents WHERE contact_id = ?").bind(other.id),
    db.prepare("UPDATE OR IGNORE contact_field_values SET contact_id = ? WHERE contact_id = ?").bind(keep.id, other.id),
    db.prepare("DELETE FROM contact_field_values WHERE contact_id = ?").bind(other.id),
    db.prepare("DELETE FROM contact_tags WHERE contact_id = ?").bind(other.id),
    ...tags.map((t) => db.prepare("INSERT OR IGNORE INTO contact_tags (contact_id, tag) VALUES (?, ?)").bind(keep.id, t)),
    db.prepare("DELETE FROM item_audience WHERE contact_id = ?").bind(other.id),
    db.prepare("UPDATE sends SET status = 'cancelled', reason = ?, html = '', text = '', at = ? WHERE contact_id = ? AND status = 'queued'").bind(MERGED, now, other.id),
    db.prepare("UPDATE sends SET contact_id = ? WHERE contact_id = ?").bind(keep.id, other.id),
    // What happened to the other contact counts for the kept one; its
    // flows end at their next step, as the contact is gone (issue #307).
    db.prepare("UPDATE contact_events SET contact_id = ? WHERE contact_id = ?").bind(keep.id, other.id),
    // Email and phone are unique: the other's are cleared before the kept
    // contact may take them.
    db.prepare("UPDATE contacts SET email = NULL, phone = NULL WHERE id = ?").bind(other.id),
    db.prepare("UPDATE contacts SET name = ?, email = ?, phone = ?, notes = ?, tags = ?, updated_at = ? WHERE id = ?").bind(next.name, next.email, next.phone, next.notes, JSON.stringify(tags), now, keep.id),
    db.prepare("DELETE FROM contacts WHERE id = ?").bind(other.id),
  ]);
  if ((r[r.length - 1].meta.changes ?? 0) === 0) throw new MergeInputError("No such contact.", 404);
  const merged = { id: other.id, name: other.name, email: other.email, phone: other.phone };
  await crm.appendHistory(env, CORE_REQUESTER, keep.id, {
    kind: "contact.merged",
    summary: `A workspace user merged another contact into this one${by.plugin ? `, asked for by the editor of plugin ${by.plugin}` : ""}`,
    data: { by: by.userId, ...(by.plugin ? { plugin: by.plugin, experience: by.experience ?? null } : {}), merged, timelineEntries: timeline, stops },
  });
  await crm.contactEvents(env, { type: "crm.contact.updated", payload: { contactId: keep.id, by: CORE_REQUESTER } }, keep.id, CORE_REQUESTER, { tagsAdded: tags.filter((t) => !keepTags.includes(t)), fields: gainedFields }, CORE_REQUESTER, null);
  return { contact: (await crm.getContact(env, keep.id))!, merged, moved: { timeline, stops } };
}
