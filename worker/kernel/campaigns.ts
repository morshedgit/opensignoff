// Campaigns: one message to a segment with one sign-off (issue #160,
// contract 0.4; docs/kernel.md section 26). Owner decisions 2026-12-11
// (design review): Q7, Owners and Marketers approve campaigns (who asked
// does not matter, issue #213); Q8, at
// most `campaignRecipients` (default 2,000) recipients per campaign; Q9, an
// open-tracking pixel is a switch per campaign, off by default and shown on
// the card, with no click tracking.
//
// The kernel's hook is the smallest one that lets it show, and then perform,
// exactly what was approved:
// - An Owner or a Marketer writes the message (plain text, or a template
//   whose only blanks are the kernel's own: the contact's name and first
//   name, the business name and address) and picks a saved segment and a
//   channel, in the shell or over MCP. Plugins cannot make campaigns in this
//   version (docs/kernel.md section 26 says why).
// - When the ticket is made the segment is resolved once (segments.ts
//   resolveAudience: the send path's own checks) and the list is frozen in
//   D1: each recipient's id, the address and the name the approver is shown.
//   The message is rendered for every one of them then (a recipient the
//   template refuses is left out and counted). Nothing about a contact is in
//   the ticket itself.
// - The card shows the message rendered for a few recipients, the rule in
//   words, the frozen count and every exclusion by reason, the limit check,
//   the footer, the pixel switch and how many days the daily limit spreads
//   it over; its digest covers a hash of the frozen list.
// - Once approved, the every-minute cron sends to the frozen list, one
//   recipient at a time, each through deliverContactMessage (the address
//   still the frozen one, consent, the suppression and do-not-contact lists,
//   the footer's business, the daily sending limit), at most once per
//   campaign and contact. Nobody is ever added: the list can only shrink.
import { approvalQueue, CAMPAIGN_SCOPE, CORE_REQUESTER, type Approval } from "./approvals.ts";
import { checkEmailHtml, renderEmailHtml } from "./email-html.ts";
import type { PageAsset } from "./page-check.ts";
import { channelProblem, say } from "./gate.ts";
import { channelChoice } from "./providers.ts";
import { deleteThing, getThing, insertThing, StoreFull } from "./store.ts";
import { errorMessage, sha256, type KernelEnv } from "./env.ts";
import { getUser, listUsers } from "./identity.ts";
import { businessForTemplate, deliverContactMessage, footerFor, NO_SMS_BUSINESS, notifyUsers, resolveChannel, smsFooterFor, SMS_BODY_MAX, type StoredContactMessage, type StoredFooter } from "./notify.ts";
import { marketingSmsProblem } from "./providers.ts";
import { database } from "./schema.ts";
import { getSegment, resolveAudience, SegmentInputError, SegmentTooBroad, type Excluded } from "./segments.ts";
import { campaignRefusal, nextUtcDay, SendDeferred, sendingSettings } from "./send-limits.ts";
import { TemplateError, type MessageTemplate, type TemplateVar } from "../../src/shell/template.ts";
import { bad, CampaignInputError, classify, daysToSend, readCampaignMessage, renderFor } from "./campaign-rules.ts";
export { CAMPAIGN_BLANKS, CampaignInputError, classify, daysToSend, readCampaignMessage, renderFor, type Outcome } from "./campaign-rules.ts";
import type { SegmentRule } from "../../src/shell/segment-rule.ts";

export type CampaignState = "pending" | "sending" | "done" | "stopped" | "rejected" | "expired" | "withdrawn" | "failed";
export type RecipientStatus = "queued" | "sending" | "sent" | "skipped" | "failed" | "unknown" | "cancelled";

export const CAMPAIGN_NAME_MAX = 80;
// Campaigns waiting for sign-off at once, workspace-wide: each holds a frozen
// list of up to `campaignRecipients` rows.
export const MAX_PENDING_CAMPAIGNS = 20;
// Recipients rendered on the card.
export const CARD_SAMPLES = 3;
// Recipients per page of the list.
export const RECIPIENTS_PAGE = 100;
// Rows per insert statement (one JSON bind through json_each).
const CHUNK = 500;

// What a kernel.campaign ticket stores. No contact id, address or name: the
// frozen list is in campaign_recipients, so a contact deleted on request
// leaves no trace here and the ticket is not withdrawn for it (the list
// shrinks instead, and the card's digest changes).
export type CampaignRequest = {
  campaignId: string;
  name: string;
  channel: "email" | "sms";
  template: MessageTemplate;
  // The HTML version of an email written from a template thing (docs/store.md
  // section 6), frozen with the text; the store's template and its revision.
  html?: string;
  // Its images (docs/store.md section 6): each uploaded asset with the
  // SHA-256 of its bytes at the ask. Approval makes these public at
  // /_os/a/<id>, where `html` links them.
  images?: PageAsset[];
  // `html` with its look removed (email-html.ts), shown on the card under
  // the styled version. Older tickets have none.
  bareHtml?: string;
  templateRef?: { id: string; name: string; revision: number };
  // The campaign thing this send is for (older tickets have none).
  thingId?: string;
  segment: { id: string; name: string; rule: SegmentRule; description: string[] };
  audience: { recipients: number; matched: number; excluded: Excluded; templateRefused: number; evaluatedAt: string };
  // The business as it was when the list was frozen: the template's
  // business blanks are filled from it at send, and for an email the footer
  // shows it (a change refuses the send, as for one message).
  business: { name: string; address: string } | null;
  footer: StoredFooter | null;
  openTracking: boolean;
  // Users who recorded a consent some recipient relies on (kept on the
  // ticket; older cards read it).
  // Issue #214: of the frozen recipients, how many rely on consent a
  // workspace user recorded through an MCP client (consent.ts
  // recordThroughMcp), per recorder, as it was when the list was frozen. A
  // count, never a contact. Left out when there are none (and on tickets
  // made before this was added).
  consentThroughMcp?: { userId: string; recipients: number }[];
};

