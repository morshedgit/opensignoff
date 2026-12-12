// The Campaigns screen (issue #160, docs/kernel.md section 26), for an Owner
// or a Marketer: write one message to a saved segment, which becomes one
// ticket in the approval inbox; follow each campaign's progress; stop one
// that is sending. `#/campaigns/<id>` lists the frozen recipients with each
// one's outcome, so the approver can see every person before approving.
// Names, messages and recipients' names are people's text: shown as text,
// hidden characters as markers.
import type { CampaignInfo, CampaignRecipientInfo, CampaignRecipientStatus, KernelClient, SegmentInfo, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages, timeNode } from "./common.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { h, hOn, type FormValues, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type CampaignsOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
};

type Status = { kind: "ok" | "error"; messages: string[] };

// How a state's badge is toned. The word says the state; the tone only helps.
const STATE_TONE: Record<string, string> = { pending: "state-pending", sending: "tone-ok", stopped: "tone-bad", rejected: "tone-bad", expired: "tone-bad", withdrawn: "tone-bad", failed: "tone-bad" };
const STATE: Record<string, string> = {
  pending: "Waiting for sign-off",
  sending: "Sending",
  done: "Done",
  stopped: "Stopped",
  rejected: "Not approved",
  expired: "Expired without a decision",
  withdrawn: "Withdrawn",
  failed: "Approved, but not started",
};
const STATUS: Record<CampaignRecipientStatus, string> = {
  queued: "Not sent yet",
  sending: "Being sent",
  sent: "Sent",
  skipped: "Skipped",
  failed: "Failed",
  unknown: "May have been sent",
  cancelled: "Not sent (stopped)",
};

const one = (s: unknown) => reveal(String(s), { newlines: false });
const n = (x: number) => x.toLocaleString("en-US");

export function progressWords(c: Pick<CampaignInfo, "counts">): string {
  const k = c.counts;
  const parts = [`${n(k.sent)} sent`, k.skipped ? `${n(k.skipped)} skipped` : "", k.failed ? `${n(k.failed)} failed` : "", k.unknown ? `${n(k.unknown)} may have been sent` : "", k.cancelled ? `${n(k.cancelled)} not sent` : "", k.queued + k.sending ? `${n(k.queued + k.sending)} to go` : ""].filter(Boolean);
  return `${parts.join(", ")} (of ${n(k.total)}).`;
}

export class CampaignsView {
  readonly #o: CampaignsOptions;
  #status: Status | undefined;
  #pages = new Map<string, { rows: CampaignRecipientInfo[]; next: string | null }>();

  constructor(o: CampaignsOptions) {
    this.#o = o;
  }

  leave(route: string): void {
    if (route !== "campaigns" && route !== "campaign") {
      this.#status = undefined;
      this.#pages.clear();
    }
  }

