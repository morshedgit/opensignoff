// Browser entry of the admin shell, loaded by src/pages/index.astro.
import { httpClient } from "./client.ts";
import { errorBox, errorMessage } from "./common.ts";
import { mount } from "./dom.ts";
import { installMenu } from "./menu.ts";
import { Shell, parseHash } from "./routes.ts";

const target = document.getElementById("app");
if (!target) throw new Error("shell: #app is missing");
const app: Element = target;

// Renders run one at a time; a request that arrives during a render is
// folded into one more render afterwards.
let running = false;
let again = false;

async function render(): Promise<void> {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      app.setAttribute("aria-busy", "true");
      try {
        mount(app, await shell.render(parseHash(location.hash)), document);
      } catch (err) {
        mount(app, errorBox("This page could not be shown.", [errorMessage(err)]), document);
      } finally {
        app.setAttribute("aria-busy", "false");
      }
    } while (again);
  } finally {
    running = false;
  }
}

const shell = new Shell(httpClient("/api"), () => void render(), undefined, {
  origin: location.origin,
  navigate: (hash) => {
    if (location.hash === hash) void render();
    else location.hash = hash;
  },
});
installMenu(document, window);
window.addEventListener("hashchange", () => void render());
void render();
