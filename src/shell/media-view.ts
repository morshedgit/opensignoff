// The Media screen (issue #288, docs/shell.md section 3g): the workspace's
// files, like Contacts.
//
//   #/media        a grid, newest first, with a type filter and a search by
//                  name; Upload for an Owner or a Marketer
//   #/media/<id>   the same, with one file's details beside it: name, size,
//                  type, who added it, whether it is public, and where it is
//                  used (live pages, things in the store and their send
//                  approvals); Delete for an Owner or a Marketer, which the
//                  kernel refuses while a live page or an approved email
//                  uses the file
//
// Every role sees the files (GET /api/files, as /api/files/<id> is open to
// every role); upload and delete follow the upload's roles. File names and
// page titles are people's or plugins' text: shown as text.
import type { FileUses, KernelClient, MediaFile, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages, timeNode } from "./common.ts";
import { sizeText } from "./files-view.ts";
import type { FormatOptions } from "./format.ts";
import { placeholder, thumb } from "./media-parts.ts";
import { pluginLabel } from "./names.ts";
import { storeHref } from "./store-view.ts";
import { h, hOn, type FormFiles, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type MediaOptions = {
  client: KernelClient;
  onChange: () => void;
  navigate: (hash: string) => void;
  format?: FormatOptions;
  // Puts a node in the place of the element with its id (routes.ts); the
  // search changes only the grid.
  replace?: (node: VNode) => void;
};

export const MEDIA_TYPES = [
  { id: "", label: "All" },
  { id: "image", label: "Images" },
  { id: "pdf", label: "PDFs" },
  { id: "text", label: "Text" },
] as const;
export const mediaHref = (id?: string) => (id ? `#/media/${encodeURIComponent(id)}` : "#/media");
const RASTER = /^image\/(png|jpeg|gif|webp|avif)$/;
const TYPE_WORD: Record<string, string> = {
  "image/png": "PNG image",
  "image/jpeg": "JPEG image",
  "image/gif": "GIF image",
  "image/webp": "WebP image",
  "image/avif": "AVIF image",
  "image/svg+xml": "SVG image (a download)",
  "application/pdf": "PDF (a download)",
  "text/plain": "Text file (a download)",
};
const TYPE_ICON: Record<string, string> = { "application/pdf": "pen", "text/plain": "pen", "image/svg+xml": "image" };
const one = (s: unknown) => reveal(String(s ?? ""), { newlines: false });
const plainText = (v: unknown): string => (v && typeof v === "object" && (v as { kind?: unknown }).kind === "untrusted_text" ? String((v as { text: unknown }).text) : String(v ?? ""));
const mayWrite = (me: WorkspaceUser) => me.role === "owner" || me.role === "marketer";
type Status = { kind: "ok" | "error"; messages: string[] };

export class MediaView {
  readonly #o: MediaOptions;
  #type = "";
  #text = "";
  #status: Status | undefined;
  // Counts each search, so an older answer that comes back later is dropped.
  #asked = 0;
  // The files shown for the filters in `key`, with the next page's cursor
  // ("Show more"); read again when the filters change or a file is added
  // or deleted.
  #loaded: { key: string; files: MediaFile[]; next: string | null; error: string[] | null } | null = null;
  // The open file, kept so the grid a search draws still marks it.
  #selected: string | undefined;
  // The file whose Delete was pressed once and waits for the confirm.
  #confirming: string | null = null;

  constructor(o: MediaOptions) {
    this.#o = o;
  }

  leave(route: string): void {
    if (route !== "media") {
      this.#status = undefined;
      this.#text = "";
      this.#type = "";
      this.#loaded = null;
      this.#confirming = null;
    }
  }

  async render(me: WorkspaceUser, selected?: string): Promise<VNode> {
    const writable = mayWrite(me);
    if (selected !== this.#selected) this.#confirming = null;
    this.#selected = selected;
    const grid = await this.#grid();
    const details = selected ? await this.#details(me, selected) : null;
    return h(
      "section",
      { class: "media" },
      h("header", { class: "page-head" }, h("h1", {}, "Media"), null),
      h("p", { class: "muted" }, "The files of this workspace: images, PDFs and text files. A file becomes public on your site only when an approved page or email uses it."),
      this.#statusBox(),
      writable ? this.#uploadForm() : null,
      h(
        "div",
        { class: "searchbar media-filters" },
        h("div", { class: "segs", id: "media-types", role: "group", "aria-label": "Show files of a type" }, MEDIA_TYPES.map((t) => hOn("button", { type: "button", id: `media-type-${t.id || "all"}`, class: this.#type === t.id ? "seg on" : "seg", "aria-pressed": this.#type === t.id ? "true" : "false" }, { click: () => this.setType(t.id) }, t.label))),
        h("div", { class: "field" }, hOn("input", { type: "search", id: "media-search", value: this.#text, placeholder: "Search by name", "aria-label": "Search files by name", autocomplete: "off" }, { input: (v) => void this.search(v) })),
      ),
      h("div", { class: selected ? "media-body with-details" : "media-body" }, grid, details),
    );
  }

  #statusBox(): VNode | null {
    const s = this.#status;
    return s ? h("div", { class: s.kind === "ok" ? "notice ok" : "notice error", role: s.kind === "ok" ? "status" : "alert", id: "media-status" }, s.messages.length === 1 ? s.messages[0] : h("ul", {}, s.messages.map((m) => h("li", {}, m)))) : null;
  }

  #uploadForm(): VNode {
    return hOn(
      "form",
      { class: "form media-upload", id: "media-upload" },
      { submit: (_v, files) => this.upload(files), busy: "Uploading…" },
      h("label", {}, "Add a file", h("input", { type: "file", name: "file", required: true, accept: "image/png,image/jpeg,image/gif,image/webp,image/avif,image/svg+xml,application/pdf,text/plain" })),
      h("button", { type: "submit", class: "primary", id: "media-upload-button" }, "Upload"),
    );
  }

  #key(): string {
    return `${this.#type}|${this.#text.trim()}`;
  }

  async #load(after?: string): Promise<void> {
    const key = this.#key();
    try {
      const r = await this.#o.client.listFiles({ ...(this.#type ? { type: this.#type } : {}), ...(this.#text.trim() ? { text: this.#text.trim() } : {}), ...(after ? { after } : {}), limit: 100 });
      // Filters that changed while this was asked for win.
      if (key !== this.#key()) return;
      this.#loaded = { key, files: [...(after && this.#loaded?.key === key ? this.#loaded.files : []), ...r.files], next: r.next, error: null };
    } catch (err) {
      this.#loaded = { key, files: after && this.#loaded?.key === key ? this.#loaded.files : [], next: this.#loaded?.next ?? null, error: errorMessages(err) };
    }
  }

  async #grid(): Promise<VNode> {
    if (!this.#loaded || this.#loaded.key !== this.#key()) await this.#load();
    return this.#gridNode();
  }

  #gridNode(): VNode {
    const l = this.#loaded;
    const selected = this.#selected;
    if (!l) return h("div", { id: "media-grid" });
    if (l.error && !l.files.length) return h("div", { id: "media-grid" }, errorBox("Could not load the files.", l.error));
    if (!l.files.length) return h("div", { id: "media-grid" }, h("p", { class: "muted" }, this.#text || this.#type ? "No file matches." : "No files yet."));
    return h(
      "div",
      { id: "media-grid" },
      h(
        "ul",
        { class: "media-grid" },
        l.files.map((f) =>
          h(
            "li",
            { class: f.id === selected ? "media-tile on" : "media-tile" },
            h(
              "a",
              { href: mediaHref(f.id), id: `media-${f.id}`, "aria-current": f.id === selected ? "true" : null },
              RASTER.test(f.contentType) ? thumb(f.id, "", "media-thumb") : placeholder(TYPE_ICON[f.contentType] ?? "pen", TYPE_WORD[f.contentType] ?? "A file", "media-thumb empty"),
              h("span", { class: "media-name" }, one(f.name)),
              h("small", { class: "muted" }, `${TYPE_WORD[f.contentType]?.split(" ")[0] ?? "File"}, ${sizeText(f.size)}`),
            ),
          ),
        ),
      ),
      l.error ? errorBox("Could not load more files.", l.error) : null,
      l.next ? hOn("button", { type: "button", class: "small", id: "media-more" }, { click: () => this.more(), busy: "Loading…" }, "Show more") : null,
    );
  }

  async #details(me: WorkspaceUser, id: string): Promise<VNode> {
    let info: { file: MediaFile; uses: FileUses };
    try {
      info = await this.#o.client.fileInfo(id);
    } catch (err) {
      return h("aside", { class: "media-details", id: "media-details" }, errorBox("Could not load this file.", errorMessages(err)));
    }
    const { file: f, uses } = info;
    const name = one(f.name);
    const src = `/api/files/${f.id}`;
    const added = f.source === "import" ? `Imported by ${f.plugin ? (pluginLabel(f.plugin) ?? "a plugin") : "a plugin"}` : "Uploaded";
    return h(
      "aside",
      { class: "media-details", id: "media-details", "aria-label": `Details of ${name}` },
      h("h2", {}, name),
      RASTER.test(f.contentType) ? h("a", { href: src, target: "_blank", rel: "noopener noreferrer" }, thumb(f.id, name, "media-preview")) : h("p", {}, h("a", { href: src, target: "_blank", rel: "noopener noreferrer" }, "Download it")),
      h(
        "dl",
        { class: "media-facts" },
        h("dt", {}, "Name"),
        h("dd", {}, name),
        h("dt", {}, "Size"),
        h("dd", {}, sizeText(f.size)),
        h("dt", {}, "Type"),
        h("dd", {}, TYPE_WORD[f.contentType] ?? one(f.contentType)),
        h("dt", {}, "Added"),
        h("dd", {}, `${added}, `, timeNode(f.addedAt, "date", this.#o.format)),
        h("dt", {}, "Public"),
        h("dd", {}, f.public ? ["Yes, at ", h("code", {}, one(f.publicPath))] : "No"),
      ),
      h("h3", {}, "Where it is used"),
      uses.pages.length || uses.things.length
        ? h(
            "ul",
            { class: "uses", id: "media-uses" },
            uses.pages.map((p) => h("li", {}, `The published page ${one(p.path)}`, p.title ? ` (${one(plainText(p.title))})` : "")),
            uses.things.map((t) => h("li", {}, h("a", { href: storeHref(t.kind, t.id) }, one(plainText(t.name))), t.approval === "active" ? " (approved to send)" : t.approval === "pending" ? " (waiting for sign-off)" : "")),
          )
        : h("p", { class: "muted", id: "media-uses" }, "Not used anywhere."),
      mayWrite(me)
        ? uses.inUse
          ? h("p", { class: "notice warn", id: "media-in-use" }, `It cannot be deleted now: ${one(uses.inUse)}.`)
          : this.#confirming === f.id
            ? h(
                "div",
                { class: "notice warn", id: "media-confirm", role: "group", "aria-label": "Confirm the delete" },
                h("p", {}, `Delete ${name} for good? Its address stops working.`),
                h(
                  "div",
                  { class: "actions" },
                  hOn("button", { type: "button", class: "danger", id: "media-delete-confirm" }, { click: () => this.remove(f.id), busy: "Deleting…" }, "Delete it"),
                  hOn("button", { type: "button", id: "media-delete-cancel" }, { click: () => this.confirmDelete(null) }, "Keep it"),
                ),
              )
            : hOn("button", { type: "button", class: "danger", id: "media-delete" }, { click: () => this.confirmDelete(f.id) }, "Delete…")
        : null,
    );
  }

  // Public so tests can drive them the same way the DOM applier does.
  setType(type: string): void {
    this.#type = MEDIA_TYPES.some((t) => t.id === type) ? type : "";
    this.#o.onChange();
  }

  // Delete asks once more, in the details (null: Keep it).
  confirmDelete(id: string | null): void {
    this.#confirming = id;
    this.#o.onChange();
  }

  async search(text: string): Promise<void> {
    this.#text = text;
    const n = ++this.#asked;
    if (!this.#o.replace) return this.#o.onChange();
    const grid = await this.#grid();
    if (n === this.#asked) this.#o.replace(grid);
  }

  // The next page, added under the files shown.
  async more(): Promise<void> {
    const l = this.#loaded;
    if (!l?.next) return;
    await this.#load(l.next);
    if (this.#o.replace) this.#o.replace(this.#gridNode());
    else this.#o.onChange();
  }

  async upload(files: FormFiles): Promise<void> {
    const file = files.file;
    if (!file || file.size === 0) {
      this.#status = { kind: "error", messages: ["Choose a file first."] };
      return this.#o.onChange();
    }
    try {
      const name = typeof (file as { name?: unknown }).name === "string" && (file as File).name ? (file as File).name : "file";
      const up = await this.#o.client.uploadFile(file, name);
      this.#loaded = null;
      this.#status = { kind: "ok", messages: [`Uploaded ${one(up.name)}.`] };
      this.#o.navigate(mediaHref(up.id));
    } catch (err) {
      this.#status = { kind: "error", messages: (err as { status?: unknown }).status === 403 ? ["Only an Owner or a Marketer can upload files."] : errorMessages(err) };
    }
    this.#o.onChange();
  }

  async remove(id: string): Promise<void> {
    try {
      await this.#o.client.deleteFile(id);
      this.#status = { kind: "ok", messages: ["Deleted."] };
      this.#loaded = null;
      this.#confirming = null;
      this.#o.navigate(mediaHref());
    } catch (err) {
      this.#status = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }
}
