// Experience frames in the app (issue #296, docs/shell.md section 3h): a
// plugin's own script on a core screen, as a view mode of Media, Contacts or
// a kind's list, or as a panel on a file, a contact or a thing.
//
// The app's side of the frame:
//   - the strip "From the plugin <name> (<id>)", drawn above the frame and
//     outside it, so the plugin cannot draw over it or hide it;
//   - the channel: a message counts only when it comes from that frame's own
//     window (and an opaque origin) and, after the first hello, carries the
//     random token the app gave that frame. Each call goes to the kernel,
//     which checks it again (scopes, role, the experience's allow-list); the
//     app never answers a call itself. Calls are limited per frame here too;
//   - the fallback: a frame that does not say hello in LOAD_MS, reports an
//     error, stops answering pings, or loads a second document is removed,
//     the core screen shows instead with a notice, and the kernel writes why
//     to the plugin's log. "Try again" brings it back.
// View modes are remembered per person in this browser; the core screen is
// always one press away on the switcher or the panel tabs.
import type { ContactSummary, ExperienceInfo, ExperienceMount, KernelClient, WorkspaceUser } from "./client.ts";
import { errorMessages } from "./common.ts";
import type { DialogHost } from "./dialog.ts";
import { experienceFrame, h, hOn, type Child, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export const LOAD_MS = 10_000;
export const PING_MS = 5_000;
export const FRAME_CALLS = { calls: 120, windowMs: 60_000, inFlight: 8 };
const MIN_HEIGHT = 120;
const MAX_HEIGHT = 4000;

const one = (s: unknown) => reveal(String(s ?? ""), { newlines: false });

// The part of an <iframe> element the host uses.
export type FrameElement = {
  readonly contentWindow: unknown;
  readonly isConnected?: boolean;
  addEventListener(type: string, fn: () => void): void;
  style?: { height: string };
};
export type FrameMessage = { readonly source: unknown; readonly origin?: string; readonly data: unknown };
export type Timers = { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void; now(): number };
const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout>), now: () => Date.now() };

function randomToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export type FrameSpec = { readonly info: ExperienceInfo; readonly role: WorkspaceUser["role"]; readonly target?: string };
export const FAILURE_WORDS: Record<string, string> = { timeout: "did not start in time", crash: "stopped with an error", unresponsive: "stopped answering", navigated: "tried to leave its frame" };

type Frame = {
  readonly key: string;
  readonly spec: FrameSpec;
  el: FrameElement | null;
  token: string | null;
  loads: number;
  timer: unknown;
  pinged: boolean;
  hits: number[];
  inFlight: number;
  done: boolean;
};

export type HostDeps = {
  client: Pick<KernelClient, "experienceCall" | "experienceFailed"> & Partial<Pick<KernelClient, "experienceSaveFile" | "fileBytes" | "mergeContacts" | "getContact">>;
  // Issue #297: the app's own dialog for a merge an editor asks for: both
  // contacts as the kernel has them; true only when the person confirms.
  confirmMerge?: (keep: ContactSummary, other: ContactSummary) => Promise<boolean>;
  navigate: (hash: string) => void;
  // The page is drawn again (a frame failed: its screen falls back).
  changed: () => void;
  timers?: Timers;
  token?: () => string;
};

const identity = (s: FrameSpec) => `${s.info.plugin}/${s.info.id}/${s.target ?? ""}`;
const MEDIA_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTACT_ID = /^[A-Za-z0-9-]{1,64}$/;
const STORE_KIND = /^[a-z][a-z0-9-]{1,39}\.[a-z][a-zA-Z0-9]{0,47}$/;
const STORE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// The channels of the frames on the page.
export class ExperienceHost {
  readonly #d: HostDeps;
  readonly #t: Timers;
  readonly #frames = new Map<string, Frame>();
  // Frames given up on this page session, with why.
  readonly #failed = new Map<string, string>();
  #n = 0;

  constructor(d: HostDeps) {
    this.#d = d;
    this.#t = d.timers ?? realTimers;
  }

