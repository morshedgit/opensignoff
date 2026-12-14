// The dialog an action with input opens before it runs (issue #289): a
// modal form of the action's input fields over a dimmed page. The store's
// rows and detail screens, Media's files and Contacts (issue #295) open the
// same one. Each value is checked against its field before the call (the
// kernel checks again); empty optional fields are left out. The action gets
// `base` (the id of what it runs on: { id }, { fileId } or { contactId })
// with the input. A refusal of the input keeps the dialog open with the
// kernel's problems; anything else closes it and hands the result to the
// screen that opened it. Titles are plugin text: shown as text.
import { KernelApiError, type KernelClient, type KindFieldInfo } from "./client.ts";
import { errorMessages } from "./common.ts";
import type { DialogHost } from "./dialog.ts";
import { fieldControl, fieldValue } from "./field-input.ts";
import { ImageFields } from "./image-field.ts";
import { h, hOn, type FormValues, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type DialogAction = { readonly name: string; readonly title: string; readonly input?: readonly KindFieldInfo[] };
type Open<T> = { ctx: T; plugin: string; action: DialogAction; base: Record<string, unknown>; back: string; problems: string[]; values: FormValues | null; invalid: string[] };

export type ActionDialogOptions<T> = {
  client: KernelClient;
  // Without it (the tests) the dialog is only kept, for node().
  dialog?: DialogHost;
  focus?: (id: string) => void;
  // The action ran: the screen shows what it returned. The dialog closes
  // after this, so focus finds the button that opened it in what was drawn.
  done: (ctx: T, result: unknown) => void;
};

const one = (s: string) => reveal(s, { newlines: false });

export class ActionDialog<T> {
  readonly #o: ActionDialogOptions<T>;
  #d: Open<T> | null = null;
  // An image input's picker, with ids of its own and no upload.
  readonly images: ImageFields;

  constructor(o: ActionDialogOptions<T>) {
    this.#o = o;
    this.images = new ImageFields({ client: o.client, replace: (node) => void (this.#o.dialog?.replace(node) || this.#show()), redraw: () => this.#show(), focus: o.focus, prefix: "dlg-", upload: false });
  }

  get isOpen(): boolean {
    return this.#d !== null;
  }

  // `back`: the id of the control focus returns to when it closes.
  open(ctx: T, plugin: string, action: DialogAction, base: Record<string, unknown>, back: string): void {
    this.#d = { ctx, plugin, action, base, back, problems: [], values: null, invalid: [] };
    this.images.reset();
    this.#show();
  }

  #show(): void {
    const d = this.#d;
    if (!d) return;
    this.#o.dialog?.show(this.node()!, { back: d.back, onClose: () => void (this.#d = null) });
  }

  // The open dialog (null when none): the form with the problems with what
  // was sent last, Cancel, and the action's own button.
  node(): VNode | null {
    const d = this.#d;
    if (!d) return null;
    const values = d.values;
    const valueOf = (f: KindFieldInfo): unknown => (values && `f:${f.name}` in values ? (f.type === "boolean" ? values[`f:${f.name}`] === true || values[`f:${f.name}`] === "on" : values[`f:${f.name}`]) : undefined);
    const title = one(d.action.title);
    return h(
      "div",
      { class: "modal-wrap", id: "action-dialog" },
      h("button", { type: "button", class: "modal-scrim", id: "dialog-scrim", tabindex: "-1", "aria-label": "Close" }),
      h(
        "div",
        { class: "modal", role: "dialog", "aria-modal": "true", "aria-label": title },
        hOn(
          "form",
          { class: "form", id: "dialog-form" },
          { submit: (v) => this.submit(v), busy: "Working…" },
          h("h2", {}, title),
          d.problems.length ? h("div", { class: "notice error", role: "alert", id: "dialog-problems" }, d.problems.length === 1 ? d.problems[0] : h("ul", {}, d.problems.map((m) => h("li", {}, m)))) : null,
          (d.action.input ?? []).map((f) => (f.type === "image" ? this.images.node(f, valueOf(f), true) : fieldControl(f, valueOf(f), true, d.invalid.includes(f.name)))),
          h(
            "div",
            { class: "actions" },
            hOn("button", { type: "button", id: "dialog-cancel" }, { click: () => this.close() }, "Cancel"),
            h("button", { type: "submit", class: "primary", id: "dialog-run" }, title),
          ),
        ),
      ),
    );
  }

  close(): void {
    this.#d = null;
    this.#o.dialog?.close();
  }

  // Forgets an open dialog when its screen is left.
  forget(): void {
    if (this.#d) this.close();
  }

  async submit(values: FormValues): Promise<void> {
    const d = this.#d;
    if (!d) return;
    const input: Record<string, unknown> = {};
    const problems: string[] = [];
    // The fields with a problem: focus goes to the first (dialog.ts).
    const invalid: string[] = [];
    const bad = (f: KindFieldInfo, message: string) => {
      problems.push(message);
      invalid.push(f.name);
    };
    for (const f of d.action.input ?? []) {
      const r = fieldValue(f, values[`f:${f.name}`]);
      if (r.problem) bad(f, r.problem);
      else if (r.value === null) {
        if (f.required) bad(f, `${f.title}: required`);
      } else if (f.type === "choice" && !(f.options ?? []).includes(r.value as string)) bad(f, `${f.title}: choose one of the listed options`);
      else input[f.name] = r.value;
    }
    if (problems.length) {
      this.#d = { ...d, problems, values, invalid };
      return this.#show();
    }
    let result: unknown;
    try {
      result = await this.#o.client.runAction(d.plugin, d.action.name, { ...d.base, ...input });
    } catch (err) {
      if (this.#d !== d) return;
      // The kernel names each field by its path ("/stage").
      const paths = err instanceof KernelApiError ? err.issues.map((i) => i.path.replace(/^\//, "")) : [];
      this.#d = { ...d, problems: errorMessages(err), values, invalid: (d.action.input ?? []).filter((f) => paths.includes(f.name)).map((f) => f.name) };
      return this.#show();
    }
    if (this.#d !== d) return;
    this.#d = null;
    this.#o.done(d.ctx, result);
    // After the screen is drawn again, so focus finds the button.
    this.#o.dialog?.close();
  }
}
