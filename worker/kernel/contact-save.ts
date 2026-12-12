// A workspace user saves a contact. The MCP save_contact tool (issue #214)
// and the app's contact routes (issue #218) both call this one function, so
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
//   who did it and how it reached the kernel ("app" or "mcp").
//
// Without `id` the contact is matched by email, then by phone, and created
// when there is none. With `id` that one contact is changed (crm.ts
// updateContact).
import type { Contact, ContactInput } from "../../contract/v0/types.ts";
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
export type SavedContact = { contact: Contact; created: boolean; changed: boolean };

const SUMMARY = {
  app: { added: "A workspace user added this contact", changed: "A workspace user changed this contact's details" },
  mcp: { added: "A workspace user added this contact through an MCP client", changed: "A workspace user changed this contact's details through an MCP client" },
} as const;

export async function saveContactByUser(env: KernelEnv, input: ContactInput, by: SavedBy, id?: string): Promise<SavedContact> {
  const keepStoppedAddress: crm.AddressGuard = async (change) => {
    if (await stoppedOn(env, change.contactId, change.channel)) throw new StopKept(change.channel);
  };
  const saved: SavedContact = id === undefined ? await crm.saveContact(env, CORE_REQUESTER, input, null, keepStoppedAddress) : { ...(await crm.updateContact(env, CORE_REQUESTER, id, input, null, keepStoppedAddress)), created: false };
  if (saved.changed) {
    await crm.appendHistory(env, CORE_REQUESTER, saved.contact.id, {
      kind: "contact.saved",
      summary: SUMMARY[by.via][saved.created ? "added" : "changed"],
      data: { by: by.userId, via: by.via, created: saved.created, fields: Object.keys(input).sort() },
    });
  }
  return saved;
}
