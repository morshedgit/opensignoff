// The kernel's work on its Cron Trigger (wrangler.jsonc, every minute). Both
// entries call it: the standalone Worker's scheduled handler (worker/index.ts)
// on every cron, and the embedded dispatcher (worker/embed.ts) only on the
// kernel's own expression (docs/embed.md section 4.4).
//
// It runs the plugin crons whose schedule matches (workflows.ts runCrons), and
// deletes expired sessions and old login attempts (identity.ts purgeExpired),
// old plugin log lines (events.ts prunePluginLog) and ended form counter
// windows (forms.ts purgeFormCounters, issue #78).
import { sendDeferredApprovals } from "./approvals.ts";
import type { KernelEnv } from "./env.ts";
import { prunePluginLog } from "./events.ts";
import { purgeFormCounters } from "./forms.ts";
import { purgeExpired } from "./identity.ts";
import { purgeSendCounters } from "./send-limits.ts";
import { runCrons } from "./workflows.ts";

export function runKernelCron(controller: ScheduledController, env: KernelEnv, ctx: ExecutionContext): void {
  ctx.waitUntil(runCrons(env, new Date(controller.scheduledTime)).then((runs) => {
    for (const r of runs) if (!r.ok) console.error(`cron ${r.plugin}/${r.cron} failed: ${r.error}`);
  }));
  // The wall clock, not scheduledTime: a test can set scheduledTime to any
  // date, and a future one would delete live sessions.
  ctx.waitUntil(purgeExpired(env).catch((err) => console.error(`purge failed: ${err}`)));
  ctx.waitUntil(prunePluginLog(env).catch((err) => console.error(`log prune failed: ${err}`)));
  ctx.waitUntil(purgeFormCounters(env).catch((err) => console.error(`form counter purge failed: ${err}`)));
  // Issue #164: approved sends that waited for the daily sending limit, and
  // the sending counters of days that have ended.
  ctx.waitUntil(sendDeferredApprovals(env).catch((err) => console.error(`deferred sends failed: ${err}`)));
  ctx.waitUntil(purgeSendCounters(env).catch((err) => console.error(`send counter purge failed: ${err}`)));
}
