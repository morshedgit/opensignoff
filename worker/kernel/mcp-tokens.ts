// Tokens for the MCP endpoint (issue #7, docs/mcp.md section 2).
//
// Why a token and not OAuth in v0.1: Claude's remote connectors and Claude
// Code can send a fixed `Authorization: Bearer` header, so a per-user token
// works today without an authorization server, a consent page, client
// registration and refresh tokens. The token is created by an Owner for one
// workspace user, shown once, stored as a SHA-256 hash, and can be revoked.
// Every MCP request looks the user up again, so a revoked token, or a user
// whose role changed, takes effect on the next request.
//
// Issue #406: an MCP client that signs in with OAuth instead (mcp-oauth.ts)
// gets a row here too, with clientId set. Its access tokens carry the row's
// id, and /mcp checks that row exactly as it checks a token's
// (tokenRowUser): revoking it, disabling its user or anything else that
// revokes a user's tokens ends the grant. It never has the approve switch.
import type { KernelEnv } from "./env.ts";
import { sha256 } from "./env.ts";
import { getUser, randomToken, type Refused, type User } from "./identity.ts";
import { database } from "./schema.ts";

export const TOKEN_PREFIX = "osmcp_";

// mayApprove: an Owner's switch (off by default). With it on, the approve
// tool may decide approvals through this token (mcp-approve.ts). Anything
// that holds the token can then answer for its user, so it is a choice.
// mayBuild: daily work and building (the default), or daily work only: such a
// connection is never shown the tools that build or change plugins.
// clientId: the OAuth client's id for a grant (issue #406), null for a token.
export type McpToken = { id: string; userId: string; label: string; createdBy: string; createdAt: string; lastUsedAt: string | null; revokedAt: string | null; mayApprove: boolean; mayBuild: boolean; clientId: string | null };

type Row = { id: string; user_id: string; token_hash: string; label: string; created_by: string; created_at: string; last_used_at: string | null; revoked_at: string | null; may_approve: number; may_build: number; client_id: string | null };
const toToken = (r: Row): McpToken => ({ id: r.id, userId: r.user_id, label: r.label, createdBy: r.created_by, createdAt: r.created_at, lastUsedAt: r.last_used_at, revokedAt: r.revoked_at, mayApprove: r.may_approve === 1, mayBuild: r.may_build === 1, clientId: r.client_id });

const refuse = (status: Refused["status"], code: string, message: string): Refused => ({ ok: false, status, code, message });

export async function createMcpToken(env: KernelEnv, input: { userId?: unknown; label?: unknown; mayApprove?: unknown; mayBuild?: unknown }, by: { userId: string }): Promise<{ ok: true; token: string; info: McpToken } | Refused> {
  if (typeof input.userId !== "string") return refuse(400, "input.invalid", "userId is required.");
  if (typeof input.label !== "string" || input.label.trim() === "" || input.label.length > 80) return refuse(400, "input.invalid", "A label of 1 to 80 characters is required.");
  if (input.mayApprove !== undefined && typeof input.mayApprove !== "boolean") return refuse(400, "input.invalid", "mayApprove must be true or false.");
  if (input.mayBuild !== undefined && typeof input.mayBuild !== "boolean") return refuse(400, "input.invalid", "mayBuild must be true or false.");
  const user = await getUser(env, input.userId);
  if (!user || !user.active) return refuse(404, "user.unknown", "No active user with this id.");
  const token = `${TOKEN_PREFIX}${randomToken()}`;
  const id = crypto.randomUUID();
  const db = await database(env);
  // Insert only while the user is not disabled, in the same statement, so a
  // create that passed the check above before a disable cannot add a token
  // after the disable revoked them (it would come back valid on Enable).
  const r = await db
    .prepare("INSERT INTO mcp_tokens (id, user_id, token_hash, label, created_by, created_at, may_approve, may_build) SELECT ?, id, ?, ?, ?, ?, ?, ? FROM users WHERE id = ? AND disabled_at IS NULL")
    .bind(id, await sha256(token), input.label.trim(), by.userId, new Date().toISOString(), input.mayApprove === true ? 1 : 0, input.mayBuild === false ? 0 : 1, user.id)
    .run();
  if (r.meta.changes === 0) return refuse(404, "user.unknown", "No active user with this id.");
  const row = await db.prepare("SELECT * FROM mcp_tokens WHERE id = ?").bind(id).first<Row>();
  return { ok: true, token, info: toToken(row!) };
}

export async function listMcpTokens(env: KernelEnv): Promise<McpToken[]> {
  const db = await database(env);
  return (await db.prepare("SELECT * FROM mcp_tokens ORDER BY created_at, id").all<Row>()).results.map(toToken);
}

// The row revoked, or null when there was no active row with this id.
// `only.grants`: only an OAuth grant's row; `only.userId`: only a row of
// this user (a person revoking their own grant).
export async function revokeMcpToken(env: KernelEnv, id: string, only: { grants?: boolean; userId?: string } = {}): Promise<McpToken | null> {
  const db = await database(env);
  const row = await db
    .prepare(`UPDATE mcp_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL${only.grants ? " AND client_id IS NOT NULL" : ""}${only.userId === undefined ? "" : " AND user_id = ?"} RETURNING *`)
    .bind(new Date().toISOString(), id, ...(only.userId === undefined ? [] : [only.userId]))
    .first<Row>();
  return row ? toToken(row) : null;
}

