// Issue #427 (F-06): while a restore runs (backups.ts restoreMode, from the
// safety backup of a restore over this workspace to the end of the
// restore), every entry point that writes refuses with a 503 and a plain
// message, so nothing lands in a table the restore has emptied or is
// loading, and the safety backup holds the workspace as it was:
// - the API: every request but GET, HEAD and OPTIONS, except signing in
//   with a password and out, and stopping a run (the Owner follows the
//   restore on the Backups screen and can stop it);
// - MCP: every request but GET (an AI client's tools read and write
//   through the same POST);
// - the public host: forms, the unsubscribe, provider events and calls from
//   outside (/_os/h/, any method); a tracked link still redirects and the
//   open image is still served, but neither records anything (public-site.ts);
// - the Hooks entrypoint (worker/index.ts).
// Pages, files and the app itself are still served.
// It imports only the schema, so the public site can use it.
import type { KernelEnv } from "./env.ts";
import { database } from "./schema.ts";

// The restore mode: from the safety backup of a restore over this
// workspace (or the start of a restore into an empty one) to the end of the
// restore. While it is on, the cron runs only the backup steps (cron.ts).
export async function restoreMode(env: KernelEnv): Promise<boolean> {
  const db = await database(env);
  return (await db.prepare("SELECT 1 FROM backup_runs WHERE state = 'running' AND (kind = 'restore' OR trigger = 'safety') LIMIT 1").first()) !== null;
}
export const RESTORE_MODE_TEXT = "This workspace is being restored from a backup, so nothing can be changed until the restore ends. Try again in a few minutes.";

export const RESTORE_CODE = "restore.running";
const RETRY_AFTER = "300";

const READS = new Set(["GET", "HEAD", "OPTIONS"]);
// API paths that stay open: sign-in and sign-out, and stopping a run.
// Signing in with a password writes only sessions and login attempts, which
// no backup holds; a provider's sign-in can add a user, so it waits.
const API_OPEN = [/^\/api\/login$/, /^\/api\/logout$/, /^\/api\/backups\/runs\/[^/]+\/stop$/];

export type GuardedFamily = "api" | "mcp" | "public";

// Whether a request of this family goes through whatever runs: it only
// reads, or it is one of the open routes. Those are never checked (no D1
// query).
export function passes(family: GuardedFamily, method: string, pathname: string): boolean {
  if (family === "api") return READS.has(method) || API_OPEN.some((r) => r.test(pathname));
  if (family === "mcp") return method === "GET";
  // The public host: a call from outside may write on any method.
  if (pathname.startsWith("/_os/h/")) return false;
  return READS.has(method);
}

export async function restoreRefusal(env: KernelEnv, family: GuardedFamily, request: Request): Promise<Response | null> {
  if (passes(family, request.method, new URL(request.url).pathname)) return null;
  if (!(await restoreMode(env).catch(() => false))) return null;
  const headers = { "retry-after": RETRY_AFTER, "cache-control": "no-store" };
  if (family === "api") return Response.json({ error: { code: RESTORE_CODE, message: RESTORE_MODE_TEXT } }, { status: 503, headers });
  if (family === "mcp") return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: RESTORE_MODE_TEXT } }, { status: 503, headers });
  if (new URL(request.url).pathname.startsWith("/_os/h/")) return Response.json({ error: "restore_running" }, { status: 503, headers });
  return new Response(`${RESTORE_MODE_TEXT}\n`, { status: 503, headers: { ...headers, "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" } });
}
