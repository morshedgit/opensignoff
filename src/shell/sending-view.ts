// The sending limits screen (issue #164, docs/kernel.md section 18):
// messages per day, waiting send requests per plugin, and recipients per
// campaign. Anyone signed in can read them and how many messages went out
// today; only an Owner changes them (the kernel enforces both), and an Owner
// sees every change, newest first, with raises marked.
import type { KernelClient, SendingLimits, SendingSettingName, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages } from "./common.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { h, hOn, type FormValues, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type SendingOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
};

const FIELDS: readonly { name: SendingSettingName; label: string; help: string }[] = [
  { name: "dailyMessages", label: "Messages per day", help: "Messages to contacts sent in one day (UTC), over every plugin. An approved message over it is not lost: it waits and goes out the next day." },
  { name: "pendingPerPlugin", label: "Waiting send requests per plugin", help: "Messages and web requests one plugin may have waiting for sign-off. Over it the plugin's new requests are refused, and Owners get one notice a day." },
  { name: "campaignRecipients", label: "Recipients per campaign", help: "The most people one campaign may go to. Campaigns come in a later version; the limit is kept until then." },
];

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
        h("dl", { class: "meta", id: "sending-limits" }, FIELDS.map((f) => [h("dt", {}, f.label), h("dd", {}, n(limits.settings[f.name]))])),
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
            h("input", { id: `f-${f.name}`, name: f.name, type: "number", min: "1", step: "1", required: true, value: String(keep?.[f.name] ?? limits.settings[f.name]) }),
            h("small", { class: "muted" }, f.help),
          ),
        ),
        h("p", { class: "muted" }, "Every change is recorded with who made it."),
        h("button", { type: "submit", class: "primary" }, "Save"),
      ),
      this.#changes(limits),
    );
  }

  #changes(limits: SendingLimits): VNode {
    const label = new Map(FIELDS.map((f) => [f.name, f.label]));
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
                `: ${label.get(c.setting) ?? c.setting} ${c.raised ? "raised" : "lowered"} from ${c.from.toLocaleString("en-US")} to ${c.to.toLocaleString("en-US")} by `,
                c.byName !== null ? reveal(c.byName, { newlines: false }) : c.by,
              ),
            ),
          )
        : h("p", { class: "muted" }, "No changes yet; the defaults apply."),
    );
  }

  // Public so tests can drive it the same way the DOM applier does.
  async save(values: FormValues): Promise<void> {
    const input: Partial<Record<SendingSettingName, number>> = {};
    const problems: string[] = [];
    for (const f of FIELDS) {
      const raw = typeof values[f.name] === "string" ? (values[f.name] as string).trim() : "";
      const v = Number(raw);
      if (raw === "" || !Number.isInteger(v) || v < 1) problems.push(`${f.label} must be a whole number of at least 1.`);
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