  // A frame about to be drawn: its key for experienceFrame.
  register(spec: FrameSpec): string {
    for (const [k, f] of this.#frames) if (f.done || (f.el && f.el.isConnected === false)) this.#drop(k);
    while (this.#frames.size >= 50) this.#drop(this.#frames.keys().next().value as string);
    const key = `x${++this.#n}`;
    this.#frames.set(key, { key, spec, el: null, token: null, loads: 0, timer: null, pinged: false, hits: [], inFlight: 0, done: false });
    return key;
  }

  failure(spec: FrameSpec): string | null {
    return this.#failed.get(identity(spec)) ?? null;
  }

  retry(spec: FrameSpec): void {
    this.#failed.delete(identity(spec));
    this.#d.changed();
  }

  // dom.ts hands over the element, before its address is set.
  attach(el: FrameElement, key: string): void {
    const f = this.#frames.get(key);
    if (!f || f.el) return;
    f.el = el;
    // The first load is the kernel's document; any later one is the frame
    // navigating itself somewhere else.
    el.addEventListener("load", () => {
      f.loads++;
      if (f.loads > 1) this.#fail(f, "navigated", "");
    });
    f.timer = this.#t.set(() => this.#fail(f, "timeout", ""), LOAD_MS);
  }

  // Every message the page's window gets (app.ts).
  onMessage(e: FrameMessage): void {
    if (e.origin !== undefined && e.origin !== "null") return;
    let f: Frame | undefined;
    for (const x of this.#frames.values()) if (x.el && !x.done && x.el.contentWindow === e.source && e.source) f = x;
    if (!f) return;
    const m = e.data;
    if (!isObj(m) || typeof m.type !== "string") return;
    if (f.token === null) {
      if (m.type === "hello") this.#connect(f);
      return;
    }
    if (m.token !== f.token) return;
    switch (m.type) {
      case "pong":
        f.pinged = false;
        return;
      case "call":
        if (typeof m.op === "string" && Array.isArray(m.args)) void this.#forward(f, m.seq, { op: m.op, args: m.args });
        return;
      case "action":
        if (typeof m.name === "string" && isObj(m.input)) void this.#forward(f, m.seq, { action: m.name, input: m.input });
        return;
      // Issue #297: an editor's writes, always to the item the frame was
      // opened on (the app's target, never an id from the frame).
      case "save":
        void this.#write(f, m.seq, "file.editor", (target) => {
          const bytes = m.bytes instanceof ArrayBuffer || ArrayBuffer.isView(m.bytes) ? (m.bytes as ArrayBuffer | ArrayBufferView) : null;
          if (!bytes || !this.#d.client.experienceSaveFile) throw new Error("saveFile takes a Blob, an ArrayBuffer or a Uint8Array.");
          const type = typeof m.contentType === "string" && /^[a-z]+\/[a-z0-9.+-]{1,60}$/.test(m.contentType) ? m.contentType : "";
          return this.#d.client.experienceSaveFile(f.spec.info.plugin, f.spec.info.id, target, new Blob([bytes as BlobPart], type ? { type } : {}));
        });
        return;
      // The file's current bytes, read by the app (the kernel sends no CORS
      // header, so the frame cannot read an image's pixels itself).
      case "file":
        void this.#write(f, m.seq, "file.editor", (target) => {
          if (!this.#d.client.fileBytes) throw new Error("The app cannot read the file here.");
          return this.#d.client.fileBytes(target);
        });
        return;
      case "update":
        if (isObj(m.input)) void this.#write(f, m.seq, "contact.editor", (target) => this.#d.client.experienceCall(f.spec.info.plugin, f.spec.info.id, { write: "CRM.updateContact", target, input: m.input }));
        return;
      case "merge":
        void this.#write(f, m.seq, "contact.editor", (target) => this.#merge(f, target, m.other));
        return;
      case "open":
        this.#open(m.target);
        return;
      case "resize":
        if (typeof m.height === "number" && Number.isFinite(m.height) && f.el?.style) f.el.style.height = `${Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, m.height)))}px`;
        return;
      case "fail":
        this.#fail(f, "crash", typeof m.message === "string" ? m.message.slice(0, 500) : "");
        return;
    }
  }

  #post(f: Frame, m: Record<string, unknown>): void {
    const w = f.el?.contentWindow as { postMessage?(m: unknown, target: string): void } | null | undefined;
    // An opaque origin cannot be named; the message goes to this frame's
    // own window only.
    w?.postMessage?.({ ...m, token: f.token }, "*");
  }

