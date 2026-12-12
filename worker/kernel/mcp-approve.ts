// The approve MCP tool (docs/mcp.md section 5): a person decides one
// approval from their AI client, through MCP elicitation, never the AI.
//
// The tool asks the client to show its user the card's summary and a yes or
// no (an elicitation form). Only that answer decides: the AI's arguments name
// the approval and nothing else. The answer counts only on the round the
// kernel itself asked, which it proves with a sealed request state (the
// approval, the digest of what was shown, and the token's user), signed with
// a key derived from VAULT_KEY. A forged state is refused by the SDK; an
// answer without the kernel's state is asked again.
//
// - accept with approve true: approved, if the card is still what was shown;
// - accept with approve false, or decline: rejected;
// - cancel, or no answer: nothing is decided.
//
// A client that does not say it can show a form, or a deploy without
// VAULT_KEY, gets the inbox link and nothing is decided. The token's user
// must hold the role the approval needs (mayDecide), as in the app.
//
// This is the only MCP module that may call decideApproval
// (scripts/mcp.test.ts checks the others).
import { createRequestStateCodec, inputRequired, inputResponse, type RequestStateCodec, type ServerContext } from "@modelcontextprotocol/server";
import { approvalQueue, decideApproval, mayDecide, mayRead, toShell, type Approval } from "./approvals.ts";
import type { KernelEnv } from "./env.ts";
import { ToolError, type McpTool, type ToolContext } from "./mcp-shared.ts";

export type ApproveState = { approvalId: string; digest: string; userId: string };

// What mcp.ts hands the approve tool from the SDK for one tools/call.
export type Elicitation = {
  // The client said it can show a form (elicitation, form mode).
  canAsk: boolean;
  // The kernel's own state for this round, verified, or undefined.
  state: ApproveState | undefined;
  responses: Record<string, unknown> | undefined;
  mint: (s: ApproveState) => Promise<string>;
};

const CODEC_LABEL = "opensignoff-mcp-approve-v1";

// The codec, or null when the deploy has no VAULT_KEY. The key is a hash of
// the vault key and a label, so it is never the vault key itself.
export async function approveCodec(env: Pick<KernelEnv, "VAULT_KEY">, userId: string): Promise<RequestStateCodec<ApproveState> | null> {
  if (!env.VAULT_KEY) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${CODEC_LABEL}\0${env.VAULT_KEY}`));
  return createRequestStateCodec<ApproveState>({ key: new Uint8Array(digest), ttlSeconds: 600, bind: () => userId });
}

// A form needs `elicitation: {}` (form mode by default) or `elicitation.form`.
export function canShowForm(caps: unknown): boolean {
  const e = (caps as { elicitation?: unknown } | undefined)?.elicitation;
  if (typeof e !== "object" || e === null) return false;
  const modes = e as { form?: unknown; url?: unknown };
  return modes.form !== undefined || (modes.url === undefined && Object.keys(modes).length === 0);
}

export function elicitationOf(ctx: ServerContext, caps: unknown, codec: RequestStateCodec<ApproveState> | null): Promise<Elicitation> {
  return (async () => {
    const raw = codec ? await ctx.mcpReq.requestState<ApproveState>() : undefined;
    const state = raw && typeof raw === "object" ? (raw as ApproveState) : undefined;
    return {
      canAsk: codec !== null && canShowForm(caps),
      state,
      responses: ctx.mcpReq.inputResponses,
      mint: (s) => codec!.mint(s, ctx),
    };
  })();
}

const MESSAGE_MAX = 1500;
const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}...` : s);

