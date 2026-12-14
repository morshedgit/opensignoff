// The per-contact event record (issue #307, docs/kernel.md section 30): what
// happened to one contact, one row per thing, in `contact_events`. A flow's
// conditions and exits read it ("event E happened for this person since step
// S"); nothing else does, and nothing in it is shown as text.
//
// Writing: any part of the kernel that learns something about a contact
// calls recordContactEvent with the event type (the same dotted name as the
// event in the trigger catalogue: "form.sent", "email.sent",
// "email.clicked", "crm.contact.tagged", ...), the contact, and optionally the
// approvable item and the flow step it is about and the stored event's id.
// Writers so far: form posts (form.sent), delivered emails (email.sent),
// contact writes, and email engagement (engagement.ts: email.clicked,
// email.delivered, email.opened, email.bounced).
// A failure to record never fails the write that caused it.
//
// Rows go with the contact: deleted with it on request (deletion.ts), moved
// to the kept contact on a merge (contact-merge.ts).
import { errorMessage, type KernelEnv } from "./env.ts";
import { database } from "./schema.ts";

export type ContactEventRecord = {
  contactId: string;
  // A dotted event name, 3 to 100 characters.
  type: string;
  // The approvable item the event is about (an email sent under it, a link
  // in it clicked), else null.
  itemId?: string | null;
  // The flow step the email was sent at, with its pass ("again#2"), else null.
  step?: string | null;
  // The stored event (events.id), when one was emitted.
  eventId?: string | null;
  // When it happened; now by default.
  at?: string;
};

export const CONTACT_EVENT_TYPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export async function recordContactEvent(env: KernelEnv, r: ContactEventRecord): Promise<void> {
  try {
    if (!CONTACT_EVENT_TYPE.test(r.type) || r.type.length > 100) throw new Error(`not an event type: ${r.type.slice(0, 100)}`);
    const db = await database(env);
    await db
      .prepare("INSERT INTO contact_events (id, contact_id, type, item_id, step, event_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), r.contactId, r.type, r.itemId ?? null, r.step ?? null, r.eventId ?? null, r.at ?? new Date().toISOString())
      .run();
  } catch (err) {
    console.error(`could not record ${r.type} for a contact: ${errorMessage(err)}`);
  }
}

// Whether an event of `type` was recorded for the contact after `since` (an
// ISO time), optionally only one about `itemId`.
export async function contactEventSince(env: KernelEnv, contactId: string, type: string, since: string, itemId?: string): Promise<boolean> {
  const db = await database(env);
  const row = itemId === undefined
    ? await db.prepare("SELECT 1 FROM contact_events WHERE contact_id = ? AND type = ? AND at >= ? LIMIT 1").bind(contactId, type, since).first()
    : await db.prepare("SELECT 1 FROM contact_events WHERE contact_id = ? AND type = ? AND at >= ? AND item_id = ? LIMIT 1").bind(contactId, type, since, itemId).first();
  return !!row;
}
