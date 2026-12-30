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
import { errorBox, errorMessages, Folds } from "./common.ts";
import { byPlugin } from "./approvals.ts";
import { h, hOn, isPreviewPath, previewFrame, type FormValues, type VNode } from "./vdom.ts";
import { screen } from "./arrange.ts";
import { SCREENS, type Block } from "../../contract/v0/screens.ts";
import { reveal } from "./visible.ts";
import { MODE_ATTR, OPTIONAL_COLORS, THEME_COLORS, themeProblems, type ThemeDecl } from "../../contract/v0/theme.ts";
import type { BundleWarning, Manifest } from "../../contract/v0/validate.ts";

// Light or dark for one person (issue #277): their choice, remembered in
// this browser and put on the page's root as `data-mode` (shell.css and
// /api/theme.css read it). Nothing chosen: the theme's default mode, else
// the device's setting.
export type PersonMode = "light" | "dark" | "system";
const PERSON_MODES: readonly PersonMode[] = ["light", "dark", "system"];
export type ModeStore = { get(): PersonMode | null; set(mode: PersonMode | null): void };
const MODE_KEY = "opensignoff.mode";
type Root = { setAttribute(name: string, value: string): void; removeAttribute(name: string): void };
export function modeStore(storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null, root: Root | null): ModeStore {
  const get = (): PersonMode | null => {
    try {
      const v = storage?.getItem(MODE_KEY) ?? null;
      return PERSON_MODES.includes(v as PersonMode) ? (v as PersonMode) : null;
    } catch {
      return null;
    }
  };
  const apply = (m: PersonMode | null) => (m ? root?.setAttribute(MODE_ATTR, m) : root?.removeAttribute(MODE_ATTR));
  apply(get());
  return {
    get,
    set(mode) {
      try {
        if (mode) storage?.setItem(MODE_KEY, mode);
        else storage?.removeItem(MODE_KEY);
      } catch {
        // Not remembered; this page still shows it.
      }
      apply(mode);
    },
  };
}

// `mode`: the person's light or dark choice; `redraw` draws the page again
// after it (only this browser changes).
export type AppearanceOptions = { client: KernelClient; plain?: boolean; onChange: () => void; mode?: ModeStore; redraw?: () => void };
const one = (s: unknown) => reveal(String(s), { newlines: false });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MODE_NAMES: Record<PersonMode, string> = { light: "Light", dark: "Dark", system: "Follow this device" };

