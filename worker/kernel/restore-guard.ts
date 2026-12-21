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
// - While a restore or its safety backup runs, the step waits (a Workflow
//   sleep of RESTORE_WAIT_MS, then a new look), so nothing is written; a
//   safety backup that ends with no restore (refused, failed or stopped)
//   lets it go on.
// - An instance that started before the last restore that removed data
//   (backup_settings.restore_removed_at, set when a restore over this
//   workspace starts emptying it) never goes on: what it was doing belongs
//   to the workspace as it was, and a restore does not resume work that was
//   waiting (backups.ts settle). It stops before the step (RestoreStop).
//   Approval tickets are left out of this rule (`after: false`): each of
//   their steps reads the ticket in the queue, and a restore withdraws the
//   tickets it brings back.
// The look runs outside the step, so a run that sleeps through a restore is
// looked at again when it wakes. A step already running when a restore
// starts is not stopped. A look that cannot read D1 lets the step go on, as
// the request guard above does.
export class RestoreStop extends Error {
  constructor() {
    super("This workspace was restored from a backup after this run started, so it stopped before its next step.");
    this.name = "RestoreStop";
  }
}
export const isRestoreStop = (err: unknown): err is RestoreStop => err instanceof RestoreStop;

// One row: whether a restore or its safety backup runs, and when the last
// restore that removed data started removing it.
export async function restoreState(env: KernelEnv): Promise<{ running: boolean; removedAt: string | null }> {
  const db = await database(env);
  const r = await db
    .prepare("SELECT EXISTS (SELECT 1 FROM backup_runs WHERE state = 'running' AND (kind = 'restore' OR trigger = 'safety')) AS running, (SELECT restore_removed_at FROM backup_settings WHERE id = 1) AS removed")
    .first<{ running: number; removed: string | null }>();
  return { running: !!r?.running, removedAt: r?.removed ?? null };
}
// When the last restore that removed data started removing it, or null.
export async function lastRestoreRemoval(env: KernelEnv): Promise<string | null> {
  const db = await database(env);
  return (await db.prepare("SELECT restore_removed_at AS at FROM backup_settings WHERE id = 1").first<{ at: string | null }>())?.at ?? null;
}

const RESTORE_WAIT_MS = 5 * 60_000;
// Test-only: a shorter wait (TEST_RESTORE_WAIT_MS, with the test routes on).
function restoreWaitMs(env: KernelEnv): number {
  const t = Number(env.TEST_RESTORE_WAIT_MS);
  return env.SPIKE_ROUTES === "1" && Number.isFinite(t) && t >= 1000 ? t : RESTORE_WAIT_MS;
}
// A look that let a step go on is not taken again for this long: a replay
// goes through its finished steps in a moment.
const RECHECK_MS = 1000;

export function guardSteps<T>(env: KernelEnv, event: WorkflowEvent<T>, step: WorkflowStep, opts: { after: boolean } = { after: true }): WorkflowStep {
  const ts = (event as { timestamp?: unknown }).timestamp;
  const started = ts instanceof Date ? ts : typeof ts === "string" || typeof ts === "number" ? new Date(ts) : null;
  const startedAt = started && Number.isFinite(started.getTime()) ? started.toISOString() : null;
  let clearAt = 0;
  const look = async (): Promise<"go" | "wait" | "stop"> => {
    if (Date.now() - clearAt < RECHECK_MS) return "go";
    let st: { running: boolean; removedAt: string | null };
    try {
      st = await restoreState(env);
    } catch (err) {
      console.error(`the restore guard could not read D1, so the step goes on: ${String(err)}`);
      return "go";
    }
    if (opts.after && startedAt !== null && st.removedAt !== null && st.removedAt > startedAt) return "stop";
    if (st.running) return "wait";
    clearAt = Date.now();
    return "go";
  };
  const guarded = (async (name: string, a: unknown, b?: unknown) => {
    for (let k = 0; ; k++) {
      const next = await look();
      if (next === "go") break;
      if (next === "stop") throw new RestoreStop();
      await step.sleep(`restore wait before ${name} ${k}`, restoreWaitMs(env));
    }
    return b === undefined ? step.do(name, a as () => Promise<never>) : step.do(name, a as never, b as () => Promise<never>);
  }) as WorkflowStep["do"];
  return new Proxy(step, { get: (t, p) => (p === "do" ? guarded : (Reflect.get(t, p) as unknown) instanceof Function ? (Reflect.get(t, p) as (...a: unknown[]) => unknown).bind(t) : Reflect.get(t, p)) });
}
