// newsletter-extras: the contract's example plugin (get_contract returns it).
// It extends what the kernel already has instead of keeping its own copy:
// - a contact field, "interests", that segments and templates can use;
// - a field on the built-in template kind, "preheader", that people and AI
//   clients fill in on any template in the store;
// - one action that sets a contact's interests.
// Templates, segments, campaigns, forms, pages and automations are things in
// the kernel's store; a plugin adds to them and never holds them. Imports are
// type-only, so the compiled module has no imports at all.
import type { Plugin, PluginContext } from "@opensignoff/contract/v0";

type Scopes = "crm.fields.write" | "store.write";
type Ctx = PluginContext<Scopes>;

export default {
  actions: {
    async setInterests(input: { contactId: string; interests: string }, ctx: Ctx) {
      // The text is stored as data, never interpreted.
      const fields = await ctx.env.CRM.setContactFields(input.contactId, { interests: input.interests });
      return { contactId: input.contactId, interests: fields.interests ?? null };
    },
  },
} satisfies Plugin<Scopes>;