export class AppearanceView {
  readonly #o: AppearanceOptions;
  #status: { kind: "ok" | "error"; messages: string[] } | undefined;
  readonly #folds = new Folds();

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
    // Picking saves: there is nothing else to fill in.
    const slot = (name: "theme" | "layout" | "kit", title: string, help: string, active: { plugin: string } | null, choices: AppearanceInfo["themes"]) =>
      hOn(
        "form",
        { class: "form", id: `form-${name}` },
        { submit: (v) => this.#save(name, v) },
        h(
          "div",
          { class: "field" },
          h("label", { for: `f-${name}` }, title),
          hOn(
            "select",
            { id: `f-${name}`, name: "plugin", disabled: me.role !== "owner" },
            { input: (plugin) => void this.#save(name, { plugin }) },
            h("option", { value: "", selected: !active }, "The app's own"),
            choices.map((p) => h("option", { value: p.name, selected: active?.plugin === p.name }, one(p.displayName))),
          ),
          h("small", { class: "muted" }, help),
        ),
      );
    // Issue #277: light or dark, for this person in this browser; every role.
    const store = this.#o.mode;
    const chosen = store?.get() ?? null;
    const themeMode = a.theme?.mode ?? "system";
    const modeForm = store
      ? hOn(
          "form",
          { class: "form", id: "form-mode" },
          { submit: (v) => this.#saveMode(store, v) },
          h(
            "div",
            { class: "field" },
            h("label", { for: "f-mode" }, "Light or dark"),
            hOn("select", { id: "f-mode", name: "mode" }, { input: (mode) => this.#saveMode(store, { mode }) }, h("option", { value: "", selected: !chosen }, `The ${a.theme ? "theme's" : "app's"} default (${MODE_NAMES[themeMode].toLowerCase()})`), PERSON_MODES.map((m) => h("option", { value: m, selected: chosen === m }, MODE_NAMES[m]))),
            h("small", { class: "muted" }, "For you, in this browser."),
          ),
        )
      : null;
    return screen("appearance", { class: "account", id: "appearance" }, {
      title: h("h1", {}, "Appearance"),
      _status: status ? (status.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, status.messages.join(" ")) : errorBox("Could not save.", status.messages)) : null,
      choices: h(
        "div",
        { class: "card step" },
        modeForm,
        a.themes.length ? slot("theme", "Theme", "Colours, fonts and the logo, for everyone.", a.theme, a.themes) : null,
        a.layouts.length ? slot("layout", "Layout", "The order of the menu, the cards on Home and how lists look, for everyone.", a.layout, a.layouts) : null,
        me.role !== "owner" && (a.themes.length || a.layouts.length) ? h("p", { class: "muted" }, "Only an Owner can change the theme and the layout.") : null,
      ),
      more: [a.themes.length ? null : h("p", { class: "muted", id: "no-themes" }, "Want another look? Install a theme from the ", h("a", { href: "#/catalog" }, "Catalog"), "."),
      h("p", {}, h("a", { href: "#/settings/appearance/components", id: "see-components" }, "See the components"), " the app is made of."),
      this.#o.plain ? h("p", { class: "notice" }, "This is the app without a design. ", h("a", { href: "/#/settings/appearance", id: "leave-plain" }, "Show the design again"), ".") : a.theme || a.layout || a.kit ? h("p", {}, "Is something missing or hard to read? ", h("a", { href: PLAIN_HREF, id: "open-plain" }, "Open the app without a design"), ".") : null],
      developer: a.kits?.length ? this.#folds.node("appearance-developer", "Details for your developer", slot("kit", "Design kit", "The parts the screens are made of: cards, buttons, status.", a.kit ?? null, a.kits)) : null,
    });
  }

  // Every part of the design kit in use, in light and dark: what a designer
  // names when asking for a change.
  async components(): Promise<VNode> {
    let kit: AppearanceInfo["kit"] = null;
    try {
      kit = (await this.#o.client.getAppearance()).kit ?? null;
    } catch {
      // The page says whose kit it is only when that is known.
    }
    return h(
      "section",
      { class: "account", id: "components" },
      h("h1", {}, "Components"),
      h("p", { class: "muted" }, "The parts the app is made of, in your theme. Ask your AI app to change one by its name."),
      kit ? h("p", { class: "muted small", id: "components-kit" }, "In use: ", one(kit.displayName), kit.app ? "." : ", for what plugins draw. The app's own screens keep their own.") : null,
      previewFrame("/api/kit/sample", "The components in light and dark", "kit-sample"),
    );
  }

  #saveMode(store: ModeStore, v: FormValues): void {
    const m = PERSON_MODES.find((x) => x === v.mode) ?? null;
    store.set(m);
    this.#status = { kind: "ok", messages: [m ? `${MODE_NAMES[m]} is in use in this browser.` : "The default is in use in this browser."] };
    (this.#o.redraw ?? this.#o.onChange)();
  }

  async #save(slot: "theme" | "layout" | "kit", v: FormValues): Promise<void> {
    const plugin = typeof v.plugin === "string" && v.plugin !== "" ? v.plugin : null;
    try {
      await this.#o.client.setAppearance(slot, plugin);
      this.#status = { kind: "ok", messages: [plugin ? `The ${slot === "kit" ? "design kit" : slot} of ${plugin} is in use.` : slot === "kit" ? "The app's own design kit is in use." : `The app's own ${slot} is in use.`] };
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

// The app without any plugin's look (app.ts).
const PLAIN_HREF = "/?plain#/settings/appearance";
const WAY_BACK = "If it ever hides something you need, open the app with /?plain at the end of its address.";
// The headings a layout writes on a screen of the app.
function headings(blocks: readonly Block[]): string[] {
  return blocks.flatMap((b) => (typeof b === "string" || "piece" in b ? [] : "columns" in b ? b.columns.flatMap(headings) : [..."fold" in b ? [b.fold] : b.card ? [b.card] : [], ...headings(b.blocks)]));
}

// The install and upgrade card's part for a bundle's look (issue #259).
// `first`: a first install, which makes the theme and layout active; an
// upgrade or a rollback changes the values of whichever is active, nothing more.
export function bundleAppearance(m: Manifest | undefined, warnings: readonly BundleWarning[], first = true): VNode[] {
  const out: VNode[] = [];
  // A code can come more than once (issue #287: one per page component);
  // the first keeps the plain id.
  const seen = new Map<string, number>();
  for (const w of warnings) {
    const n = seen.get(w.code) ?? 0;
    seen.set(w.code, n + 1);
    out.push(h("div", { class: "notice warn", role: "note", id: n ? `warning-${w.code}-${n + 1}` : `warning-${w.code}` }, h("strong", {}, "Warning: "), one(w.message)));
  }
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
          h("tbody", {}, [...THEME_COLORS, ...OPTIONAL_COLORS.filter((c) => t.colors?.light?.[c] !== undefined || t.colors?.dark?.[c] !== undefined)].map((c) => h("tr", {}, h("th", { scope: "row" }, c), h("td", {}, h("code", {}, one(t.colors?.light?.[c] ?? ""))), h("td", {}, h("code", {}, one(t.colors?.dark?.[c] ?? "")))))),
        ),
        t.fonts ? h("p", {}, "Fonts: ", h("code", {}, one([t.fonts.body, t.fonts.heading].filter(Boolean).join(" / ") || "the app's own")), t.fonts.google?.length ? ` (loaded from Google Fonts: ${t.fonts.google.map(one).join(", ")})` : "") : null,
        t.radius || t.radiusSmall ? h("p", {}, "Corner radius: ", h("code", {}, one(t.radius ?? "the app's own")), t.radiusSmall ? [", badges and inputs: ", h("code", {}, one(t.radiusSmall))] : null) : null,
        // Issue #277: the rest of the skin, as words.
        (() => {
          const parts = [
            t.mode === "dark" || t.mode === "light" ? `${t.mode === "dark" ? "Dark" : "Light"} by default (each person can switch in Settings, Appearance)` : null,
            t.buttons?.primary === "ink" ? "primary buttons in the text colour" : null,
            t.density === "compact" ? "compact rows, buttons and inputs" : null,
            t.numbers === "tabular" ? "figures of equal width" : null,
            t.tracking ? `letter-spacing: ${[t.tracking.heading ? `headings ${one(t.tracking.heading)}` : null, t.tracking.body ? `text ${one(t.tracking.body)}` : null].filter(Boolean).join(", ")}` : null,
          ].filter((x): x is string => x !== null);
          return parts.length ? h("p", { id: "theme-skin" }, `${parts.join("; ")}.`) : null;
        })(),
        ok && isPreviewPath(src) ? previewFrame(src, "The theme in light and dark", "theme-sample") : null,
      ),
    );
  }
  if (m?.kit !== undefined)
    out.push(
      h(
        "section",
        { class: "consent", id: "bundle-kit" },
        h("h3", {}, m.kit === "app" ? "Design kit: how the app's parts look" : "Design kit: how plugins draw their parts"),
        h("p", { class: "muted" }, `${first ? "Approving makes it the active design kit for everyone; an Owner can switch back in Settings, Appearance." : "This does not change which design kit is active. If this plugin's is the active one, its new styles apply once approved."} ${m.kit === "app" ? `It styles every screen, approvals and sign-in included, and can change anything about how they look. ${m.name === "design-kit" ? "As the catalog has it, it is the look the app's screens have already, so only what plugins draw changes. " : ""}${WAY_BACK}` : "It styles the cards and previews of every plugin that uses its parts, never the app's own screens."} The emails and pages you approve here stay as they are.`),
      ),
    );
  const l = m?.layout;
  if (l) {
    out.push(
      h(
        "section",
        { class: "consent", id: "bundle-layout" },
        h("h3", {}, "Layout: where things sit"),
        h("p", { class: "muted" }, `${first ? "Approving makes it the active layout." : "This does not change which layout is active; if it is this plugin's, the new one applies once approved."} The app's own sections (Home, Contacts, Media, Approvals, Activity, Plugins, Settings) keep their places in the menu and their names. ${l.screens ? `It can move, fold or leave out what is on a screen, approvals included. ${WAY_BACK}` : ""}`),
        l.sections ? h("p", {}, "Menu areas in this order: ", l.sections.map((s) => `${one(s.name)}${s.icon ? ` (${s.icon})` : ""}`).join(", ")) : null,
        l.home ? h("p", {}, "Home cards: ", l.home.map(one).join(", ")) : null,
        l.screens
          ? h(
              "ul",
              { id: "layout-screens" },
              Object.entries(l.screens).flatMap(([id, a]) => {
                const known = Object.hasOwn(SCREENS, id) ? SCREENS[id] : null;
                if (!known) return [];
                const words = headings(a.blocks ?? []);
                const hides = (a.hide ?? []).map((n) => known.pieces[n]?.title ?? one(n));
                return [h("li", {}, h("strong", {}, known.title), ": its parts in another order", words.length ? [", under its own headings ", byPlugin("the headings", words.map(one).join(", "))] : null, hides.length ? `. It leaves out: ${hides.join(", ")}` : null)];
              }),
            )
          : null,
        l.lists ? h("ul", {}, l.lists.map((x) => h("li", {}, h("code", {}, one(x.kind)), ` as a ${x.view}`))) : null,
      ),
    );
  }
  return out;
}
