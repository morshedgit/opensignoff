// An image field in a thing's form (issue #288): the image as it is, a
// picker over the workspace's files (GET /api/files, images only, with a
// search by name), an upload, and Remove.
//
// The value is a hidden input holding the file's id, so the form's other
// boxes and this one are read together on Save. Picking, searching and
// removing change only this field's part of the page (`replace`, by id), so
// nothing typed elsewhere is lost. A chosen upload goes with the form: the
// store screen uploads it first, as a plugin form's file field does
// (plugin-view.ts submitForm), and saves its id.
import type { KernelClient, KindFieldInfo, MediaFile } from "./client.ts";
import { errorMessages } from "./common.ts";
import { sizeText } from "./files-view.ts";
import { IMAGE_ACCEPT, placeholder, thumb } from "./media-parts.ts";
import { h, hOn, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

const one = (s: string) => reveal(s, { newlines: false });
export const uploadName = (field: string) => `up:${field}`;
const RASTER = /^image\/(png|jpeg|gif|webp|avif)$/;
// Issue #350: a file field takes any type the workspace keeps.
const FILE_ACCEPT = "image/png,image/jpeg,image/gif,image/webp,image/avif,image/svg+xml,application/pdf,text/plain";

type Known = { id: string; name: string; contentType: string; size: number };
type Picker = { open: boolean; text: string; files: readonly MediaFile[] | null; next: string | null; error: string | null };

export type ImageFieldOptions = {
  client: KernelClient;
  // Puts a node in the place of the element with its id; without it the
  // page is drawn again.
  replace?: (node: VNode) => void;
  redraw: () => void;
  // Moves focus to an element by id once it is shown: after a pick, the
  // field's Remove button or, after Remove, the picker.
  focus?: (id: string) => void;
  // Issue #289: a prefix for the ids, so the same field in an action's
  // dialog and in the form behind it never share one; and whether to offer
  // an upload (the dialog sends no files, so it only picks).
  prefix?: string;
  upload?: boolean;
};

export class ImageFields {
  readonly #o: ImageFieldOptions;
  // What the person chose in this form, by field (null: removed); a field
  // not here shows its saved value.
  readonly #chosen = new Map<string, string | null>();
  readonly #pickers = new Map<string, Picker>();
  // Files whose details are known (from the kernel's refs, the picker, an
  // upload), for the name under a thumbnail.
  readonly #known = new Map<string, Known>();
  #writable = new Map<string, boolean>();
  #fields = new Map<string, KindFieldInfo>();
  #saved = new Map<string, unknown>();

  readonly #p: string;

  constructor(o: ImageFieldOptions) {
    this.#o = o;
    this.#p = o.prefix ?? "";
  }

  // A new form (another thing, or the same one saved): what was chosen goes.
  reset(): void {
    this.#chosen.clear();
    this.#pickers.clear();
  }

  remember(files: Readonly<Record<string, Known>>): void {
    for (const f of Object.values(files)) this.#known.set(f.id, f);
  }

  // The value the form holds now: the choice, else the saved one.
  value(field: string, saved: unknown): unknown {
    return this.#chosen.has(field) ? this.#chosen.get(field) : saved;
  }

  node(f: KindFieldInfo, saved: unknown, writable: boolean): VNode {
    this.#fields.set(f.name, f);
    this.#saved.set(f.name, saved);
    this.#writable.set(f.name, writable);
    return this.#node(f);
  }

  #node(f: KindFieldInfo): VNode {
    const writable = this.#writable.get(f.name) ?? false;
    const v = this.value(f.name, this.#saved.get(f.name));
    const id = typeof v === "string" ? v : "";
    const known = id ? this.#known.get(id) : undefined;
    const title = one(f.title);
    const picker = this.#pickers.get(f.name);
    // Issue #350: a file field takes any file; only a raster image has a thumbnail.
    const any = f.type === "file";
    const word = any ? "file" : "image";
    return h(
      "fieldset",
      { class: "image-field", id: `${this.#p}image-${f.name}` },
      h("legend", {}, title, f.required ? " *" : null),
      h("input", { type: "hidden", name: `f:${f.name}`, value: id }),
      h(
        "div",
        { class: "image-now" },
        id && known && RASTER.test(known.contentType) ? thumb(id, title, "image-thumb") : placeholder(any ? "layers" : "image", known ? one(known.name) : id ? `The ${word} is gone` : `No ${word}`, "image-thumb empty"),
        h("span", { class: "muted small" }, id ? (known ? `${one(known.name)}, ${sizeText(known.size)}` : `This ${word} is no longer in Media.`) : `No ${word}.`),
      ),
      writable
        ? [
            hOn(
              "details",
              { class: "image-picker", id: `${this.#p}pick-${f.name}`, open: picker?.open === true },
              { toggle: (open) => void (open ? (this.#pickers.get(f.name)?.open ? undefined : this.openPicker(f.name)) : this.#closed(f.name)) },
              h("summary", { id: `${this.#p}pick-sum-${f.name}` }, "Choose from Media"),
              picker?.open ? this.#pickerBody(f.name, picker) : null,
            ),
            this.#o.upload === false ? null : h("label", { class: "image-upload" }, `Or upload ${any ? "a file" : "an image"}`, h("input", { type: "file", name: uploadName(f.name), accept: any ? FILE_ACCEPT : IMAGE_ACCEPT })),
            id ? hOn("button", { type: "button", class: "small", id: `${this.#p}image-clear-${f.name}` }, { click: () => this.pick(f.name, null) }, "Remove") : null,
          ]
        : null,
    );
  }

  #pickerBody(field: string, p: Picker): VNode {
    const any = this.#fields.get(field)?.type === "file";
    const word = any ? "file" : "image";
    return h(
      "div",
      { class: "picker-body" },
      hOn("input", { type: "search", id: `${this.#p}pick-text-${field}`, value: p.text, placeholder: `Search ${word}s by name`, "aria-label": `Search ${word}s by name`, autocomplete: "off" }, { input: (v) => void this.search(field, v) }),
      p.error
        ? h("p", { class: "notice error", role: "alert" }, p.error)
        : p.files === null
          ? h("p", { class: "muted small" }, "Loading…")
          : p.files.length === 0
            ? h("p", { class: "muted small" }, p.text ? `No ${word} has that name.` : `No ${word}s yet. Upload one below, or in Media.`)
            : h(
                "ul",
                { class: "image-grid", id: `${this.#p}pick-list-${field}` },
                p.files.map((file) =>
                  h("li", {}, hOn("button", { type: "button", class: "image-choice", id: `${this.#p}pick-${field}-${file.id}`, "aria-label": `Use ${one(file.name)}` }, { click: () => this.pick(field, file.id) }, RASTER.test(file.contentType) ? thumb(file.id, "", "image-thumb") : placeholder("layers", one(file.name), "image-thumb empty"), h("span", { class: "small" }, one(file.name)))),
                ),
              ),
      !p.error && p.next ? hOn("button", { type: "button", class: "small", id: `${this.#p}pick-more-${field}` }, { click: () => this.more(field), busy: "Loading…" }, "Show more") : null,
    );
  }

  #draw(field: string): void {
    const f = this.#fields.get(field);
    if (f && this.#o.replace) this.#o.replace(this.#node(f));
    else this.#o.redraw();
  }

  #closed(field: string): void {
    const p = this.#pickers.get(field);
    if (p) p.open = false;
  }

  // Public so tests can drive them the same way the DOM applier does.
  async openPicker(field: string): Promise<void> {
    const p = this.#pickers.get(field) ?? { open: true, text: "", files: null, next: null, error: null };
    p.open = true;
    this.#pickers.set(field, p);
    await this.search(field, p.text);
  }

  async search(field: string, text: string): Promise<void> {
    const p = this.#pickers.get(field) ?? { open: true, text, files: null, next: null, error: null };
    p.text = text;
    this.#pickers.set(field, p);
    await this.#page(field, p);
  }

  // The next page of images, under those shown.
  async more(field: string): Promise<void> {
    const p = this.#pickers.get(field);
    if (p?.next) await this.#page(field, p, p.next);
  }

  async #page(field: string, p: Picker, after?: string): Promise<void> {
    const text = p.text;
    try {
      const any = this.#fields.get(field)?.type === "file";
      const r = await this.#o.client.listFiles({ ...(any ? {} : { type: "image" }), ...(text.trim() ? { text: text.trim() } : {}), ...(after ? { after } : {}) });
      // A newer search may have answered first.
      if (p.text !== text) return;
      const files = any ? r.files : r.files.filter((x) => RASTER.test(x.contentType));
      p.files = after ? [...(p.files ?? []), ...files] : files;
      p.next = r.next;
      p.error = null;
      for (const x of files) this.#known.set(x.id, x);
    } catch (err) {
      p.error = errorMessages(err).join(" ");
    }
    this.#draw(field);
  }

  // Focus then goes to the field's Remove button, or to the picker once the
  // image is removed, so it is not lost with the button that was pressed.
  pick(field: string, id: string | null): void {
    this.#chosen.set(field, id);
    const p = this.#pickers.get(field);
    if (p) p.open = false;
    this.#draw(field);
    this.#o.focus?.(id ? `${this.#p}image-clear-${field}` : `${this.#p}pick-sum-${field}`);
  }

  // After an upload on Save: the new file is the field's value.
  uploaded(field: string, file: Known): void {
    this.#known.set(file.id, file);
    this.#chosen.set(field, file.id);
  }
}
