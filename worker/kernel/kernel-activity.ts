// A finished line the kernel writes about itself on the Activity screen
// (activity.ts reads it; issue #375: a sign-in reset with the setup token,
// a sign-in provider added or changed).
// Kept apart from activity.ts so modules that plain Node tests import
// (signin.ts) do not pull in the Worker-only ones. The plugin column holds
// "core", a name no plugin may take (contract/v0/scopes.json reservedNames),
// and the line is shown with no plugin. Every role reads Activity, so the
// words must name no person; `startedBy` is the user it was for.
import type { KernelEnv } from "./env.ts";
import { database } from "./schema.ts";

export const KERNEL_ACTIVITY = "core";

export async function recordKernelActivity(env: KernelEnv, line: { title: string; message: string; startedBy: string | null }): Promise<void> {
  const now = new Date().toISOString();
  await (await database(env))
    .prepare("INSERT INTO activity (id, plugin, title, item, state, done, total, message, started_by, started_at, updated_at, finished_at) VALUES (?, ?, ?, NULL, 'done', NULL, NULL, ?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), KERNEL_ACTIVITY, line.title.slice(0, 120), line.message.slice(0, 300), line.startedBy, now, now, now)
    .run();
}