  async render(me: WorkspaceUser): Promise<VNode> {
    const title = h("h1", {}, "Campaigns");
    if (me.role === "staff") return h("section", { class: "account" }, title, h("p", { class: "muted" }, "Only an Owner or a Marketer can see and make campaigns."));
    let list: readonly CampaignInfo[];
    let segments: readonly SegmentInfo[];
    try {
      [list, segments] = await Promise.all([this.#o.client.listCampaigns(), this.#o.client.listSegments().then((r) => r.segments)]);
    } catch (err) {
      return h("section", { class: "account" }, title, errorBox("Could not load the campaigns.", errorMessages(err)));
    }
    const st = this.#status;
    return h(
      "section",
      { class: "account", id: "campaigns" },
      title,
      h("p", { class: "muted" }, "A campaign sends one marketing message to the contacts of a saved segment who may get it now, with one sign-off. The list is fixed when you ask: nobody is added later, and each person is checked again (consent, suppression, address) just before their message goes."),
      st ? (st.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, st.messages.join(" ")) : errorBox("That did not work.", st.messages)) : null,
      this.#form(segments),
      h("h2", {}, "Campaigns"),
      list.length
        ? h(
            "table",
            { class: "table", id: "campaigns-table" },
            h("thead", {}, h("tr", {}, ["Campaign", "State", "Progress", "Asked"].map((c) => h("th", { scope: "col" }, c)))),
            h("tbody", {}, list.map((c) => this.#row(c))),
          )
        : h("p", { class: "card empty", id: "campaigns-empty" }, "No campaigns yet."),
    );
  }

  #form(segments: readonly SegmentInfo[]): VNode {
    if (segments.length === 0) return h("p", { class: "muted" }, "Save a segment first (Segments), then send it a campaign.");
    return hOn(
      "form",
      { class: "form card", id: "campaign-form" },
      { submit: (v) => this.create(v) },
      h("h2", {}, "New campaign"),
      h("div", { class: "field" }, h("label", { for: "f-campaign-name" }, "Name"), h("input", { id: "f-campaign-name", name: "name", required: true }), h("small", { class: "muted" }, "For you and the approver; recipients do not see it.")),
      h("div", { class: "field" }, h("label", { for: "f-campaign-segment" }, "Segment"), h("select", { id: "f-campaign-segment", name: "segmentId", required: true }, segments.map((s) => h("option", { value: s.id }, one(s.name.text))))),
      h("div", { class: "field" }, h("label", { for: "f-campaign-channel" }, "Channel"), h("select", { id: "f-campaign-channel", name: "channel" }, h("option", { value: "email" }, "Email"), h("option", { value: "sms" }, "Text message (SMS)"))),
      h("div", { class: "field" }, h("label", { for: "f-campaign-subject" }, "Subject (email)"), h("input", { id: "f-campaign-subject", name: "subject" })),
      h(
        "div",
        { class: "field" },
        h("label", { for: "f-campaign-body" }, "Message"),
        h("textarea", { id: "f-campaign-body", name: "body", rows: "8", required: true }),
        h("small", { class: "muted" }, "Plain text. You may use {{ contact.firstName }}, {{ contact.name }}, {{ business.name }} and {{ business.address }}, with a default after a bar: {{ contact.firstName | there }}. Email gets your business name and address and an unsubscribe link at the bottom."),
      ),
      h("div", { class: "field check" }, h("label", { for: "f-campaign-tracking" }, h("input", { id: "f-campaign-tracking", name: "openTracking", type: "checkbox" }), " Track opens (email only)"), h("small", { class: "muted" }, "Off by default and shown on the sign-off card. opensignoff sends plain-text email, so no tracking pixel is added yet. Links are never rewritten: put UTM tags in your own links.")),
      h("button", { type: "submit", class: "primary" }, "Ask for sign-off"),
    );
  }

  // One row of the list: the same words as before, the state as a badge.
  #row(c: CampaignInfo): VNode {
    const fmt = (iso: string) => formatValue(iso, "datetime", this.#o.format);
    return h(
      "tr",
      { id: `campaign-${c.campaignId}` },
      h("th", { scope: "row" }, h("strong", {}, one(c.name.text)), " ", h("small", { class: "muted" }, c.channel === "sms" ? "Text message" : "Email"), h("p", {}, h("a", { href: `#/campaigns/${encodeURIComponent(c.campaignId)}` }, "Recipients and message")), c.state === "sending" ? hOn("form", { class: "inline", id: `campaign-stop-${c.campaignId}` }, { submit: () => this.stop(c.campaignId) }, h("button", { type: "submit" }, "Stop")) : null),
      h("td", {}, h("span", { class: `badge ${STATE_TONE[c.state] ?? ""}` }, STATE[c.state] ?? one(c.state))),
      h(
        "td",
        { id: `campaign-state-${c.campaignId}` },
        progressWords(c),
        c.waitingUntil ? ` Waiting until ${fmt(c.waitingUntil)} (the daily sending limit or the provider's).` : "",
        c.reason ? ` ${one(c.reason)}` : "",
      ),
      h("td", { class: "muted" }, `Asked ${fmt(c.createdAt)}`, c.approvalId ? `, sign-off ${one(c.approvalId)}` : "", c.approvedAt ? `, approved ${fmt(c.approvedAt)}` : "", "."),
    );
  }

  // One campaign: its message, progress and frozen recipients.
  async renderOne(me: WorkspaceUser, id: string): Promise<VNode> {
    const title = h("h1", {}, "Campaign");
    if (me.role === "staff") return h("section", { class: "account" }, title, h("p", { class: "muted" }, "Only an Owner or a Marketer can see campaigns."));
    let c: CampaignInfo;
    try {
      c = await this.#o.client.getCampaign(id);
      if (!this.#pages.has(id)) {
        const first = await this.#o.client.campaignRecipients(id);
        this.#pages.set(id, { rows: [...first.recipients], next: first.next });
      }
    } catch (err) {
      return h("section", { class: "account" }, title, errorBox("Could not load the campaign.", errorMessages(err)));
    }
    const page = this.#pages.get(id)!;
    // A `time` element, so the cell keeps the date on one line.
    const fmt = (iso: string | null) => (iso ? timeNode(iso, "datetime", this.#o.format) : "");
    const st = this.#status;
    return h(
      "section",
      { class: "account", id: "campaign" },
      h("h1", {}, "Campaign ", one(c.name.text)),
      h("p", {}, h("a", { href: "#/campaigns" }, "All campaigns")),
      st ? (st.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, st.messages.join(" ")) : errorBox("That did not work.", st.messages)) : null,
      h("p", { id: "campaign-progress" }, `${STATE[c.state] ?? one(c.state)}. `, progressWords(c), c.reason ? ` ${one(c.reason)}` : ""),
      c.state === "sending" ? hOn("form", { class: "inline", id: `campaign-stop-${c.campaignId}` }, { submit: () => this.stop(c.campaignId) }, h("button", { type: "submit" }, "Stop")) : null,
      h("p", {}, c.message.subject ? [h("strong", {}, "Subject: "), reveal(c.message.subject.text)] : null),
      h("pre", { class: "message" }, reveal(c.message.body.text)),
      h("h2", {}, "Recipients"),
      h(
        "table",
        { id: "campaign-recipients" },
        h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Address"), h("th", {}, "Outcome"), h("th", {}, "When"))),
        h(
          "tbody",
          {},
          page.rows.map((r) => h("tr", {}, h("td", {}, r.name ? one(r.name.text) : "(no name)"), h("td", {}, one(r.address)), h("td", {}, STATUS[r.status] ?? one(r.status), r.reason ? h("small", { class: "muted" }, ` ${reveal(r.reason)}`) : null), h("td", {}, fmt(r.at)))),
        ),
      ),
      page.next ? hOn("form", { class: "inline", id: "campaign-more" }, { submit: () => this.more(id) }, h("button", { type: "submit" }, "Show more")) : null,
    );
  }

  // Public so tests can drive them the way the DOM applier does.
  async create(v: FormValues): Promise<void> {
    const str = (x: unknown) => (typeof x === "string" ? x : "");
    const channel = str(v.channel) === "sms" ? "sms" : "email";
    const subject = str(v.subject).trim();
    try {
      const r = await this.#o.client.createCampaign({
        name: str(v.name).trim(),
        segmentId: str(v.segmentId),
        channel,
        ...(subject && channel === "email" ? { subject } : {}),
        body: str(v.body),
        ...(v.openTracking === true ? { openTracking: true } : {}),
      });
      this.#status = { kind: "ok", messages: [`Asked. ${n(r.recipients)} recipients are on its list; it waits for sign-off in the inbox (${r.ticket.approvalId}). Someone else must approve it, unless you are an Owner.`] };
    } catch (err) {
      this.#status = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }

  async stop(id: string): Promise<void> {
    try {
      await this.#o.client.stopCampaign(id);
      this.#status = { kind: "ok", messages: ["Stopped. Nobody else on its list gets the message."] };
      this.#pages.delete(id);
    } catch (err) {
      this.#status = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }

  async more(id: string): Promise<void> {
    const page = this.#pages.get(id);
    if (!page?.next) return;
    try {
      const r = await this.#o.client.campaignRecipients(id, page.next);
      this.#pages.set(id, { rows: [...page.rows, ...r.recipients], next: r.next });
    } catch (err) {
      this.#status = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }
}
