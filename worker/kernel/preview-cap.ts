// The per-user caps on plugin previews (issue #27, docs/mcp.md section 4).
//
// Every preview loads its code as a new Dynamic Worker (its own Worker Loader
// id), and Dynamic Workers are billed per unique Worker per day (CLAUDE.md
// section 6). Two limits per user:
//
// - PREVIEW_CAP live previews. A slot is freed when the preview is deleted
//   (its alarm, or the test route) and when it could not be installed, so a
//   failed call does not block the next one.
// - PREVIEW_LOADS_PER_HOUR previews started in any rolling hour, failed ones
//   included. A failed install has usually loaded its code already (the
//   shape check and the migrations run inside the new Worker), so freeing
//   its live slot alone would let a client that loops on a broken bundle
//   create Workers without end. This count is never given back.
//
// Both are checked and the preview recorded in one D1 batch (a transaction),
// so two calls at once cannot both take the last slot.
import type { KernelEnv } from "./env.ts";
import { database } from "./schema.ts";

// At most this many live previews per user. An AI client building a plugin
// needs the preview it is working on, sometimes the one before it to compare,
// and one spare. More than that is a client that forgot to reuse its previews.
export const PREVIEW_CAP = 3;

// At most this many previews started per user in a rolling hour. 3 live
// previews plus 7 retries for a bundle that validates but fails to install:
// enough for an AI client to fix a broken plugin a few times, and it bounds
// one user to 10 new Dynamic Workers an hour whatever the outcome.
export const PREVIEW_LOADS_PER_HOUR = 10;

export const HOUR_MS = 60 * 60 * 1000;

export type LivePreview = { previewId: string; expiresAt: string };

export type Refused =
  | { ok: false; reason: "live"; live: LivePreview[] }
  | { ok: false; reason: "hourly"; live: LivePreview[]; nextFreeAt: string };

export async function reservePreview(env: KernelEnv, previewId: string, userId: string, ttlMs: number): Promise<{ ok: true } | Refused> {
  const db = await database(env);
  const now = new Date();
  const nowIso = now.toISOString();
  const hourAgo = new Date(now.getTime() - HOUR_MS).toISOString();
  const [, , insert] = await db.batch([
    db.prepare("DELETE FROM previews WHERE expires_at <= ?").bind(nowIso),
    db.prepare("DELETE FROM preview_loads WHERE created_at <= ?").bind(hourAgo),
    db
      .prepare(
        "INSERT INTO previews (id, created_by, created_at, expires_at) SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM previews WHERE created_by = ? AND expires_at > ?) < ? AND (SELECT COUNT(*) FROM preview_loads WHERE created_by = ? AND created_at > ?) < ?",
      )
      .bind(previewId, userId, nowIso, new Date(now.getTime() + ttlMs).toISOString(), userId, nowIso, PREVIEW_CAP, userId, hourAgo, PREVIEW_LOADS_PER_HOUR),
    // Counted only when the preview above was recorded.
    db.prepare("INSERT INTO preview_loads (id, created_by, created_at) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM previews WHERE id = ?)").bind(previewId, userId, nowIso, previewId),
  ]);
  if (insert.meta.changes === 1) return { ok: true };
  const live = await livePreviews(env, userId);
  const loads = await db
    .prepare("SELECT created_at FROM preview_loads WHERE created_by = ? AND created_at > ? ORDER BY created_at")
    .bind(userId, hourAgo)
    .all<{ created_at: string }>();
  if (loads.results.length >= PREVIEW_LOADS_PER_HOUR) {
    const oldest = loads.results[loads.results.length - PREVIEW_LOADS_PER_HOUR].created_at;
    return { ok: false, reason: "hourly", live, nextFreeAt: new Date(Date.parse(oldest) + HOUR_MS).toISOString() };
  }
  return { ok: false, reason: "live", live };
}

export async function livePreviews(env: KernelEnv, userId: string): Promise<LivePreview[]> {
  const db = await database(env);
  const rows = await db
    .prepare("SELECT id, expires_at FROM previews WHERE created_by = ? AND expires_at > ? ORDER BY expires_at")
    .bind(userId, new Date().toISOString())
    .all<{ id: string; expires_at: string }>();
  return rows.results.map((r) => ({ previewId: r.id, expiresAt: r.expires_at }));
}

// Frees the live slot only; the hourly count keeps the load.
export async function releasePreview(env: KernelEnv, previewId: string): Promise<void> {
  const db = await database(env);
  await db.prepare("DELETE FROM previews WHERE id = ?").bind(previewId).run();
}