type CampaignRow = {
  id: string;
  approval_id: string | null;
  name: string;
  segment_id: string | null;
  channel: "email" | "sms";
  subject: string | null;
  body: string;
  open_tracking: number;
  state: CampaignState;
  reason: string | null;
  created_by: string;
  created_at: string;
  approved_by: string | null;
  approved_at: string | null;
  stopped_by: string | null;
  finished_at: string | null;
  waiting_until: string | null;
  failure_noticed: number;
};
type RecipientRow = { campaign_id: string; contact_id: string; address: string; name: string | null; status: RecipientStatus; reason: string | null; lease: string | null; provider_ref: string | null; at: string | null };

// ---------------------------------------------------------------------------
// The message
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Making a campaign (its ticket and frozen list)
// ---------------------------------------------------------------------------

export type CampaignInput = { name?: unknown; segmentId?: unknown; channel?: unknown; subject?: unknown; body?: unknown; openTracking?: unknown };
type Asked = { campaignId: string; thingId: string; ticket: { status: "pending_approval"; approvalId: string }; recipients: number };

// A campaign written inline (the older request): it becomes a campaign thing
// in the store, then is asked for like any campaign thing. `via`: "shell"
// records the person as run_by; "mcp" records them as requested_by. Neither
// stops them approving it (issue #213).
export async function createCampaign(env: KernelEnv, input: CampaignInput, by: { userId: string; via: "shell" | "mcp" }): Promise<Asked> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) bad("A campaign is { name, segmentId, channel, subject?, body, openTracking? }.");
  for (const k of Object.keys(input)) if (!["name", "segmentId", "channel", "subject", "body", "openTracking"].includes(k)) bad(`Unknown field ${k}.`);
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name === "" || name.length > CAMPAIGN_NAME_MAX || /[\r\n]/.test(name)) bad(`name must be one line of 1 to ${CAMPAIGN_NAME_MAX} characters.`);
  const channel = input.channel;
  if (channel !== "email" && channel !== "sms") bad("channel must be email or sms.");
  const ch = channel as "email" | "sms";
  if (input.openTracking !== undefined && typeof input.openTracking !== "boolean") bad("openTracking must be true or false.");
  const openTracking = input.openTracking === true;
  if (openTracking && ch !== "email") bad("Open tracking is for email only.");
  const template = readCampaignMessage(input, ch);
  const cp = await channelProblem(env, ch, "marketing");
  if (cp) throw new CampaignInputError(422, `campaign.${cp.code}`, say(cp, "created"));
  const segment = await getSegment(env, input.segmentId);
  if (!segment) throw new CampaignInputError(404, "segment.unknown", "No such segment.");
  let thing: Awaited<ReturnType<typeof insertThing>>;
  try {
    thing = await insertThing(env, {
    kind: "campaign",
    owner: "core",
    name,
    data: { channel: ch, segment: segment.id, ...(template.subject !== undefined ? { subject: template.subject } : {}), body: template.body, openTracking },
    by: by.userId,
    links: [{ field: "segment", to: segment.id }],
  });
  } catch (err) {
    if (err instanceof StoreFull) throw new CampaignInputError(409, "store.full", "There is no room for another campaign in the store. Delete old campaigns first. Nothing was created.");
    throw err;
  }
  try {
    return await sendCampaign(env, thing.id, by);
  } catch (err) {
    // Nothing was asked for: the inline campaign leaves nothing behind.
    await deleteThing(env, thing.id);
    throw err;
  }
}

