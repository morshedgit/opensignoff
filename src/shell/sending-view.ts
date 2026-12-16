// The sending limits screen (issue #164, docs/kernel.md section 18):
// messages per day, waiting send requests per plugin, and recipients per
// email send. Anyone signed in can read them and how many messages went out
// today; only an Owner changes them (the kernel enforces both), and an Owner
// sees every change, newest first, with raises marked.
import type { KernelClient, SendingLimits, SendingSettingName, SendingSwitchName, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages } from "./common.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { h, hOn, type FormValues, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type SendingOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
};

const FIELDS: readonly { name: SendingSettingName; label: string; help: string; min: number }[] = [
  { name: "dailyMessages", label: "Messages per day", min: 1, help: "Messages to contacts sent in one day (UTC), over every plugin. An approved message over it is not lost: it waits and goes out the next day." },
  { name: "pendingPerPlugin", label: "Waiting send requests per plugin", min: 1, help: "Messages and web requests one plugin may have waiting for sign-off. Over it the plugin's new requests are refused, and Owners get one notice a day." },
  { name: "sendRecipients", label: "Recipients per email send", min: 1, help: "The most contacts one email sign-off may go to." },
  // Issue #322.
  {
    name: "perPersonDaily",
    label: "Emails to one person per day",
    min: 0,
    help: "The most emails one person is sent in 24 hours, over every plugin and automation; 20 by default, 0 is off. A backstop against automations that set each other off: an email over it is not sent, and the plugin's log says so.",
  },
];

// Issue #309.
const TRACK_LABEL = "Track link clicks";
const TRACK_HELP =
  "Links in marketing email go through a short redirect on your site that records the click (the unsubscribe link never does), so automations can tell who clicked. Clicks are the reliable sign of interest; opens are not. Each send card says whether its links are tracked; turning this off stops it at once.";
// Issue #335.
const OPENS_LABEL = "Track opens";
const OPENS_HELP =
  "HTML marketing email carries a tiny image from your site that records when the email is opened (the plain-text part has none). A rough signal: some mail apps load images ahead of time, so everything looks opened, and others block images. Each send card says whether its opens are tracked; turning this off stops it at once.";
// Issue #336.
const TRANSACTIONAL_LABEL = "Track clicks and opens on transactional email";
const TRANSACTIONAL_HELP =
  "Transactional email (thank-yous, downloads, receipts) gets the same link tracking and open image as marketing email, under the two settings above. Off by default: tracking it goes beyond what a person agreed to for marketing, so it is your choice. Each send card for transactional email says whether it is tracked; turning this off stops it at once.";
// The on/off settings, in screen order.
const SWITCHES: readonly { name: SendingSwitchName; id: string; label: string; help: string }[] = [
  { name: "trackClicks", id: "track-clicks", label: TRACK_LABEL, help: TRACK_HELP },
  { name: "trackOpens", id: "track-opens", label: OPENS_LABEL, help: OPENS_HELP },
  { name: "trackTransactional", id: "track-transactional", label: TRANSACTIONAL_LABEL, help: TRANSACTIONAL_HELP },
];
const SWITCH_LABEL = new Map<string, string>(SWITCHES.map((s) => [s.name, s.label]));

type Status = { kind: "ok" | "error"; messages: string[]; keep?: FormValues };

export class SendingView {
  readonly #o: SendingOptions;
  #status: Status | undefined;

  constructor(o: SendingOptions) {
    this.#o = o;
  }

  leave(route: string): void {
    if (route !== "sending") this.#status = undefined;
  }