  #connect(f: Frame): void {
    this.#t.clear(f.timer);
    f.token = (this.#d.token ?? randomToken)();
    const s = f.spec;
    this.#post(f, { type: "init", context: { plugin: s.info.plugin, experience: s.info.id, mount: s.info.mount, ...(s.info.kind ? { kind: s.info.kind } : {}), ...(s.target ? { id: s.target } : {}), role: s.role } });
    this.#beat(f);
  }

  // A ping every PING_MS; a frame that has not answered the last one by
  // the next is given up. A frame no longer on the page is dropped quietly.
  #beat(f: Frame): void {
    f.timer = this.#t.set(() => {
      if (f.done) return;
      if (f.el && f.el.isConnected === false) return this.#drop(f.key);
      if (f.pinged) return this.#fail(f, "unresponsive", "");
      f.pinged = true;
      this.#post(f, { type: "ping" });
      this.#beat(f);
    }, PING_MS);
  }

  async #forward(f: Frame, seq: unknown, body: Record<string, unknown> | null, run?: () => Promise<unknown>): Promise<void> {
    if (typeof seq !== "number") return;
    const now = this.#t.now();
    f.hits = f.hits.filter((t) => t > now - FRAME_CALLS.windowMs);
    if (f.hits.length >= FRAME_CALLS.calls || f.inFlight >= FRAME_CALLS.inFlight) {
      this.#post(f, { type: "result", seq, ok: false, error: "Too many calls from this frame. Wait a moment." });
      return;
    }
    f.hits.push(now);
    f.inFlight++;
    let reply: Record<string, unknown>;
    try {
      reply = { type: "result", seq, ok: true, value: run ? await run() : await this.#d.client.experienceCall(f.spec.info.plugin, f.spec.info.id, body ?? {}) };
    } catch (err) {
      reply = { type: "result", seq, ok: false, error: errorMessages(err).join(" ") };
    }
    f.inFlight--;
    if (!f.done) this.#post(f, reply);
  }

  // An editor's write: only from an editor of that mount, on its target,
  // within the frame's call budget.
  async #write(f: Frame, seq: unknown, mount: ExperienceMount, run: (target: string) => Promise<unknown>): Promise<void> {
    if (typeof seq !== "number") return;
    const target = f.spec.target;
    if (f.spec.info.mount !== mount || !target) {
      this.#post(f, { type: "result", seq, ok: false, error: `Only a ${mount} may do this, on the item it was opened on.` });
      return;
    }
    await this.#forward(f, seq, null, () => run(target));
  }

  // A merge the editor asks for: the app's own dialog shows both contacts
  // as the kernel has them, and only the person's yes merges.
  async #merge(f: Frame, keep: string, other: unknown): Promise<unknown> {
    const c = this.#d.client;
    if (typeof other !== "string" || !CONTACT_ID.test(other) || other === keep) throw new Error("mergeContacts takes the id of another contact.");
    if (!c.getContact || !c.mergeContacts || !this.#d.confirmMerge) throw new Error("The app cannot ask about a merge here.");
    const [a, b] = await Promise.all([c.getContact(keep), c.getContact(other)]);
    if (!(await this.#d.confirmMerge(a, b))) return { merged: false };
    const r = await c.mergeContacts(keep, other, { plugin: f.spec.info.plugin, experience: f.spec.info.id });
    return { merged: true, ...(isObj(r) ? { contact: r.contact } : {}) };
  }

  // Only the app's own screens for a file, a contact or a thing.
  #open(target: unknown): void {
    if (!isObj(target)) return;
    if (typeof target.file === "string" && MEDIA_ID.test(target.file)) return this.#d.navigate(`#/media/${target.file}`);
    if (typeof target.contact === "string" && CONTACT_ID.test(target.contact)) return this.#d.navigate(`#/contacts/${encodeURIComponent(target.contact)}`);
    if (typeof target.kind === "string" && typeof target.id === "string" && STORE_KIND.test(target.kind) && STORE_ID.test(target.id)) return this.#d.navigate(`#/store/${target.kind}/${target.id}`);
  }

  #fail(f: Frame, reason: string, message: string): void {
    if (f.done) return;
    // A frame the page no longer shows (it was drawn again, or the person
    // went elsewhere) has not failed: it is dropped quietly.
    if (f.el && f.el.isConnected === false) return this.#drop(f.key);
    f.done = true;
    this.#t.clear(f.timer);
    this.#failed.set(identity(f.spec), reason);
    this.#d.client.experienceFailed(f.spec.info.plugin, f.spec.info.id, reason, message).catch(() => {});
    this.#d.changed();
  }

  #drop(key: string): void {
    const f = this.#frames.get(key);
    if (f) {
      f.done = true;
      this.#t.clear(f.timer);
    }
    this.#frames.delete(key);
  }
}

