// Segments 4.3: groups of contacts. Members are the people listed on the
// segment plus, when any rule is set, everyone matching all of its rules.
// Tags are typed as plain comma-separated text (older segments kept a JSON
// array; both are read). Activity rules are shown in plain words (EVENT_WORDS).
import type { Plugin, PluginContext, StoredThing, ContactSearch, JsonObject } from "@opensignoff/contract/v0";

type Scopes = "store.write" | "crm.contacts.read" | "crm.timeline.read" | "events.subscribe";
type Ctx = PluginContext<Scopes>;
const KIND = "segments.segment";

function plain(v: unknown): unknown {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const o = v as { kind?: string; text?: unknown; value?: unknown };
    if (o.kind === "untrusted_text") return o.text;
    if (o.kind === "untrusted_data") return o.value;
  }
  return v;
}
function str(v: unknown): string {
  const p = plain(v);
  return typeof p === "string" ? p : "";
}
function strList(v: unknown): string[] {
  const p = plain(v);
  if (Array.isArray(p)) return p.filter((x): x is string => typeof x === "string");
  if (typeof p === "string") return p.split(",").map((s) => s.trim()).filter(Boolean);
  return [];
}
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const EVENT_WORDS: Record<string, string> = { "form.sent": "sent a form", "email.clicked": "clicked an email link", "email.opened": "opened an email", "email.delivered": "got an email", "email.bounced": "had an email bounce", "crm.contact.created": "was added as a contact", "crm.contact.tagged": "got a tag", "crm.contact.untagged": "lost a tag", "crm.contact.field_changed": "had a field change" };
const eventWords = (k: string) => EVENT_WORDS[k] ?? "did " + k.replace(/[._]/g, " ");
const splitEmails = (s: string) => s.split(/[\s,;]+/).map((e) => e.trim()).filter((e) => e.length > 0);
// One plugin call may make 500 kernel calls on Cloudflare (docs/loader.md,
// PLUGIN_LIMITS); past that it fails. Every loop of kernel calls in one
// action stays under these, with room for the few calls around it (issue
// #428): the emails looked up one by one, the segments read with their
// members, and the people shown with their details.
const MAX_EMAILS = 400;
const MAX_SEGMENTS = 400;
const MAX_PEOPLE_SHOWN = 400;

function describeRules(seg: StoredThing): string {
  const parts: string[] = [];
  const tags = strList(seg.data.tags);
  if (tags.length > 0) parts.push("tags: " + tags.join(", "));
  const kind = str(seg.data.eventKind);
  if (kind) {
    const wd = plain(seg.data.withinDays);
    const src = str(seg.data.eventSource);
    parts.push((plain(seg.data.eventAbsent) === true ? "has not " : "") + eventWords(kind) + (src ? " through " + src : "") + (typeof wd === "number" ? " in the last " + wd + " days" : ""));
  }
  return parts.length > 0 ? parts.join("; ") : "list only";
}

async function members(ctx: Ctx, seg: StoredThing): Promise<string[]> {
  const ids = new Set(strList(seg.data.contactIds));
  const tags = strList(seg.data.tags);
  const kind = str(seg.data.eventKind);
  if (tags.length > 0 || kind) {
    const search: { tags?: string[]; event?: { kind: string; source?: string; withinDays?: number; absent?: true }; limit: number } = { limit: 10000 };
    if (tags.length > 0) search.tags = tags;
    if (kind) {
      const ev: { kind: string; source?: string; withinDays?: number; absent?: true } = { kind };
      const src = str(seg.data.eventSource);
      if (src) ev.source = src;
      const wd = plain(seg.data.withinDays);
      if (typeof wd === "number") ev.withinDays = wd;
      if (plain(seg.data.eventAbsent) === true) ev.absent = true;
      search.event = ev;
    }
    const r = await ctx.env.CRM.searchContacts(search as ContactSearch);
    for (const id of r.ids) ids.add(id);
  }
  return [...ids];
}