// The card in a few plain lines. Plugin text is quoted as written: the
// person reads it in their own client, as they would on the card.
export function cardSummary(a: Approval, payload: Record<string, unknown>): string {
  const p = payload as Record<string, unknown> & { kind?: string };
  const lines = [`Sign-off asked by ${a.plugin}: ${a.title}`];
  switch (p.kind) {
    case "email_send":
    case "email_rule":
      if (p.kind === "email_rule") lines.push(`A standing rule: on each ${String(p.on)} event, send this email to the contact it names, with no further sign-off.`);
      else lines.push(`An email to ${String(p.recipients)} contact(s).`);
      lines.push(`Purpose: ${String(p.purpose)}`, `Subject: ${String(p.subject)}`);
      if (typeof p.text === "string") lines.push("", cap(p.text, 600));
      break;
    case "page_publish":
      lines.push(`Publish the page ${String(p.path)} titled ${String(p.title)}${p.replaces ? ", replacing the page there" : ""}.`);
      break;
    case "plugin_install":
    case "plugin_upgrade":
      lines.push(p.kind === "plugin_install" ? "Install this plugin." : "Update this plugin.");
      break;
  }
  return cap(lines.join("\n"), MESSAGE_MAX);
}

const inboxLink = (ctx: ToolContext) => `${ctx.origin}/#/approvals`;

export const APPROVE_TOOL: McpTool = {
  name: "approve",
  description:
    "Ask your user to approve or reject one approval, in your client. The client shows them the card's summary and a yes or no; only their answer decides, never the arguments you give. A client that cannot show that form gets the inbox link instead and nothing is decided. Their role must allow deciding this approval, as in the app.",
  access: ["owner", "marketer", "staff"],
  effect: "decide",
  inputSchema: { type: "object", properties: { approvalId: { type: "string", minLength: 1, maxLength: 100 } }, required: ["approvalId"], additionalProperties: false },
  handler: async () => {
    throw new ToolError("tool.failed", "approve needs the MCP request.");
  },
};

const LINK_NOTE = "Nothing was decided. Open the approval inbox to decide it.";

export async function approveTool(args: { approvalId: string }, ctx: ToolContext, el: Elicitation): Promise<unknown> {
  const a = await approvalQueue(ctx.env).get(args.approvalId);
  if (!a || !mayRead(ctx.user, a)) throw new ToolError("approval.unknown", "No such approval.");
  if (a.state !== "pending") throw new ToolError("approval.decided", `This approval is already ${a.state}.`);
  if (!mayDecide(ctx.user, a)) throw new ToolError("approval.forbidden", "Your role may not decide this approval. Ask a workspace user whose role can.");
  const shown = await toShell(ctx.env, a, ctx.user);
  if (!el.canAsk) return { decided: false, inbox: inboxLink(ctx), note: `${LINK_NOTE} Your client did not say it can show a form, so it cannot ask your user here.` };

  // The kernel's own question for this approval and this user, answered.
  const st = el.state;
  if (st && st.approvalId === a.approvalId && st.userId === ctx.user.id) {
    const r = inputResponse(el.responses, "confirm");
    if (r.kind === "elicit") {
      if (r.action === "cancel") return { decided: false, inbox: inboxLink(ctx), note: "Your user closed the question. Nothing was decided." };
      const yes = r.action === "accept" && r.content?.approve === true;
      if (yes && st.digest !== shown.digest) throw new ToolError("approval.changed", "This approval changed after it was shown. Call approve again to show it as it is now.");
      const done = await decideApproval(ctx.env, a.approvalId, yes ? "approved" : "rejected", { userId: ctx.user.id }, yes ? undefined : "Rejected from an AI client.");
      if (done.status !== 200 || !done.approval) throw new ToolError("approval.decided", "This approval was already decided or has expired.");
      return { decided: true, state: done.approval.state, approvalId: a.approvalId, note: yes ? "Your user approved it." : "Your user rejected it." };
    }
  }

  const message = `${cardSummary(a, (await toShell(ctx.env, a, ctx.user, { summary: true })).approval.payload)}\n\nThe whole card: ${inboxLink(ctx)}`;
  return inputRequired({
    inputRequests: {
      confirm: inputRequired.elicit({
        message,
        requestedSchema: { type: "object", properties: { approve: { type: "boolean", title: "Approve", description: "Yes approves it. No rejects it." } }, required: ["approve"] },
      }),
    },
    requestState: await el.mint({ approvalId: a.approvalId, digest: shown.digest, userId: ctx.user.id }),
  });
}
