// The approve MCP tool (docs/mcp.md section 5): one approval decided from an
// AI client, through MCP elicitation.
//
// The limit, plainly: the kernel cannot prove a person answered. The client
// shows the question and sends the answer, so anything holding the token
// (the client, or code that holds a copy of it) can answer, and so can
// approve whatever the token's user's role may decide. That is why each
// token has an approve switch (mcp-tokens.ts), off unless an Owner turns it
// on; without it this tool only gives the inbox link.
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
// A token without the switch, a client that does not say it can show a form,
// a deploy without VAULT_KEY, or a card cardSummary cannot put in full in a
// few lines gets the inbox link and nothing is decided. The token's user
// must hold the role the approval needs (mayDecide), as in the app.
//
// This is the only MCP module that may call decideApproval
// (scripts/mcp.test.ts checks the others).
import { createRequestStateCodec, inputRequired, inputResponse, type RequestStateCodec, type ServerContext } from "@modelcontextprotocol/server";
import { approvalQueue, decideApproval, mayDecide, mayRead, toShell, type Approval } from "./approvals.ts";
import { effectiveScopes, knownTrigger, linkTrackingText, shareCardText, shareMinutesProblem, openTrackingText, triggerEventText, triggerText } from "../../contract/v0/validate.ts";
import type { FrozenTrigger } from "../../contract/v0/types.ts";
import { eventUses, eventValuesCardText, eventValueWords, exitWords, flowLimits, flowProblems, OWN_VALUES_TRUST, stepWords, type FrozenFlowSteps } from "../../contract/v0/flow.ts";
import { internalCardText, teamOf, templateProblem } from "../../contract/v0/internal.ts";
import { hiddenChars } from "../../src/shell/visible.ts";
import { usedByLines, worksWithLines } from "./uses-lines.ts";
import type { KernelEnv } from "./env.ts";
import type { PluginReview } from "./plugin-review.ts";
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

// Longer than this, the card is not shown in the client: only the link.
const MESSAGE_MAX = 4000;

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const strs = (v: unknown): string[] | null => (Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null);
const list = (xs: readonly string[]) => (xs.length ? xs.join(", ") : "none");

// An install's facts from its manifest: what it may touch, where it may
// call, and the keys it asks for. Null when the manifest cannot be read.
function installLines(p: Record<string, unknown>): string[] | null {
  const files = p.next as Record<string, unknown> | undefined;
  let m: Record<string, any>;
  try {
    m = JSON.parse(String(files?.["manifest.json"]));
  } catch {
    return null;
  }
  if (!m || typeof m !== "object") return null;
  const declared = strs(m.scopes);
  const scopes = declared && effectiveScopes(declared);
  const hosts = m.http === undefined ? [] : strs(m.http?.allowedHosts);
  const creds = m.http?.credentials ?? [];
  if (!scopes || !hosts || !Array.isArray(creds)) return null;
  const credLines: string[] = [];
  for (const c of creds) {
    const name = str(c?.name);
    const ch = strs(c?.hosts);
    if (!name || !ch) return null;
    credLines.push(`- ${name}, sent to ${list(ch)} in the ${str(c.header) ?? "Authorization"} header: ${str(c.description) ?? ""}`);
  }
  const triggers: string[] = [
    ...new Set<string>(
      (Array.isArray(m.store?.kinds) ? (m.store.kinds as Record<string, any>[]) : []).flatMap((k): string[] => {
        const on = k?.approval?.on;
        if (!on || typeof on !== "object") return [];
        if (on.events === "*") return ["*"];
        if (Array.isArray(on.events)) return on.events.filter((e: unknown): e is string => typeof e === "string");
        return typeof on.event === "string" ? [on.event] : [];
      }),
    ),
  ];
  // Issue #460: the values of its events it says it makes itself.
  const own = (Array.isArray(m.events?.emits) ? (m.events.emits as Record<string, any>[]) : []).flatMap((e) => (typeof e?.type === "string" && strs(e.ownValues)?.length ? [`${e.type}: values this plugin makes itself: ${strs(e.ownValues)!.join(", ")}`] : []));
  const kept = p.keptData as { choice?: unknown } | undefined;
  return [
    `Install ${String(m.displayName)} version ${String(m.version)} by ${String(m.author?.name)}.`,
    `Permissions: ${list(scopes)}`,
    `Websites it may call: ${list(hosts)}`,
    ...(m.http?.website ? [`It may also read one website of your own, which an Owner names on its page: ${String(m.http.website.label)}`] : []),
    `Keys it asks for: ${creds.length ? "" : "none"}`,
    ...credLines,
    // Issue #324: each in plain words, with its key.
    ...(triggers.length ? [`Trigger events (it sends each time one happens): ${triggers.map(triggerEventText).join("; ")}`] : []),
    ...(own.length ? [`Event values it makes itself (other plugins' automation emails may show them in a subject; every other value is treated as typed by whoever caused the event): ${own.join("; ")}. ${OWN_VALUES_TRUST}`] : []),
    ...(kept?.choice === "restore" ? ["It takes over the data kept from the earlier install."] : kept?.choice === "clean" ? ["The data kept from the earlier install is deleted."] : []),
    ...worksWithLines(p.worksWith),
    ...reviewLines(p.review),
    "Its code is shown in the inbox.",
  ];
}

