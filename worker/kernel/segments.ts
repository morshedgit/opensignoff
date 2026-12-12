// Segments: saved filters over contacts (issue #158, contract 0.4;
// docs/kernel.md section 24). The rule language and its words are
// src/shell/segment-rule.ts (pure, shared with the shell); this module stores
// rules and evaluates them.
//
// The kernel's part is the smallest hook (CLAUDE.md section 7, 2026-12-11):
// a segment is only a stored rule, and the kernel evaluates it so that
// - a plugin's segment cannot read more than its scopes allow
//   (pluginRuleProblems), and
// - the count an approver sees for a send to a segment (#160) is the count
//   that can be sent: `audience` applies the send path's own checks (an
//   address for the channel, the suppression list, the do-not-contact list,
//   consent) with the same functions, and reports what each one excluded.
// Editors and screens beyond a simple form stay in plugins.
//
// Bounded cost: parameterized SQL only (no plugin code, every name and value
// a bind, at most RULE_LIMITS.clauses clauses of a few binds each); a count
// stops at MAX_COUNT; anything that checks consent reads at most
// MAX_EVALUATE contacts and refuses a rule that matches more ("too broad")
// rather than report a cut-off count as a count.
//
// Nothing about contacts is stored: no membership cache, no address in a
// rule. A segment is evaluated when it is read.
import { BY_USER_MCP, decide, type Channel, type ConsentRow } from "./consent.ts";
import { listForms } from "./do-not-contact.ts";
import { sha256, type KernelEnv } from "./env.ts";
import { defaultCountryCode } from "./phone.ts";
import { installedPlugins } from "./registry.ts";
import { database } from "./schema.ts";
import { addressFingerprint, normalizeAddress, suppressionAddresses } from "./suppression.ts";
import type { Manifest } from "../../contract/v0/validate.ts";
import { consentChannel, describeRule, pluginRuleProblems, readRule, ruleProblems, SEGMENT_NAME_MAX, type FieldDecl, type SegmentChannel, type SegmentClause, type SegmentRule } from "../../src/shell/segment-rule.ts";

// A plain count (no consent check) stops here.
export const MAX_COUNT = 100_000;
// Contacts checked one by one (consent, suppression, do-not-contact).
export const MAX_EVALUATE = 10_000;
// Saved segments: in the workspace, and made by one plugin.
export const MAX_SEGMENTS = 200;
export const MAX_PLUGIN_SEGMENTS = 50;
// Contacts per page of members, and in a sample.
export const MAX_PAGE = 100;
export const SAMPLE_SIZE = 5;
// Contacts per statement when checking addresses and consent (one JSON
// bind through json_each, so D1's 100 bound values are not a limit).
const CHUNK = 500;

export class SegmentInputError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join(" "));
    this.problems = problems;
  }
}
// The rule matches more contacts than the kernel will check or count.
export class SegmentTooBroad extends Error {}

export type Segment = {
  id: string;
  name: string;
  rule: SegmentRule;
  // The plugin that made it, or null when a workspace user did.
  plugin: string | null;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
};

type SegmentRow = { id: string; name: string; rule: string; plugin: string | null; created_by: string | null; updated_by: string | null; created_at: string; updated_at: string };
const toSegment = (r: SegmentRow): Segment => ({ id: r.id, name: r.name, rule: JSON.parse(r.rule) as SegmentRule, plugin: r.plugin, createdBy: r.created_by, updatedBy: r.updated_by, createdAt: r.created_at, updatedAt: r.updated_at });

export { pluginRuleProblems };

// ---------------------------------------------------------------------------
// Fields and rule checks
// ---------------------------------------------------------------------------

export type FieldInfo = FieldDecl & { key: string; plugin: string; displayName: string; name: string; title: string };

// Every field an installed plugin declares, by "<plugin>.<name>". A field of
// an uninstalled plugin is not here, so a rule naming it is refused (its
// values are not read; docs/kernel.md section 22).
export async function installedFields(env: KernelEnv): Promise<Map<string, FieldInfo>> {
  const out = new Map<string, FieldInfo>();
  for (const p of await installedPlugins(env)) {
    for (const d of p.manifest.contactFields ?? []) {
      out.set(`${p.name}.${d.name}`, { key: `${p.name}.${d.name}`, plugin: p.name, displayName: p.displayName, name: d.name, title: d.title, type: d.type, ...(d.options ? { options: d.options } : {}) });
    }
  }
  return out;
}

