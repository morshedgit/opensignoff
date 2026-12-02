// In-app notifications to workspace users (core.notify team). Kept apart
// from notify.ts so modules that only notify the team (events.ts) do not pull
// in the outbound channel, and plain Node tests can import them.
import type { KernelEnv } from "./env.ts";
import { listUsers, ROLES, type Role } from "./identity.ts";
import { database } from "./schema.ts";

export class NotifyInputError extends Error {}

export type Notification = { id: string; source: string; title: string; body: string; link: string | null; createdAt: string; readAt: string | null };

// Sends one in-app notification to every active user holding one of `roles`
// (default: owners). Returns how many users it reached.
// Only the contract's TeamMessage fields: a plugin cannot set a link.
export async function notifyTeam(env: KernelEnv, source: string, message: { title?: unknown; body?: unknown; roles?: unknown }): Promise<number> {
  if (typeof message !== "object" || message === null) throw new NotifyInputError("message must be an object");
  for (const k of Object.keys(message)) if (!["title", "body", "roles"].includes(k)) throw new NotifyInputError(`unknown field ${k}`);
  const { title, body } = message;
  if (typeof title !== "string" || title === "" || title.length > 120) throw new NotifyInputError("title must be 1 to 120 characters");
  if (typeof body !== "string" || body.length > 2000) throw new NotifyInputError("body must be at most 2000 characters");
  let roles: Role[] = ["owner"];
  if (message.roles !== undefined) {
    if (!Array.isArray(message.roles) || message.roles.length === 0 || !message.roles.every((r) => ROLES.includes(r as Role))) throw new NotifyInputError("roles must be a non-empty list of owner, marketer, staff");
    roles = message.roles as Role[];
  }
  const users = (await listUsers(env, { roles })).filter((u) => u.active);
  return notifyUsers(env, source, users.map((u) => u.id), { title, body, link: null });
}

export async function notifyUsers(env: KernelEnv, source: string, userIds: string[], n: { title: string; body: string; link: string | null }): Promise<number> {
  if (userIds.length === 0) return 0;
  const db = await database(env);
  const now = new Date().toISOString();
  await db.batch(
    userIds.map((u) =>
      db.prepare("INSERT INTO notifications (id, user_id, source, title, body, link, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), u, source, n.title, n.body, n.link, now),
    ),
  );
  return userIds.length;
}

export async function listNotifications(env: KernelEnv, userId: string, unreadOnly: boolean): Promise<Notification[]> {
  const db = await database(env);
  const rows = (
    await db
      .prepare(`SELECT * FROM notifications WHERE user_id = ? ${unreadOnly ? "AND read_at IS NULL" : ""} ORDER BY created_at DESC, id LIMIT 200`)
      .bind(userId)
      .all<{ id: string; source: string; title: string; body: string; link: string | null; created_at: string; read_at: string | null }>()
  ).results;
  return rows.map((r) => ({ id: r.id, source: r.source, title: r.title, body: r.body, link: r.link, createdAt: r.created_at, readAt: r.read_at }));
}

// Only the user's own notification.
export async function markRead(env: KernelEnv, userId: string, id: string): Promise<boolean> {
  const db = await database(env);
  const r = await db.prepare("UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ? AND user_id = ?").bind(new Date().toISOString(), id, userId).run();
  return r.meta.changes > 0;
}

