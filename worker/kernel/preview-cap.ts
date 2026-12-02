// The per-user cap on live plugin previews (issue #27, docs/mcp.md section 4).
//
// Every preview is a new Dynamic Worker (its own Worker Loader id), and
// Dynamic Workers are billed per unique Worker per day (CLAUDE.md section 6).
// A slot is reserved in D1 before the preview supervisor is created, with one
// conditional INSERT, so two calls at once cannot both take the last slot.
// The slot is released when the preview is deleted (its alarm, or the test
// route) and when the preview could not be installed. A slot whose preview
// was never released still stops counting once its hour is over.
import type { KernelEnv } from "./env.ts";
import { database } from "./schema.ts";

// At most this many live previews per user. An AI client building a plugin
// needs the preview it is working on, sometimes the one before it to compare,
// and one spare for a call that failed half way. More than that is a client
// that forgot to reuse its previews, and each one costs a Dynamic Worker.
// With the one-hour lifetime this also bounds a user to 3 new previews an hour.
export const PREVIEW_CAP = 3;

export type LivePreview = { previewId: string; expiresAt: string };

export async function reservePreview(env: KernelEnv, previewId: string, userId: string, ttlMs: number): Promise<{ ok: true } | { ok: false; live: LivePreview[] }> {
  const db = await database(env);
  const now = new Date();
  const nowIso = now.toISOString();
  await db.prepare("DELETE FROM previews WHERE expires_at <= ?").bind(nowIso).run();
  const r = await db
    .prepare("INSERT INTO previews (id, created_by, created_at, expires_at) SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM previews WHERE created_by = ? AND expires_at > ?) < ?")
    .bind(previewId, userId, nowIso, new Date(now.getTime() + ttlMs).toISOString(), userId, nowIso, PREVIEW_CAP)
    .run();
  if (r.meta.changes === 1) return { ok: true };
  return { ok: false, live: await livePreviews(env, userId) };
}

export async function livePreviews(env: KernelEnv, userId: string): Promise<LivePreview[]> {
  const db = await database(env);
  const rows = await db
    .prepare("SELECT id, expires_at FROM previews WHERE created_by = ? AND expires_at > ? ORDER BY expires_at")
    .bind(userId, new Date().toISOString())
    .all<{ id: string; expires_at: string }>();
  return rows.results.map((r) => ({ previewId: r.id, expiresAt: r.expires_at }));
}

export async function releasePreview(env: KernelEnv, previewId: string): Promise<void> {
  const db = await database(env);
  await db.prepare("DELETE FROM previews WHERE id = ?").bind(previewId).run();
}
