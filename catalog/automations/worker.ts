// Automations 2.7: a website hook (site-hooks.received, from the catalog
// plugin site-hooks) can start an automation, filtered by the hook's trigger
// name, and only for people who typed their email unless the trigger says
// otherwise (askFlow adds emailTyped: true to the filter).
// Automations 2.5 (plain-English labels; opens on the flowchart via detail.panel):
// was 2.3: single unified store kind (automations.flow) supporting
// any trigger via approval.on { events, field }, any branch, direct
// templates.template references (frozen at GATE.ask by the engine), and
// a draggable SVG node-graph canvas via the flowcanvas experience.
import type { Plugin, PluginContext, StoredThing, JsonObject } from "@opensignoff/contract/v0";

type Scopes = "store.write" | "gate.send" | "crm.contacts.read" | "events.subscribe" | "forms.read";
type Ctx = PluginContext<Scopes>;
const FLOW_KIND = "automations.flow";
const HOOK_EVENT = "site-hooks.received";

// A website hook trigger's filter: the trigger names and hook names it
// matches (none of either: any hook) and whether it asks for people who
// typed their email.
const hookNames = (v: unknown) => (typeof v === "string" ? (v === "*" ? [] : [v]) : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
function hookFilter(flt: unknown): { names: string[]; hooks: string[]; emailTyped?: boolean } {
  if (flt && typeof flt === "object" && !Array.isArray(flt)) {
    const o = flt as { trigger?: unknown; hook?: unknown; emailTyped?: unknown };
    const typed = Array.isArray(o.emailTyped) ? o.emailTyped[0] : o.emailTyped;
    return { names: hookNames(o.trigger), hooks: hookNames(o.hook), ...(typeof typed === "boolean" ? { emailTyped: typed } : {}) };
  }
  return { names: hookNames(flt), hooks: [] };
}
// The filter askFlow freezes: every key kept, a bare name or list as the
// trigger name, and emailTyped: true unless it is already set.
function hookFilterForAsk(flt: unknown): JsonObject | null {
  if (flt && typeof flt === "object" && !Array.isArray(flt)) {
    if ("emailTyped" in (flt as object)) return null;
    return { ...(flt as JsonObject), emailTyped: true };
  }
  const names = hookNames(flt);
  return { ...(names.length ? { trigger: names } : {}), emailTyped: true };
}

type FlowStep = {
  id: string;
  send?: { template?: string };
  wait?: string;
  if?: { event?: string; since?: string; tag?: string; field?: string; is?: unknown; in?: unknown[]; thisFlow?: boolean };
  then?: string;
  else?: string;
  loop?: string;
  max?: number;
  next?: string;
  end?: boolean;
};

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
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function onWords(state: string | null): string {
  if (!state) return "Off: not asked yet";
  if (state === "active") return "On";
  if (state === "pending") return "Waiting for approval";
  if (state === "changed") return "Off: changed since approval, ask again";
  return "Off";
}
const laneFor = (state: string) => (state === "changes_requested" ? "draft" : "stopped");

const EMPTY_CSS = `<style>
body{margin:0;font-family:var(--os-font-body);color:var(--os-text);background:transparent}
.box{padding:36px 24px;text-align:center;border:1px dashed var(--os-border);border-radius:var(--os-radius);background:var(--os-surface)}
h2{margin:0 0 8px;font-family:var(--os-font-heading);font-size:18px}
p{margin:0 auto;max-width:460px;font-size:13px;line-height:1.5;color:var(--os-muted)}
</style>`;
const emptyView = (title: string, body: string) => ({ html: `${EMPTY_CSS}<div class="box"><h2>${esc(title)}</h2><p>${esc(body)}</p></div>` });

function cardHtml(kicker: string, headline: string, pre: string, lines: { label: string; value: string }[]): string {
  const css = `<style>
.m{background:var(--os-canvas);color:var(--os-text);border-radius:var(--os-radius-small);padding:16px 16px 18px;min-height:124px;display:flex;flex-direction:column;justify-content:flex-end;gap:6px;overflow:hidden}
.k{margin:0;font-size:10px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;color:var(--os-accent)}
.h{margin:0;font-family:var(--os-font-heading);font-size:20px;line-height:1.15;font-weight:700;letter-spacing:-.02em;overflow-wrap:anywhere}
.p{margin:0;font-size:12px;line-height:1.4;color:var(--os-muted);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.d{margin:10px 2px 0;padding:0;display:grid;grid-template-columns:auto 1fr;gap:2px 10px;font-size:12px;line-height:1.45}
.d dt{color:var(--os-muted)}
.d dd{margin:0;color:var(--os-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
</style>`;
  const kept = lines.filter((l) => l.value);
  return css +
    `<div class="m"><p class="k">${esc(kicker)}</p><p class="h">${esc(headline)}</p>${pre ? `<p class="p">${esc(pre)}</p>` : ""}</div>` +
    (kept.length ? `<dl class="d">${kept.map((l) => `<dt>${esc(l.label)}</dt><dd>${esc(l.value)}</dd>`).join("")}</dl>` : "");
}

async function emailInfo(ctx: Ctx, id: string): Promise<{ label: string; target?: { kind: string; id: string } }> {
  if (!id) return { label: "Untitled email" };
  const tpl = await ctx.env.STORE.get("templates.template", id).catch(() => null);
  if (tpl) return { label: str(tpl.name) || str(tpl.data.subject) || id, target: { kind: "templates.template", id: tpl.id } };
  return { label: "A template that no longer exists" };
}

async function resolveTriggerTarget(ctx: Ctx, raw: unknown): Promise<{ kind: string; id: string; hint: string } | null> {
  const obj = plain(raw) as { event?: unknown; filter?: unknown } | string | string[] | null;
  if (!obj) return null;
  const ev = typeof obj === "object" && !Array.isArray(obj) && typeof obj.event === "string" ? obj.event : "form.sent";
  const flt = typeof obj === "object" && !Array.isArray(obj) && "filter" in obj ? obj.filter : obj;
  if (ev === HOOK_EVENT) {
    const hf = hookFilter(flt);
    const name = hf.names[0];
    const hookName = hf.hooks[0];
    if (!name && !hookName) return null;
    const hooks = await ctx.env.STORE.list("site-hooks.hook", { limit: 100 }).catch(() => ({ things: [] as StoredThing[] }));
    const hit = hooks.things.find((h) => (name ? (str(h.data.trigger).trim() || str(h.name).trim()) === name : str(h.name).trim() === hookName));
    return hit ? { kind: "site-hooks.hook", id: hit.id, hint: "Open hook" } : null;
  }
  const firstVal = Array.isArray(flt) ? (typeof flt[0] === "string" ? flt[0] : "") : typeof flt === "string" ? flt : "";
  if (!firstVal || firstVal === "*") return null;

  if (ev === "form.sent") {
    const pages = await ctx.env.STORE.list("landing-pages.page", { limit: 100 }).catch(() => ({ things: [] as StoredThing[] }));
    const hit = pages.things.find((p) => str(p.data.path) === firstVal);
    if (hit) return { kind: "landing-pages.page", id: hit.id, hint: `Open ${firstVal}` };
  }
  if (ev === "crm.contact.tagged" || ev === "crm.contact.untagged") {
    const segs = await ctx.env.STORE.list("segments.segment", { limit: 100 }).catch(() => ({ things: [] as StoredThing[] }));
    const hit = segs.things.find((s) => str(s.data.tags).split(",").map((x) => x.trim()).includes(firstVal));
    if (hit) return { kind: "segments.segment", id: hit.id, hint: "Open segment" };
  }
  if (ev === "email.clicked" || ev === "email.delivered" || ev === "email.bounced") {
    for (const k of ["campaigns.campaign", FLOW_KIND]) {
      const hit = await ctx.env.STORE.get(k, firstVal).catch(() => null);
      if (hit) return { kind: k, id: hit.id, hint: "Open item" };
    }
  }
  return null;
}

function formatTrigger(raw: unknown): { headline: string; sub: string; short: string } {
  const obj = plain(raw) as { event?: unknown; filter?: unknown } | string | string[] | null;
  if (!obj) return { headline: "Trigger not set", sub: "Choose what starts this automation under Code", short: "trigger not set" };
  const ev = typeof obj === "object" && !Array.isArray(obj) && typeof obj.event === "string" ? obj.event : "form.sent";
  const flt = typeof obj === "object" && !Array.isArray(obj) && "filter" in obj ? obj.filter : obj;
  const fltStr = flt === "*" ? "any" : Array.isArray(flt) ? flt.join(", ") : typeof flt === "string" && flt ? flt : "*";
  if (ev === "form.sent") {
    const target = fltStr === "any" || fltStr === "*" ? "any landing page" : fltStr;
    return { headline: `On ${target} sign-up`, sub: "Runs whenever someone submits the form", short: `on ${target} sign-up` };
  }
  if (ev === HOOK_EVENT) {
    const hf = hookFilter(flt);
    const quoted = (l: string[]) => l.map((n) => `"${n}"`).join(" or ");
    const target = hf.names.length ? `website hook ${quoted(hf.names)}${hf.hooks.length ? ` named ${quoted(hf.hooks)}` : ""}` : hf.hooks.length ? `website hook named ${quoted(hf.hooks)}` : "any website hook";
    const who = hf.emailTyped === false ? "for people who gave only a phone number" : "for people who typed their email address";
    return { headline: `When a ${target} is received`, sub: `Runs each time someone sends it from your website, ${who}`, short: `on ${target}` };
  }
  if (ev === "crm.contact.created") return { headline: "When a new contact is added", sub: "Runs whenever a contact is created anywhere in the CRM", short: "on new contact" };
  if (ev === "crm.contact.tagged") {
    const target = fltStr === "any" || fltStr === "*" ? "any tag" : `"${fltStr}"`;
    return { headline: `When tagged ${target}`, sub: "Runs whenever a contact receives this tag", short: `when tagged ${target}` };
  }
  if (ev === "crm.contact.untagged") {
    const target = fltStr === "any" || fltStr === "*" ? "any tag" : `"${fltStr}"`;
    return { headline: `When untagged ${target}`, sub: "Runs whenever this tag is removed from a contact", short: `when untagged ${target}` };
  }
  if (ev === "crm.contact.field_changed") {
    const target = fltStr === "any" || fltStr === "*" ? "any field" : fltStr;
    return { headline: `When ${target} changes`, sub: "Runs whenever this contact field is updated", short: `when ${target} changes` };
  }
  if (ev === "email.clicked") return { headline: "When a link is clicked", sub: fltStr === "any" || fltStr === "*" ? "In any tracked email" : "In one specific email", short: "on link click" };
  if (ev === "email.delivered") return { headline: "When an email is delivered", sub: fltStr === "any" || fltStr === "*" ? "Any delivered email" : "One specific email", short: "on email delivered" };
  if (ev === "email.bounced") return { headline: "When an email bounces", sub: fltStr === "any" || fltStr === "*" ? "Any bounced email" : "One specific email", short: "on email bounce" };
  return { headline: "On another activity", sub: fltStr === "any" || fltStr === "*" ? "Any matching activity" : `Only for ${fltStr}`, short: "on activity" };
}

function condWords(cond: FlowStep["if"], namesByStep: Map<string, string>): string {
  if (!cond) return "Condition";
  if (cond.event === "email.clicked") {
    const target = cond.since ? namesByStep.get(cond.since) : "";
    return target ? `Clicked link in "${target}"` : "Clicked a link in the email";
  }
  if (cond.event) return ({ "email.opened": "Opened the email", "email.delivered": "Got the email", "email.bounced": "Email bounced", "form.sent": "Sent a form", "crm.contact.tagged": "Got a tag", "crm.contact.untagged": "Lost a tag", "crm.contact.created": "Was added as a contact", "crm.contact.field_changed": "Had a field change" } as Record<string, string>)[cond.event] ?? "Did something else";
  if (cond.tag) return `Has tag "${cond.tag}"`;
  if (cond.field) {
    const fname = cond.field.split(".").pop() || "field";
    if (cond.is !== undefined) return `${fname} is "${String(cond.is)}"`;
    if (Array.isArray(cond.in)) return `${fname} is one of ${cond.in.map(String).join(", ")}`;
    return `${fname} is filled in`;
  }
  return "Condition";
}

function engSummary(ctx: Ctx, itemId: string): string {
  const rows = ctx.sql.exec<{ kind: string; n: number }>("SELECT kind, COUNT(*) AS n FROM engagement WHERE item = ? GROUP BY kind", itemId).toArray();
  const counts: Record<string, number> = {};
  for (const r of rows) counts[r.kind as string] = (r.n as number) ?? 0;
  return [
    counts.delivered ? `${counts.delivered} delivered` : "",
    counts.clicked ? `${counts.clicked} clicked` : "",
    counts.bounced ? `${counts.bounced} bounced` : "",
  ].filter(Boolean).join(" · ");
}

export default {
  actions: {
    async automationStats(_input: Record<string, never>, ctx: Ctx): Promise<JsonObject> {
      let on = 0, sent = 0;
      const flows = (await ctx.env.STORE.list(FLOW_KIND, { limit: 100 })).things;
      for (const f of flows) {
        const s = await ctx.env.GATE.status(f.id);
        if (s?.state === "active") on++;
        sent += s?.sent ?? 0;
      }
      const clicks = (ctx.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM engagement WHERE kind = 'clicked'").one().n as number) ?? 0;
      return { on, sent, clicks };
    },
    async automationEngagement(input: { id: string }, ctx: Ctx): Promise<JsonObject> {
      const raw = ctx.sql.exec<{ contact: string; kind: string; detail: string; at: string }>(
        "SELECT contact, kind, detail, at FROM engagement WHERE item = ? ORDER BY at DESC LIMIT 200",
        input.id,
      ).toArray();
      const labels: Record<string, string> = { delivered: "Delivered", clicked: "Clicked", bounced: "Bounced", opened: "Opened" };
      const rows: JsonObject[] = [];
      for (const r of raw) {
        const contactId = r.contact as string;
        const c = await ctx.env.CRM.getContact(contactId);
        rows.push({
          contactId,
          name: c?.name ? c.name.text : "(deleted contact)",
          email: c?.email ?? "",
          event: labels[r.kind as string] ?? (r.kind as string),
          detail: (r.detail as string) || "",
          at: r.at as string,
        });
      }
      return { rows };
    },
    async askFlow(input: { id: string }, ctx: Ctx) {
      const f = await ctx.env.STORE.get(FLOW_KIND, input.id);
      if (!f) throw new Error("Automation not found.");
      const rawFlow = plain(f.data.flow) as { steps?: FlowStep[] } | null;
      if (!rawFlow || typeof rawFlow !== "object" || !Array.isArray(rawFlow.steps) || rawFlow.steps.length === 0) {
        throw new Error("Add at least one step to the flow before asking for approval.");
      }
      const data: JsonObject = {};
      if (str(f.data.status) !== "asked") data.status = "asked";
      // A website hook may send a phone number only, matched to a contact
      // whose email the person never typed: unless the trigger says
      // otherwise, the automation runs only for people who typed their email.
      const trig = plain(f.data.trigger) as { event?: unknown; filter?: unknown } | null;
      if (trig && typeof trig === "object" && !Array.isArray(trig) && trig.event === HOOK_EVENT) {
        const filter = hookFilterForAsk(trig.filter);
        if (filter) data.trigger = { event: HOOK_EVENT, filter };
      }
      if (Object.keys(data).length) await ctx.env.STORE.save(FLOW_KIND, { id: f.id, data });
      const ticket = await ctx.env.GATE.ask({ item: f.id });
      return { message: "Asked to turn this automation on. It waits in Approvals.", approvalId: ticket.approvalId };
    },
    async flowCards(input: { ids: string[] }, ctx: Ctx) {
      const cards: Record<string, { html: string }> = {};
      for (const id of input.ids) {
        const f = await ctx.env.STORE.get(FLOW_KIND, id);
        if (!f) continue;
        const s = await ctx.env.GATE.status(f.id);
        const trig = formatTrigger(f.data.trigger);
        const flowObj = plain(f.data.flow) as { steps?: FlowStep[] } | null;
        const steps = Array.isArray(flowObj?.steps) ? flowObj.steps : [];
        const firstSend = steps.find((st) => st.send?.template);
        const firstLabel = firstSend?.send?.template ? (await emailInfo(ctx, firstSend.send.template)).label : "";
        const hasBranch = steps.some((st) => Boolean(st.if));
        const sendCount = steps.filter((st) => Boolean(st.send)).length;
        const summaryPath = [trig.short, firstLabel, hasBranch ? "branched" : ""].filter(Boolean).join(" → ");
        cards[id] = {
          html: cardHtml("AUTOMATION", str(f.name) || "Automation", summaryPath || `${steps.length} steps`, [
            { label: "Trigger", value: trig.headline },
            { label: "Emails", value: `${sendCount} email${sendCount === 1 ? "" : "s"}${hasBranch ? " · branched" : ""}` },
            { label: "State", value: onWords(s ? s.state : null) + (s && s.sent ? ` · ${s.sent} sent` : "") },
            { label: "Engagement", value: engSummary(ctx, f.id) },
          ]),
        };
      }
      return { cards };
    },
    async flowGraph(input: { id: string }, ctx: Ctx): Promise<JsonObject> {
      const f = await ctx.env.STORE.get(FLOW_KIND, input.id);
      if (!f) throw new Error("Automation not found.");
      const s = await ctx.env.GATE.status(f.id);
      const trig = formatTrigger(f.data.trigger);
      const trigTarget = await resolveTriggerTarget(ctx, f.data.trigger);
      const flowObj = plain(f.data.flow) as { steps?: FlowStep[] } | null;
      const steps = Array.isArray(flowObj?.steps) ? flowObj.steps : [];

      const namesByStep = new Map<string, string>();
      const infoByStep = new Map<string, { label: string; target?: { kind: string; id: string } }>();
      for (const st of steps) {
        if (st.send?.template) {
          const info = await emailInfo(ctx, st.send.template);
          namesByStep.set(st.id, info.label);
          infoByStep.set(st.id, info);
        }
      }

      const outSteps: JsonObject[] = steps.map((st) => {
        if (st.end) return { id: st.id, type: "end" };
        if (st.send) {
          const info = infoByStep.get(st.id) ?? { label: "Send email" };
          const o: JsonObject = {
            id: st.id,
            type: "send",
            title: info.label,
            sub: `From ${str(f.data.sender) || "default sender"}`,
            next: st.next ?? null,
          };
          if (info.target) o.target = { kind: info.target.kind, id: info.target.id, hint: "Template" };
          return o;
        }
        if (st.wait) return { id: st.id, type: "wait", title: st.wait, sub: "Pauses before checking the next step", next: st.next ?? null };
        if (st.if) {
          return {
            id: st.id,
            type: "if",
            title: condWords(st.if, namesByStep),
            sub: "Splits contacts based on their action",
            then: st.then ?? null,
            else: st.else ?? null,
          };
        }
        if (st.loop) return { id: st.id, type: "loop", title: `Go back to "${namesByStep.get(st.loop) ?? "an earlier step"}"`, sub: `Up to ${st.max ?? 1} more time${(st.max ?? 1) === 1 ? "" : "s"}`, next: st.next ?? null };
        return { id: st.id, type: "other", next: st.next ?? null };
      });

      const engRows = ctx.sql.exec<{ kind: string; n: number }>("SELECT kind, COUNT(*) AS n FROM engagement WHERE item = ? GROUP BY kind", f.id).toArray();
      const eng: Record<string, number> = {};
      for (const r of engRows) eng[r.kind as string] = (r.n as number) ?? 0;

      return {
        name: str(f.name) || "Automation",
        state: s ? s.state : null,
        stateLabel: onWords(s ? s.state : null),
        stats: { sent: s ? s.sent : 0, delivered: eng.delivered ?? 0, clicked: eng.clicked ?? 0, bounced: eng.bounced ?? 0 },
        trigger: {
          title: trig.headline,
          sub: trig.sub,
          target: trigTarget ? { kind: trigTarget.kind, id: trigTarget.id, hint: trigTarget.hint } : null,
        },
        steps: outSteps,
      };
    },
    async flowEmpty(_input: Record<string, never>, _ctx: Ctx) {
      return emptyView(
        "No automations yet",
        "Create an automation with any trigger, any Email Template, and any wait or branch — approve once and it runs automatically.",
      );
    },
  },
  events: {
    async "crm.contact.deleted"(event, ctx: Ctx) {
      const p = plain(event.payload) as { contactId?: unknown } | null;
      if (p && typeof p.contactId === "string") {
        ctx.sql.exec("DELETE FROM followups WHERE contact = ?", p.contactId);
        ctx.sql.exec("DELETE FROM engagement WHERE contact = ?", p.contactId);
      }
    },
    async "email.delivered"(event, ctx: Ctx) {
      const p = plain(event.payload) as { item?: unknown; contactId?: unknown } | null;
      if (p && typeof p.item === "string" && typeof p.contactId === "string") {
        ctx.sql.exec("INSERT OR IGNORE INTO engagement (item, contact, kind, detail, at) VALUES (?, ?, 'delivered', '', ?)", p.item, p.contactId, event.occurredAt || new Date().toISOString());
      }
    },
    async "email.clicked"(event, ctx: Ctx) {
      const p = plain(event.payload) as { item?: unknown; contactId?: unknown; link?: { url?: unknown } } | null;
      if (p && typeof p.item === "string" && typeof p.contactId === "string") {
        const url = typeof p.link?.url === "string" ? p.link.url.slice(0, 300) : "";
        ctx.sql.exec("INSERT OR IGNORE INTO engagement (item, contact, kind, detail, at) VALUES (?, ?, 'clicked', ?, ?)", p.item, p.contactId, url, event.occurredAt || new Date().toISOString());
      }
    },
    async "email.bounced"(event, ctx: Ctx) {
      const p = plain(event.payload) as { item?: unknown; contactId?: unknown; bounce?: unknown } | null;
      if (p && typeof p.item === "string" && typeof p.contactId === "string") {
        const bounce = typeof p.bounce === "string" ? p.bounce : "bounce";
        ctx.sql.exec("INSERT OR IGNORE INTO engagement (item, contact, kind, detail, at) VALUES (?, ?, 'bounced', ?, ?)", p.item, p.contactId, bounce, event.occurredAt || new Date().toISOString());
      }
    },
    async "email.opened"(event, ctx: Ctx) {
      const p = plain(event.payload) as { item?: unknown; contactId?: unknown } | null;
      if (p && typeof p.item === "string" && typeof p.contactId === "string") {
        ctx.sql.exec("INSERT OR IGNORE INTO engagement (item, contact, kind, detail, at) VALUES (?, ?, 'opened', '', ?)", p.item, p.contactId, event.occurredAt || new Date().toISOString());
      }
    },
  },
  async approvalDecided(decision, ctx: Ctx) {
    if (decision.state === "pending" || decision.state === "approved") return;
    const flows = (await ctx.env.STORE.list(FLOW_KIND, { limit: 100 })).things;
    for (const f of flows) {
      const st = await ctx.env.GATE.status(f.id);
      if (st && st.approvalId === decision.approvalId) {
        await ctx.env.STORE.save(FLOW_KIND, { id: f.id, data: { status: laneFor(decision.state) } });
        return;
      }
    }
  },
} satisfies Plugin<Scopes>;