// The strip and the frame. The strip is a sibling above the frame, in the
// app's own layout: nothing inside the frame can reach it.
export function experienceBlock(host: ExperienceHost, spec: FrameSpec): VNode {
  const i = spec.info;
  const key = host.register(spec);
  return h(
    "section",
    { class: "experience", "aria-label": `${one(i.title)}, from the plugin ${one(i.displayName)}` },
    h("p", { class: "experience-strip", role: "note" }, "From the plugin ", h("strong", {}, one(i.displayName)), " (", h("code", {}, one(i.plugin)), "). It runs the plugin's own code in a sealed frame and sees only what the plugin may read."),
    experienceFrame(i.plugin, i.id, key, `${one(i.title)} by the plugin ${one(i.displayName)}`, "experience-frame"),
  );
}

function failedNotice(host: ExperienceHost, spec: FrameSpec, reason: string, what: string): VNode {
  return h(
    "div",
    { class: "notice warn", role: "status", id: "experience-failed" },
    `${one(spec.info.title)} from the plugin ${one(spec.info.displayName)} ${FAILURE_WORDS[reason] ?? "stopped"}, so ${what} is shown. The plugin's log has the details. `,
    hOn("button", { type: "button", class: "small", id: "experience-retry" }, { click: () => host.retry(spec) }, "Try again"),
  );
}

// The person's choice of view, kept in this browser per person.
export type ViewMemory = { get(key: string): string | null; set(key: string, value: string): void };
export function viewMemory(storage: Pick<Storage, "getItem" | "setItem"> | null): ViewMemory {
  const mem = new Map<string, string>();
  return {
    get: (k) => {
      try {
        return storage ? storage.getItem(k) : (mem.get(k) ?? null);
      } catch {
        return mem.get(k) ?? null;
      }
    },
    set: (k, v) => {
      mem.set(k, v);
      try {
        storage?.setItem(k, v);
      } catch {
        // Kept for this page only.
      }
    },
  };
}

const LIST_MOUNT: Record<"media" | "contacts" | "kind", ExperienceMount> = { media: "media.view", contacts: "contacts.view", kind: "kind.view" };
const PANEL_MOUNT: Record<"file" | "contact" | "thing", ExperienceMount> = { file: "file.panel", contact: "contact.panel", thing: "thing.panel" };
// Issue #297: editors, "Open with" beside the panels. A file editor saves
// only for an Owner or a Marketer, so it is offered only to them.
const EDITOR_MOUNT: Partial<Record<"file" | "contact" | "thing", ExperienceMount>> = { file: "file.editor", contact: "contact.editor" };
const isEditor = (i: ExperienceInfo) => i.mount === "file.editor" || i.mount === "contact.editor";
const tabLabel = (i: ExperienceInfo) => (isEditor(i) ? `Open with ${one(i.title)}` : one(i.title));

// The app's own merge dialog (issue #297): both contacts, the kernel's
// words, and the person's choice.
export function mergeDialog(keep: ContactSummary, other: ContactSummary, choose: (yes: boolean) => void): VNode {
  const who = (c: ContactSummary) => h("li", {}, h("strong", {}, one(c.name?.text ?? "(no name)")), ` ${c.email ?? "no email"}, ${c.phone ?? "no phone"}`);
  return h(
    "div",
    { class: "modal-wrap", id: "merge-dialog" },
    h("button", { type: "button", class: "modal-scrim", id: "dialog-scrim", tabindex: "-1", "aria-label": "Close" }),
    h(
      "div",
      { class: "modal", role: "dialog", "aria-modal": "true", "aria-label": "Merge these contacts?" },
      h("h2", {}, "Merge these contacts?"),
      h("p", {}, "A plugin's editor asks to merge the second contact into the first. The first stays; the second goes. Its history, tags and plugin details move to the first; its name, email, phone and notes fill only what the first has empty. A stop on marketing email moves too; an agreement does not. This cannot be undone."),
      h("ul", { id: "merge-contacts" }, who(keep), who(other)),
      h(
        "div",
        { class: "actions" },
        hOn("button", { type: "button", class: "primary", id: "merge-confirm" }, { click: () => choose(true) }, "Merge them"),
        hOn("button", { type: "button", id: "merge-cancel" }, { click: () => choose(false) }, "Keep both"),
      ),
    ),
  );
}
const CORE = "core";
const choiceOf = (i: ExperienceInfo) => `${i.plugin}/${i.id}`;

