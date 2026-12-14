// Browser entry of the admin shell, loaded by src/pages/index.astro.
import { httpClient } from "./client.ts";
import { copier, selectText } from "./clipboard.ts";
import { errorBox, errorMessage } from "./common.ts";
import { mount, replaceById, showOpenTabs } from "./dom.ts";
import { modeStore } from "./appearance-view.ts";
import { areaStore, installMenu } from "./menu.ts";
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
// Issue #266: plugin components whose data arrived while the page was being
// drawn, put in once it is shown.
let fills: VNode[] = [];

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
        mount(app, await shell.render(parseHash(location.hash)), document);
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

const shell = new Shell(httpClient("/api"), () => void render(), undefined, {
  areas,
  mode,
  // Issue #259: after the Owner chooses a theme, the stylesheet is asked
  // for again.
  themeChanged: () => {
    const link = document.getElementById("os-theme");
    if (link) link.setAttribute("href", `/api/theme.css?at=${Date.now()}`);
  },
  origin: location.origin,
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
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") shell.pageShown();
});
installMenu(document, window, areas);
window.addEventListener("hashchange", () => void render());
void render();
