// Browser entry of the admin shell, loaded by src/pages/index.astro.
import { httpClient } from "./client.ts";
import { mount } from "./dom.ts";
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
      const node = await shell.render(parseHash(location.hash));
      mount(app, node, document);
      app.setAttribute("aria-busy", "false");
    } while (again);
  } finally {
    running = false;
  }
}

const shell = new Shell(httpClient("/api"), () => void render());
window.addEventListener("hashchange", () => void render());
void render();
