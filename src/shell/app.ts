// Browser entry of the admin shell, loaded by src/pages/index.astro.
import { httpClient } from "./client.ts";
import { copier, selectText } from "./clipboard.ts";
import { errorBox, errorMessage } from "./common.ts";
import { frameHooks, mount, replaceById, showOpenTabs } from "./dom.ts";
import { viewMemory } from "./experience.ts";
import { modeStore } from "./appearance-view.ts";
import { areaStore, installMenu } from "./menu.ts";
import { installPalette } from "./palette.ts";
import { installDialog } from "./dialog.ts";
import { Shell, parseHash } from "./routes.ts";
import type { VNode } from "./vdom.ts";

const target = document.getElementById("app");
if (!target) throw new Error("shell: #app is missing");
const app: Element = target;

// Renders run one at a time; a request that arrives during a render is
// folded into one more render afterwards.
let running = false;
let again = false;
// A copy the browser refused selects the text instead (clipboard.ts). The
// page is drawn again to say so, which replaces its nodes, so the text is
// selected after that render.
let selectNext: string | null = null;
// Issue #288: the element to focus once the page is drawn (a control that
// was redrawn, such as an image field after a pick).
let focusNext: string | null = null;
// Issue #266: plugin components whose data arrived while the page was being
// drawn, put in once it is shown.
let fills: VNode[] = [];
// Issue #280: the route last drawn. The content panel scrolls on its own; a
// page drawn again for the same route (a form, a tab) keeps its place, a new
// route starts at the top, with a short cross-fade where the browser has
// view transitions and the person has not asked for less motion.
let drawnHash: string | null = null;
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
type Transitions = { startViewTransition?: (update: () => void) => unknown };

function draw(node: VNode, hash: string): void {
  const scroller = document.getElementById("page");
  const keep = hash === drawnHash && scroller ? scroller.scrollTop : 0;
  const put = () => {
    mount(app, node, document);
    const next = document.getElementById("page");
    if (next) next.scrollTop = keep;
  };
  const doc = document as Document & Transitions;
  if (hash !== drawnHash && drawnHash !== null && doc.startViewTransition && !reduced.matches) doc.startViewTransition(put);
  else put();
  drawnHash = hash;
}

async function render(): Promise<void> {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      // Fills meant for an earlier pass: this pass draws that data itself.
      fills = [];
      app.setAttribute("aria-busy", "true");
      try {
        const hash = location.hash;
        sayPlain();
        draw(await shell.render(parseHash(hash)), hash);
      } catch (err) {
        mount(app, errorBox("This page could not be shown.", [errorMessage(err)]), document);
      } finally {
        app.setAttribute("aria-busy", "false");
      }
    } while (again);
    const pending = fills;
    fills = [];
    for (const node of pending) replaceById(app, node, document);
    // The page's nodes are new: a row of tabs wider than the screen starts
    // at its first tab again.
    showOpenTabs(app);
    if (selectNext !== null) {
      const id = selectNext;
      selectNext = null;
      selectText(document, id);
    }
    if (focusNext !== null) {
      const id = focusNext;
      focusNext = null;
      document.getElementById(id)?.focus();
    }
  } finally {
    running = false;
  }
}

const storage = (() => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
})();
// Light or dark, the person's choice in this browser (issue #277): put on
// the page's root now, before anything is drawn, signed in or not.
const mode = modeStore(storage, document.documentElement);
// The menu areas a person closed, per browser (issue #259).
const areas = areaStore(storage);

// A Mac's keyboard: hints name ⌘ rather than Ctrl.
const mac = /Mac|iPhone|iPad/.test((navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform ?? "");

// ?plain: the app without any plugin's theme, layout or design kit, for when
// one of them hides what a person needs (docs/shell.md section 3e).
const plain = new URLSearchParams(location.search).has("plain");
if (plain) document.getElementById("os-theme")?.remove();
// The kernel leaves the look out of frames, cards and lists too.
const sayPlain = () => {
  document.cookie = `os_plain=${plain ? "1" : ""}; path=/; samesite=strict${plain ? "" : "; max-age=0"}${location.protocol === "https:" ? "; secure" : ""}`;
};
sayPlain();
// Tabs share the cookie: each says its own again before it is used.
window.addEventListener("focus", sayPlain);

const shell = new Shell(httpClient("/api"), () => void render(), undefined, {
  mac,
  plain,
  areas,
  mode,
  // Issue #259: after the Owner chooses a theme, the stylesheet is asked
  // for again.
  themeChanged: () => {
    const link = document.getElementById("os-theme");
    if (link) link.setAttribute("href", `/api/theme.css?at=${Date.now()}`);
  },
  origin: location.origin,
  // Issue #375: a sign-in provider's page opens in this tab.
  leave: (url) => location.assign(url),
  navigate: (hash) => {
    if (location.hash === hash) void render();
    else location.hash = hash;
  },
  // navigator.clipboard is missing on a page that is not served over https.
  copy: copier(navigator.clipboard, (id) => void (selectNext = id)),
  // A search box changes the list under it and nothing else, so the box
  // stays the element the person is typing in. While the page is being
  // drawn, it is drawn once more instead, and then shows that list. A page
  // that does not hold the element is left as it is.
  replace: (node) => {
    if (running) again = true;
    else replaceById(app, node, document);
  },
  // Issue #288: moves focus to an element by id, after the page is drawn
  // when it is being drawn.
  focus: (id) => {
    if (running) focusNext = id;
    else document.getElementById(id)?.focus();
  },
  // Issue #266: a plugin page's component, filled in as its data arrives.
  // During a render it waits for the page to be shown; it never asks for
  // another render, so data arriving early cannot start a loop of renders.
  fill: (node) => {
    if (running) fills.push(node);
    else replaceById(app, node, document);
  },
  // Issue #261: activity is asked for again while something moves, never
  // while the page is hidden.
  timer: (ms, run) => {
    const id = setTimeout(run, ms);
    return () => clearTimeout(id);
  },
  visible: () => document.visibilityState === "visible",
  // Issue #289: the dialog an action with input opens.
  dialog: installDialog(document, window),
  // Issue #296: the person's choice of view on Media, Contacts and lists.
  views: viewMemory(storage),
});
// Issue #296: experience frames. dom.ts hands each frame's element to the
// shell's host, and the host reads every message the window gets: it keeps
// only those from a frame's own window that carry that frame's token.
frameHooks.experience = (el, key) => shell.experienceHost.attach(el, key);
window.addEventListener("message", (e) => shell.experienceHost.onMessage({ source: e.source, origin: e.origin, data: e.data }));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  sayPlain();
  shell.pageShown();
});
installMenu(document, window, areas);
installPalette(document, window, {
  load: () => shell.paletteItems(),
  navigate: (hash) => {
    if (location.hash === hash) void render();
    else location.hash = hash;
  },
  mac,
});
window.addEventListener("hashchange", () => void render());
void render();
