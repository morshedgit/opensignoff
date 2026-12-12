// A workspace user saves a contact. The MCP save_contact tool (issue #214)
// and the app's contact routes (issue #218) both write through this file, so
// the rules are the same wherever the person works:
//
// - the kernel's own contact write (crm.ts), under "core" like every other
//   record the kernel makes for a workspace user: the same checks, and the
//   phone kept in full international form;
// - a contact's "stop" is kept with the contact, not with the address. So
//   the email or phone of a contact who asked to stop marketing on that
//   channel is not replaced by another one: the stop would be left behind,
//   and "agreed" could then be recorded for the old address on a new
//   contact. The whole save is refused (StopKept) and nothing is written;
// - a save that changed something is noted on the contact's timeline with
//   who did it, how it reached the kernel ("app" or "mcp") and what it
//   changed: the fields whose stored value is different afterwards, and for
//   an email or a phone the value before and after. Consent and a stop stay
//   with the contact when its address changes, so this entry is the record
//   of which address they were said for.
//
// Three ways in:
// - saveContactByUser without `id` (the MCP tool): the contact is matched by
//   email, then by phone, and changed, or created when there is none;
// - saveContactByUser with `id` (a contact's page in the app): that one
//   contact is changed (crm.ts updateContact);
// - addContactByUser ("Add a contact" in the app): a contact is added, and
//   one that is already there is never changed (crm.ts addContact).
import type { ContactInput } from "../../contract/v0/types.ts";
import { CORE_REQUESTER } from "./approvals.ts";
import { stoppedOn, type Channel } from "./consent.ts";
import * as crm from "./crm.ts";
import type { KernelEnv } from "./env.ts";

// The save would have moved a stopped contact's address. Each caller words
// the refusal for its own reader.
export class StopKept extends Error {
  readonly channel: Channel;
  constructor(channel: Channel) {
    super(`the contact asked to stop marketing on ${channel}, so the address there is kept`);
    this.channel = channel;
  }
}

export type SavedBy = { userId: string; via: "app" | "mcp" };
// What the save did (crm.ts ContactWrite): the contact as it is now, whether
// it was made or changed, the fields that changed, and the contact as it was.
export type SavedContact = crm.ContactWrite;

// The timeline entry's sentence names the fields that changed, never a value.
const FIELD_WORDS: Record<crm.ContactField, string> = { email: "email address", name: "name", notes: "notes", phone: "phone number", tags: "tags" };
const listed = (words: string[]) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`);
function summary(saved: SavedContact, by: SavedBy): string {
  const what = saved.created ? "added this contact" : `changed this contact's ${listed(saved.fields.map((f) => FIELD_WORDS[f]))}`;
  return `A workspace user ${what}${by.via === "mcp" ? " through an MCP client" : ""}`;
}

// For an email or a phone that changed on a contact that was already there:
// the stored value before and after (null where there was none).
type AddressChanges = Partial<Record<"email" | "phone", { from: string | null; to: string | null }>>;
function addressChanges(saved: SavedContact): AddressChanges | null {
  const before = saved.before;
  if (before === null) return null;
  const changes: AddressChanges = {};
  for (const k of ["email", "phone"] as const) if (saved.fields.includes(k)) changes[k] = { from: before[k], to: saved.contact[k] };
  return Object.keys(changes).length > 0 ? changes : null;
}

export async function saveContactByUser(env: KernelEnv, input: ContactInput, by: SavedBy, id?: string): Promise<SavedContact> {
  const keepStoppedAddress: crm.AddressGuard = async (change) => {
    if (await stoppedOn(env, change.contactId, change.channel)) throw new StopKept(change.channel);
  };
  const saved = id === undefined ? await crm.saveContact(env, CORE_REQUESTER, input, null, keepStoppedAddress) : await crm.updateContact(env, CORE_REQUESTER, id, input, null, keepStoppedAddress);
  await noteOnTimeline(env, saved, by);
  return saved;
}

// "Add a contact" in the app (issue #218). Adding never changes a contact
// that is already there: when the typed email or phone finds one, nothing
// is written, and the answer is that contact with `created` false and
// `matched` saying what found it. A contact is changed on its own page
// (saveContactByUser with its id), where the person sees whom they change.
export async function addContactByUser(env: KernelEnv, input: ContactInput, by: SavedBy): Promise<SavedContact> {
  const added = await crm.addContact(env, CORE_REQUESTER, input);
  await noteOnTimeline(env, added, by);
  return added;
}

// A save that wrote something is noted on the contact's timeline.
async function noteOnTimeline(env: KernelEnv, saved: SavedContact, by: SavedBy): Promise<void> {
  if (!saved.changed) return;
  const changes = addressChanges(saved);
  await crm.appendHistory(env, CORE_REQUESTER, saved.contact.id, {
    kind: "contact.saved",
    summary: summary(saved, by),
    data: { by: by.userId, via: by.via, created: saved.created, fields: saved.fields, ...(changes ? { changes } : {}) },
  });
}
