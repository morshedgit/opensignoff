// Message templates (contract 0.4, issue #159): the kernel's logic-less
// renderer. Pure (no I/O), so the kernel (notify.ts, when a ticket is
// created), the preview (preview.ts) and the shell (the approval card, which
// renders the template again and offers Approve only when it gives the
// stored message) all run this one function.
//
// Owner decision on #159 (2026-12-11): no template store in the kernel. A
// plugin keeps its own templates and hands one to NOTIFY.contact with its
// values; the kernel renders it once, when the ticket is created, and the
// ticket carries the rendered message, which is what the approver sees and
// what is sent. Plugin values are fixed then, and never go into links.
//
// The language: text with placeholders `{{ name }}` or `{{ name | default }}`.
// No sections, conditions, loops, partials, comments or raw output. One pass:
// a value is inserted as text and never read as a template. Names:
//   contact.name, contact.firstName   the contact, from the kernel's contacts
//   business.name, business.address   the Owner's Settings, Business
//   values.<key>                      the plugin's values for this message
//   contact.fields.<key>              the sending plugin's own contact field
//                                     <key> on this contact (contract 0.4,
//                                     issue #168); only fields it declares
// The default is template text: used when the value is missing or empty, and
// when it fails the rules below (a hidden character, a line break, too long,
// or part of a link or an address; issue #190). Only a placeholder with no
// default refuses the message.
//
// Messages are plain text (the email channel sends `text`, never `html`), so
// "escaped" means: a value is inserted exactly as text, HTML in a value stays
// visible as its characters, a value is one line with no control or hidden
// characters (so it cannot add a header line to the subject or break the
// message), and no value from the contact or the plugin may form or extend
// a link or an address, since mail clients turn those into links.
import { hiddenChars } from "./visible.ts";

export const MAX_TEMPLATE_VALUES = 20;
export const MAX_VALUE_LENGTH = 500;
export const MAX_DEFAULT_LENGTH = 100;
const VALUE_KEY = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const NAME = /^(?:contact\.(?:name|firstName)|business\.(?:name|address)|values\.[A-Za-z][A-Za-z0-9_]{0,39}|contact\.fields\.[A-Za-z][A-Za-z0-9_]{0,39})$/;

// Where a value came from, as the approval card says it.
export type VarSource = "contact" | "business" | "plugin" | "default";

// One placeholder as rendered: `tag` is what stood between the braces,
// normalized (`name` or `name|default`), so the card can render the template
// again from these alone.
export type TemplateVar = { readonly tag: string; readonly name: string; readonly value: string; readonly source: VarSource };

export type MessageTemplate = { readonly subject?: string; readonly body: string };

export type RenderContext = {
  readonly contact: { readonly name: string | null };
  readonly business: { readonly name: string; readonly address: string } | null;
  readonly values: Readonly<Record<string, string>>;
  // Contract 0.4 (issue #168): the sending plugin's declared contact fields
  // on this contact, as text, null where the contact has no value. Absent:
  // the plugin declares none.
  readonly fields?: Readonly<Record<string, string | null>>;
};

export class TemplateError extends Error {}

// A value that would be part of a link or an address, and the placeholder it
// came from. renderWith catches it to use the placeholder's default instead.
class LinkError extends TemplateError {
  readonly tag: string;
  constructor(message: string, tag: string) {
    super(message);
    this.tag = tag;
  }
}

type Part = { kind: "text"; text: string } | { kind: "tag"; tag: string; name: string; fallback: string | null };

