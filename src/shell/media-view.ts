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
//
// Issue #295: what plugins add, each part marked as the plugin's: their
// file fields on a file's details (an Owner or a Marketer edits them), a
// filter in the bar for each choice and tags field (the search matches the
// fields' text too), and their actions on a file's details and in each
// file's "…" menu in the grid (mount-actions.ts).
import type { FileFieldInfo, FileUses, KernelClient, KindFieldInfo, MediaFile, MediaMounts, PluginFileFields, WorkspaceUser } from "./client.ts";
import type { DialogHost } from "./dialog.ts";
import { fieldControl, fieldValue } from "./field-input.ts";
import { fromPlugin, MountActions, pluginMark, type Target } from "./mount-actions.ts";
import { errorBox, errorMessages, timeNode } from "./common.ts";
import { sizeText } from "./files-view.ts";
import type { FormatOptions } from "./format.ts";
import { placeholder, thumb } from "./media-parts.ts";
import { pluginLabel } from "./names.ts";
import { storeHref } from "./store-view.ts";
import { h, hOn, type FormFiles, type FormValues, type VNode } from "./vdom.ts";
import { lines, screen } from "./arrange.ts";
import { reveal } from "./visible.ts";

export type MediaOptions = {
  client: KernelClient;
  onChange: () => void;
  navigate: (hash: string) => void;
  format?: FormatOptions;
  // Puts a node in the place of the element with its id (routes.ts); the
  // search changes only the grid.
  replace?: (node: VNode) => void;
  // Issue #295: the dialog a plugin action with input opens, focus by id,
  // and a nudge to ask for activity after an action ran.
  dialog?: DialogHost;
  focus?: (id: string) => void;
  started?: () => void;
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

// A file field as a form control (field-input.ts): tags are typed as one
// line, separated by commas.
const asInput = (f: FileFieldInfo): KindFieldInfo => ({ name: f.name, title: f.title, type: f.type === "tags" ? "text" : f.type, ...(f.description !== undefined ? { description: f.description } : {}), ...(f.options ? { options: [...f.options] } : {}) });
const shownValue = (f: FileFieldInfo): string => (f.value === null ? "" : Array.isArray(f.value) ? f.value.join(", ") : f.type === "boolean" ? (f.value ? "Yes" : "No") : String(f.value));

// What a plugin's fields form holds, as the values the kernel takes: each
// field's value, null to clear it. Tags are split at commas.
export function fileFieldValues(fields: readonly FileFieldInfo[], values: FormValues): { values: Record<string, unknown>; problems: string[] } {
  const out: Record<string, unknown> = {};
  const problems: string[] = [];
  for (const f of fields) {
    const raw = values[`f:${f.name}`];
    if (f.type === "tags") {
      const tags = [...new Set(String(raw ?? "").split(",").map((t) => t.trim()).filter((t) => t !== ""))];
      out[f.name] = tags.length ? tags : null;
      continue;
    }
    const r = fieldValue(asInput(f), raw);
    if (r.problem) problems.push(r.problem);
    else out[f.name] = r.value === undefined ? null : r.value;
  }
  return { values: out, problems };
}

const tileTarget = (id: string): Target => ({ key: `tile:${id}`, base: { fileId: id }, ids: `media-tile-${id}` });
const detailTarget = (id: string): Target => ({ key: `detail:${id}`, base: { fileId: id }, ids: "media-detail" });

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
  // Issue #295: what plugins add (read once per visit), the filters chosen
  // ("<plugin>.<field>" to a value), the person drawn for, and what a
  // plugin's fields form held when the kernel refused it.
  #mounts: MediaMounts | null = null;
  #filters: Record<string, string> = {};
  #me: WorkspaceUser | null = null;
  #fieldKeep: { file: string; plugin: string; values: FormValues } | null = null;
  readonly #actions: MountActions;

  constructor(o: MediaOptions) {
    this.#o = o;
    this.#actions = new MountActions({ client: o.client, dialog: o.dialog, focus: o.focus, started: o.started, shown: () => this.#changed() });
  }

  // An action ran: it may have changed a file's fields, so the grid and the
  // filters (tags in use) are read again.
  #changed(): void {
    this.#loaded = null;
    this.#mounts = null;
    this.#o.onChange();
  }

  // The plugin actions, for tests (they drive them as the DOM would).
  get actions(): MountActions {
    return this.#actions;
  }

  leave(route: string): void {
    if (route !== "media") {
      this.#status = undefined;
      this.#text = "";
      this.#type = "";
      this.#loaded = null;
      this.#confirming = null;
      this.#mounts = null;
      this.#filters = {};
      this.#fieldKeep = null;
      this.#actions.reset();
    }
  }

  async #loadMounts(): Promise<MediaMounts> {
    if (!this.#mounts) {
      try {
        this.#mounts = await this.#o.client.mediaMounts();
      } catch {
        // Without them Media is the app's own: no plugin filters or actions.
        return { filters: [], actions: [] };
      }
    }
    return this.#mounts;
  }

  async render(me: WorkspaceUser, selected?: string): Promise<VNode> {
    const writable = mayWrite(me);
    if (selected !== this.#selected) this.#confirming = null;
    this.#selected = selected;
    this.#me = me;
    const mounts = await this.#loadMounts();
    const grid = await this.#grid();
    const details = selected ? await this.#details(me, selected) : null;
    return screen("media", { class: "media" }, {
      title: h("header", { class: "page-head" }, h("h1", {}, "Media"), null),
      intro: h("p", { class: "muted" }, "The files of this workspace: images, PDFs and text files. A file becomes public on your site only when an approved page or email uses it."),
      _status: this.#statusBox(),
      upload: writable ? this.#uploadForm() : null,
      filters: h(
        "div",
        { class: "searchbar media-filters" },
        h("div", { class: "segs", id: "media-types", role: "group", "aria-label": "Show files of a type" }, MEDIA_TYPES.map((t) => hOn("button", { type: "button", id: `media-type-${t.id || "all"}`, class: this.#type === t.id ? "seg on" : "seg", "aria-pressed": this.#type === t.id ? "true" : "false" }, { click: () => this.setType(t.id) }, t.label))),
        h("div", { class: "field" }, hOn("input", { type: "search", id: "media-search", value: this.#text, placeholder: mounts.filters.length ? "Search by name or details" : "Search by name", "aria-label": "Search files", autocomplete: "off" }, { input: (v) => void this.search(v) })),
        // Issue #295: a filter for each plugin's choice and tags field.
        mounts.filters.map((f) => {
          const key = `${f.plugin}.${f.field}`;
          const id = `media-filter-${f.plugin}-${f.field}`;
          return h(
            "div",
            { class: "field" },
            h("label", { for: id }, one(f.title), " ", h("small", { class: "muted" }, `(${pluginMark(f.plugin, f.displayName)})`)),
            hOn("select", { id }, { input: (v) => this.setFilter(key, v) }, h("option", { value: "" }, "Any"), f.values.map((v) => h("option", { value: v, selected: this.#filters[key] === v }, one(v)))),
          );
        }),
      ),
      files: h("div", { class: selected ? "media-body with-details" : "media-body" }, grid, details),
    });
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
    return `${this.#type}|${this.#text.trim()}|${JSON.stringify(Object.entries(this.#filters).sort())}`;
  }

  async #load(after?: string): Promise<void> {
    const key = this.#key();
    try {
      const r = await this.#o.client.listFiles({ ...(this.#type ? { type: this.#type } : {}), ...(this.#text.trim() ? { text: this.#text.trim() } : {}), ...(after ? { after } : {}), limit: 100, ...(Object.keys(this.#filters).length ? { fields: { ...this.#filters } } : {}) });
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
    if (!l.files.length) return h("div", { id: "media-grid" }, h("p", { class: "muted" }, this.#text || this.#type || Object.keys(this.#filters).length ? "No file matches." : "No files yet."));
    return h(
      "div",
      { id: "media-grid" },
      lines("media", "files", l.files.map((f) => ({ title: one(f.name), text: [`${TYPE_WORD[f.contentType]?.split(" ")[0] ?? "File"}, ${sizeText(f.size)}`, f.missing ? ". Missing: not in the backup" : null, f.id === selected ? ". Open now" : null], tone: f.missing ? "bad" : undefined, href: mediaHref(f.id), picture: RASTER.test(f.contentType) && !f.missing ? thumb(f.id, "", "media-thumb") : placeholder(TYPE_ICON[f.contentType] ?? "pen", TYPE_WORD[f.contentType] ?? "A file", "media-thumb empty"), actions: this.#me && this.#mounts ? this.#actions.menu(this.#mounts.actions, this.#me, tileTarget(f.id)) : null })), h(
        "ul",
        { class: "media-grid" },
        l.files.map((f) =>
          h(
            "li",
            { class: f.id === selected ? "media-tile on" : "media-tile" },
            h(
              "a",
              { href: mediaHref(f.id), id: `media-${f.id}`, "aria-current": f.id === selected ? "true" : null },
              RASTER.test(f.contentType) && !f.missing ? thumb(f.id, "", "media-thumb") : placeholder(TYPE_ICON[f.contentType] ?? "pen", TYPE_WORD[f.contentType] ?? "A file", "media-thumb empty"),
              h("span", { class: "media-name" }, one(f.name)),
              h("small", { class: "muted" }, `${TYPE_WORD[f.contentType]?.split(" ")[0] ?? "File"}, ${sizeText(f.size)}`),
              // Issue #351: restored from a backup that left its contents out.
              f.missing ? h("small", { class: "warn", id: `media-missing-${f.id}` }, "Missing: not in the backup") : null,
            ),
            // Issue #295: plugins' actions on this file, outside its link.
            this.#me && this.#mounts ? this.#actions.menu(this.#mounts.actions, this.#me, tileTarget(f.id)) : null,
          ),
        ),
      )),
      l.error ? errorBox("Could not load more files.", l.error) : null,
      l.next ? hOn("button", { type: "button", class: "small", id: "media-more" }, { click: () => this.more(), busy: "Loading…" }, "Show more") : null,
    );
  }

  async #details(me: WorkspaceUser, id: string): Promise<VNode> {
    let info: { file: MediaFile; uses: FileUses; fields?: readonly PluginFileFields[] };
    try {
      info = await this.#o.client.fileInfo(id);
    } catch (err) {
      return h("aside", { class: "media-details", id: "media-details" }, errorBox("Could not load this file.", errorMessages(err)));
    }
    const { file: f, uses } = info;
    const actions = this.#mounts?.actions ?? [];
    const parts = [...new Set([...(info.fields ?? []).map((p) => p.plugin), ...actions.map((a) => a.plugin)])];
    const name = one(f.name);
    const src = `/api/files/${f.id}`;
    const added = f.source === "import" ? `Imported by ${f.plugin ? (pluginLabel(f.plugin) ?? "a plugin") : "a plugin"}` : "Uploaded";
    return h(
      "aside",
      { class: "media-details", id: "media-details", "aria-label": `Details of ${name}` },
      h("h2", {}, name),
      f.missing ? h("p", { class: "warn", id: "media-details-missing" }, "This file's contents are missing: they were not in the backup it was restored from. Upload it again.") : null,
      f.missing ? null : RASTER.test(f.contentType) ? h("a", { href: src, target: "_blank", rel: "noopener noreferrer" }, thumb(f.id, name, "media-preview")) : h("p", {}, h("a", { href: src, target: "_blank", rel: "noopener noreferrer" }, "Download it")),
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
      // Issue #295: each plugin's part, marked as the plugin's.
      versionsPart(me, f, uses, () => this.useLatest(f.id)),
      parts.map((p) => this.#pluginPart(me, f.id, p, (info.fields ?? []).find((x) => x.plugin === p), actions.filter((a) => a.plugin === p))),
      this.#actions.result(detailTarget(f.id)),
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

  // A plugin's fields on the file (a form for an Owner or a Marketer, else
  // the values) and its actions, under "From the plugin X".
  #pluginPart(me: WorkspaceUser, fileId: string, plugin: string, fields: PluginFileFields | undefined, actions: MediaMounts["actions"]): VNode {
    const writable = mayWrite(me);
    const keep = this.#fieldKeep && this.#fieldKeep.file === fileId && this.#fieldKeep.plugin === plugin ? this.#fieldKeep.values : null;
    const list = fields?.fields ?? [];
    const valueOf = (f: FileFieldInfo): unknown => {
      if (keep && `f:${f.name}` in keep) return f.type === "boolean" ? keep[`f:${f.name}`] === true || keep[`f:${f.name}`] === "on" : keep[`f:${f.name}`];
      return Array.isArray(f.value) ? f.value.join(", ") : f.value;
    };
    return h(
      "section",
      { class: "plugin-part", id: `media-plugin-${plugin}` },
      h("h3", {}, fromPlugin(plugin, fields?.displayName ?? actions[0]?.displayName)),
      list.length === 0
        ? null
        : writable
          ? hOn(
              "form",
              { class: "form", id: `media-fields-${plugin}` },
              { submit: (v) => this.saveFields(fileId, plugin, list, v), busy: "Saving…" },
              list.map((f) => [fieldControl(asInput(f), valueOf(f), true), f.type === "tags" ? h("small", { class: "muted" }, "Separate tags with commas.") : null]),
              h("button", { type: "submit", class: "primary small", id: `media-fields-save-${plugin}` }, "Save"),
            )
          : h("dl", { class: "media-facts", id: `media-fields-${plugin}` }, list.map((f) => [h("dt", {}, one(f.title)), h("dd", {}, f.value === null ? h("span", { class: "muted" }, "None") : one(shownValue(f)))])),
      actions.length ? this.#actions.groups(actions, me, detailTarget(fileId)) : null,
    );
  }

  // Public so tests can drive it the same way the DOM applier does.
  async saveFields(fileId: string, plugin: string, fields: readonly FileFieldInfo[], values: FormValues): Promise<void> {
    const r = fileFieldValues(fields, values);
    if (r.problems.length) {
      this.#fieldKeep = { file: fileId, plugin, values };
      this.#status = { kind: "error", messages: r.problems };
      return this.#o.onChange();
    }
    try {
      await this.#o.client.setFileFields(fileId, plugin, r.values);
      this.#fieldKeep = null;
      this.#status = { kind: "ok", messages: ["Saved."] };
      // Tags in use and the grid may have changed.
      this.#mounts = null;
      this.#loaded = null;
    } catch (err) {
      this.#fieldKeep = { file: fileId, plugin, values };
      this.#status = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }

  // Issue #295: a plugin field's filter ("" for any).
  setFilter(key: string, value: string): void {
    if (value) this.#filters[key] = value;
    else delete this.#filters[key];
    this.#o.onChange();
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

  // Issue #297: "Use the new version in N places": each place is asked for
  // again; nothing changes until each is signed off.
  async useLatest(id: string): Promise<void> {
    try {
      const r = await this.#o.client.useLatestVersion(id);
      this.#status = {
        kind: r.refused.length ? "error" : "ok",
        messages: [
          ...(r.asked.length ? [`Asked for sign-off of ${r.asked.map((a) => a.what).join(", ")}. They keep the version they have until it is approved.`] : []),
          ...r.refused.map((x) => `${x.what}: ${x.reason}`),
        ],
      };
    } catch (err) {
      this.#status = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }
}

// Issue #297: the versions kept and the places that still use an older one.
function versionsPart(me: WorkspaceUser, f: MediaFile, uses: FileUses, useLatest: () => Promise<void>): VNode | null {
  const versions = uses.versions ?? [];
  const older = uses.older;
  const n = (older?.pages.length ?? 0) + (older?.items.filter((i) => i.state === "active").length ?? 0);
  // Issue #351: restored from a backup that did not hold its contents.
  if (versions.length < 2 && n === 0 && !older?.items.length && !older?.waitingPages.length) return null;
  return h(
    "section",
    { class: "media-versions", id: "media-versions" },
    h("h3", {}, "Versions"),
    h(
      "ul",
      { id: "media-version-list" },
      versions.map((v) =>
        h("li", { id: `media-version-${v.version}` }, h("a", { href: v.previewUrl, target: "_blank", rel: "noopener noreferrer" }, `Version ${v.version}`), v.current ? " (shown in Media)" : "", v.public ? [", public at ", h("code", {}, one(v.publicPath))] : "", `, ${sizeText(v.size)}`, v.plugin ? `, saved in the editor of ${pluginLabel(v.plugin) ?? v.plugin}` : "", v.missing ? ", missing (not in the backup)" : ""),
      ),
    ),
    older && (older.pages.length || older.items.length || older.waitingPages.length)
      ? h(
          "ul",
          { class: "uses", id: "media-older-uses" },
          older.pages.map((p) => h("li", {}, `The published page ${one(p.path)} shows version ${p.version}`)),
          older.items.map((i) => h("li", {}, h("a", { href: storeHref(i.kind, i.itemId) }, one(plainText(i.name))), ` ${i.state === "active" ? "was approved" : "waits for sign-off"} with version ${i.version}`)),
          older.waitingPages.map((p) => h("li", {}, `The page ${one(p.path)} waiting for sign-off shows version ${p.version}`)),
        )
      : null,
    n > 0 && mayWrite(me)
      ? hOn("button", { type: "button", id: "media-use-latest" }, { click: useLatest, busy: "Asking…" }, `Use the new version in ${n} place${n === 1 ? "" : "s"}`)
      : null,
    n > 0 ? h("p", { class: "muted" }, `Each asks for a new sign-off of version ${f.version ?? 1}; until then each keeps the version it was approved with.`) : null,
  );
}