  async render(me: WorkspaceUser): Promise<VNode> {
    let limits: SendingLimits;
    try {
      limits = await this.#o.client.getSendingLimits();
    } catch (err) {
      return h("section", { class: "account" }, h("h1", {}, "Sending limits"), errorBox("Could not load the sending limits.", errorMessages(err)));
    }
    const n = (v: number) => v.toLocaleString("en-US");
    const intro = h("p", { class: "muted", id: "sent-today" }, `Messages sent today (UTC): ${n(limits.sentToday)} of ${n(limits.settings.dailyMessages)}.`);
    if (me.role !== "owner") {
      return h(
        "section",
        { class: "account" },
        h("h1", {}, "Sending limits"),
        intro,
        h("dl", { class: "meta", id: "sending-limits" }, FIELDS.map((f) => [h("dt", {}, f.label), h("dd", { id: `limit-${f.name}` }, f.min === 0 && !limits.settings[f.name] ? "Off" : n(limits.settings[f.name] ?? 0))]), SWITCHES.map((s) => [h("dt", {}, s.label), h("dd", { id: s.id }, limits.settings[s.name] ? "On" : "Off")])),
        h("p", { class: "muted" }, "Only an Owner can change these."),
      );
    }
    const keep = this.#status?.keep;
    return h(
      "section",
      { class: "account" },
      h("h1", {}, "Sending limits"),
      intro,
      this.#status ? (this.#status.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, this.#status.messages.join(" ")) : errorBox("Could not save.", this.#status.messages)) : null,
      hOn(
        "form",
        { class: "form card", id: "form-sending" },
        { submit: (v) => this.save(v) },
        FIELDS.map((f) =>
          h(
            "div",
            { class: "field" },
            h("label", { for: `f-${f.name}` }, f.label),
            h("input", { id: `f-${f.name}`, name: f.name, type: "number", min: String(f.min), step: "1", required: true, value: String(keep?.[f.name] ?? limits.settings[f.name]) }),
            h("small", { class: "muted" }, f.help),
          ),
        ),
        SWITCHES.map((s) =>
          h(
            "div",
            { class: "field check" },
            h("input", { id: `f-${s.name}`, name: s.name, type: "checkbox", checked: keep ? keep[s.name] === true : limits.settings[s.name] }),
            h("label", { for: `f-${s.name}` }, s.label),
            h("small", { class: "muted" }, s.help),
          ),
        ),
        h("p", { class: "muted" }, "Every change is recorded with who made it."),
        h("button", { type: "submit", class: "primary" }, "Save"),
      ),
      this.#changes(limits),
    );
  }

  #changes(limits: SendingLimits): VNode {
    const label = new Map<string, string>(FIELDS.map((f) => [f.name, f.label]));
    const rows = limits.changes ?? [];
    return h(
      "section",
      { id: "sending-changes" },
      h("h2", {}, "Changes"),
      rows.length
        ? h(
            "ul",
            {},
            rows.map((c) =>
              h(
                "li",
                {},
                h("time", { datetime: c.at }, formatValue(c.at, "datetime", this.#o.format)),
                SWITCH_LABEL.has(c.setting)
                  ? `: ${SWITCH_LABEL.get(c.setting)} turned ${c.to === 1 ? "on" : "off"} by `
                  : c.setting === "perPersonDaily" && (c.to === 0 || c.from === 0)
                  ? `: ${label.get(c.setting)} ${c.to === 0 ? `turned off (was ${c.from.toLocaleString("en-US")})` : `turned on at ${c.to.toLocaleString("en-US")}`} by `
                  : `: ${label.get(c.setting) ?? c.setting} ${c.raised ? "raised" : "lowered"} from ${c.from.toLocaleString("en-US")} to ${c.to.toLocaleString("en-US")} by `,
                c.byName !== null ? reveal(c.byName, { newlines: false }) : c.by,
              ),
            ),
          )
        : h("p", { class: "muted" }, "No changes yet; the defaults apply."),
    );
  }

  // Public so tests can drive it the same way the DOM applier does.
  async save(values: FormValues): Promise<void> {
    const input: Partial<Record<SendingSettingName, number>> & Partial<Record<SendingSwitchName, boolean>> = {};
    for (const s of SWITCHES) {
      const v = values[s.name];
      if (typeof v === "boolean") input[s.name] = v;
    }
    const problems: string[] = [];
    for (const f of FIELDS) {
      // A field the form did not send is left as it is.
      if (values[f.name] === undefined) continue;
      const raw = typeof values[f.name] === "string" ? (values[f.name] as string).trim() : "";
      const v = Number(raw);
      if (raw === "" || !Number.isInteger(v) || v < f.min) problems.push(`${f.label} must be a whole number of at least ${f.min}.`);
      else input[f.name] = v;
    }
    if (problems.length) {
      this.#status = { kind: "error", messages: problems, keep: values };
      return this.#o.onChange();
    }
    try {
      await this.#o.client.setSendingLimits(input);
      this.#status = { kind: "ok", messages: ["Saved."] };
    } catch (err) {
      this.#status = { kind: "error", messages: errorMessages(err), keep: values };
    }
    this.#o.onChange();
  }
}