// Asks for sign-off on a campaign thing (docs/store.md section 4): its
// message (from its template, or its own subject and body) is checked and
// frozen, its segment resolved once into the recipient list, and one
// kernel.campaign ticket made. A campaign thing has at most one send waiting
// or going at a time.
export async function sendCampaign(env: KernelEnv, thingId: string, by: { userId: string; via: "shell" | "mcp" }): Promise<Asked> {
  const thing = await getThing(env, thingId, "campaign");
  if (!thing) throw new CampaignInputError(404, "campaign.unknown", "No campaign has that id.");
  const d = thing.data;
  const name = thing.name.slice(0, CAMPAIGN_NAME_MAX);
  const ch = d.channel as "email" | "sms";
  const openTracking = d.openTracking === true && ch === "email";
  let template: MessageTemplate;
  let html: string | null = null;
  let images: PageAsset[] = [];
  let bareHtml: string | null = null;
  let templateRef: CampaignRequest["templateRef"];
  if (typeof d.template === "string") {
    const t = await getThing(env, d.template, "template");
    if (!t) throw new CampaignInputError(422, "template.unknown", "The campaign's template no longer exists. Nothing was created.");
    if (ch === "sms" && t.data.subject !== undefined) bad("A text message has no subject; this template has one.");
    template = readCampaignMessage({ subject: t.data.subject, body: t.data.text }, ch);
    if (ch === "email" && typeof t.data.html === "string") {
      const checked = await checkEmailHtml(env, t.data.html);
      if (!checked.ok) throw new CampaignInputError(422, "template.invalid", `The template's HTML is refused: ${checked.problems.join(" ")} Nothing was created.`);
      // Frozen as sent: images at their absolute public URLs.
      html = checked.sent;
      images = checked.assets;
      bareHtml = checked.bare;
    }
    templateRef = { id: t.id, name: t.name, revision: t.revision };
  } else {
    template = readCampaignMessage({ subject: d.subject, body: d.body }, ch);
  }
  const cp = await channelProblem(env, ch, "marketing");
  if (cp) throw new CampaignInputError(422, `campaign.${cp.code}`, say(cp, "created"));
  const segment = await getSegment(env, d.segment);
  if (!segment) throw new CampaignInputError(404, "segment.unknown", "No such segment.");

  const db = await database(env);
  const pending = await db.prepare("SELECT COUNT(*) AS n FROM campaigns WHERE state = 'pending'").first<{ n: number }>();
  if ((pending?.n ?? 0) >= MAX_PENDING_CAMPAIGNS) throw new CampaignInputError(409, "campaign.too-many-waiting", `${MAX_PENDING_CAMPAIGNS} campaigns already wait for sign-off. Nothing was created. Decide some first.`);
  const going = await db.prepare("SELECT id FROM campaigns WHERE thing_id = ? AND state IN ('pending', 'sending')").bind(thing.id).first<{ id: string }>();
  if (going) throw new CampaignInputError(409, "campaign.state", "This campaign is already waiting for sign-off or sending. Nothing was created.");

  const business = await businessForTemplate(env);
  // Issue #199: the opt-out line a text message campaign ends with; it and
  // its line break count toward the size of each rendered message.
  const smsLine = ch === "sms" && business ? smsFooterFor(business) : null;

  let audience: Awaited<ReturnType<typeof resolveAudience>>;
  try {
    audience = await resolveAudience(env, segment.rule, ch);
  } catch (err) {
    if (err instanceof SegmentTooBroad) throw new CampaignInputError(422, "segment.too-broad", err.message);
    if (err instanceof SegmentInputError) throw new CampaignInputError(422, "segment.invalid", `The segment's rule cannot be used now: ${err.problems.join(" ")}`);
    throw err;
  }

  // The frozen list: each recipient's address and name as they are now,
  // and the message rendered for each, so a recipient the template refuses
  // (no name and no default, for example) is left out and counted.
  const frozen: { i: string; a: string; n: string | null }[] = [];
  let templateRefused = 0;
  let firstRefusal: string | null = null;
  for (let i = 0; i < audience.contactIds.length; i += CHUNK) {
    const part = audience.contactIds.slice(i, i + CHUNK);
    const rows = (await db.prepare("SELECT id, name, email, phone FROM contacts WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(part)).all<{ id: string; name: string | null; email: string | null; phone: string | null }>()).results;
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const id of part) {
      const c = byId.get(id);
      const address = c ? (ch === "email" ? c.email : c.phone) : null;
      if (!c || !address) continue;
      try {
        const r = renderFor(template, c.name, business);
        if (html !== null) renderEmailHtml(html, c.name, business);
        if (smsLine && r.body.length + 1 + smsLine.text.length > SMS_BODY_MAX) {
          throw new TemplateError(`The message for this contact is longer than ${SMS_BODY_MAX - 1 - smsLine.text.length} characters, so the opt-out line (${smsLine.text.length} characters, on a line of its own) does not fit in ${SMS_BODY_MAX}.`);
        }
      } catch (err) {
        if (!(err instanceof TemplateError)) throw err;
        templateRefused++;
        firstRefusal ??= err.message;
        continue;
      }
      frozen.push({ i: id, a: address, n: c.name });
    }
  }
  if (frozen.length === 0) {
    throw new CampaignInputError(
      422,
      "campaign.empty",
      firstRefusal ? `Nobody in this segment can get this message: ${firstRefusal} Nothing was created.` : "Nobody in this segment may get a marketing message on this channel now (no address, no consent, or on the suppression or do-not-contact list). Nothing was created.",
    );
  }
  const refusal = campaignRefusal(await sendingSettings(env), frozen.length);
  if (refusal) throw new CampaignInputError(422, "campaign.too-many", refusal);

  const campaignId = crypto.randomUUID();
  const now = new Date().toISOString();
  const statements = [
    db
      .prepare("INSERT INTO campaigns (id, thing_id, name, segment_id, channel, subject, body, html, open_tracking, state, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)")
      .bind(campaignId, thing.id, name, segment.id, ch, template.subject ?? null, template.body, html, openTracking ? 1 : 0, by.userId, now),
  ];
  for (let i = 0; i < frozen.length; i += CHUNK) {
    statements.push(
      db
        .prepare("INSERT INTO campaign_recipients (campaign_id, contact_id, address, name, status) SELECT ?, json_extract(value, '$.i'), json_extract(value, '$.a'), json_extract(value, '$.n'), 'queued' FROM json_each(?)")
        .bind(campaignId, JSON.stringify(frozen.slice(i, i + CHUNK))),
    );
  }
  await db.batch(statements);

  // Issue #214: how many of the frozen recipients rely on consent recorded
  // through an MCP client, per recorder.
  const mcpCounts = new Map<string, number>();
  for (const f of frozen) {
    const userId = audience.throughMcp.get(f.i);
    if (userId !== undefined) mcpCounts.set(userId, (mcpCounts.get(userId) ?? 0) + 1);
  }
  const consentThroughMcp = [...mcpCounts].map(([userId, recipients]) => ({ userId, recipients })).sort((a, b) => (a.userId < b.userId ? -1 : 1));

  const request: CampaignRequest = {
    campaignId,
    name,
    channel: ch,
    template,
    ...(html !== null ? { html } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(bareHtml !== null ? { bareHtml } : {}),
    ...(templateRef ? { templateRef } : {}),
    thingId: thing.id,
    segment: { id: segment.id, name: segment.name, rule: audience.rule, description: audience.description },
    audience: { recipients: frozen.length, matched: audience.matched, excluded: audience.excluded, templateRefused, evaluatedAt: audience.evaluatedAt },
    business,
    footer: ch === "email" ? footerFor(business, true, template.subject) : smsLine,
    openTracking,
    ...(consentThroughMcp.length > 0 ? { consentThroughMcp } : {}),
  };
  let ticket: { status: "pending_approval"; approvalId: string };
  try {
    ticket = (await approvalQueue(env).create({
      plugin: CORE_REQUESTER,
      scope: CAMPAIGN_SCOPE,
      title: `Send a campaign to ${frozen.length.toLocaleString("en-US")} contact${frozen.length === 1 ? "" : "s"}`,
      request,
      ...(by.via === "mcp" ? { requestedBy: by.userId } : { runBy: by.userId }),
    })) as { status: "pending_approval"; approvalId: string };
  } catch (err) {
    await db.batch([db.prepare("DELETE FROM campaign_recipients WHERE campaign_id = ?").bind(campaignId), db.prepare("DELETE FROM campaigns WHERE id = ?").bind(campaignId)]);
    throw err;
  }
  await db.prepare("UPDATE campaigns SET approval_id = ? WHERE id = ?").bind(ticket.approvalId, campaignId).run();
  return { campaignId, thingId: thing.id, ticket, recipients: frozen.length };
}

// ---------------------------------------------------------------------------
// The card
// ---------------------------------------------------------------------------

async function frozenRows(env: KernelEnv, campaignId: string): Promise<{ contact_id: string; address: string; name: string | null }[]> {
  const db = await database(env);
  return (await db.prepare("SELECT contact_id, address, name FROM campaign_recipients WHERE campaign_id = ? ORDER BY contact_id").bind(campaignId).all<{ contact_id: string; address: string; name: string | null }>()).results;
}

// The approval card's payload (docs/shell.md section 4), built from the
// stored request and the frozen list as it is now. The digest covers the
// list's hash, so a contact deleted while the ticket waits (the list shrank)
// makes an approval of the older view fail with "changed, reload".
async function textOnly(env: KernelEnv): Promise<{ textOnlyBy?: string }> {
  const choice = await channelChoice(env, "email");
  return choice ? { textOnlyBy: choice.plugin } : {};
}

export async function campaignPayload(env: KernelEnv, a: Approval): Promise<Record<string, unknown>> {
  const req = a.request as CampaignRequest;
  const rows = await frozenRows(env, req.campaignId);
  const settings = await sendingSettings(env);
  const samples = rows.slice(0, CARD_SAMPLES).map((r) => {
    let rendered: { subject?: string; body: string; vars: TemplateVar[] } | null = null;
    try {
      rendered = renderFor(req.template, r.name, req.business);
    } catch {
      rendered = null;
    }
    let html: string | null = null;
    let bareHtml: string | null = null;
    if (req.html !== undefined && rendered) {
      try {
        html = renderEmailHtml(req.html, r.name, req.business);
        if (req.bareHtml !== undefined) bareHtml = renderEmailHtml(req.bareHtml, r.name, req.business);
      } catch {
        html = null;
        bareHtml = null;
      }
    }
    const message = rendered ? { ...(rendered.subject !== undefined ? { subject: rendered.subject } : {}), body: rendered.body, ...(html !== null ? { html } : {}), ...(html !== null && bareHtml !== null ? { bareHtml } : {}) } : null;
    return { contactId: r.contact_id, name: r.name, address: r.address, message, vars: rendered?.vars ?? [] };
  });
  // Issue #214: who recorded consent through an MCP client, by name as it
  // is now (a user's own text: the shell shows it as text).
  const throughMcp = await Promise.all((req.consentThroughMcp ?? []).map(async (r) => ({ userId: r.userId, name: (await getUser(env, r.userId))?.name ?? null, recipients: r.recipients })));
  return {
    kind: "campaign",
    campaignId: req.campaignId,
    name: req.name,
    channel: req.channel,
    purpose: { kind: "marketing" },
    template: req.template,
    // The card frames each sample's HTML from /api/approvals/<id>/email/<n>.
    ...(req.html !== undefined ? { html: req.html, approvalId: a.approvalId } : {}),
    // A provider plugin sends the text version only (docs/store.md section 6).
    ...(req.html !== undefined && req.channel === "email" ? await textOnly(env) : {}),
    ...(req.templateRef ? { templateRef: req.templateRef } : {}),
    segment: req.segment,
    audience: { ...req.audience, recipients: rows.length, frozen: req.audience.recipients, removed: req.audience.recipients - rows.length },
    recipientsDigest: await sha256(JSON.stringify(rows.map((r) => [r.contact_id, r.address, r.name]))),
    samples,
    business: req.business,
    ...(req.footer ? { footer: req.footer } : {}),
    openTracking: { on: req.openTracking, active: false },
    limits: { campaignRecipients: settings.campaignRecipients, refusal: campaignRefusal(settings, rows.length), dailyMessages: settings.dailyMessages, days: daysToSend(rows.length, settings.dailyMessages) },
    channelConnected: (await resolveChannel(env, req.channel)).ok,
    ...(throughMcp.length > 0 ? { consentThroughMcp: throughMcp } : {}),
  };
}

// ---------------------------------------------------------------------------
// Approval, and a ticket that ends without one
// ---------------------------------------------------------------------------

const failed = (reason: string) => ({ ok: false, error: reason, reason });

async function campaignRow(env: KernelEnv, id: string): Promise<CampaignRow | null> {
  const db = await database(env);
  return db.prepare("SELECT * FROM campaigns WHERE id = ?").bind(id).first<CampaignRow>();
}

// The performer of an approved kernel.campaign ticket. It checks the limit
// and the business again and starts the campaign; the cron sends. A refusal
// ends the campaign and drops its list.
export async function performCampaign(env: KernelEnv, a: Approval): Promise<unknown> {
  const req = a.request as CampaignRequest;
  const db = await database(env);
  const row = await campaignRow(env, req.campaignId);
  if (!row || row.state !== "pending") return failed("This campaign is no longer waiting for sign-off, so nothing was sent.");
  const end = async (reason: string) => {
    await db.batch([
      db.prepare("UPDATE campaigns SET state = 'failed', reason = ?, finished_at = ? WHERE id = ? AND state = 'pending'").bind(reason, new Date().toISOString(), row.id),
      db.prepare("DELETE FROM campaign_recipients WHERE campaign_id = ?").bind(row.id),
    ]);
    return failed(reason);
  };
  const n = (await db.prepare("SELECT COUNT(*) AS n FROM campaign_recipients WHERE campaign_id = ?").bind(row.id).first<{ n: number }>())?.n ?? 0;
  if (n === 0) return end("Every recipient of this campaign was removed before it was approved, so nothing was sent.");
  const refusal = campaignRefusal(await sendingSettings(env), n);
  if (refusal) return end(refusal.replace("Nothing was created.", "Nothing was sent."));
  // The channel's conditions, from the gate, once for the whole list; the
  // business on the footer is checked at each recipient's release, and a
  // refusal that holds for everyone stops the campaign there (classify).
  const cp = await channelProblem(env, row.channel, "marketing");
  if (cp) return end(say(cp, "sent"));
  const at = new Date().toISOString();
  const [r] = await db.batch([
    db.prepare("UPDATE campaigns SET state = 'sending', approved_by = ?, approved_at = ? WHERE id = ? AND state = 'pending'").bind(a.decidedBy?.userId ?? null, at, row.id),
    // Its images go public now, with the bytes the approver saw, and stay
    // so: an email is read long after it is sent (public-site.ts).
    ...(req.images ?? []).map((img) =>
      db
        .prepare("INSERT OR IGNORE INTO email_assets (asset_id, sha256, campaign_id, published_at) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM campaigns WHERE id = ? AND state = 'sending' AND approved_at = ?)")
        .bind(img.assetId, img.sha256, row.id, at, row.id, at),
    ),
  ]);
  if ((r.meta.changes ?? 0) === 0) return failed("This campaign is no longer waiting for sign-off, so nothing was sent.");
  return { ok: true, campaignId: row.id, recipients: n, note: "Sending started. Progress and results are on the campaign." };
}

// The ticket's Workflow, once its wait ends: a campaign whose ticket was
// rejected, sent back, expired or withdrawn ends, and its frozen list goes.
const ENDED: Partial<Record<string, CampaignState>> = { rejected: "rejected", changes_requested: "rejected", expired: "expired", withdrawn: "withdrawn" };
export async function endCampaignTicket(env: KernelEnv, a: Pick<Approval, "scope" | "state" | "request">): Promise<boolean> {
  if (a.scope !== CAMPAIGN_SCOPE) return false;
  const to = ENDED[a.state];
  if (!to) return false;
  const id = (a.request as CampaignRequest).campaignId;
  const db = await database(env);
  const [r] = await db.batch([
    db.prepare("UPDATE campaigns SET state = ?, finished_at = ? WHERE id = ? AND state = 'pending'").bind(to, new Date().toISOString(), id),
    db.prepare("DELETE FROM campaign_recipients WHERE campaign_id = ? AND EXISTS (SELECT 1 FROM campaigns WHERE id = ? AND state = ?)").bind(id, id, to),
  ]);
  return (r.meta.changes ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Sending (the cron)
// ---------------------------------------------------------------------------

// The same bound as the waiting approved sends (approvals.ts, issue #164):
// at most 50 recipients a run and about 50 seconds of wall time, so runs a
// minute apart never overlap. The cron gives campaigns what the waiting sends
// left of the 50 seconds.
export const CAMPAIGN_PER_RUN = 50;
export const CAMPAIGN_RUN_MS = 50_000;
// A recipient claimed this long ago with no outcome belongs to a run that
// stopped: it may have been sent, so it is never sent again.
const STALE_MS = 15 * 60_000;
// After a provider's rate limit, the campaign waits this long.
const RATE_WAIT_MS = 5 * 60_000;
export const CAMPAIGN_STALE_REASON = "The run sending this message stopped before it finished, so it may have been sent. It is not sent again.";
export const CAMPAIGN_STOPPED_REASON = "The campaign was stopped before this message went out.";
export const CAMPAIGN_THREW_REASON = "The send of this message broke off before the kernel knew how it ended, so it may have been sent. It is not sent again.";

async function stopWith(env: KernelEnv, campaignId: string, reason: string, by: string | null): Promise<boolean> {
  const db = await database(env);
  const at = new Date().toISOString();
  const [r] = await db.batch([
    db.prepare("UPDATE campaigns SET state = 'stopped', reason = ?, stopped_by = ?, finished_at = ?, waiting_until = NULL WHERE id = ? AND state = 'sending'").bind(reason, by, at, campaignId),
    db.prepare("UPDATE campaign_recipients SET status = 'cancelled', reason = ?, at = ? WHERE campaign_id = ? AND status = 'queued' AND EXISTS (SELECT 1 FROM campaigns WHERE id = ? AND state = 'stopped')").bind(CAMPAIGN_STOPPED_REASON, at, campaignId, campaignId),
  ]);
  return (r.meta.changes ?? 0) > 0;
}

// Stops a sending campaign (an Owner or a Marketer; api.ts and MCP): the
// recipients not reached yet are not sent to. One being sent at that moment
// finishes.
export async function stopCampaign(env: KernelEnv, id: string, by: { userId: string }): Promise<{ ok: true } | { ok: false; status: 404 | 409; error: string }> {
  const row = await campaignRow(env, id);
  if (!row) return { ok: false, status: 404, error: "No such campaign." };
  if (row.state === "pending") return { ok: false, status: 409, error: "This campaign waits for sign-off; reject it in the approval inbox instead." };
  if (row.state !== "sending") return { ok: false, status: 409, error: `This campaign is ${row.state}, so it cannot be stopped.` };
  if (!(await stopWith(env, id, "Stopped by a workspace user.", by.userId))) return { ok: false, status: 409, error: "This campaign changed at the same time. Reload and try again." };
  await finish(env, id);
  return { ok: true };
}

// The send of one claimed recipient. Returns what the run does next.
async function sendOne(env: KernelEnv, c: CampaignRow, req: CampaignRequest, r: RecipientRow): Promise<"next" | "day-full" | "campaign-waits" | "campaign-stopped"> {
  const db = await database(env);
  const settle = (status: RecipientStatus, reason: string | null, providerRef: string | null = null) =>
    db.prepare("UPDATE campaign_recipients SET status = ?, reason = ?, provider_ref = ?, lease = NULL, at = ? WHERE campaign_id = ? AND contact_id = ? AND status = 'sending'").bind(status, reason, providerRef, new Date().toISOString(), c.id, r.contact_id).run();
  const requeue = () => db.prepare("UPDATE campaign_recipients SET status = 'queued', lease = NULL WHERE campaign_id = ? AND contact_id = ? AND status = 'sending'").bind(c.id, r.contact_id).run();
  let text: { subject?: string; body: string };
  let htmlBody: string | null = null;
  try {
    const x = renderFor(req.template, r.name, req.business);
    htmlBody = req.html !== undefined ? renderEmailHtml(req.html, r.name, req.business) : null;
    text = { body: x.body, ...(x.subject !== undefined ? { subject: x.subject } : {}) };
  } catch (err) {
    await settle("skipped", `The message could not be written for this contact: ${err instanceof Error ? err.message : "the template refused it"}`);
    return "next";
  }
  const stored: StoredContactMessage = {
    message: { contactId: r.contact_id, channel: c.channel, ...text },
    recipient: { contactId: r.contact_id, name: r.name, email: c.channel === "email" ? r.address : null, phone: c.channel === "sms" ? r.address : null },
    purpose: { kind: "marketing" },
    consent: null,
    ...(req.footer ? { footer: req.footer } : {}),
    ...(htmlBody !== null ? { html: htmlBody } : {}),
  };
  let res: { ok: boolean; error?: string; reason?: string; providerRef?: string };
  try {
    res = (await deliverContactMessage(env, CORE_REQUESTER, c.approval_id ?? c.id, stored, null, { campaign: c.id })) as typeof res;
  } catch (err) {
    if (err instanceof SendDeferred) {
      await requeue();
      await db.prepare("UPDATE campaigns SET waiting_until = ? WHERE id = ? AND state = 'sending'").bind(err.until, c.id).run();
      return "day-full";
    }
    // The contact is gone or its address changed since the list was frozen
    // (deliverContactMessage's own words, both before anything is sent):
    // this recipient is skipped. Any other throw may have come after the
    // channel took the message, so it may have been sent: never sent again.
    const message = errorMessage(err);
    if (message.startsWith("the contact no longer exists") || / changed after this was approved/.test(message)) {
      await settle("skipped", `Not sent: ${message}.`);
      return "next";
    }
    console.error(`campaign ${c.id}: a send threw: ${message}`);
    await settle("unknown", CAMPAIGN_THREW_REASON);
    return "next";
  }
  if (res.ok) {
    await settle("sent", null, typeof res.providerRef === "string" ? res.providerRef : null);
    return "next";
  }
  const error = typeof res.error === "string" ? res.error : "";
  const reason = typeof res.reason === "string" ? res.reason : "The channel did not send it.";
  switch (classify(error)) {
    case "skip":
      await settle("skipped", reason);
      return "next";
    case "wait": {
      await requeue();
      const until = /E_DAILY_LIMIT_EXCEEDED/.test(error) ? new Date(nextUtcDay(Date.now())).toISOString() : new Date(Date.now() + RATE_WAIT_MS).toISOString();
      await db.prepare("UPDATE campaigns SET waiting_until = ? WHERE id = ? AND state = 'sending'").bind(until, c.id).run();
      return "campaign-waits";
    }
    case "unknown":
      // The channel cannot tell whether it went (a timeout, no message id):
      // never sent again (the rule of issue #164).
      await settle("unknown", reason);
      return "next";
    case "stop":
      await settle("cancelled", reason);
      await stopWith(env, c.id, reason, null);
      return "campaign-stopped";
    default:
      await settle("failed", reason);
      return "next";
  }
}

// A campaign with nobody left to send to is done; one that ended (done, or
// stopped by the kernel) with failures gets its one failure notice.
async function finish(env: KernelEnv, id: string): Promise<void> {
  const db = await database(env);
  await db
    .prepare("UPDATE campaigns SET state = 'done', finished_at = ?, waiting_until = NULL WHERE id = ? AND state = 'sending' AND NOT EXISTS (SELECT 1 FROM campaign_recipients WHERE campaign_id = ? AND status IN ('queued', 'sending'))")
    .bind(new Date().toISOString(), id, id)
    .run();
  const c = await campaignRow(env, id);
  if (!c || (c.state !== "done" && c.state !== "stopped")) return;
  const counts = await recipientCounts(env, id);
  const systemStop = c.state === "stopped" && c.stopped_by === null;
  if (counts.failed + counts.unknown === 0 && !systemStop) return;
  // Claimed once, so two runs finishing together send one notice.
  const claim = await db.prepare("UPDATE campaigns SET failure_noticed = 1 WHERE id = ? AND failure_noticed = 0").bind(id).run();
  if ((claim.meta.changes ?? 0) === 0) return;
  await noticeFailure(env, c, counts);
}

async function noticeFailure(env: KernelEnv, c: CampaignRow, counts: RecipientCounts): Promise<void> {
  try {
    const owners = (await listUsers(env, { roles: ["owner"] })).filter((u) => u.active).map((u) => u.id);
    const extra: string[] = [];
    for (const id of [c.approved_by, c.created_by]) {
      if (!id) continue;
      const u = await getUser(env, id);
      if (u?.active) extra.push(u.id);
    }
    const n = (x: number) => x.toLocaleString("en-US");
    const stopped = c.state === "stopped" && c.stopped_by === null ? ` It stopped before the end: ${c.reason ?? "the channel refused it."}` : "";
    await notifyUsers(env, "core", [...new Set([...owners, ...extra])], {
      title: "A campaign did not reach everyone",
      body: `Campaign ${c.id} (approved in sign-off ${c.approval_id ?? "unknown"}): ${n(counts.sent)} sent, ${n(counts.failed)} failed, ${n(counts.unknown)} may or may not have been sent, ${n(counts.skipped)} skipped (consent, suppression or a changed address), ${n(counts.cancelled)} not sent.${stopped} Nothing will retry them. The campaign lists each recipient's outcome.`,
      link: "#/campaigns",
    });
  } catch (err) {
    console.error(`could not send the failure notice of campaign ${c.id}: ${errorMessage(err)}`);
  }
}

// The cron (and the test route): the sending campaigns, oldest approval
// first, one recipient at a time, each claimed right before it is sent, at
// most `perRun` and for at most CAMPAIGN_RUN_MS a run. A recipient whose run
// stopped part-way is ended first and never sent again.
export async function sendCampaigns(env: KernelEnv, o: { perRun?: number; budgetMs?: number } = {}): Promise<{ handled: number; stale: number }> {
  const db = await database(env);
  const start = Date.now();
  const perRun = o.perRun ?? CAMPAIGN_PER_RUN;
  const budget = o.budgetMs ?? CAMPAIGN_RUN_MS;
  const staleRows = await db
    .prepare("UPDATE campaign_recipients SET status = 'unknown', reason = ?, lease = NULL, at = ? WHERE status = 'sending' AND lease <= ? RETURNING campaign_id")
    .bind(CAMPAIGN_STALE_REASON, new Date(start).toISOString(), new Date(start - STALE_MS).toISOString())
    .all<{ campaign_id: string }>();
  for (const id of new Set(staleRows.results.map((r) => r.campaign_id))) await finish(env, id);
  const now = new Date(start).toISOString();
  const campaigns = (await db.prepare("SELECT * FROM campaigns WHERE state = 'sending' AND (waiting_until IS NULL OR waiting_until <= ?) ORDER BY approved_at, id").bind(now).all<CampaignRow>()).results;
  let handled = 0;
  for (const c of campaigns) {
    const a = c.approval_id ? await approvalQueue(env).get(c.approval_id) : null;
    if (!a || a.scope !== CAMPAIGN_SCOPE) {
      await stopWith(env, c.id, "Its sign-off could not be read, so nothing more was sent.", null);
      await finish(env, c.id);
      continue;
    }
    const req = a.request as CampaignRequest;
    if (c.waiting_until) await db.prepare("UPDATE campaigns SET waiting_until = NULL WHERE id = ?").bind(c.id).run();
    for (;;) {
      if (handled >= perRun || Date.now() - start >= budget) return { handled, stale: staleRows.results.length };
      // Claimed only while the campaign is still sending, so Stop takes
      // effect at the next recipient.
      const r = await db
        .prepare(
          `UPDATE campaign_recipients SET status = 'sending', lease = ?
           WHERE campaign_id = ? AND status = 'queued' AND contact_id = (SELECT contact_id FROM campaign_recipients WHERE campaign_id = ? AND status = 'queued' ORDER BY contact_id LIMIT 1)
             AND EXISTS (SELECT 1 FROM campaigns WHERE id = ? AND state = 'sending')
           RETURNING *`,
        )
        .bind(new Date().toISOString(), c.id, c.id, c.id)
        .first<RecipientRow>();
      if (!r) {
        await finish(env, c.id);
        break;
      }
      const next = await sendOne(env, c, req, r);
      handled++;
      if (next === "day-full") return { handled, stale: staleRows.results.length };
      if (next !== "next") {
        await finish(env, c.id);
        break;
      }
    }
  }
  return { handled, stale: staleRows.results.length };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export type RecipientCounts = Record<RecipientStatus, number> & { total: number };

export async function recipientCounts(env: KernelEnv, id: string): Promise<RecipientCounts> {
  const db = await database(env);
  const out: RecipientCounts = { queued: 0, sending: 0, sent: 0, skipped: 0, failed: 0, unknown: 0, cancelled: 0, total: 0 };
  for (const r of (await db.prepare("SELECT status, COUNT(*) AS n FROM campaign_recipients WHERE campaign_id = ? GROUP BY status").bind(id).all<{ status: RecipientStatus; n: number }>()).results) {
    out[r.status] = r.n;
    out.total += r.n;
  }
  return out;
}

// A campaign as the shell and MCP show it. Its name and message are text a
// workspace user wrote, so they leave the kernel wrapped.
export type CampaignView = ReturnType<typeof view>;
const wrap = (text: string) => ({ kind: "untrusted_text" as const, text, source: "form" as const });
function view(c: CampaignRow, counts: RecipientCounts) {
  return {
    campaignId: c.id,
    approvalId: c.approval_id,
    name: wrap(c.name),
    channel: c.channel,
    message: { ...(c.subject !== null ? { subject: wrap(c.subject) } : {}), body: wrap(c.body) },
    openTracking: { on: c.open_tracking === 1, active: false },
    state: c.state,
    reason: c.reason,
    createdBy: c.created_by,
    createdAt: c.created_at,
    approvedBy: c.approved_by,
    approvedAt: c.approved_at,
    stoppedBy: c.stopped_by,
    finishedAt: c.finished_at,
    waitingUntil: c.waiting_until,
    counts,
  };
}

export async function listCampaigns(env: KernelEnv, limit = 50): Promise<CampaignView[]> {
  const db = await database(env);
  const rows = (await db.prepare("SELECT * FROM campaigns ORDER BY created_at DESC, id DESC LIMIT ?").bind(Math.min(Math.max(1, limit), 200)).all<CampaignRow>()).results;
  return Promise.all(rows.map(async (c) => view(c, await recipientCounts(env, c.id))));
}

export async function getCampaign(env: KernelEnv, id: string): Promise<CampaignView | null> {
  const c = await campaignRow(env, id);
  return c ? view(c, await recipientCounts(env, c.id)) : null;
}

// One page of the frozen list with each recipient's outcome, in id order.
export async function campaignRecipients(env: KernelEnv, id: string, o: { after?: string; limit?: number } = {}): Promise<{ recipients: { contactId: string; name: ReturnType<typeof wrap> | null; address: string; status: RecipientStatus; reason: string | null; at: string | null }[]; next: string | null } | null> {
  if (!(await campaignRow(env, id))) return null;
  const limit = Math.min(Math.max(1, o.limit ?? 50), RECIPIENTS_PAGE);
  const db = await database(env);
  const rows = (
    await db
      .prepare(`SELECT * FROM campaign_recipients WHERE campaign_id = ?${o.after !== undefined ? " AND contact_id > ?" : ""} ORDER BY contact_id LIMIT ?`)
      .bind(id, ...(o.after !== undefined ? [o.after] : []), limit + 1)
      .all<RecipientRow>()
  ).results;
  const page = rows.slice(0, limit);
  return {
    recipients: page.map((r) => ({ contactId: r.contact_id, name: r.name === null ? null : wrap(r.name), address: r.address, status: r.status, reason: r.reason, at: r.at })),
    next: rows.length > limit ? page[page.length - 1].contact_id : null,
  };
}

