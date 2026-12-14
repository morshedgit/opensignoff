// Actions plugins put on the app's own screens (issue #295): on a file in
// Media (its details and its menu in the grid) and on a contact (its page
// and its row in the list). Each is the plugin's action, run through the
// plugin action route as the person who pressed it with { fileId } or
// { contactId } and, for an action with input, what they gave in its
// dialog (action-dialog.ts). The kernel checks the roles and the input;
// the buttons show only for the roles the action allows. Everything a
// plugin adds is said to be the plugin's ("The plugin X", as issue #280
// does), since a plugin picks its own name and titles.
import { ActionDialog } from "./action-dialog.ts";
import type { KernelClient, MountAction, WorkspaceUser } from "./client.ts";
import { errorMessages } from "./common.ts";
import type { DialogHost } from "./dialog.ts";
import { pluginLabel } from "./names.ts";
import { refusal } from "./plugin-view.ts";
import { resultText } from "./store-view.ts";
import { h, hOn, type FormValues, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

const one = (s: string) => reveal(s, { newlines: false });

// "The plugin X", by the name the plugin shows (the list routes.ts keeps,
// else the one given), never only its id.
export function pluginMark(plugin: string, displayName?: string): string {
  const label = pluginLabel(plugin) ?? (displayName ? one(displayName) : null);
  return label === null ? "A plugin" : `The plugin ${label}`;
}

// "From the plugin X", a heading over what one plugin adds.
export function fromPlugin(plugin: string, displayName?: string): string {
  const mark = pluginMark(plugin, displayName);
  return `From ${mark.charAt(0).toLowerCase()}${mark.slice(1)}`;
}

export const mayRun = (a: MountAction, me: WorkspaceUser) => !a.roles || a.roles.includes(me.role);

export type MountActionsOptions = {
  client: KernelClient;
  dialog?: DialogHost;
  focus?: (id: string) => void;
  // Something may have started: ask the kernel for activity soon.
  started?: () => void;
  // What an action returned for `key` is ready: the screen shows it.
  shown: (key: string) => void;
};

// What an action on one file or contact needs: the key its answer is kept
// under, the input it runs with ({ fileId } or { contactId }), and the
// prefix of its buttons' ids.
export type Target = { key: string; base: Record<string, unknown>; ids: string };

export class MountActions {
  readonly #o: MountActionsOptions;
  readonly #results = new Map<string, { kind: "ok" | "error"; text: string }>();
  readonly #dialog: ActionDialog<Target>;

  constructor(o: MountActionsOptions) {
    this.#o = o;
    this.#dialog = new ActionDialog<Target>({ client: o.client, dialog: o.dialog, focus: o.focus, done: (t, result) => this.#done(t.key, result) });
  }

  get dialog(): ActionDialog<Target> {
    return this.#dialog;
  }

  // Forgets answers and an open dialog when the screen is left.
  reset(): void {
    this.#results.clear();
    this.#dialog.forget();
  }

  // A button for each action this person may run, grouped by plugin, each
  // group marked as that plugin's.
  groups(actions: readonly MountAction[], me: WorkspaceUser, t: Target): VNode[] {
    const mine = actions.filter((a) => mayRun(a, me));
    const plugins = [...new Set(mine.map((a) => a.plugin))];
    return plugins.map((p) => {
      const list = mine.filter((a) => a.plugin === p);
      return h("div", { class: "plugin-actions", id: `${t.ids}-${p}` }, h("p", { class: "muted small" }, fromPlugin(p, list[0].displayName)), list.map((a) => this.button(a, t)));
    });
  }

  // The actions this person may run, under "…" (a row or a tile), each
  // named with its plugin.
  menu(actions: readonly MountAction[], me: WorkspaceUser, t: Target): VNode | null {
    const mine = actions.filter((a) => mayRun(a, me));
    if (!mine.length) return null;
    return h(
      "div",
      { class: "row-actions", id: `${t.ids}-actions` },
      h("details", { class: "more", id: `${t.ids}-more` }, h("summary", { "aria-label": "Plugin actions", title: "Plugin actions" }, "…"), h("div", { class: "more-menu" }, mine.map((a) => this.button(a, t, true)))),
      this.result(t),
    );
  }

  // One action's button: one with input opens its dialog first ("Move…").
  button(a: MountAction, t: Target, named = false): VNode {
    const id = `${t.ids}-act-${a.plugin}-${a.name}`;
    const label = [one(a.title), a.input?.length ? "…" : null, named ? h("small", { class: "muted" }, ` (${pluginMark(a.plugin, a.displayName)})`) : null];
    if (a.input?.length) return hOn("button", { type: "button", class: "small", id, "aria-haspopup": "dialog" }, { click: () => this.#dialog.open(t, a.plugin, a, t.base, id) }, label);
    return hOn("button", { type: "button", class: "small", id }, { click: () => this.run(a, t), busy: "Working…" }, label);
  }

  // What the last action on this target returned, or null.
  result(t: Target): VNode | null {
    const r = this.#results.get(t.key);
    return r ? h("div", { class: r.kind === "ok" ? "notice ok" : "notice error", id: `${t.ids}-result`, role: r.kind === "ok" ? "status" : "alert" }, r.text) : null;
  }

  // Public so tests can drive it the same way the DOM applier does.
  async run(a: MountAction, t: Target): Promise<void> {
    try {
      this.#done(t.key, await this.#o.client.runAction(a.plugin, a.name, { ...t.base }));
    } catch (err) {
      this.#results.set(t.key, { kind: "error", text: errorMessages(err).join(" ") });
      this.#o.started?.();
      this.#o.shown(t.key);
    }
  }

  // The open dialog's node and its form, for tests.
  dialogNode(): VNode | null {
    return this.#dialog.node();
  }
  submitDialog(values: FormValues): Promise<void> {
    return this.#dialog.submit(values);
  }

  #done(key: string, result: unknown): void {
    const refused = refusal(result);
    this.#results.set(key, refused ? { kind: "error", text: refused.join(" ") } : { kind: "ok", text: resultText(result) });
    this.#o.started?.();
    this.#o.shown(key);
  }
}
