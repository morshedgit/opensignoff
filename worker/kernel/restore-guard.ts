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
// Issue #433: the kernel's Workflows (approval tickets, plugin workflows,
// flows, event delivery) check before each step (guardSteps below).
// It imports only the schema, so the public site can use it.
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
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

// Issue #433: a Workflow instance (an approval ticket, a plugin workflow, a
// flow, an event's delivery) checks before each step whether it may go on.
// It may not while a restore runs, nor ever after when it started before a
// restore did: what it was doing belongs to the workspace as it was, and a
// restore does not resume work that was waiting (backups.ts settle). The
// check runs outside the step, so it is never retried and its answer is not
// kept: a run that sleeps through a restore is stopped when it wakes. A step
// already running when a restore starts is not stopped.
export class RestoreStop extends Error {
  constructor(during: boolean) {
    super(during ? "This workspace is being restored from a backup, so this run stopped before its next step and wrote nothing more." : "This workspace was restored from a backup after this run started, so it stopped before its next step and wrote nothing more.");
    this.name = "RestoreStop";
  }
}
// What the check answers: null to go on, or why not.
export async function restoreStops(env: KernelEnv, startedAt: Date | null): Promise<"during" | "after" | null> {
  const db = await database(env);
  const at = startedAt && Number.isFinite(startedAt.getTime()) ? startedAt.toISOString() : null;
  const r = await db
    .prepare("SELECT MAX(CASE WHEN state = 'running' AND (kind = 'restore' OR trigger = 'safety') THEN 2 WHEN kind = 'restore' AND ? IS NOT NULL AND started_at > ? THEN 1 ELSE 0 END) AS stop FROM backup_runs WHERE kind = 'restore' OR trigger = 'safety'")
    .bind(at, at)
    .first<{ stop: number | null }>();
  return r?.stop === 2 ? "during" : r?.stop === 1 ? "after" : null;
}
// A step looked at less than this long ago is not looked at again: a replay
// goes through its finished steps in a moment.
const RECHECK_MS = 1000;
// The instance's own steps, each checked first. A refusal throws RestoreStop
// out of step.do before the step runs; the Workflow's failure paths pass it
// on without writing (workflows.ts, flows.ts), so the instance ends with the
// plain message as its error, and nothing is logged against its plugin.
export function guardSteps<T>(env: KernelEnv, event: WorkflowEvent<T>, step: WorkflowStep): WorkflowStep {
  const ts = (event as { timestamp?: unknown }).timestamp;
  const startedAt = ts instanceof Date ? ts : typeof ts === "string" || typeof ts === "number" ? new Date(ts) : null;
  let checkedAt = 0;
  const check = async () => {
    if (Date.now() - checkedAt < RECHECK_MS) return;
    const stop = await restoreStops(env, startedAt);
    if (stop) throw new RestoreStop(stop === "during");
    checkedAt = Date.now();
  };
  const guarded = (async (name: string, a: unknown, b?: unknown) => {
    await check();
    return b === undefined ? step.do(name, a as () => Promise<never>) : step.do(name, a as never, b as () => Promise<never>);
  }) as WorkflowStep["do"];
  return new Proxy(step, { get: (t, p) => (p === "do" ? guarded : (Reflect.get(t, p) as unknown) instanceof Function ? (Reflect.get(t, p) as (...a: unknown[]) => unknown).bind(t) : Reflect.get(t, p)) });
}
export const isRestoreStop = (err: unknown): err is RestoreStop => err instanceof RestoreStop;