// Reads and checks a rule against the installed fields. Throws
// SegmentInputError with every problem.
export async function checkRule(env: KernelEnv, input: unknown, fields?: Map<string, FieldInfo>): Promise<SegmentRule> {
  const read = readRule(input);
  if (!read.rule) throw new SegmentInputError(read.problems);
  const f = fields ?? (await installedFields(env));
  const problems = ruleProblems(read.rule, (k) => f.get(k) ?? null);
  if (problems.length) throw new SegmentInputError(problems);
  return read.rule;
}

// The rule in words with field titles ("Nail shade (Salon walk-ins)").
export async function describe(env: KernelEnv, rule: SegmentRule, fields?: Map<string, FieldInfo>): Promise<string[]> {
  const f = fields ?? (await installedFields(env));
  return describeRule(rule, (k) => {
    const x = f.get(k);
    return x ? `${x.title} (${x.displayName})` : null;
  });
}

// ---------------------------------------------------------------------------
// SQL: every clause but consent
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

// The WHERE clause over `contacts c` and its binds. `fields` gives each field
// clause its declared type (checkRule already refused an unknown one).
function compile(rule: SegmentRule, fields: Map<string, FieldInfo>, now: number): { where: string; binds: unknown[] } {
  const parts: string[] = [];
  const binds: unknown[] = [];
  for (const c of rule.all) {
    const sql = clauseSql(c, fields, now, binds);
    if (sql === null) continue;
    parts.push("not" in c && c.not ? `NOT (${sql})` : `(${sql})`);
  }
  return { where: parts.length ? parts.join(" AND ") : "1", binds };
}

function clauseSql(c: SegmentClause, fields: Map<string, FieldInfo>, now: number, binds: unknown[]): string | null {
  switch (c.type) {
    case "consent":
      return null;
    case "tag":
      binds.push(c.tag);
      return "EXISTS (SELECT 1 FROM contact_tags g WHERE g.contact_id = c.id AND g.tag = ?)";
    case "has":
      return c.address === "email" ? "c.email IS NOT NULL AND c.email <> ''" : "c.phone IS NOT NULL AND c.phone <> ''";
    case "event": {
      const base = "SELECT 1 FROM timeline t WHERE t.contact_id = c.id AND t.source = ? AND t.kind = ?";
      if (c.when === "ever") {
        binds.push(c.source, c.kind);
        return `EXISTS (${base})`;
      }
      const cutoff = new Date(now - c.days! * DAY_MS).toISOString();
      if (c.when === "withinDays") {
        binds.push(c.source, c.kind, cutoff);
        return `EXISTS (${base} AND t.at >= ?)`;
      }
      binds.push(c.source, c.kind, c.source, c.kind, cutoff);
      return `EXISTS (${base}) AND NOT EXISTS (${base} AND t.at >= ?)`;
    }
    case "field": {
      const f = fields.get(c.field)!;
      binds.push(f.plugin, f.name, f.type);
      const base = "SELECT 1 FROM contact_field_values v WHERE v.contact_id = c.id AND v.plugin = ? AND v.field = ? AND v.type = ?";
      const num = f.type === "number" || f.type === "boolean";
      let cond: string;
      switch (c.op) {
        case "set":
          // A choice no longer among the options is not read (section 22).
          if (f.type === "choice") {
            binds.push(JSON.stringify(f.options ?? []));
            cond = "v.text_value IN (SELECT value FROM json_each(?))";
          } else cond = num ? "v.num_value IS NOT NULL" : "v.text_value IS NOT NULL";
          break;
        case "is":
          binds.push(f.type === "boolean" ? (c.value ? 1 : 0) : c.value);
          cond = num ? "v.num_value = ?" : "v.text_value = ?";
          break;
        case "in":
          binds.push(JSON.stringify(c.values ?? []));
          cond = "v.text_value IN (SELECT value FROM json_each(?))";
          break;
        case "lt":
        case "lte":
        case "gt":
        case "gte":
          binds.push(c.value);
          cond = `v.num_value ${{ lt: "<", lte: "<=", gt: ">", gte: ">=" }[c.op]} ?`;
          break;
        case "before":
          binds.push(c.value);
          cond = "v.text_value < ?";
          break;
        case "after":
          binds.push(c.value);
          cond = "v.text_value > ?";
          break;
        case "olderThanDays":
          binds.push(isoDay(now - c.days! * DAY_MS));
          cond = "v.text_value < ?";
          break;
        default:
          // withinDays: from N days ago up to today.
          binds.push(isoDay(now - c.days! * DAY_MS), isoDay(now));
          cond = "v.text_value >= ? AND v.text_value <= ?";
      }
      return `EXISTS (${base} AND ${cond})`;
    }
  }
}

