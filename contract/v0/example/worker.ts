// notes: the contract's example plugin (get_contract returns it).
// - It declares one kind, "note", in the store. The app and AI clients list,
//   read, save and delete notes with the generic store tools; this plugin
//   holds no copy of them.
// - Its one action finds the contacts with a tag and asks the gate to email
//   a note to them. The gate freezes the message and the list, waits for an
//   Owner or a Marketer, then sends to each person who may get it.
// Imports are type-only, so the compiled module has no imports at all.
import type { Plugin, PluginContext } from "@opensignoff/contract/v0";

type Scopes = "store.write" | "crm.contacts.read" | "gate.send";
type Ctx = PluginContext<Scopes>;

export default {
  actions: {
    async sendNote(input: { noteId: string; tag: string }, ctx: Ctx) {
      const note = await ctx.env.STORE.get("notes.note", input.noteId);
      if (!note) throw new Error("No note has that id.");
      const found = await ctx.env.CRM.searchContacts({ tags: [input.tag] });
      if (found.count === 0) return { asked: false, reason: "No contact has that tag." };
      const d = note.data as { subject: string; html: string; text: string };
      const ticket = await ctx.env.GATE.send({ to: found.ids, purpose: "marketing", subject: d.subject, html: d.html, text: d.text });
      return { asked: true, approvalId: ticket.approvalId, recipients: found.ids.length };
    },
  },
} satisfies Plugin<Scopes>;
