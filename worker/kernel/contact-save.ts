// A workspace user saves a contact. The MCP save_contact tool (issue #214)
// and the app's contact routes (issue #218) both write through this file, so
// the rules are the same wherever the person works:
//
// - the kernel's own contact write (crm.ts), under "core" like every other
//   record the kernel makes for a workspace user: the same checks;
// - a contact's "stop" is kept with the contact, not with the address. So
//   one person changes the stored email of a contact who asked to stop
//   marketing email: an Owner, on the contact's page in the app. For a
//   Marketer, for Staff and for every MCP client, whatever its token, the
//   write asks the guard (crm.ts saveContact and its guard). Another address
//   refuses the whole save (crm.ts AddressKept) and nothing is written: the
//   stop would be left behind, and "agreed" could then be recorded for the
//   old address on a new contact;
// - a save that changed something is noted on the contact's timeline with
//   who did it, how it reached the kernel ("app" or "mcp") and what it
//   changed: the fields whose stored value is different afterwards, and for
//   an email or a phone the value before and after. Consent and a stop stay
//   with the contact when its address changes, whoever changes it, so this
//   entry is the record of which address they were said for.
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
import { stoppedOn } from "./consent.ts";
import * as crm from "./crm.ts";
import type { KernelEnv } from "./env.ts";

// Who saves: the workspace user, their role, and how the save reached the
// kernel.
// Issue #297: "editor", a plugin's contact editor in the app, as the person;
// `plugin` names it.
export type SavedBy = { userId: string; role: string; via: "app" | "mcp" | "editor"; plugin?: string };
// What the save did (crm.ts ContactWrite): the contact as it is now, whether
// it was made or changed, the fields that changed, the contact as it was.
export type SavedContact = crm.ContactWrite;

// The timeline entry's sentence names the fields that changed, never a value.
const FIELD_WORDS: Record<crm.ContactField, string> = { email: "email address", name: "name", notes: "notes", phone: "phone number", tags: "tags" };
const listed = (words: string[]) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`);
function summary(saved: SavedContact, by: SavedBy): string {
  const what = saved.created ? "added this contact" : `changed this contact's ${listed(saved.fields.map((f) => FIELD_WORDS[f]))}`;
  return `A workspace user ${what}${by.via === "mcp" ? " through an MCP client" : by.via === "editor" ? ` in the editor of plugin ${by.plugin ?? "?"}` : ""}`;
}

// The details a person changes on a contact (the app's contact routes and a
// contact editor, issue #297): name, email and phone. A name that is empty
// or only spaces is a box left empty and keeps the stored name.
export const CONTACT_INPUT_FIELDS = ["name", "email", "phone"];
export function contactInputOf(body: Record<string, unknown>): ContactInput {
  const unknown = Object.keys(body).find((k) => !CONTACT_INPUT_FIELDS.includes(k));
  if (unknown !== undefined) throw new crm.CrmInputError(`unknown field ${unknown}`);
  const { name, ...rest } = body;
  return (typeof name === "string" && name.trim() === "" ? rest : body) as ContactInput;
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

// `how.id`: the one contact to change (a contact's page in the app).
// Throws crm.AddressKept when the save would give a contact who asked to
// stop another email address; each caller words the refusal for its own
// reader, and says who can change it.
export async function saveContactByUser(env: KernelEnv, input: ContactInput, by: SavedBy, how: { id?: string } = {}): Promise<SavedContact> {
  // An Owner, on the contact's page in the app, changes the address of a
  // contact who asked to stop: that write has no guard. The stop stays with
  // the contact, and the timeline entry below says which address it was.
  const ownersChange = by.via === "app" && by.role === "owner" && how.id !== undefined;
  const keepsAddress: crm.AddressGuard | undefined = ownersChange ? undefined : ({ contactId, channel }) => stoppedOn(env, contactId, channel);
  const saved = how.id === undefined ? await crm.saveContact(env, CORE_REQUESTER, input, null, keepsAddress) : await crm.updateContact(env, CORE_REQUESTER, how.id, input, null, keepsAddress);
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
    data: { by: by.userId, via: by.via, ...(by.plugin ? { plugin: by.plugin } : {}), created: saved.created, fields: saved.fields, ...(changes ? { changes } : {}) },
  });
}
