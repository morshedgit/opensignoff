// The opensignoff MCP server (issue #7, docs/mcp.md). The platform holds no
// LLM key: the owner's own AI client (for example Claude) connects here,
// writes plugins and runs work through these tools. Nothing goes live without
// sign-off: every tool either only reads, works in a throwaway preview, or
// creates an approval ticket. No tool approves, rejects or skips the queue.
//
// Transport: `createMcpHandler` from @modelcontextprotocol/server, stateless,
// one server instance per HTTP request. It serves the 2026-07-28 protocol and
// the 2025 streamable HTTP protocol (stateless fallback), so older and newer
// clients both work.
//
// Auth: `Authorization: Bearer <token>` only (mcp-tokens.ts). The session
// cookie is never read here, and the /api routes never accept a token, so
// the CSRF rules of /api are unchanged. A request with an Origin header from
// another site is refused (a browser page cannot drive this endpoint).
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import { validateSchema, type JsonSchema } from "../../contract/v0/jsonschema.ts";
import { errorMessage, type KernelEnv } from "./env.ts";
import type { Role } from "./identity.ts";
import { mcpTokenUser } from "./mcp-tokens.ts";
import { ToolError, UNTRUSTED_NOTE, untrustedText, type McpTool, type ToolContext } from "./mcp-shared.ts";
import { MCP_TOOLS } from "./mcp-tools.ts";
import { schemaRefusal } from "./schema.ts";

export const MCP_SERVER_INFO = { name: "opensignoff", version: "0.1.0" };

export const SERVER_INSTRUCTIONS = [
  "opensignoff is a small-business platform that extends itself with plugins. You write plugins and run work through these tools; a person signs off on everything that installs, sends, publishes or spends.",
  "Start with get_contract before writing a plugin. Then validate_plugin, preview_plugin (a throwaway sandbox with no real data and no sends), and request_install, which only puts the plugin in the approval inbox.",
  "No tool can approve or reject anything. Tell the user to open the inbox link that request tools return.",
  UNTRUSTED_NOTE,
].join("\n\n");

const json = (value: unknown) => JSON.stringify(value, null, 2);

function toolResult(value: unknown, isError = false) {
  return { content: [{ type: "text" as const, text: json(value) }], ...(isError ? { isError: true } : {}) };
}

export function toolsFor(role: Role): McpTool[] {
  return MCP_TOOLS.filter((t) => t.access.includes(role));
}

export async function callTool(name: string, args: unknown, ctx: ToolContext) {
  const tool = MCP_TOOLS.find((t) => t.name === name);
  if (!tool) return toolResult({ error: { code: "tool.unknown", message: `No tool named ${JSON.stringify(name)}.` } }, true);
  if (!tool.access.includes(ctx.user.role)) return toolResult({ error: { code: "auth.forbidden", message: "Your role does not allow this tool." } }, true);
  const input = args ?? {};
  const issues = validateSchema(tool.inputSchema as JsonSchema, input);
  if (issues.length > 0) return toolResult({ error: { code: "input.invalid", message: "The arguments do not match the tool's input schema.", issues: issues.map((e) => ({ path: e.path, message: e.message })) } }, true);
  try {
    return toolResult(await tool.handler(input as Record<string, unknown>, ctx));
  } catch (err) {
    if (err instanceof ToolError) return toolResult({ error: { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) } }, true);
    // Anything else may carry text a plugin wrote (a thrown error from plugin
    // code, a refused stub call), so it is wrapped.
    console.error(`mcp tool ${name} failed: ${errorMessage(err)}`);
    return toolResult({ error: { code: "tool.failed", message: "The tool failed.", details: untrustedText(errorMessage(err), "plugin") } }, true);
  }
}

const descriptionOf = (t: McpTool) => `${t.description}${t.effect === "ticket" ? " It only creates an approval ticket: nothing happens until a person approves it in the opensignoff inbox." : ""} ${UNTRUSTED_NOTE}`;

function buildServer(ctx: ToolContext): Server {
  const server = new Server(MCP_SERVER_INFO, { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS });
  server.setRequestHandler("tools/list", async () => ({
    tools: toolsFor(ctx.user.role).map((t) => ({
      name: t.name,
      description: descriptionOf(t),
      inputSchema: t.inputSchema as never,
      // A plugin command can change or remove the plugin's own data.
      annotations: { readOnlyHint: t.effect === "read", destructiveHint: t.effect === "plugin_action" || t.effect === "unpublish", idempotentHint: t.effect === "read", openWorldHint: false },
    })),
  }));
  server.setRequestHandler("tools/call", async (req) => callTool(req.params.name, req.params.arguments, ctx));
  return server;
}

const refuse = (status: number, message: string, headers: Record<string, string> = {}) =>
  Response.json({ error: message }, { status, headers: { "cache-control": "no-store", ...headers } });

// GET, POST and DELETE on /mcp.
export async function serveMcp(env: KernelEnv, request: Request): Promise<Response> {
  // A database newer than this code: a plain 503, nothing written (issue #131).
  const ahead = await schemaRefusal(env);
  if (ahead) return ahead;
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== url.origin) return refuse(403, "Requests from other sites are not accepted.");
  const m = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") ?? "");
  const found = m ? await mcpTokenUser(env, m[1]) : null;
  if (!found) return refuse(401, "A valid opensignoff MCP token is required (Authorization: Bearer <token>).", { "www-authenticate": 'Bearer realm="opensignoff", error="invalid_token"' });
  const ctx: ToolContext = { env, user: found.user, origin: url.origin };
  const handler = createMcpHandler(() => buildServer(ctx), { onerror: (err) => console.error(`mcp: ${err.message}`) });
  const res = await handler.fetch(request);
  const out = new Response(res.body, res);
  out.headers.set("cache-control", "no-store");
  return out;
}