// The review that came with it (plugin-review.ts), as the AI's own words.
function reviewLines(review: unknown): string[] {
  const r = review as Partial<PluginReview> | null | undefined;
  if (!r || typeof r !== "object" || !Array.isArray(r.concerns)) return [];
  return [
    `The AI's review, which opensignoff has not checked: ${r.concerns.length === 0 ? "no concerns left" : `${r.concerns.length} left open`}. By ${String(r.reviewer)}.`,
    ...(r.sawPictures === true ? [] : ["The reviewer did not see the screens, only the files."]),
    ...r.concerns.map((c) => `- Left open: ${String(c?.concern)} Why it stays: ${String(c?.reason)}`),
    `The review says: ${String(r.summary)}`,
  ];
}

// One request item in plain text, or null for one text cannot show (a file).
function itemLines(item: unknown): string[] | null {
  const i = item as Record<string, unknown>;
  const label = str(i?.label);
  if (label === null) return null;
  switch (i.kind) {
    case "text":
      return str(i.text) === null ? null : [`${label}:`, String(i.text)];
    case "link":
      return str(i.url) === null ? null : [`${label}: ${String(i.url)}`];
    case "diff":
      return str(i.before) === null || str(i.after) === null ? null : [`${label}, before:`, String(i.before), `${label}, after:`, String(i.after)];
    default:
      return null;
  }
}

// The card in plain lines, or null when it cannot be shown in full in a
// client's question: a kind not summarised here (an upgrade's code diff),
// an item that is a file, an unreadable payload, or more than MESSAGE_MAX
// characters. Then the approve tool gives only the inbox link. Plugin text
// is quoted as written: the person reads it in their own client, as they
// would on the card.
// Issue #262: the files a page or item uses, which the yes makes public.
function filesLines(files: unknown): string[] {
  const list = Array.isArray(files) ? (files as { name?: unknown; contentType?: unknown; size?: unknown }[]) : [];
  if (list.length === 0) return [];
  return ["", "Files it uses, public on your site once approved:", ...list.map((f) => `- ${String(f.name)} (${String(f.contentType)}, ${Number(f.size).toLocaleString("en-US")} bytes)`)];
}

// Issues #276 and #308: a frozen trigger as the kernel makes it, one that
// reads in plain words (the shell's isTrigger).
const isFrozenTrigger = (t: unknown): t is FrozenTrigger => knownTrigger(t);

// Issue #219: who the email is sent from, in the app's words: From (name and
// address) and Reply-To when set.
function senderLines(sender: unknown): string[] {
  if (!sender || typeof sender !== "object") return ["From: no sender address is set; the channel in use sends without one."];
  const s = sender as { address?: unknown; name?: unknown; replyTo?: unknown; default?: unknown };
  return [
    `From: ${typeof s.name === "string" && s.name ? `${s.name} <${String(s.address)}>` : String(s.address)}${s.default === true ? " (the default sender in Settings)" : ""}`,
    ...(typeof s.replyTo === "string" && s.replyTo ? [`Reply-To: ${s.replyTo}`] : []),
  ];
}

