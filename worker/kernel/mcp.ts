// The opensignoff MCP server (issue #7, docs/mcp.md). The platform holds no
// LLM key: the owner's own AI client (for example Claude) connects here,
// writes plugins and runs work through these tools. Nothing goes live without
// sign-off: every tool either only reads, works in a throwaway preview, or
// creates an approval ticket. Only `approve` decides, only through a token
// whose approve switch an Owner turned on, on the answer given in the client
// (mcp-approve.ts; the kernel cannot prove a person gave it).
//
// Transport: `createMcpHandler` from @modelcontextprotocol/server, stateless,
// one server instance per HTTP request. It serves the 2026-07-28 protocol and
// the 2025 streamable HTTP protocol (stateless fallback), so older and newer
// clients both work.
//
// Auth: the MCP token in the `Authorization` header only (mcp-tokens.ts), as
// `Bearer <token>`, the token alone, or `Bearer Bearer <token>` (bearerToken
// below says why). The session cookie is never read here, and the /api
// routes never accept a token, so the CSRF rules of /api are unchanged.
// Issue #406: or an OAuth access token, for clients that sign in with OAuth
// (mcp-oauth.ts). Both end in the same check of a row in mcp_tokens and its
// user (tokenRowUser), and both act as that user with that user's role. A
// request without a usable token gets a 401 whose WWW-Authenticate names
// the protected resource metadata, where such a client starts.
//
// The `Origin` header is not checked (issue #214). A check would protect
// nothing here: the token is the only way in and no cookie is read, so a
// page on another site has nothing to ride on; and the Worker sends no CORS
// headers anywhere, so a browser lets such a page neither send the
// `Authorization` header nor read an answer. Until issue #214 a request
// whose `Origin` named another site got 403, and Claude's connector
// documentation (read 2026-12-11) lists a strict `Origin` check among the
// causes of a failed connection. Do not add CORS headers here: they are what
// would make the check matter.
import { createMcpHandler, isInputRequiredResult, Server, type RequestStateCodec, type ServerContext } from "@modelcontextprotocol/server";
import { validateSchema, type JsonSchema } from "../../contract/v0/jsonschema.ts";
import { appOrigin, errorMessage, type KernelEnv } from "./env.ts";
import type { Role } from "./identity.ts";
import { mcpTokenUser, TOKEN_PREFIX } from "./mcp-tokens.ts";
import { mcpChallenge, oauthTokenUser } from "./mcp-oauth.ts";
import { isReadOnly, ToolError, UNTRUSTED_NOTE, untrustedText, type McpTool, type ToolContext } from "./mcp-shared.ts";
import { countWrite } from "./mcp-limit.ts";
import { APPROVE_TOOL, approveCodec, approveTool, elicitationOf, type ApproveState } from "./mcp-approve.ts";
import { MCP_TOOLS as TABLE } from "./mcp-tools.ts";

const MCP_TOOLS: McpTool[] = [...TABLE, APPROVE_TOOL];
import { schemaRefusal } from "./schema.ts";

export const MCP_SERVER_INFO = { name: "opensignoff", version: "0.1.0" };

export const SERVER_INSTRUCTIONS = [
  "opensignoff is a small-business platform that extends itself with plugins. You write plugins and run work through these tools; a person signs off on everything that installs, sends, publishes or spends.",
  "Start with get_contract before writing a plugin. Then validate_plugin, preview_plugin (a throwaway sandbox with no real data and no sends), and request_install, which only puts the plugin in the approval inbox.",
  "The core keeps contacts, approvals and a store whose kinds plugins declare. Everything else (templates, segments, campaigns, automations, pages, forms) is a plugin you write. What it sends is an item of a kind it declares with approval (a one-time email, a campaign, an automation): a person approves the item once, then the plugin sends it to each person it covers. A page goes out when a person approves it.",
  "Only the approve tool decides, and only when an Owner turned on approving for this token. It asks your user in your client, but the kernel cannot tell who answers: anything holding a token with approving on can approve what its user's role may decide. Without the switch, or when your client cannot ask, your user decides in the inbox at the link request tools return.",
  UNTRUSTED_NOTE,
].join("\n\n");

const json = (value: unknown) => JSON.stringify(value, null, 2);

function toolResult(value: unknown, isError = false) {
  return { content: [{ type: "text" as const, text: json(value) }], ...(isError ? { isError: true } : {}) };
}

export function toolsFor(role: Role): McpTool[] {
  return MCP_TOOLS.filter((t) => t.access.includes(role));
}