// The experiences of the installed plugins, read again at most every 15
// seconds, and the mounts on a screen.
export class Experiences {
  readonly host: ExperienceHost;
  readonly #client: KernelClient;
  readonly #memory: ViewMemory;
  readonly #changed: () => void;
  #list: { at: number; items: readonly ExperienceInfo[] } | null = null;
  // The open panel tab, by the item it is on.
  readonly #panels = new Map<string, string>();

  constructor(o: { client: KernelClient; navigate: (hash: string) => void; changed: () => void; memory?: ViewMemory; timers?: Timers; token?: () => string; dialog?: DialogHost }) {
    this.#client = o.client;
    this.#memory = o.memory ?? viewMemory(null);
    this.#changed = o.changed;
    const dialog = o.dialog;
    const confirmMerge = dialog
      ? (keep: ContactSummary, other: ContactSummary) =>
          new Promise<boolean>((resolve) => {
            const choose = (yes: boolean) => {
              dialog.close();
              resolve(yes);
            };
            dialog.show(mergeDialog(keep, other, choose), { back: "experience-tabs", onClose: () => resolve(false) });
          })
      : undefined;
    this.host = new ExperienceHost({ client: o.client, navigate: o.navigate, changed: o.changed, timers: o.timers, token: o.token, confirmMerge });
  }

  async #all(): Promise<readonly ExperienceInfo[]> {
    if (this.#list && Date.now() - this.#list.at < 15_000) return this.#list.items;
    let items: readonly ExperienceInfo[] = [];
    try {
      items = await this.#client.experiences();
    } catch {
      // No switcher and no tabs: the core screen as it is.
    }
    this.#list = { at: Date.now(), items };
    return items;
  }

  async #mounted(mount: ExperienceMount, kind?: string): Promise<ExperienceInfo[]> {
    return (await this.#all()).filter((e) => e.mount === mount && (kind === undefined || e.kind === kind));
  }

  // A list screen with its view modes: a switcher above, then the core list
  // or the chosen plugin's frame.
  async list(me: WorkspaceUser, screen: "media" | "contacts" | "kind", kind: string | undefined, core: () => Promise<VNode>): Promise<VNode> {
    const modes = await this.#mounted(LIST_MOUNT[screen], screen === "kind" ? kind : undefined);
    if (!modes.length) return core();
    const memKey = `opensignoff.view.${me.id}.${screen}${kind ? `.${kind}` : ""}`;
    const remembered = this.#memory.get(memKey);
    const chosen = modes.find((m) => choiceOf(m) === remembered) ?? null;
    const spec = chosen ? { info: chosen, role: me.role } : null;
    const failed = spec ? this.host.failure(spec) : null;
    const showFrame = spec !== null && failed === null;
    const choose = (value: string) => {
      this.#memory.set(memKey, value);
      this.#changed();
    };
    const switcher = h(
      "div",
      { class: "segs experience-modes", id: "experience-modes", role: "group", "aria-label": "Show this list as" },
      hOn("button", { type: "button", id: "experience-mode-core", class: showFrame ? "seg" : "seg on", "aria-pressed": showFrame ? "false" : "true" }, { click: () => choose(CORE) }, "Standard"),
      modes.map((m) => {
        const on = showFrame && chosen === m;
        return hOn("button", { type: "button", id: `experience-mode-${m.plugin}-${m.id}`, class: on ? "seg on" : "seg", "aria-pressed": on ? "true" : "false", title: `From the plugin ${one(m.displayName)}` }, { click: () => choose(choiceOf(m)) }, one(m.title));
      }),
    );
    if (showFrame) return h("div", { class: "experience-screen", id: "experience-screen" }, h("h1", {}, one(chosen!.title)), switcher, experienceBlock(this.host, spec));
    return h("div", { class: "experience-screen" }, switcher, spec && failed ? failedNotice(this.host, spec, failed, "the standard view") : null, await core());
  }