export function cardSummary(a: Approval, payload: Record<string, unknown>): string | null {
  const p = payload as Record<string, unknown> & { kind?: string };
  const lines = [`Sign-off asked by ${a.plugin}: ${a.title}`];
  switch (p.kind) {
    case "email_item": {
      const item = p.item as { kindTitle?: unknown; name?: unknown } | undefined;
      const sample = Array.isArray(p.sample) ? (p.sample as { name?: unknown; email?: unknown }[]).map((s) => (typeof s.name === "string" && s.name ? `${s.name} <${String(s.email)}>` : String(s.email))) : [];
      // An item whose trigger is not in a known shape: no summary, as the
      // shell offers no Approve on it.
      if (p.on !== null && p.on !== undefined && !isFrozenTrigger(p.on)) return null;
      // Issue #219: a sender that no longer holds: no Approve on the card.
      if (p.senderChanged !== undefined) return null;
      if (typeof p.trackClicks !== "boolean" || typeof p.trackOpens !== "boolean" || typeof p.trackTransactional !== "boolean") return null;
      lines.push(`${String(item?.kindTitle)} "${String(item?.name)}".`);
      // Issue #307: a flow, whole, in the same words as the app's card.
      const flow = p.flow as { flow?: unknown; maxEmails?: unknown; maxDays?: unknown; events?: unknown; ownValues?: unknown } | null | undefined;
      if (flow) {
        if (flowProblems(flow.flow, { frozen: true }).length || !p.on || flowLimits(flow.flow as FrozenFlowSteps)?.maxEmails !== flow.maxEmails) return null;
        const f = flow.flow as FrozenFlowSteps;
        // Issue #460: the event values its emails use, as the app shows them.
        const used = [...eventUses(f).keys()].sort();
        const ev = flow.events;
        if (used.length || ev !== undefined) {
          if (!ev || typeof ev !== "object" || Array.isArray(ev) || Object.keys(ev).sort().join() !== used.join() || !Object.values(ev).every((t) => t === "text" || t === "url" || t === "number")) return null;
          if (flow.ownValues !== undefined && !(Array.isArray(flow.ownValues) && flow.ownValues.every((n) => typeof n === "string" && Object.hasOwn(ev, n)))) return null;
        }
        const own = Array.isArray(flow.ownValues) ? (flow.ownValues as string[]) : [];
        lines.push(`A flow: once approved, opensignoff runs it for the person each time ${triggerText(p.on)}, and sends at most ${String(flow.maxEmails)} email(s) to each person per run (each time the trigger fires) over at most ${String(flow.maxDays)} day(s), exactly as below; a person already in the flow is not started again until their run ends. The plugin sends nothing else under it.`);
        if (used.length) lines.push(eventValuesCardText((p.on as FrozenTrigger).event), ...Object.entries(ev as Record<string, "text" | "url" | "number">).map(([n, t]) => `- ${eventValueWords(n, t, own.includes(n))}`));
        for (const s of f.steps) {
          lines.push("", `Step ${s.id}: ${stepWords(s)}`);
          if ("send" in s) lines.push(`Subject: ${s.send.subject}`, "Text:", s.send.text, "HTML:", s.send.html);
        }
        lines.push("", `A person's run stops when they unsubscribe or withdraw consent, their address bounces or complains, the contact is deleted, or the approval is withdrawn or ends${(f.exits ?? []).length ? `, or when ${(f.exits ?? []).map(exitWords).join(", or when ")}` : ""}.`);
      } else if (p.on) lines.push(`It sends each time its trigger fires: once approved, when ${triggerText(p.on)}, the plugin may email that person, once ${(p.on as FrozenTrigger).event === "form.sent" ? "per post" : "each time"}, with no further sign-off; never again for an event this item's own email set off for them.`);
      else lines.push(`An email to ${String(p.recipients)} contact(s), each once, with no further sign-off${sample.length ? `: ${sample.join(", ")}${Number(p.recipients) > sample.length ? " and others" : ""}` : ""}.`);
      if (Number(p.missing) > 0) lines.push(`${String(p.missing)} contact(s) named in the audience no longer exist and are skipped.`);
      if (p.search !== null && p.search !== undefined) lines.push(`The audience is this contact search, resolved now and fixed: ${JSON.stringify(p.search)}`);
      lines.push(`Purpose: ${String(p.purpose)}`, ...senderLines(p.sender));
      lines.push(linkTrackingText(p.trackClicks === true, p.purpose, p.trackTransactional));
      lines.push(openTrackingText(p.trackOpens === true, p.purpose, p.trackTransactional));
      lines.push(flow ? "The plugin wrote these emails; opensignoff sends each exactly as shown, with {{name}} and {{first_name}} filled from the contact, and checks consent and the suppression list before each." : "The plugin writes each email; opensignoff checks who it goes to and each person's consent, not the wording.");
      // Issue #477: where the footer goes.
      if (p.business && typeof p.business === "object") lines.push(`Footer: the business name and address${p.purpose === "marketing" ? " and an unsubscribe link made for each person" : ""}; an email places them with {{business.name}}, {{business.address}}${p.purpose === "marketing" ? " and {{unsubscribe_url}}" : ""}, and opensignoff adds at the end what it does not place.`);
      lines.push("The approval stays active until withdrawn; it does not expire.");
      for (const f of Array.isArray(p.fields) ? (p.fields as { title?: unknown; value?: unknown }[]) : []) {
        const v = typeof f.value === "string" ? f.value : JSON.stringify(f.value);
        lines.push("", `${String(f.title)}:`, v);
      }
      if (p.samples) lines.push("", "The plugin's samples of the email are on the card in the inbox.");
      lines.push(...filesLines(p.files));
      break;
    }
    // Issue #350: an item that hands out links to files, in the app's words.
    case "share_item": {
      const item = p.item as { kindTitle?: unknown; name?: unknown } | undefined;
      const share = Array.isArray(p.share) ? (p.share as { name?: unknown; contentType?: unknown; size?: unknown; version?: unknown; fieldTitle?: unknown }[]) : [];
      if (share.length === 0 || shareMinutesProblem(p.minutes)) return null;
      lines.push(`${String(item?.kindTitle)} "${String(item?.name)}".`, shareCardText(a.plugin, p.minutes as number), "", "Files anyone given a link can download:");
      lines.push(...share.map((f) => `- ${String(f.name)} (${String(f.fieldTitle)}: ${String(f.contentType)}, ${Number(f.size).toLocaleString("en-US")} bytes, version ${String(f.version)})`));
      for (const f of Array.isArray(p.fields) ? (p.fields as { title?: unknown; value?: unknown }[]) : []) {
        const v = typeof f.value === "string" ? f.value : JSON.stringify(f.value);
        lines.push("", `${String(f.title)}:`, v);
      }
      break;
    }
    // Issue #367: an item that tells the team, in the app's words: every
    // address and role, the trigger, and the email as written.
    case "internal_item": {
      const item = p.item as { kindTitle?: unknown; name?: unknown } | undefined;
      const team = teamOf(p.team);
      const t = p.template as { subject?: unknown; text?: unknown } | undefined;
      if (typeof team === "string" || !p.on || !isFrozenTrigger(p.on) || templateProblem(t?.subject, t?.text) || typeof p.perDay !== "number" || p.senderChanged !== undefined) return null;
      const members = Array.isArray(p.members) ? (p.members as { role?: unknown; name?: unknown; email?: unknown }[]) : [];
      lines.push(`${String(item?.kindTitle)} "${String(item?.name)}".`, `Each time ${triggerText(p.on)}, opensignoff emails your team.`, internalCardText(p.perDay), "", "Who is told:");
      lines.push(...team.addresses.map((a) => `- ${a}`));
      for (const r of team.roles) {
        const now = members.filter((m) => m.role === r).map((m) => `${String(m.name)} <${String(m.email)}>`);
        lines.push(`- every active ${r}${now.length ? ` (now: ${now.join(", ")})` : " (no one now)"}`);
      }
      lines.push(...senderLines(p.sender), "", `Subject: ${String(t!.subject)}`, "Text:", String(t!.text));
      for (const f of Array.isArray(p.fields) ? (p.fields as { title?: unknown; value?: unknown }[]) : []) {
        const v = typeof f.value === "string" ? f.value : JSON.stringify(f.value);
        lines.push("", `${String(f.title)}:`, v);
      }
      break;
    }
    case "page_publish":
      lines.push(`Publish the page ${String(p.path)} titled ${String(p.title)}${p.replaces ? ", replacing the page there" : ""}.`);
      lines.push(...filesLines(p.files));
      break;
    case "plugin_install": {
      const more = installLines(p);
      if (!more) return null;
      lines.push(...more);
      break;
    }
    case "plugin_uninstall": {
      const creds = strs(p.credentials);
      const pages = p.livePages === undefined ? [] : strs(p.livePages);
      if (str(p.fromVersion) === null || typeof p.deleteData !== "boolean" || p.sameVersion !== true || !creds || !pages || typeof p.keepDays !== "number" || typeof p.runningWorkflows !== "number" || typeof p.pendingTickets !== "number") return null;
      lines.push(
        `Uninstall version ${String(p.fromVersion)}. ${p.deleteData ? "Its data is deleted." : `Its data is kept for ${String(p.keepDays)} days.`}`,
        `It stops ${String(p.runningWorkflows)} running workflow(s) and withdraws ${String(p.pendingTickets)} other pending approval(s).`,
        ...(typeof p.activeSendApprovals === "number" ? [`It ends ${String(p.activeSendApprovals)} active send approval(s); nothing more is sent under them.`] : []),
        `Keys removed: ${list(creds)}`,
        ...(pages.length ? [`Pages taken down: ${list(pages)}`] : []),
        ...usedByLines(p.usedBy),
      );
      break;
    }
    case "http_send": {
      const q = p.request as Record<string, unknown> | undefined;
      const headers = (q?.headers ?? {}) as Record<string, unknown>;
      if (!q || str(q.url) === null || str(q.method) === null || str(q.purpose) === null || (q.body !== undefined && str(q.body) === null) || (q.credential !== undefined && str(q.credential) === null) || typeof headers !== "object" || !Object.values(headers).every((v) => typeof v === "string")) return null;
      lines.push(
        `${String(q.method)} ${String(q.url)}`,
        `Reason given: ${String(q.purpose)}`,
        ...(str(q.credential) !== null ? [`With the key ${String(q.credential)}.`] : []),
        ...Object.entries(headers).map(([k, v]) => `Header ${k}: ${String(v)}`),
        ...(str(q.body) !== null ? ["Body:", String(q.body)] : []),
      );
      break;
    }
    case "request": {
      if (!Array.isArray(p.items)) return null;
      for (const item of p.items) {
        const more = itemLines(item);
        if (!more) return null;
        lines.push("", ...more);
      }
      break;
    }
    default:
      return null;
  }
  const text = lines.join("\n");
  return text.length > MESSAGE_MAX ? null : text;
}