// The template as text and placeholders. Throws TemplateError for anything
// that is not plain text or a placeholder: `{{` must open one.
export function parseTemplate(text: string, field: string): Part[] {
  const parts: Part[] = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{{", i);
    if (open < 0) {
      parts.push({ kind: "text", text: text.slice(i) });
      break;
    }
    if (open > i) parts.push({ kind: "text", text: text.slice(i, open) });
    const at = `${field}, character ${open + 1}`;
    if (text[open + 2] === "{") throw new TemplateError(`${at}: "{{{" (raw output) is not supported; every value is inserted as text.`);
    const close = text.indexOf("}}", open + 2);
    const nl = text.indexOf("\n", open + 2);
    if (close < 0 || (nl >= 0 && nl < close)) throw new TemplateError(`${at}: "{{" opens a placeholder that is not closed with "}}" on the same line.`);
    const inner = text.slice(open + 2, close);
    if (/^\s*[#/^>!&=]/.test(inner)) throw new TemplateError(`${at}: templates are logic-less; sections, conditions, partials, comments and raw values are not supported. Use {{ name }} or {{ name | default }}.`);
    const bar = inner.indexOf("|");
    const name = (bar < 0 ? inner : inner.slice(0, bar)).trim();
    if (!NAME.test(name)) throw new TemplateError(`${at}: "${name.slice(0, 60)}" is not a placeholder. Use contact.name, contact.firstName, business.name, business.address or values.<key>.`);
    let fallback: string | null = null;
    if (bar >= 0) {
      fallback = inner.slice(bar + 1).trim();
      if (fallback === "" || fallback.length > MAX_DEFAULT_LENGTH || /[{}|]/.test(fallback)) throw new TemplateError(`${at}: the default after "|" must be 1 to ${MAX_DEFAULT_LENGTH} characters of text with no braces or "|".`);
    }
    parts.push({ kind: "tag", tag: fallback === null ? name : `${name}|${fallback}`, name, fallback });
    i = close + 2;
  }
  return parts;
}

// The checks every value from the contact or the plugin passes, whatever
// placeholder it fills. `what` names it in the refusal.
export function valueProblem(value: string, what: string): string | null {
  if (value.length > MAX_VALUE_LENGTH) return `${what} is longer than ${MAX_VALUE_LENGTH} characters.`;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value) || hiddenChars(value, { newlines: false }).length) return `${what} has a line break, a control character or a hidden character; a value is one line of plain text.`;
  return null;
}

// Text a mail client or phone turns into a link or an address: a URI
// scheme, "www.", an email address, or a domain name (letters after the last
// dot). Applied to each run of text between spaces that holds part of a
// value, so neither a value nor a value next to template text forms one.
const LINKISH: RegExp[] = [
  /[A-Za-z][A-Za-z0-9+.-]*:\/\//,
  /(?:^|[^A-Za-z0-9])(?:mailto|tel|sms|javascript|data|vbscript|file|ftp|news|callto|skype|whatsapp):/i,
  /(?:^|[^A-Za-z0-9])www\./i,
  /[^\s@]@[^\s@]/,
  // Any script: café.example and the like are domain names too.
  /[\p{L}\p{N}\p{M}-]\.\p{L}[\p{L}\p{M}]{1,62}(?![\p{L}\p{N}\p{M}])/u,
];
// Compatibility-normalized first, so a fullwidth "@" (U+FF20) or full stop
// (U+FF0E) counts as the ASCII one a mail client may treat it as; U+3002 and
// U+FF61 are full stops NFKC leaves alone (issue #190).
export const looksLikeLink = (run: string): boolean => {
  const n = run.normalize("NFKC").replace(/[\u3002\uFF61]/g, ".");
  return LINKISH.some((r) => r.test(n));
};

type Resolved = { value: string; source: VarSource };

// Renders one field. `resolve` answers a placeholder (or throws); `linkSafe`
// sources are checked against forming links. Returns the text and the
// placeholders in the order they first appear.
function renderField(parts: Part[], field: string, resolve: (p: Extract<Part, { kind: "tag" }>) => Resolved, vars: Map<string, TemplateVar>): string {
  let out = "";
  // Spans of `out` that came from the contact or the plugin.
  const spans: { from: number; to: number; tag: string }[] = [];
  for (const p of parts) {
    if (p.kind === "text") {
      out += p.text;
      continue;
    }
    const r = resolve(p);
    if (!vars.has(p.tag)) vars.set(p.tag, { tag: p.tag, name: p.name, value: r.value, source: r.source });
    if ((r.source === "contact" || r.source === "plugin") && r.value !== "") spans.push({ from: out.length, to: out.length + r.value.length, tag: p.tag });
    out += r.value;
  }
  // Each run of non-space text that holds part of a value.
  for (const s of spans) {
    let a = s.from;
    let b = s.to;
    while (a > 0 && !/\s/.test(out[a - 1])) a--;
    while (b < out.length && !/\s/.test(out[b])) b++;
    // The refusal names the placeholder only, never the text: a contact's
    // name must not reach a plugin that has no right to read it.
    if (out.slice(a, b).split(/\s+/).some(looksLikeLink)) {
      throw new LinkError(`${field}: the value of {{ ${s.tag.split("|")[0]} }} would be part of a link or an address. A value never goes into a link: put links in the template text, with a space between them and any placeholder.`, s.tag);
    }
  }
  return out;
}

// The kernel's answer to each placeholder, from the contact, the business
// settings and the plugin's values.
// Issue #190: a value that fails the rules is replaced by the placeholder's
// default; only a placeholder with no default refuses the message. `bad`
// holds the plugin's values that failed (renderTemplate), by key.
function contextResolver(ctx: RenderContext, bad: ReadonlyMap<string, string>) {
  return (p: Extract<Part, { kind: "tag" }>): Resolved => {
    const or = (value: string | null | undefined, source: VarSource, missing: string): Resolved => {
      if (value !== null && value !== undefined && value !== "") return { value, source };
      if (p.fallback !== null) return { value: p.fallback, source: "default" };
      throw new TemplateError(`${missing} Give a default, for example {{ ${p.name} | there }}.`);
    };
    if (p.name.startsWith("contact.fields.")) {
      const key = p.name.slice("contact.fields.".length);
      if (!ctx.fields || !Object.prototype.hasOwnProperty.call(ctx.fields, key)) throw new TemplateError(`{{ ${p.name} }}: ${key} is not one of this plugin's contact fields (manifest contactFields).`);
      const value = ctx.fields[key];
      if (value) {
        const bad = valueProblem(value, `The contact field ${key}, used by {{ ${p.name} }},`);
        if (bad) throw new TemplateError(bad);
      }
      return or(value, "contact", `The contact has no value for ${key}, used by {{ ${p.name} }}.`);
    }
    if (p.name === "contact.name" || p.name === "contact.firstName") {
      const full = ctx.contact.name?.trim() ?? "";
      const value = p.name === "contact.name" ? full : (full.split(/\s+/)[0] ?? "");
      if (value !== "") {
        const problem = valueProblem(value, `The contact's name, used by {{ ${p.name} }},`);
        if (problem) {
          if (p.fallback !== null) return { value: p.fallback, source: "default" };
          throw new TemplateError(problem);
        }
      }
      return or(value, "contact", `The contact has no name, used by {{ ${p.name} }}.`);
    }
    if (p.name === "business.name" || p.name === "business.address") {
      if (!ctx.business && p.fallback === null) throw new TemplateError(`{{ ${p.name} }}: the business name and address are not set yet (an Owner sets them in Settings, Business).`);
      return or(ctx.business ? ctx.business[p.name === "business.name" ? "name" : "address"] : null, "business", "");
    }
    const key = p.name.slice("values.".length);
    if (!Object.prototype.hasOwnProperty.call(ctx.values, key)) throw new TemplateError(`{{ ${p.name} }}: no value named ${key} was given in values.`);
    const problem = bad.get(key);
    if (problem !== undefined) {
      if (p.fallback !== null) return { value: p.fallback, source: "default" };
      throw new TemplateError(problem);
    }
    return or(ctx.values[key], "plugin", `{{ ${p.name} }}: the value ${key} is empty.`);
  };
}

export type Rendered = { subject?: string; body: string; vars: TemplateVar[] };

function renderWith(template: MessageTemplate, resolve: (p: Extract<Part, { kind: "tag" }>) => Resolved): Rendered {
  // A placeholder whose value would form a link, and that has a default, uses
  // the default in the subject and the body alike (one value per placeholder,
  // as the card re-renders it); with no default the refusal stands.
  const useDefault = new Set<string>();
  const pick = (p: Extract<Part, { kind: "tag" }>): Resolved => (useDefault.has(p.tag) ? { value: p.fallback!, source: "default" } : resolve(p));
  for (;;) {
    const vars = new Map<string, TemplateVar>();
    try {
      const subject = template.subject === undefined ? undefined : renderField(parseTemplate(template.subject, "subject"), "subject", pick, vars);
      const body = renderField(parseTemplate(template.body, "body"), "body", pick, vars);
      return { ...(subject !== undefined ? { subject } : {}), body, vars: [...vars.values()] };
    } catch (err) {
      const tag = err instanceof LinkError ? err.tag : null;
      if (tag === null || useDefault.has(tag) || !tag.includes("|")) throw err;
      useDefault.add(tag);
    }
  }
}

// Checks the plugin's values, then renders. Throws TemplateError with a
// plain reason for anything it refuses. Shapes and sizes of the template
// itself are the caller's (notify.ts) checks.
export function renderTemplate(template: MessageTemplate, ctx: RenderContext): Rendered {
  const keys = Object.keys(ctx.values);
  const bad = new Map<string, string>();
  if (keys.length > MAX_TEMPLATE_VALUES) throw new TemplateError(`values has more than ${MAX_TEMPLATE_VALUES} entries.`);
  for (const k of keys) {
    if (!VALUE_KEY.test(k)) throw new TemplateError(`values: "${k.slice(0, 60)}" is not a value name (a letter, then letters, digits or _; at most 40).`);
    const v = ctx.values[k];
    if (typeof v !== "string") throw new TemplateError(`values.${k} must be a string.`);
    const problem = valueProblem(v, `values.${k}`);
    if (problem) bad.set(k, problem);
  }
  if (template.subject !== undefined && /[\r\n]/.test(template.subject)) throw new TemplateError("subject: a subject is one line.");
  const r = renderWith(template, contextResolver(ctx, bad));
  // A bad value no placeholder asked for is still refused, as before: a
  // default replaces a bad value only where one is used.
  const asked = new Set(r.vars.map((v) => v.name));
  for (const [k, problem] of bad) if (!asked.has(`values.${k}`)) throw new TemplateError(problem);
  // The rendered text has a message's limits too.
  if (r.body === "" || r.body.length > 10_000) throw new TemplateError("the rendered body must be 1 to 10000 characters.");
  if (r.subject !== undefined && r.subject.length > 200) throw new TemplateError("the rendered subject is longer than 200 characters.");
  return r;
}

// What a plugin is told when its template is refused, in the kernel and in
// a preview alike.
export const templateRefusal = (err: TemplateError): string => `The template was not used: ${err.message} Nothing was queued.`;

// Contract 0.4: a message written from a template needs a 0.4 bundle. Null
// when the message may go on. The kernel's stub and the preview's both ask.
export function templateVersionProblem(contractVersion: string | undefined, message: unknown): string | null {
  if (typeof message !== "object" || message === null || !("template" in message || "values" in message)) return null;
  const minor = Number(String(contractVersion ?? "0.0").split(".")[1]);
  return minor >= 4 ? null : 'A message written from a template (template and values) is new in contract 0.4; set "contractVersion": "0.4" in manifest.json and ui.json. Nothing was queued.';
}

// The template and values of a NOTIFY.contact message, checked for shape,
// or null for a plain message. The template's text has a message's limits.
export function readTemplateMessage(message: Record<string, unknown>): { template: MessageTemplate; values: Record<string, string> } | null {
  if (message.template === undefined) {
    if (message.values !== undefined) throw new TemplateError("values go with a template; a message without one has no placeholders.");
    return null;
  }
  if (message.body !== undefined || message.subject !== undefined) throw new TemplateError("a message has either body and subject or a template, not both.");
  const t = message.template;
  if (typeof t !== "object" || t === null || Array.isArray(t)) throw new TemplateError("template must be an object with body and an optional subject.");
  for (const k of Object.keys(t)) if (k !== "body" && k !== "subject") throw new TemplateError(`unknown field template.${k.slice(0, 60)}.`);
  const { body, subject } = t as { subject?: unknown; body?: unknown };
  if (typeof body !== "string" || body === "" || body.length > 10_000) throw new TemplateError("template.body must be 1 to 10000 characters.");
  if (subject !== undefined && (typeof subject !== "string" || subject.length > 200)) throw new TemplateError("template.subject must be at most 200 characters.");
  if (message.channel === "sms" && subject !== undefined) throw new TemplateError("an sms has no subject.");
  const v = message.values ?? {};
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new TemplateError("values must be an object of strings.");
  return { template: { body, ...(subject !== undefined ? { subject: subject as string } : {}) }, values: v as Record<string, string> };
}

// The approval card's check: the template rendered again from the stored
// placeholder values, or null when they do not cover it. The card offers
// Approve only when this equals the stored message.
export function renderFromVars(template: MessageTemplate, vars: readonly TemplateVar[]): { subject?: string; body: string } | null {
  const byTag = new Map(vars.map((v) => [v.tag, v]));
  try {
    const r = renderWith(template, (p) => {
      const v = byTag.get(p.tag);
      if (!v || v.name !== p.name) throw new TemplateError("missing");
      return { value: v.value, source: v.source };
    });
    return { ...(r.subject !== undefined ? { subject: r.subject } : {}), body: r.body };
  } catch {
    return null;
  }
}