// Contact ids matching every clause but consent, in id order, after `after`.
async function matchIds(env: KernelEnv, rule: SegmentRule, fields: Map<string, FieldInfo>, now: number, o: { after?: string; limit: number }): Promise<string[]> {
  const { where, binds } = compile(rule, fields, now);
  const db = await database(env);
  const rows = await db
    .prepare(`SELECT c.id FROM contacts c WHERE ${where}${o.after !== undefined ? " AND c.id > ?" : ""} ORDER BY c.id LIMIT ?`)
    .bind(...binds, ...(o.after !== undefined ? [o.after] : []), o.limit)
    .all<{ id: string }>();
  return rows.results.map((r) => r.id);
}

async function countMatched(env: KernelEnv, rule: SegmentRule, fields: Map<string, FieldInfo>, now: number): Promise<number> {
  const { where, binds } = compile(rule, fields, now);
  const db = await database(env);
  const r = await db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM contacts c WHERE ${where} LIMIT ?)`).bind(...binds, MAX_COUNT + 1).first<{ n: number }>();
  const n = r?.n ?? 0;
  if (n > MAX_COUNT) throw new SegmentTooBroad(`This rule matches more than ${MAX_COUNT.toLocaleString("en-US")} contacts, the most a segment counts. Add a clause to narrow it.`);
  return n;
}

async function candidates(env: KernelEnv, rule: SegmentRule, fields: Map<string, FieldInfo>, now: number): Promise<string[]> {
  const ids = await matchIds(env, rule, fields, now, { limit: MAX_EVALUATE + 1 });
  if (ids.length > MAX_EVALUATE) {
    throw new SegmentTooBroad(
      `This rule matches more than ${MAX_EVALUATE.toLocaleString("en-US")} contacts, the most whose consent and addresses the kernel checks at once. Add a clause to narrow it.`,
    );
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Sendability: the send path's checks, for many contacts at once
// ---------------------------------------------------------------------------

// Why a contact cannot get a marketing message on the channel, in the order
// notify.ts prepareContactMessage checks it: an address (for text messages,
// one in full international form), the suppression list, then consent
// (consent.ts consentFor: the do-not-contact list first, then decide).
export type Exclusion = "noAddress" | "suppressed" | "doNotContact" | "none" | "withdrawn" | "pending" | "expired";
export type Excluded = { noAddress: number; suppressed: number; doNotContact: number; noConsent: { none: number; withdrawn: number; pending: number; expired: number } };
const emptyExcluded = (): Excluded => ({ noAddress: 0, suppressed: 0, doNotContact: 0, noConsent: { none: 0, withdrawn: 0, pending: 0, expired: 0 } });

const chunks = <T>(xs: readonly T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

// For each id: null when a marketing message on `channel` may be queued for
// it now, else why not. Same functions as the send path (suppression.ts
// suppressionAddresses and addressFingerprint, do-not-contact.ts listForms,
// consent.ts decide), batched: a few statements per CHUNK contacts.
// `recorders` (issue #160), when given, gets for each sendable id the
// workspace user who recorded the consent it relies on (null for none), and
// whether they did it through an MCP client (issue #214).
// `stopped` (issue #221), when given, gets every id whose own records say
// the person asked to stop on the channel and no express consent has lifted
// that (decide, over the rows read here anyway), whatever the address and
// the two lists say. A spam complaint and a STOP reply write a stop and a
// suppression entry, and the list is checked first, so the answer alone
// says "suppressed" for them.
export type ConsentRecorder = { userId: string | null; throughMcp: boolean };
export async function sendability(env: KernelEnv, ids: readonly string[], channel: Channel, now = Date.now(), recorders?: Map<string, ConsentRecorder>, stopped?: Set<string>): Promise<Map<string, Exclusion | null>> {
  const out = new Map<string, Exclusion | null>();
  if (ids.length === 0) return out;
  const db = await database(env);
  const cc = channel === "sms" ? await defaultCountryCode(env) : null;
  for (const part of chunks(ids, CHUNK)) {
    const json = JSON.stringify(part);
    const contacts = (await db.prepare("SELECT id, email, phone FROM contacts WHERE id IN (SELECT value FROM json_each(?))").bind(json).all<{ id: string; email: string | null; phone: string | null }>()).results;
    const addr = new Map<string, string>();
    for (const c of contacts) {
      const a = channel === "email" ? c.email : c.phone;
      if (!a || (channel === "sms" && normalizeAddress("sms", a, cc) === null)) out.set(c.id, "noAddress");
      else addr.set(c.id, a);
    }
    // A contact deleted since it matched: no address.
    for (const id of part) if (!out.has(id) && !addr.has(id)) out.set(id, "noAddress");
    // Fingerprints: the suppression list's, and the do-not-contact list's
    // (the same keyed HMAC over more forms of a phone number).
    const fp = new Map<string, Promise<string>>();
    const fingerprint = (a: string) => {
      let p = fp.get(a);
      if (!p) fp.set(a, (p = addressFingerprint(env, channel, a)));
      return p;
    };
    const supFps = new Map<string, string[]>();
    const dncFps = new Map<string, string[]>();
    for (const [id, a] of addr) {
      supFps.set(id, await Promise.all(suppressionAddresses(channel, a, cc).map(fingerprint)));
      dncFps.set(id, await Promise.all(listForms(channel, a, cc).map(fingerprint)));
    }
    const allSup = [...new Set([...supFps.values()].flat())];
    const allDnc = [...new Set([...dncFps.values()].flat())];
    const suppressed = new Set<string>();
    for (const c of chunks(allSup, CHUNK)) {
      for (const r of (await db.prepare("SELECT fingerprint FROM suppressions WHERE channel = ? AND removed_at IS NULL AND fingerprint IN (SELECT value FROM json_each(?))").bind(channel, JSON.stringify(c)).all<{ fingerprint: string }>()).results) suppressed.add(r.fingerprint);
    }
    const listed = new Set<string>();
    for (const c of chunks(allDnc, CHUNK)) {
      for (const r of (await db.prepare("SELECT fingerprint FROM do_not_contact WHERE channel = ? AND fingerprint IN (SELECT value FROM json_each(?))").bind(channel, JSON.stringify(c)).all<{ fingerprint: string }>()).results) listed.add(r.fingerprint);
    }
    const rows = (await db.prepare("SELECT * FROM contact_consents WHERE purpose = 'marketing' AND channel = ? AND contact_id IN (SELECT value FROM json_each(?))").bind(channel, json).all<ConsentRow>()).results;
    const byContact = new Map<string, ConsentRow[]>();
    for (const r of rows) byContact.set(r.contact_id, [...(byContact.get(r.contact_id) ?? []), r]);
    for (const id of addr.keys()) {
      // Any active entry stops a marketing message (suppression.ts
      // activeSuppression with purpose "marketing").
      if (supFps.get(id)!.some((f) => suppressed.has(f))) out.set(id, "suppressed");
      else if (dncFps.get(id)!.some((f) => listed.has(f))) out.set(id, "doNotContact");
      else {
        const d = decide(byContact.get(id) ?? [], now);
        out.set(id, d.valid ? null : d.status === "do_not_contact" ? "doNotContact" : d.status);
        if (d.valid && recorders) recorders.set(id, { userId: d.recordedBy?.userId ?? null, throughMcp: d.how === BY_USER_MCP });
      }
    }
    if (stopped) {
      for (const id of part) {
        const d = decide(byContact.get(id) ?? [], now);
        if (!d.valid && d.status === "withdrawn") stopped.add(id);
      }
    }
  }
  return out;
}

// The Contacts list in the app (issue #221): for each contact, the channels
// a marketing message may be queued on now (sendability, so the send path's
// own checks), and whether the person asked to stop on at least one channel
// (decide over the contact's own records). A few statements per channel for
// the whole list, none per contact. Not for plugins: a plugin gets a
// segment's count and never one contact's consent.
export type MarketingSummary = { channels: Channel[]; withdrawn: boolean };
export async function marketingSummary(env: KernelEnv, ids: readonly string[], now = Date.now()): Promise<Map<string, MarketingSummary>> {
  const stopped = new Set<string>();
  const email = await sendability(env, ids, "email", now, undefined, stopped);
  const sms = await sendability(env, ids, "sms", now, undefined, stopped);
  return new Map(ids.map((id) => [id, { channels: [...(email.get(id) === null ? ["email" as const] : []), ...(sms.get(id) === null ? ["sms" as const] : [])], withdrawn: stopped.has(id) }]));
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

export type Audience = {
  channel: SegmentChannel;
  // Contacts matching every clause but consent.
  matched: number;
  // Of those, the ones a marketing message on the channel may go to now.
  sendable: number;
  excluded: Excluded;
};
export type SegmentCount = {
  // Contacts in the segment: every clause, consent included.
  count: number;
  audience: Audience | null;
  evaluatedAt: string;
};

function tally(ids: readonly string[], why: Map<string, Exclusion | null>): { sendable: string[]; excluded: Excluded } {
  const excluded = emptyExcluded();
  const sendable: string[] = [];
  for (const id of ids) {
    // A contact gone since it matched counts as having no address.
    const w = why.has(id) ? (why.get(id) as Exclusion | null) : "noAddress";
    if (w === null) sendable.push(id);
    else if (w === "noAddress" || w === "suppressed" || w === "doNotContact") excluded[w]++;
    else excluded.noConsent[w]++;
  }
  return { sendable, excluded };
}

// The rule's channel for an audience: its consent clause, or the one asked
// for. A rule asking consent on one channel is not counted for the other.
function audienceChannel(rule: SegmentRule, asked: SegmentChannel | undefined): SegmentChannel | null {
  const own = consentChannel(rule);
  if (own && asked && own !== asked) throw new SegmentInputError([`The rule asks for consent to ${own === "sms" ? "text messages" : "email"}; count it for that channel.`]);
  return own ?? asked ?? null;
}

// Counts a rule (checked again here: a saved rule may name a field whose
// plugin was uninstalled or retyped since). With a channel (or a consent clause), also who of
// the matched contacts may get a marketing message there, and why the rest
// may not.
export async function countRule(env: KernelEnv, input: unknown, o: { channel?: SegmentChannel; now?: number } = {}): Promise<SegmentCount> {
  const now = o.now ?? Date.now();
  const fields = await installedFields(env);
  const rule = await checkRule(env, input, fields);
  const channel = audienceChannel(rule, o.channel);
  const evaluatedAt = new Date(now).toISOString();
  if (!channel) return { count: await countMatched(env, rule, fields, now), audience: null, evaluatedAt };
  const ids = await candidates(env, rule, fields, now);
  const { sendable, excluded } = tally(ids, await sendability(env, ids, channel, now));
  const hasConsent = consentChannel(rule) !== null;
  return { count: hasConsent ? sendable.length : ids.length, audience: { channel, matched: ids.length, sendable: sendable.length, excluded }, evaluatedAt };
}

// One page of a rule's contacts, in id order. With a consent
// clause, only those who may get marketing on its channel.
export async function memberIds(env: KernelEnv, input: unknown, o: { after?: string; limit?: number; now?: number } = {}): Promise<{ ids: string[]; next: string | null }> {
  const now = o.now ?? Date.now();
  const limit = Math.min(Math.max(1, o.limit ?? 50), MAX_PAGE);
  const fields = await installedFields(env);
  const rule = await checkRule(env, input, fields);
  const channel = consentChannel(rule);
  let ids: string[];
  if (!channel) ids = await matchIds(env, rule, fields, now, { ...(o.after !== undefined ? { after: o.after } : {}), limit: limit + 1 });
  else {
    const all = await candidates(env, rule, fields, now);
    const why = await sendability(env, all, channel, now);
    ids = all.filter((id) => why.get(id) === null && (o.after === undefined || id > o.after)).slice(0, limit + 1);
  }
  const more = ids.length > limit;
  const page = ids.slice(0, limit);
  return { ids: page, next: more ? page[page.length - 1] : null };
}

// For a send to a segment (issue #160). The rule as checked now, its words,
// and every contact a marketing message on `channel` may go to now, in id
// order, with what was left out and why; `digest` is a SHA-256 over the
// rule, the channel and the ids, so a ticket can carry the frozen list and
// prove it is unchanged. Recommended use (docs/kernel.md section 24):
// resolve once when the ticket is made, store the ids with the ticket, show
// the count, the exclusions and a sample, and at send time check each
// frozen recipient again (the list can only shrink; nobody the approver did
// not see is added).
// `consentRecorders` (issue #160): the workspace users who recorded the
// consent some recipient relies on, so a Marketer among them does not
// approve the send (approvals.ts recordedOwnConsent).
// `throughMcp` (issue #214): for each contact whose consent a workspace user
// recorded through an MCP client, that user, so the card can say how many
// recipients that is and by whom (campaigns.ts).
export type ResolvedAudience = {
  rule: SegmentRule;
  description: string[];
  channel: SegmentChannel;
  contactIds: string[];
  matched: number;
  excluded: Excluded;
  evaluatedAt: string;
  digest: string;
  consentRecorders: string[];
  throughMcp: Map<string, string>;
};
export async function resolveAudience(env: KernelEnv, input: unknown, channel: SegmentChannel, now = Date.now()): Promise<ResolvedAudience> {
  const fields = await installedFields(env);
  const rule = await checkRule(env, input, fields);
  audienceChannel(rule, channel);
  const ids = await candidates(env, rule, fields, now);
  const recorders = new Map<string, ConsentRecorder>();
  const { sendable, excluded } = tally(ids, await sendability(env, ids, channel, now, recorders));
  const digest = await sha256(JSON.stringify({ rule, channel, contactIds: sendable }));
  const consentRecorders = [...new Set(sendable.map((id) => recorders.get(id)?.userId).filter((u): u is string => typeof u === "string"))].sort();
  const throughMcp = new Map<string, string>();
  for (const id of sendable) {
    const r = recorders.get(id);
    if (r?.throughMcp && r.userId !== null) throughMcp.set(id, r.userId);
  }
  return { rule, description: await describe(env, rule, fields), channel, contactIds: sendable, matched: ids.length, excluded, evaluatedAt: new Date(now).toISOString(), digest, consentRecorders, throughMcp };
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

export type SegmentAuthor = { kind: "user"; userId: string } | { kind: "plugin"; manifest: Pick<Manifest, "name" | "scopes"> };

function checkName(v: unknown): string {
  if (typeof v !== "string" || v.trim() === "" || v.trim().length > SEGMENT_NAME_MAX) throw new SegmentInputError([`name must be 1 to ${SEGMENT_NAME_MAX} characters`]);
  return v.trim();
}

export async function listSegments(env: KernelEnv): Promise<Segment[]> {
  const db = await database(env);
  return (await db.prepare("SELECT * FROM segments ORDER BY name, id").all<SegmentRow>()).results.map(toSegment);
}

export async function getSegment(env: KernelEnv, id: unknown): Promise<Segment | null> {
  if (typeof id !== "string" || id === "") return null;
  const db = await database(env);
  const r = await db.prepare("SELECT * FROM segments WHERE id = ?").bind(id).first<SegmentRow>();
  return r ? toSegment(r) : null;
}

// Creates a segment, or with `id` changes one. A workspace user (the API
// lets Owners and Marketers) changes only segments made by users; a plugin
// only its own. Throws SegmentInputError, or returns null for an unknown id.
export async function saveSegment(env: KernelEnv, input: unknown, by: SegmentAuthor): Promise<Segment | null> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new SegmentInputError(["a segment is { name, rule } (and id to change one)"]);
  const i = input as Record<string, unknown>;
  const extra = Object.keys(i).filter((k) => !["id", "name", "rule"].includes(k));
  if (extra.length) throw new SegmentInputError([`unknown field ${extra.join(", ")}`]);
  const name = checkName(i.name);
  const rule = await checkRule(env, i.rule);
  if (by.kind === "plugin") {
    const p = pluginRuleProblems(by.manifest, rule);
    if (p.length) throw new SegmentInputError(p);
  }
  const plugin = by.kind === "plugin" ? by.manifest.name : null;
  const who = by.kind === "user" ? by.userId : null;
  const db = await database(env);
  const now = new Date().toISOString();
  if (i.id !== undefined) {
    const s = await getSegment(env, i.id);
    if (!s || s.plugin !== plugin) {
      if (s && by.kind === "user") throw new SegmentInputError([`This segment was made by the plugin ${s.plugin}; only it can change it. You can delete it.`]);
      return null;
    }
    await db.prepare("UPDATE segments SET name = ?, rule = ?, updated_by = ?, updated_at = ? WHERE id = ?").bind(name, JSON.stringify(rule), who, now, s.id).run();
    return getSegment(env, s.id);
  }
  const id = crypto.randomUUID();
  // The caps are checked in the insert itself, so two saves cannot both
  // take the last place.
  const r = await db
    .prepare(
      `INSERT INTO segments (id, name, rule, plugin, created_by, updated_by, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM segments) < ? AND (? IS NULL OR (SELECT COUNT(*) FROM segments WHERE plugin = ?) < ?)`,
    )
    .bind(id, name, JSON.stringify(rule), plugin, who, who, now, now, MAX_SEGMENTS, plugin, plugin, MAX_PLUGIN_SEGMENTS)
    .run();
  if ((r.meta.changes ?? 0) === 0) {
    throw new SegmentInputError([plugin ? `A plugin may keep at most ${MAX_PLUGIN_SEGMENTS} segments, and the workspace ${MAX_SEGMENTS}. Delete one first.` : `The workspace may keep at most ${MAX_SEGMENTS} segments. Delete one first.`]);
  }
  return getSegment(env, id);
}

// A workspace user may delete any segment; a plugin only its own. False
// when there is no such segment (or it is not the plugin's).
export async function deleteSegment(env: KernelEnv, id: unknown, by: { kind: "user" } | { kind: "plugin"; plugin: string }): Promise<boolean> {
  if (typeof id !== "string" || id === "") return false;
  const db = await database(env);
  const r =
    by.kind === "user"
      ? await db.prepare("DELETE FROM segments WHERE id = ?").bind(id).run()
      : await db.prepare("DELETE FROM segments WHERE id = ? AND plugin = ?").bind(id, by.plugin).run();
  return (r.meta.changes ?? 0) > 0;
}

// The segments a plugin made, when its data is deleted or a clean install
// starts (supervisor.ts, like the contact field values).
export async function deletePluginSegments(env: KernelEnv, plugin: string): Promise<number> {
  const db = await database(env);
  return (await db.prepare("DELETE FROM segments WHERE plugin = ?").bind(plugin).run()).meta.changes ?? 0;
}

// A segment as the API and MCP show it: name and rule are text a person or
// a plugin wrote, so they leave the kernel wrapped (contract section 8).
export function segmentView(s: Segment, description: string[]) {
  const source = s.plugin ? ("plugin" as const) : ("form" as const);
  return {
    id: s.id,
    name: { kind: "untrusted_text" as const, text: s.name, source },
    rule: { kind: "untrusted_data" as const, value: s.rule, source },
    description: description.map((text) => ({ kind: "untrusted_text" as const, text, source })),
    plugin: s.plugin,
    createdBy: s.createdBy,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}