const inboxLink = (ctx: ToolContext) => `${ctx.origin}/#/approvals`;

export const APPROVE_TOOL: McpTool = {
  name: "approve",
  description:
    "Ask your user to approve or reject one approval, in your client. The client shows them the card's summary and a yes or no; their answer decides, never the arguments you give. It works only when an Owner turned on approving for this token: the kernel cannot tell who answers, so anything holding such a token can approve what its user's role may decide. Without the switch, with a client that cannot show the form, or for a card too long or not plain text, you get the inbox link instead and nothing is decided.",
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
  if (!ctx.mayApprove) return { decided: false, inbox: inboxLink(ctx), note: `${LINK_NOTE} An Owner has not turned on approving for this token.` };
  const shown = await toShell(ctx.env, a, ctx.user);
  // A connection for daily work only (mcp-tokens.ts) decides no plugin's fate.
  if (!ctx.mayBuild && ["plugin_install", "plugin_upgrade", "plugin_uninstall"].includes(String((shown.approval.payload as { kind?: unknown }).kind))) return { decided: false, inbox: inboxLink(ctx), note: `${LINK_NOTE} This connection is for daily work, so plugins are approved in the app.` };
  const summary = cardSummary(a, shown.approval.payload);
  if (summary === null) return { decided: false, inbox: inboxLink(ctx), note: `${LINK_NOTE} This card cannot be shown in full in your client.` };
  // As in the app: hidden characters in what is shown withhold Approve.
  if (hiddenChars(summary).length) return { decided: false, inbox: inboxLink(ctx), note: `${LINK_NOTE} The card has hidden characters, so it is decided in the app, where they are marked.` };
  if (!el.canAsk) return { decided: false, inbox: inboxLink(ctx), note: `${LINK_NOTE} Your client did not say it can show a form, so it cannot ask your user here.` };

  // The kernel's own question for this approval and this user, answered.
  const st = el.state;
  if (st && st.approvalId === a.approvalId && st.userId === ctx.user.id) {
    const r = inputResponse(el.responses, "confirm");
    if (r.kind === "elicit") {
      if (r.action === "cancel") return { decided: false, inbox: inboxLink(ctx), note: "The question was closed. Nothing was decided." };
      const yes = r.action === "accept" && r.content?.approve === true;
      if (yes && st.digest !== shown.digest) throw new ToolError("approval.changed", "This approval changed after it was shown. Call approve again to show it as it is now.");
      const done = await decideApproval(ctx.env, a.approvalId, yes ? "approved" : "rejected", { userId: ctx.user.id }, yes ? undefined : "Rejected from an AI client.");
      if (done.status !== 200 || !done.approval) throw new ToolError("approval.decided", "This approval was already decided or has expired.");
      return { decided: true, state: done.approval.state, approvalId: a.approvalId, note: yes ? "Approved." : "Rejected." };
    }
  }

  const message = `${summary}\n\nThe whole card: ${inboxLink(ctx)}`;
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
