// Tokens for the MCP endpoint (issue #7, docs/mcp.md section 2).
//
// Why a token and not OAuth in v0.1: Claude's remote connectors and Claude
// Code can send a fixed `Authorization: Bearer` header, so a per-user token
// works today without an authorization server, a consent page, client
// registration and refresh tokens. The token is created by an Owner for one
// workspace user, shown once, stored as a SHA-256 hash, and can be revoked.
// Every MCP request looks the user up again, so a revoked token, or a user
// whose role changed, takes effect on the next request.
import type { KernelEnv } from "./env.ts";
import { sha256 } from "./env.ts";
import { getUser, randomToken, type Refused, type User } from "./identity.ts";
import { database } from "./schema.ts";

export const TOKEN_PREFIX = "osmcp_";

// mayApprove: an Owner's switch (off by default). With it on, the approve
// tool may decide approvals through this token (mcp-approve.ts). Anything
// that holds the token can then answer for its user, so it is a choice.
export type McpToken = { id: string; userId: string; label: string; createdBy: string; createdAt: string; lastUsedAt: string | null; revokedAt: string | null; mayApprove: boolean };

type Row = { id: string; user_id: string; token_hash: string; label: string; created_by: string; created_at: string; last_used_at: string | null; revoked_at: string | null; may_approve: number };
const toToken = (r: Row): McpToken => ({ id: r.id, userId: r.user_id, label: r.label, createdBy: r.created_by, createdAt: r.created_at, lastUsedAt: r.last_used_at, revokedAt: r.revoked_at, mayApprove: r.may_approve === 1 });

const refuse = (status: Refused["status"], code: string, message: string): Refused => ({ ok: false, status, code, message });

export async function createMcpToken(env: KernelEnv, input: { userId?: unknown; label?: unknown; mayApprove?: unknown }, by: { userId: string }): Promise<{ ok: true; token: string; info: McpToken } | Refused> {
  if (typeof input.userId !== "string") return refuse(400, "input.invalid", "userId is required.");
  if (typeof input.label !== "string" || input.label.trim() === "" || input.label.length > 80) return refuse(400, "input.invalid", "A label of 1 to 80 characters is required.");
  if (input.mayApprove !== undefined && typeof input.mayApprove !== "boolean") return refuse(400, "input.invalid", "mayApprove must be true or false.");
  const user = await getUser(env, input.userId);
  if (!user || !user.active) return refuse(404, "user.unknown", "No active user with this id.");
  const token = `${TOKEN_PREFIX}${randomToken()}`;
  const id = crypto.randomUUID();
  const db = await database(env);
  // Insert only while the user is not disabled, in the same statement, so a
  // create that passed the check above before a disable cannot add a token
  // after the disable revoked them (it would come back valid on Enable).
  const r = await db
    .prepare("INSERT INTO mcp_tokens (id, user_id, token_hash, label, created_by, created_at, may_approve) SELECT ?, id, ?, ?, ?, ?, ? FROM users WHERE id = ? AND disabled_at IS NULL")
    .bind(id, await sha256(token), input.label.trim(), by.userId, new Date().toISOString(), input.mayApprove === true ? 1 : 0, user.id)
    .run();
  if (r.meta.changes === 0) return refuse(404, "user.unknown", "No active user with this id.");
  const row = await db.prepare("SELECT * FROM mcp_tokens WHERE id = ?").bind(id).first<Row>();
  return { ok: true, token, info: toToken(row!) };
}

export async function listMcpTokens(env: KernelEnv): Promise<McpToken[]> {
  const db = await database(env);
  return (await db.prepare("SELECT * FROM mcp_tokens ORDER BY created_at, id").all<Row>()).results.map(toToken);
}

export async function revokeMcpToken(env: KernelEnv, id: string): Promise<boolean> {
  const db = await database(env);
  const r = await db.prepare("UPDATE mcp_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(new Date().toISOString(), id).run();
  return r.meta.changes > 0;
}

// An Owner turns the approve switch on or off for a token not revoked.
export async function setMcpTokenMayApprove(env: KernelEnv, id: string, input: { mayApprove?: unknown }): Promise<{ ok: true; info: McpToken } | Refused> {
  if (typeof input.mayApprove !== "boolean") return refuse(400, "input.invalid", "mayApprove must be true or false.");
  const db = await database(env);
  const r = await db.prepare("UPDATE mcp_tokens SET may_approve = ? WHERE id = ? AND revoked_at IS NULL").bind(input.mayApprove ? 1 : 0, id).run();
  if (r.meta.changes === 0) return refuse(404, "token.unknown", "No active token with this id.");
  return { ok: true, info: toToken((await db.prepare("SELECT * FROM mcp_tokens WHERE id = ?").bind(id).first<Row>())!) };
}

// The user behind a bearer token: the token exists, is not revoked, and its
// user still has a password (is active). Null otherwise.
export async function mcpTokenUser(env: KernelEnv, token: string): Promise<{ user: User; tokenId: string; mayApprove: boolean } | null> {
  if (!token.startsWith(TOKEN_PREFIX) || token.length > 200) return null;
  const db = await database(env);
  const row = await db.prepare("SELECT id, user_id, may_approve FROM mcp_tokens WHERE token_hash = ? AND revoked_at IS NULL").bind(await sha256(token)).first<{ id: string; user_id: string; may_approve: number }>();
  if (!row) return null;
  const user = await getUser(env, row.user_id);
  if (!user || !user.active) return null;
  await db.prepare("UPDATE mcp_tokens SET last_used_at = ? WHERE id = ?").bind(new Date().toISOString(), row.id).run();
  return { user, tokenId: row.id, mayApprove: row.may_approve === 1 };
}