  // A page of its own in the menu, or null when no plugin has it. There is no
  // screen of the app behind it, so a frame that failed says so and offers
  // to try again.
  async page(me: WorkspaceUser, plugin: string, id: string): Promise<VNode | null> {
    const info = (await this.#mounted("page")).find((e) => e.plugin === plugin && e.id === id);
    if (!info) return null;
    const spec = { info, role: me.role };
    const failed = this.host.failure(spec);
    return h("div", { class: "experience-screen", id: "experience-screen" }, h("h1", {}, one(info.title)), failed === null ? experienceBlock(this.host, spec) : failedNotice(this.host, spec, failed, "nothing else"));
  }

  // A detail screen with its panels: tabs above. Defaults to Details unless
  // the kind declares `detail.panel`, in which case that panel opens first
  // (with Details one click away and shown automatically if the panel fails).
  async detail(me: WorkspaceUser, screen: "file" | "contact" | "thing", kind: string | undefined, target: string, core: () => Promise<VNode>, defaultPanel?: string, framed?: (panels: { tabs: Child; frame: VNode | null }) => Promise<VNode>): Promise<VNode> {
    const editorMount = EDITOR_MOUNT[screen];
    const editors = editorMount && (screen !== "file" || me.role !== "staff") ? await this.#mounted(editorMount) : [];
    const panels = [...(await this.#mounted(PANEL_MOUNT[screen], screen === "thing" ? kind : undefined)), ...editors];
    if (!panels.length) return core();
    const at = `${screen}/${kind ?? ""}/${target}`;
    const selected = this.#panels.get(at) ?? defaultPanel ?? CORE;
    const chosen = panels.find((p) => choiceOf(p) === selected) ?? null;
    const spec = chosen ? { info: chosen, role: me.role, target } : null;
    const failed = spec ? this.host.failure(spec) : null;
    const showFrame = spec !== null && failed === null;
    const choose = (value: string) => {
      this.#panels.set(at, value);
      this.#changed();
    };
    const coreTab = hOn("button", { type: "button", id: "experience-tab-core", class: showFrame ? "tab" : "tab active", "aria-current": showFrame ? null : "page" }, { click: () => choose(CORE) }, "Details");
    const panelTab = (p: ExperienceInfo) => {
      const on = showFrame && chosen === p;
      return hOn("button", { type: "button", id: `experience-tab-${p.plugin}-${p.id}`, class: on ? "tab active" : "tab", "aria-current": on ? "page" : null, title: `From the plugin ${one(p.displayName)}` }, { click: () => choose(choiceOf(p)) }, tabLabel(p));
    };
    const primary = defaultPanel ? panels.find((p) => choiceOf(p) === defaultPanel) ?? null : null;
    const orderedTabs = primary ? [panelTab(primary), coreTab, ...panels.filter((p) => p !== primary).map(panelTab)] : [coreTab, ...panels.map(panelTab)];
    const tabs = h("nav", { class: "tabs experience-tabs", id: "experience-tabs", "aria-label": "Panels" }, orderedTabs);
    // Issue #324: a thing's screen keeps the app's own header (its name,
    // approval state, Save and Delete) above the tabs, on Details and on a
    // panel alike; `framed` draws it around them.
    if (framed) {
      const notice = !showFrame && spec && failed ? failedNotice(this.host, spec, failed, "the details") : null;
      const inner = await framed({ tabs: [tabs, notice], frame: showFrame ? experienceBlock(this.host, spec) : null });
      return h("div", showFrame ? { class: "experience-screen", id: "experience-screen" } : { class: "experience-screen" }, inner);
    }
    if (showFrame) return h("div", { class: "experience-screen", id: "experience-screen" }, tabs, h("h1", {}, tabLabel(chosen!)), experienceBlock(this.host, spec));
    return h("div", { class: "experience-screen" }, tabs, spec && failed ? failedNotice(this.host, spec, failed, "the details") : null, await core());
  }
}