// The segments, at most MAX_SEGMENTS; `cut` says there were more.
async function allSegments(ctx: Ctx): Promise<{ segs: StoredThing[]; cut: boolean }> {
  const out: StoredThing[] = [];
  let after: string | undefined = undefined;
  let more = false;
  for (;;) {
    const page = await ctx.env.STORE.list(KIND, { after, limit: 100 });
    out.push(...page.things);
    more = !!page.next;
    if (!page.next || out.length >= MAX_SEGMENTS) break;
    after = page.next;
  }
  return { segs: out.slice(0, MAX_SEGMENTS), cut: more || out.length > MAX_SEGMENTS };
}
const segmentsCut = `Counts the first ${MAX_SEGMENTS} segments; there are more.`;
// The last row of a table cut at its limit, so the person sees it.
const cutRow = (shown: number, of: number) => ({ name: `Showing the first ${shown} of ${of} people.`, email: "", how: "", tags: "" });

async function getSeg(ctx: Ctx, id: string): Promise<StoredThing> {
  const s = await ctx.env.STORE.get(KIND, id);
  if (!s) throw new Error("No segment has that id.");
  return s;
}

// A segment by id, or by its name.
async function findSeg(ctx: Ctx, ref: string): Promise<StoredThing> {
  const byId = await ctx.env.STORE.get(KIND, ref).catch(() => null);
  if (byId) return byId;
  const found = (await ctx.env.STORE.list(KIND, { text: ref, limit: 20 })).things;
  const exact = found.filter((s) => str(s.name).toLowerCase() === ref.toLowerCase());
  if (exact.length === 1) return exact[0];
  if (found.length === 1) return found[0];
  throw new Error(found.length ? `More than one segment matches "${ref}": ${found.map((s) => str(s.name)).join(", ")}.` : `No segment is called "${ref}".`);
}

async function idsFor(ctx: Ctx, emails: string[]) {
  const found: string[] = [];
  const notFound: string[] = [];
  const unique = [...new Set(emails.map((e) => e.toLowerCase()))];
  if (unique.length > MAX_EMAILS) throw new Error(`That is ${unique.length} emails; add at most ${MAX_EMAILS} at a time, then the rest in another go.`);
  for (const e of unique) {
    const r = await ctx.env.CRM.findContacts({ email: e, limit: 1 });
    if (r.length > 0) found.push(r[0].id);
    else notFound.push(e);
  }
  return { found, notFound };
}


