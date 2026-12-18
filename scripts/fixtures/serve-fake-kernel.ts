// TEST FIXTURE. NOT THE KERNEL.
//
// Serves the built shell (dist/) and the fake kernel API on 127.0.0.1 so a
// person can look at the shell in a browser before the real kernel routes
// exist. Run with `npm run shell:fake`, then open the printed URL.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeKernel } from "./fake-kernel.ts";
import { SHELL_BASE, SHELL_HEADERS } from "../../worker/kernel/host-dispatch.ts";

const dist = new URL("../../dist/", import.meta.url);
const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
// With made-up data (a business name, contacts, campaigns), so the screens
// are not empty. A second argument, marketer or staff, signs the fixture's
// one user in with that role (Owner without it), to look at what each role
// is shown.
const asked = process.argv[3];
const role = asked === "marketer" || asked === "staff" ? asked : "owner";
const kernel = await createFakeKernel({ demo: true, role });
const port = Number(process.argv[2] ?? 8790);
// The shell's own headers (SHELL_HEADERS), sent with every file like the
// Worker does, so what shows here is what shows there.
const csp = SHELL_HEADERS["content-security-policy"];

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  if (url.pathname.startsWith("/api/")) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const r = await kernel.handle(new Request(url, { method: req.method, headers: req.headers as Record<string, string>, body }));
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
    return;
  }
  // The shell is built under /_os/app/ (dist/_os/app/), and / is its index.
  const rel = url.pathname === "/" ? `${SHELL_BASE.slice(1)}index.html` : url.pathname.slice(1);
  const file = new URL(rel, dist);
  if (!fileURLToPath(file).startsWith(fileURLToPath(dist)) || rel.includes("..")) {
    res.writeHead(404).end();
    return;
  }
  try {
    const data = await readFile(file);
    res.writeHead(200, { "content-type": types[extname(rel)] ?? "application/octet-stream", "content-security-policy": csp }).end(data);
  } catch {
    res.writeHead(404).end("not found");
  }
}).listen(port, "127.0.0.1", () => console.log(`fake kernel and shell: http://127.0.0.1:${port}/ (sign in as owner@example.test with owner-password-1)`));
