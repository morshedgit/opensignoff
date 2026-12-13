// Themes and layouts from plugins (issue #259, docs/shell.md section 3e).
//
// Settings, Appearance (Owner): the active theme and layout, each one
// installed plugin or the app's own. And, for the install card, what a
// bundle's theme and layout change: the theme's colours as text with a
// sample the kernel draws in a sealed frame (the app's own pages hold no
// style attribute, so no swatch is drawn here), the layout's sections, Home
// cards and list views, and the validator's warnings (fixed colours and
// fonts in a View). Every value is a plugin's text, shown as text.
import type { AppearanceInfo, KernelClient, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages } from "./common.ts";
import { h, hOn, isPreviewPath, previewFrame, type FormValues, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";
import { THEME_COLORS, themeProblems, type ThemeDecl } from "../../contract/v0/theme.ts";
import type { BundleWarning, Manifest } from "../../contract/v0/validate.ts";

export type AppearanceOptions = { client: KernelClient; onChange: () => void };
const one = (s: unknown) => reveal(String(s), { newlines: false });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class AppearanceView {
  readonly #o: AppearanceOptions;
  #status: { kind: "ok" | "error"; messages: string[] } | undefined;

  constructor(o: AppearanceOptions) {
    this.#o = o;
  }

  async render(me: WorkspaceUser): Promise<VNode> {
    let a: AppearanceInfo;
    try {
      a = await this.#o.client.getAppearance();
    } catch (err) {
      return h("section", { class: "account" }, h("h1", {}, "Appearance"), errorBox("Could not load the appearance.", errorMessages(err)));
    }
    const status = this.#status;
    this.#status = undefined;
    const slot = (name: "theme" | "layout", title: string, help: string, active: { plugin: string } | null, choices: AppearanceInfo["themes"]) =>
      hOn(
        "form",
        { class: "form card", id: `form-${name}` },
        { submit: (v) => this.#save(name, v) },
        h("div", { class: "field" }, h("label", { for: `f-${name}` }, title), h("select", { id: `f-${name}`, name: "plugin", disabled: me.role !== "owner" }, h("option", { value: "", selected: !active }, "The app's own"), choices.map((p) => h("option", { value: p.name, selected: active?.plugin === p.name }, `${one(p.displayName)} (plugin: ${one(p.name)})`))), h("small", { class: "muted" }, help)),
        me.role === "owner" ? h("button", { type: "submit", class: "primary", id: `save-${name}` }, `Use this ${name}`) : null,
      );
    return h(
      "section",
      { class: "account", id: "appearance" },
      h("h1", {}, "Appearance"),
      h("p", { class: "muted" }, "Themes and layouts come from plugins. Installing one makes it the active one; choose another here. Approvals and every other screen follow the theme: it changes colours, fonts and sizes, never what is shown."),
      status ? (status.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, status.messages.join(" ")) : errorBox("Could not save.", status.messages)) : null,
      slot("theme", "Theme", a.themes.length ? "Colours, fonts, sizes and the logo." : "No installed plugin has a theme.", a.theme, a.themes),
      slot("layout", "Layout", a.layouts.length ? "The order and icons of menu areas, the Home cards and how lists are shown." : "No installed plugin has a layout.", a.layout, a.layouts),
      me.role !== "owner" ? h("p", { class: "muted" }, "Only an Owner can change these.") : null,
    );
  }

  async #save(slot: "theme" | "layout", v: FormValues): Promise<void> {
    const plugin = typeof v.plugin === "string" && v.plugin !== "" ? v.plugin : null;
    try {
      await this.#o.client.setAppearance(slot, plugin);
      this.#status = { kind: "ok", messages: [plugin ? `The ${slot} of ${plugin} is in use.` : `The app's own ${slot} is in use.`] };
    } catch (err) {
      this.#status = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }
}

// The theme as the kernel's sample frame takes it: base64url JSON.
function sampleSrc(theme: ThemeDecl): string {
  const bytes = new TextEncoder().encode(JSON.stringify(theme));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `/api/theme/sample?t=${btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

// The install and upgrade card's part for a bundle's look (issue #259).
// `first`: a first install, which makes the theme and layout active; an
// upgrade or a rollback changes the values of whichever is active, nothing more.
export function bundleAppearance(m: Manifest | undefined, warnings: readonly BundleWarning[], first = true): VNode[] {
  const out: VNode[] = [];
  for (const w of warnings) out.push(h("div", { class: "notice warn", role: "note", id: `warning-${w.code}` }, h("strong", {}, "Warning: "), one(w.message)));
  const t = m?.theme;
  if (t) {
    // A bundle the validator refused may hold anything here.
    let ok = false;
    try {
      ok = themeProblems(t).length === 0;
    } catch {
      ok = false;
    }
    const src = ok ? sampleSrc(t) : "";
    out.push(
      h(
        "section",
        { class: "consent", id: "bundle-theme" },
        h("h3", {}, "Theme: how the app looks"),
        h("p", { class: "muted" }, first ? "Approving makes it the active theme for everyone; an Owner can switch back in Settings, Appearance. It changes colours, fonts, sizes and the logo, never what a screen shows." : "This does not change which theme is active. If this plugin's theme is the active one, its new values apply once approved."),
        t.logo && UUID_RE.test(t.logo) ? h("p", {}, "Logo: ", h("img", { class: "theme-logo", id: "theme-logo", src: `/api/files/${t.logo}`, alt: "The theme's logo" })) : null,
        h(
          "table",
          { id: "theme-palette" },
          h("thead", {}, h("tr", {}, h("th", {}, "Colour"), h("th", {}, "Light"), h("th", {}, "Dark"))),
          h("tbody", {}, THEME_COLORS.map((c) => h("tr", {}, h("th", { scope: "row" }, c), h("td", {}, h("code", {}, one(t.colors?.light?.[c] ?? ""))), h("td", {}, h("code", {}, one(t.colors?.dark?.[c] ?? "")))))),
        ),
        t.fonts ? h("p", {}, "Fonts: ", h("code", {}, one([t.fonts.body, t.fonts.heading].filter(Boolean).join(" / ") || "the app's own")), t.fonts.google?.length ? ` (loaded from Google Fonts: ${t.fonts.google.map(one).join(", ")})` : "") : null,
        t.radius ? h("p", {}, "Corner radius: ", h("code", {}, one(t.radius))) : null,
        ok && isPreviewPath(src) ? previewFrame(src, "The theme in light and dark", "theme-sample") : null,
      ),
    );
  }
  const l = m?.layout;
  if (l) {
    out.push(
      h(
        "section",
        { class: "consent", id: "bundle-layout" },
        h("h3", {}, "Layout: where things sit"),
        h("p", { class: "muted" }, `${first ? "Approving makes it the active layout." : "This does not change which layout is active; if it is this plugin's, the new one applies once approved."} The app's own sections (Home, Contacts, Approvals, Activity, Plugins, Settings) keep their places and names.`),
        l.sections ? h("p", {}, "Menu areas in this order: ", l.sections.map((s) => `${one(s.name)}${s.icon ? ` (${s.icon})` : ""}`).join(", ")) : null,
        l.home ? h("p", {}, "Home cards: ", l.home.map(one).join(", ")) : null,
        l.lists ? h("ul", {}, l.lists.map((x) => h("li", {}, h("code", {}, one(x.kind)), ` as a ${x.view}`))) : null,
      ),
    );
  }
  return out;
}