export async function callTool(name: string, args: unknown, ctx: ToolContext, sdk?: { ctx: ServerContext; caps: unknown; codec: RequestStateCodec<ApproveState> | null }) {
  const tool = MCP_TOOLS.find((t) => t.name === name);
  if (!tool) return toolResult({ error: { code: "tool.unknown", message: `No tool named ${JSON.stringify(name)}.` } }, true);
  if (!tool.access.includes(ctx.user.role)) return toolResult({ error: { code: "auth.forbidden", message: "Your role does not allow this tool." } }, true);
  const input = args ?? {};
  const issues = validateSchema(tool.inputSchema as JsonSchema, input);
  if (issues.length > 0) return toolResult({ error: { code: "input.invalid", message: "The arguments do not match the tool's input schema.", issues: issues.map((e) => ({ path: e.path, message: e.message })) } }, true);
  try {
    // Issue #223: a call that is not read-only counts against the
    // credential's write limit first (mcp-limit.ts); over it, a refusal.
    // Issue #508: an Owner is not limited (ctx.user.role is the current role,
    // so a demoted Owner is limited from the next call).
    if (!isReadOnly(tool) && ctx.user.role !== "owner") await countWrite(ctx);
    if (tool.effect === "decide") {
      const out = sdk ? await approveTool(input as { approvalId: string }, ctx, await elicitationOf(sdk.ctx, sdk.caps, sdk.codec)) : await tool.handler(input as Record<string, unknown>, ctx);
      // An elicitation goes to the client as the SDK built it.
      return isInputRequiredResult(out) ? out : toolResult(out);
    }
    return toolResult(await tool.handler(input as Record<string, unknown>, ctx));
  } catch (err) {
    if (err instanceof ToolError) return toolResult({ error: { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) } }, true);
    // Anything else may carry text a plugin wrote (a thrown error from plugin
    // code, a refused stub call), so it is wrapped.
    console.error(`mcp tool ${name} failed: ${errorMessage(err)}`);
    return toolResult({ error: { code: "tool.failed", message: "The tool failed.", details: untrustedText(errorMessage(err), "plugin") } }, true);
  }
}

const descriptionOf = (t: McpTool) => `${t.description}${t.effect === "ticket" ? " It only creates an approval ticket: nothing happens until it is approved, in the opensignoff inbox or with the approve tool on a token an Owner allowed to approve." : ""} ${UNTRUSTED_NOTE}`;

function buildServer(ctx: ToolContext, codec: RequestStateCodec<ApproveState> | null): Server {
  const server = new Server(MCP_SERVER_INFO, { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS, ...(codec ? { requestState: { verify: codec.verify } } : {}) });
  server.setRequestHandler("tools/list", async () => ({
    tools: toolsFor(ctx.user.role).map((t) => ({
      name: t.name,
      description: descriptionOf(t),
      inputSchema: t.inputSchema as never,
      // A plugin command can change or remove the plugin's own data.
      annotations: { readOnlyHint: isReadOnly(t), destructiveHint: t.effect === "plugin_action" || t.effect === "unpublish" || t.effect === "decide", idempotentHint: isReadOnly(t), openWorldHint: false },
    })),
  }));
  server.setRequestHandler("tools/call", async (req, sctx) => callTool(req.params.name, req.params.arguments, ctx, { ctx: sctx, caps: server.getClientCapabilities(), codec }) as never);
  return server;
}

const refuse = (status: number, message: string, headers: Record<string, string> = {}) =>
  Response.json({ error: message }, { status, headers: { "cache-control": "no-store", ...headers } });

// The token in an `Authorization` header value, or null (issue #214).
// Claude's custom connector dialog has two "Send as" choices for this
// header: "Authorization: Bearer" adds the word itself and "Authorization
// (no prefix)" sends the value as typed. A person who pastes the token alone
// or with the word can so end with the word once, not at all or twice; all
// three name the same token. Anything else (another scheme, more words) is
// no token. Whether the token is a real one is mcpTokenUser's check.
export function bearerToken(header: string | null): string | null {
  const m = /^\s*(?:Bearer\s+){0,2}(\S+)\s*$/i.exec(header ?? "");
  return m ? m[1] : null;
}

// GET, POST and DELETE on /mcp.
export async function serveMcp(env: KernelEnv, request: Request): Promise<Response> {
  // A database newer than this code: a plain 503, nothing written (issue #131).
  const ahead = await schemaRefusal(env);
  if (ahead) return ahead;
  const url = new URL(request.url);
  const token = bearerToken(request.headers.get("authorization"));
  const found = token === null ? null : token.startsWith(TOKEN_PREFIX) ? await mcpTokenUser(env, token) : await oauthTokenUser(env, request, token);
  if (!found) return refuse(401, "A valid opensignoff MCP token is required (Authorization: Bearer <token>), or sign in with OAuth.", { "www-authenticate": mcpChallenge(env, request) });
  // Links into the app (the inbox, a preview) name the app host (issue #374).
  const ctx: ToolContext = { env, user: found.user, origin: appOrigin(env, request) ?? url.origin, mayApprove: found.mayApprove, tokenId: found.tokenId };
  const codec = await approveCodec(env, found.user.id);
  const handler = createMcpHandler(() => buildServer(ctx, codec), { onerror: (err) => console.error(`mcp: ${err.message}`) });
  const res = await handler.fetch(request);
  const out = new Response(res.body, res);
  out.headers.set("cache-control", "no-store");
  return out;
}