// One user's OAuth grants (issue #406), newest first.
export async function listMcpGrants(env: KernelEnv, userId: string): Promise<McpToken[]> {
  const db = await database(env);
  return (await db.prepare("SELECT * FROM mcp_tokens WHERE user_id = ? AND client_id IS NOT NULL ORDER BY created_at DESC, id").bind(userId).all<Row>()).results.map(toToken);
}

// A row for a new OAuth grant (issue #406), made when the user clicks
// Allow. Only for a user not disabled, in the same statement (as
// createMcpToken). The user's earlier rows for the same client are revoked:
// the authorization server ends the client's earlier grant for this user.
// Signing in again keeps an Owner's daily-work-only choice for that client. An
// app that registers afresh has a new client id, so the user's last connection
// under the same name counts then.
export async function createMcpGrant(env: KernelEnv, userId: string, clientId: string, label: string): Promise<McpToken | null> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const db = await database(env);
  const name = label.replace(/\s+/g, " ").trim().slice(0, 80) || "MCP client";
  const [, ins] = await db.batch([
    db.prepare("UPDATE mcp_tokens SET revoked_at = ? WHERE user_id = ? AND client_id = ? AND revoked_at IS NULL").bind(now, userId, clientId),
    db
      .prepare("INSERT INTO mcp_tokens (id, user_id, token_hash, label, created_by, created_at, may_approve, may_build, client_id) SELECT ?, id, ?, ?, id, ?, 0, COALESCE((SELECT may_build FROM mcp_tokens WHERE user_id = ? AND client_id = ? ORDER BY created_at DESC, id LIMIT 1), (SELECT may_build FROM mcp_tokens WHERE user_id = ? AND label = ? AND client_id IS NOT NULL ORDER BY created_at DESC, id LIMIT 1), 1), ? FROM users WHERE id = ? AND joined_at IS NOT NULL AND disabled_at IS NULL")
      .bind(id, `oauth:${id}`, name, now, userId, clientId, userId, name, clientId, userId),
  ]);
  if (ins.meta.changes === 0) return null;
  return toToken((await db.prepare("SELECT * FROM mcp_tokens WHERE id = ?").bind(id).first<Row>())!);
}

// An Owner turns the approve switch on or off for a token not revoked.
export async function setMcpTokenMayApprove(env: KernelEnv, id: string, input: { mayApprove?: unknown }): Promise<{ ok: true; info: McpToken } | Refused> {
  if (typeof input.mayApprove !== "boolean") return refuse(400, "input.invalid", "mayApprove must be true or false.");
  const db = await database(env);
  // Never on an OAuth grant (issue #406): approving stays a token's switch.
  const r = await db.prepare("UPDATE mcp_tokens SET may_approve = ? WHERE id = ? AND revoked_at IS NULL AND client_id IS NULL").bind(input.mayApprove ? 1 : 0, id).run();
  if (r.meta.changes === 0) return refuse(404, "token.unknown", "No active token with this id.");
  return { ok: true, info: toToken((await db.prepare("SELECT * FROM mcp_tokens WHERE id = ?").bind(id).first<Row>())!) };
}

// An Owner turns building on or off, for a token or a signed-in AI app.
export async function setMcpTokenMayBuild(env: KernelEnv, id: string, input: { mayBuild?: unknown }): Promise<{ ok: true; info: McpToken } | Refused> {
  if (typeof input.mayBuild !== "boolean") return refuse(400, "input.invalid", "mayBuild must be true or false.");
  const row = await (await database(env)).prepare("UPDATE mcp_tokens SET may_build = ? WHERE id = ? AND revoked_at IS NULL RETURNING *").bind(input.mayBuild ? 1 : 0, id).first<Row>();
  return row ? { ok: true, info: toToken(row) } : refuse(404, "token.unknown", "No active token with this id.");
}

export type McpPrincipal = { user: User; tokenId: string; mayApprove: boolean; mayBuild: boolean };

// The user behind a bearer token: the token exists, is not revoked, and its
// user still has a password (is active). Null otherwise.
export async function mcpTokenUser(env: KernelEnv, token: string): Promise<McpPrincipal | null> {
  if (!token.startsWith(TOKEN_PREFIX) || token.length > 200) return null;
  return tokenRowUser(env, { hash: await sha256(token) });
}

// The one check behind every way into /mcp: a token by its hash, or an
// OAuth grant by its row id (mcp-oauth.ts, issue #406). The row is not
// revoked and its user is active; a grant never may approve. Records the
// use. Null otherwise.
export async function tokenRowUser(env: KernelEnv, by: { hash: string } | { grantId: string }): Promise<McpPrincipal | null> {
  const db = await database(env);
  const row =
    "hash" in by
      ? await db.prepare("SELECT id, user_id, may_approve, may_build, client_id FROM mcp_tokens WHERE token_hash = ? AND revoked_at IS NULL").bind(by.hash).first<{ id: string; user_id: string; may_approve: number; may_build: number; client_id: string | null }>()
      : await db.prepare("SELECT id, user_id, may_approve, may_build, client_id FROM mcp_tokens WHERE id = ? AND client_id IS NOT NULL AND revoked_at IS NULL").bind(by.grantId).first<{ id: string; user_id: string; may_approve: number; may_build: number; client_id: string | null }>();
  if (!row) return null;
  const user = await getUser(env, row.user_id);
  if (!user || !user.active) return null;
  await db.prepare("UPDATE mcp_tokens SET last_used_at = ? WHERE id = ?").bind(new Date().toISOString(), row.id).run();
  return { user, tokenId: row.id, mayApprove: row.client_id === null && row.may_approve === 1, mayBuild: row.may_build === 1 };
}
