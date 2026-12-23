// The kernel's work on its Cron Trigger (wrangler.jsonc, every minute),
// called by the Worker's scheduled handler (worker/index.ts).
//
// It runs the plugin crons whose schedule matches (workflows.ts runCrons),
// sends the next recipients of approved sends (sends.ts deliverSends), and
// deletes expired sessions and old login attempts (identity.ts purgeExpired),
// old plugin log lines (events.ts prunePluginLog), ended form counter windows
// (forms.ts purgeFormCounters), the sending counters of days that have
// ended, tracked email links past their last day (engagement.ts pruneLinks),
// plugin activity that stopped reporting (activity.ts), and every ten
// minutes starts again the Workflow of a pending ticket that has none
// running (workflows.ts sweepTickets), and every ten minutes ends the OAuth
// library grants whose row is gone (mcp-oauth.ts sweepOAuthGrants).
import type { KernelEnv } from "./env.ts";
import { pruneLinks } from "./engagement.ts";
import { prunePluginLog } from "./events.ts";
import { purgeFormCounters } from "./forms.ts";
import { purgeInboundAnswers } from "./inbound.ts";
import { purgeExpired } from "./identity.ts";
import { purgeSendCounters } from "./send-limits.ts";
import { deliverSends } from "./sends.ts";
import { runCrons, sweepTickets } from "./workflows.ts";
import { tidyActivity } from "./activity.ts";
import { sweepVersions } from "./media-use.ts";
import { backupCron } from "./backups.ts";
import { restoreMode } from "./restore-guard.ts";
import { sweepOAuthGrants } from "./mcp-oauth.ts";

export function runKernelCron(controller: ScheduledController, env: KernelEnv, ctx: ExecutionContext): void {
  // Issue #351: while a restore runs, nothing else does: no plugin crons, no
  // sends, no tidying, so the restored data is compared with the backup as
  // it was loaded. Issue #427: from the safety backup on (restoreMode).
  ctx.waitUntil(
    restoreMode(env)
      .catch(() => false)
      .then((restoring) => {
        if (!restoring) runKernelJobs(controller, env, ctx);
        return backupCron(env).catch((err) => console.error(`backups failed: ${err}`));
      }),
  );
}

function runKernelJobs(controller: ScheduledController, env: KernelEnv, ctx: ExecutionContext): void {
  ctx.waitUntil(runCrons(env, new Date(controller.scheduledTime)).then((runs) => {
    for (const r of runs) if (!r.ok) console.error(`cron ${r.plugin}/${r.cron} failed: ${r.error}`);
  }));
  // The wall clock, not scheduledTime: a test can set scheduledTime to any
  // date, and a future one would delete live sessions.
  ctx.waitUntil(purgeExpired(env).catch((err) => console.error(`purge failed: ${err}`)));
  ctx.waitUntil(prunePluginLog(env).catch((err) => console.error(`log prune failed: ${err}`)));
  ctx.waitUntil(purgeFormCounters(env).catch((err) => console.error(`form counter purge failed: ${err}`)));
  // Issue #341: answers kept for Idempotency-Key repeats, past 24 hours.
  ctx.waitUntil(purgeInboundAnswers(env).catch((err) => console.error(`inbound answer purge failed: ${err}`)));
  // Each recipient is claimed before it is sent, so overlapping runs never
  // send one twice; a run sends for about 50 seconds at most.
  ctx.waitUntil(deliverSends(env).catch((err) => console.error(`sends failed: ${err}`)));
  ctx.waitUntil(purgeSendCounters(env).catch((err) => console.error(`send counter purge failed: ${err}`)));
  ctx.waitUntil(pruneLinks(env).catch((err) => console.error(`tracked link prune failed: ${err}`)));
  // Plugin work that reported nothing for a day ends as failed (issue #261).
  ctx.waitUntil(tidyActivity(env).catch((err) => console.error(`activity tidy failed: ${err}`)));
  // Issue #297: old file versions nothing pins any more.
  ctx.waitUntil(sweepVersions(env).catch((err) => console.error(`file version sweep failed: ${err}`)));
  // Issue #427: pending tickets whose Workflow is not running, every ten
  // minutes.
  if (new Date(controller.scheduledTime).getUTCMinutes() % 10 === 0) ctx.waitUntil(sweepTickets(env).catch((err) => console.error(`ticket sweep failed: ${err}`)));
  // Issue #409: the OAuth library's grants whose row was revoked or deleted
  // (a user disabled, sign-in recovery, a restore), every ten minutes.
  if (new Date(controller.scheduledTime).getUTCMinutes() % 10 === 5) ctx.waitUntil(sweepOAuthGrants(env).catch((err) => console.error(`oauth grant sweep failed: ${err}`)));
}
