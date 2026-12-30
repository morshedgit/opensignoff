// The sending limits screen (issue #164, docs/kernel.md section 18):
// messages per day, waiting send requests per plugin, and recipients per
// email send. Anyone signed in can read them and how many messages went out
// today; only an Owner changes them (the kernel enforces both), and an Owner
// sees every change, newest first, with raises marked.
import type { KernelClient, SendingLimits, SendingSettingName, SendingSwitchName, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages, Folds } from "./common.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { h, hOn, type FormValues, type VNode } from "./vdom.ts";
import { lines, screen } from "./arrange.ts";
import { reveal } from "./visible.ts";

export type SendingOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
};

// `more`: folded, as the defaults suit nearly everyone.
const FIELDS: readonly { name: SendingSettingName; label: string; help: string; min: number; more?: true }[] = [
  { name: "dailyMessages", label: "Messages per day", min: 1, help: "The rest wait and go out the next day." },
  // Issue #322: a backstop against automations that set each other off.
  { name: "perPersonDaily", label: "Emails to one person per day", min: 0, help: "Over it, an email is not sent. 0 turns this off.", more: true },
  { name: "sendRecipients", label: "Recipients per email send", min: 1, help: "The most people one approval may cover.", more: true },
  { name: "pendingPerPlugin", label: "Waiting send requests per plugin", min: 1, help: "Over it, the plugin has to wait for you to decide some.", more: true },
];

// The on/off settings (issues #309, #335 and #336), in screen order.
const SWITCHES: readonly { name: SendingSwitchName; id: string; label: string; help: string; more?: true }[] = [
  { name: "trackClicks", id: "track-clicks", label: "Track link clicks", help: "The best sign that someone is interested. The unsubscribe link is never tracked." },
  { name: "trackOpens", id: "track-opens", label: "Track opens", help: "A rough sign: some mail apps open every email, others hide it." },
  { name: "trackTransactional", id: "track-transactional", label: "Track clicks and opens on transactional email", help: "People agreed to be tracked for marketing, not for this, so it is off unless you choose it.", more: true },
];
const SWITCH_LABEL = new Map<string, string>(SWITCHES.map((s) => [s.name, s.label]));

type Status = { kind: "ok" | "error"; messages: string[]; keep?: FormValues };

export class SendingView {
  readonly #o: SendingOptions;
  #status: Status | undefined;
  readonly #folds = new Folds();

  constructor(o: SendingOptions) {
    this.#o = o;
  }

  leave(route: string): void {
    if (route === "sending") return;
    this.#status = undefined;
    this.#folds.clear();
  }

  async render(me: WorkspaceUser): Promise<VNode> {
    let limits: SendingLimits;
    try {
      limits = await this.#o.client.getSendingLimits();
    } catch (err) {
      return h("section", { class: "account" }, h("h1", {}, "Sending limits"), errorBox("Could not load the sending limits.", errorMessages(err)));
    }
    const n = (v: number) => v.toLocaleString("en-US");
    const intro = h("p", { class: "muted", id: "sent-today" }, `Sent today: ${n(limits.sentToday)} of ${n(limits.settings.dailyMessages)}. The day starts at midnight UTC.`);
    if (me.role !== "owner") {
      return screen("sending", { class: "account" }, {
        title: h("h1", {}, "Sending limits"),
        today: intro,
        limits: [h("dl", { class: "meta", id: "sending-limits" }, FIELDS.map((f) => [h("dt", {}, f.label), h("dd", { id: `limit-${f.name}` }, f.min === 0 && !limits.settings[f.name] ? "Off" : n(limits.settings[f.name] ?? 0))]), SWITCHES.map((s) => [h("dt", {}, s.label), h("dd", { id: s.id }, limits.settings[s.name] ? "On" : "Off")])),
        h("p", { class: "muted" }, "Only an Owner can change these.")],
      });
    }
    const keep = this.#status?.keep;
    const number = (f: (typeof FIELDS)[number]) =>
      h("div", { class: "field" }, h("label", { for: `f-${f.name}` }, f.label), h("input", { id: `f-${f.name}`, name: f.name, type: "number", min: String(f.min), step: "1", required: true, value: String(keep?.[f.name] ?? limits.settings[f.name]) }), h("small", { class: "muted" }, f.help));
    const onOff = (x: (typeof SWITCHES)[number]) =>
      h("div", { class: "field check" }, h("input", { id: `f-${x.name}`, name: x.name, type: "checkbox", checked: keep ? keep[x.name] === true : limits.settings[x.name] }), h("label", { for: `f-${x.name}` }, x.label), h("small", { class: "muted" }, x.help));
    return screen("sending", { class: "account" }, {
      title: h("h1", {}, "Sending limits"),
      today: intro,
      _status: this.#status ? (this.#status.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, this.#status.messages.join(" ")) : errorBox("Could not save.", this.#status.messages)) : null,
      limits: hOn(
        "form",
        { class: "form card", id: "form-sending" },
        { submit: (v) => this.save(v) },
        FIELDS.filter((f) => !f.more).map(number),
        SWITCHES.filter((x) => !x.more).map(onOff),
        this.#folds.node("sending-more", "More limits", [FIELDS.filter((f) => f.more).map(number), SWITCHES.filter((x) => x.more).map(onOff)], { open: this.#status?.kind === "error" }),
        h("button", { type: "submit", class: "primary" }, "Save"),
      ),
      history: this.#folds.node("sending-history", "Who changed what", this.#changes(limits)),
    });
  }

  #changes(limits: SendingLimits): VNode {
    const label = new Map<string, string>(FIELDS.map((f) => [f.name, f.label]));
    const rows = limits.changes ?? [];
    const what = (c: (typeof rows)[number]) =>
      SWITCH_LABEL.has(c.setting)
        ? `${SWITCH_LABEL.get(c.setting)} turned ${c.to === 1 ? "on" : "off"}`
        : c.setting === "perPersonDaily" && (c.to === 0 || c.from === 0)
        ? `${label.get(c.setting)} ${c.to === 0 ? `turned off (was ${c.from.toLocaleString("en-US")})` : `turned on at ${c.to.toLocaleString("en-US")}`}`
        : `${label.get(c.setting) ?? c.setting} ${c.raised ? "raised" : "lowered"} from ${c.from.toLocaleString("en-US")} to ${c.to.toLocaleString("en-US")}`;
    const who = (c: (typeof rows)[number]) => (c.byName !== null ? reveal(c.byName, { newlines: false }) : c.by);
    return h(
      "section",
      { id: "sending-changes" },
      rows.length
        ? lines("sending", "history", rows.map((c) => ({ title: what(c), text: ["By ", who(c)], when: h("time", { datetime: c.at }, formatValue(c.at, "datetime", this.#o.format)) })), h(
            "ul",
            {},
            rows.map((c) =>
              h(
                "li",
                {},
                h("time", { datetime: c.at }, formatValue(c.at, "datetime", this.#o.format)),
                `: ${what(c)} by `,
                who(c),
              ),
            ),
          ))
        : h("p", { class: "muted" }, "Nobody has changed anything yet."),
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