export default {
  actions: {
    async countMembers(input: { id: string }, ctx: Ctx) {
      const seg = await getSeg(ctx, input.id);
      const ids = await members(ctx, seg);
      await ctx.env.STORE.save(KIND, { id: seg.id, data: { memberCount: ids.length } });
      return { message: `${ids.length} ${ids.length === 1 ? "person is" : "people are"} in "${str(seg.name)}" right now.`, members: ids.length };
    },
    async createSegment(input: { name: string; description?: string; emails?: string; tags?: string; eventKind?: string; eventSource?: string; withinDays?: number; eventAbsent?: boolean }, ctx: Ctx) {
      const { found, notFound } = await idsFor(ctx, splitEmails(input.emails ?? ""));
      const tags = strList(input.tags ?? "");
      const data: Record<string, string | number | boolean | string[] | null> = { contactIds: [...new Set(found)] };
      if (input.description?.trim()) data.description = input.description.trim();
      if (tags.length) data.tags = tags.join(", ");
      if (input.eventKind?.trim()) {
        data.eventKind = input.eventKind.trim();
        if (input.eventSource?.trim()) data.eventSource = input.eventSource.trim();
        if (typeof input.withinDays === "number") data.withinDays = input.withinDays;
        if (input.eventAbsent) data.eventAbsent = true;
      }
      if (found.length === 0 && !tags.length && !data.eventKind) throw new Error("Add at least one email that is in your contacts, or a rule.");
      let seg = await ctx.env.STORE.save(KIND, { name: input.name.trim(), data });
      const count = (await members(ctx, seg)).length;
      seg = await ctx.env.STORE.save(KIND, { id: seg.id, data: { memberCount: count } });
      return { message: `Created "${str(seg.name)}" with ${count} ${count === 1 ? "member" : "members"}.` + (notFound.length ? ` Not in your contacts: ${notFound.slice(0, 10).join(", ")}${notFound.length > 10 ? "…" : ""}.` : ""), id: seg.id };
    },
    async changeListed(input: { segment: string; emails: string; mode: "add" | "remove" }, ctx: Ctx) {
      const seg = await findSeg(ctx, input.segment.trim());
      const { found, notFound } = await idsFor(ctx, splitEmails(input.emails));
      const list = strList(seg.data.contactIds);
      const next = input.mode === "add" ? [...list, ...found.filter((id) => !list.includes(id))] : list.filter((id) => !found.includes(id));
      const changed = Math.abs(next.length - list.length);
      const saved = await ctx.env.STORE.save(KIND, { id: seg.id, data: { contactIds: next } });
      const count = (await members(ctx, saved)).length;
      await ctx.env.STORE.save(KIND, { id: seg.id, data: { memberCount: count } });
      return { message: `${input.mode === "add" ? "Added" : "Took off"} ${changed} ${changed === 1 ? "person" : "people"}. "${str(seg.name)}" has ${count} now.` + (notFound.length ? ` Not in your contacts: ${notFound.slice(0, 10).join(", ")}.` : "") };
    },
    async segmentStats(_input: Record<string, never>, ctx: Ctx) {
      const { segs, cut } = await allSegments(ctx);
      const everyone = new Set<string>();
      let largest = "";
      let max = -1;
      for (const s of segs) {
        const ids = await members(ctx, s);
        ids.forEach((id) => everyone.add(id));
        if (ids.length > max) { max = ids.length; largest = `${str(s.name) || "Untitled"} (${ids.length})`; }
      }
      return { segments: segs.length, people: everyone.size, largest: largest || "None yet", ...(cut ? { note: segmentsCut } : {}) };
    },

    async listSegments(_input: Record<string, never>, ctx: Ctx) {
      const rows = [];
      const { segs, cut } = await allSegments(ctx);
      for (const s of segs) {
        const ids = await members(ctx, s);
        rows.push({ id: s.id, name: str(s.name) || "Untitled", members: ids.length, listed: strList(s.data.contactIds).length, rules: describeRules(s), updatedAt: s.updatedAt });
      }
      return { rows, ...(cut ? { note: segmentsCut } : {}) };
    },
    async segmentMembers(input: { segmentId: string }, ctx: Ctx) {
      const ids = await members(ctx, await getSeg(ctx, input.segmentId));
      return { count: ids.length, ids };
    },
    async segmentPeople(input: { id: string }, ctx: Ctx): Promise<JsonObject> {
      const seg = await getSeg(ctx, input.id);
      const listed = new Set(strList(seg.data.contactIds));
      const all = (await members(ctx, seg)).sort((x, y) => Number(listed.has(y)) - Number(listed.has(x)));
      const ids = all.slice(0, MAX_PEOPLE_SHOWN);
      const rows: JsonObject[] = [];
      for (const id of ids) {
        const c = await ctx.env.CRM.getContact(id);
        if (!c) continue;
        rows.push({ contactId: id, name: c.name ? c.name.text : "(no name)", email: c.email ?? c.phone ?? "", how: listed.has(id) ? "Listed" : "By rule", tags: c.tags.join(", ") });
      }
      if (all.length > ids.length) {
        rows.push(cutRow(ids.length, all.length));
        return { rows, note: `Showing the first ${ids.length} of ${all.length} people.` };
      }
      return { rows };
    },
    async changePeople(input: { id: string; change: "Add them" | "Remove them"; emails: string }, ctx: Ctx) {
      const seg = await getSeg(ctx, input.id);
      const add = input.change === "Add them";
      const { found, notFound } = await idsFor(ctx, splitEmails(input.emails));
      const list = strList(seg.data.contactIds);
      const next = add ? [...list, ...found.filter((id) => !list.includes(id))] : list.filter((id) => !found.includes(id));
      const changed = Math.abs(next.length - list.length);
      const saved = await ctx.env.STORE.save(KIND, { id: seg.id, data: { contactIds: next } });
      const count = (await members(ctx, saved)).length;
      await ctx.env.STORE.save(KIND, { id: seg.id, data: { memberCount: count } });
      return { message: `${add ? "Added" : "Took off"} ${changed} ${changed === 1 ? "person" : "people"}. The segment has ${count} now.` + (notFound.length ? ` Not in your contacts: ${notFound.slice(0, 10).join(", ")}${notFound.length > 10 ? "…" : ""}.` : "") };
    },
    async addContacts(input: { segmentId: string; emails: string }, ctx: Ctx) {
      const seg = await getSeg(ctx, input.segmentId);
      const { found, notFound } = await idsFor(ctx, splitEmails(input.emails));
      const list = strList(seg.data.contactIds);
      const added = found.filter((id) => !list.includes(id));
      await ctx.env.STORE.save(KIND, { id: seg.id, data: { contactIds: [...list, ...added] } });
      return { added: added.length, notFound };
    },
    async removeContacts(input: { segmentId: string; emails: string }, ctx: Ctx) {
      const seg = await getSeg(ctx, input.segmentId);
      const { found, notFound } = await idsFor(ctx, splitEmails(input.emails));
      const list = strList(seg.data.contactIds);
      const kept = list.filter((id) => !found.includes(id));
      await ctx.env.STORE.save(KIND, { id: seg.id, data: { contactIds: kept } });
      return { removed: list.length - kept.length, notFound };
    },
    async segmentCards(input: { ids: string[] }, ctx: Ctx) {
      const css = `<style>
.m{background:var(--os-canvas);color:var(--os-text);border-radius:var(--os-radius-small);padding:16px;min-height:112px;display:flex;flex-direction:column;justify-content:flex-end;gap:6px}
.k{margin:0;font-size:10px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;color:var(--os-accent)}
.h{margin:0;font-family:var(--os-font-heading);font-size:20px;line-height:1.15;font-weight:700;letter-spacing:-.02em}
.p{margin:0;font-size:12px;color:var(--os-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.d{margin:10px 2px 0;padding:0;display:grid;grid-template-columns:auto 1fr;gap:2px 10px;font-size:12px;line-height:1.45}
.d dt{color:var(--os-muted)}
.d dd{margin:0;color:var(--os-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
</style>`;
      const cards: Record<string, { html: string }> = {};
      for (const id of input.ids) {
        const seg = await ctx.env.STORE.get(KIND, id);
        if (!seg) continue;
        const count = (await members(ctx, seg)).length;
        const listed = strList(seg.data.contactIds).length;
        const tags = str(seg.data.tags);
        const ev = str(seg.data.eventKind);
        const rules = [tags ? `Tagged ${tags}` : "", ev ? `${plain(seg.data.eventAbsent) === true ? "Has not " : ""}${eventWords(ev)}` : ""].filter(Boolean).join(" · ");
        const lines = [
          { label: "Members", value: `${count} ${count === 1 ? "person" : "people"}` },
          { label: "Rules", value: rules || "Listed contacts only" },
          { label: "Listed", value: listed ? `${listed} by email` : "" },
        ].filter((l) => l.value);
        cards[id] = {
          html: css +
            `<div class="m"><p class="k">Segment</p><p class="h">${esc(str(seg.name) || "Segment")}</p>${str(seg.data.description) ? `<p class="p">${esc(str(seg.data.description))}</p>` : ""}</div>` +
            `<dl class="d">${lines.map((l) => `<dt>${esc(l.label)}</dt><dd>${esc(l.value)}</dd>`).join("")}</dl>`,
        };
      }
      return { cards };
    },
    async segmentEmpty(_input: Record<string, never>, _ctx: Ctx) {
      return {
        html: `<style>body{margin:0;font-family:var(--os-font-body);color:var(--os-text);background:transparent}.box{padding:36px 24px;text-align:center;border:1px dashed var(--os-border);border-radius:var(--os-radius);background:var(--os-surface)}h2{margin:0 0 8px;font-family:var(--os-font-heading);font-size:18px}p{margin:0 auto;max-width:460px;font-size:13px;line-height:1.5;color:var(--os-muted)}</style><div class="box"><h2>No segments yet</h2><p>Group contacts by email list, tags or recent activity — then pick a segment in any campaign.</p></div>`,
      };
    },
  },
  events: {
    // A deleted contact leaves every segment's list.
    async "crm.contact.deleted"(event, ctx: Ctx) {
      const p = plain(event.payload) as { contactId?: unknown } | null;
      const contactId = p && typeof p.contactId === "string" ? p.contactId : null;
      if (!contactId) return;
      let after: string | undefined = undefined;
      for (;;) {
        const page = await ctx.env.STORE.list(KIND, { after, limit: 100 });
        for (const s of page.things) {
          const list = strList(s.data.contactIds);
          if (list.includes(contactId)) await ctx.env.STORE.save(KIND, { id: s.id, data: { contactIds: list.filter((x) => x !== contactId) } });
        }
        if (!page.next) break;
        after = page.next;
      }
    },
  },
} satisfies Plugin<Scopes>;
