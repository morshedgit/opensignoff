// The write limit of the MCP server (issue #223, docs/mcp.md section 3).
//
// Each MCP credential (a token, or an OAuth grant: one row of mcp_tokens,
// mcp-tokens.ts) may make at most MCP_WRITE_LIMIT_PER_MINUTE calls a minute
// to tools that are not read-only (isReadOnly, mcp-shared.ts). Contacts an
// MCP client saves are written under the kernel's own name, so the event
// budgets of plugins (events.ts) do not bound a client that loops; this
// does. Calls that only read are not counted and are never refused here.
//
// The counter is a fixed one-minute window in form_counters, the table the
// public forms and inbound keys already count in (forms.ts counterStatements;
// the cron deletes ended windows). A refused call is not counted. The Owners
// are told once a UTC day per credential, claimed with a marker row keyed by
// the day, as inbound.ts does for a plugin's daily cap.
import { counterStatements, type CounterKey } from "./forms.ts";
import { errorMessage, type KernelEnv } from "./env.ts";
import { ToolError, type ToolContext } from "./mcp-shared.ts";
import { database } from "./schema.ts";
import { notifyTeam } from "./team.ts";

// One call that changes something a second, sustained. An AI client working
// for a person makes a few such calls a minute (save a contact, preview a
// bundle, ask for an install); every write tool takes one item, so 60 leaves
// room for a burst of them, and bulk work belongs in a plugin action, which
// is one call. The same number as an inbound key's minute (inbound.ts) and
// a plugin's events in a chain (events.ts EMIT_LIMIT_PER_MINUTE).
export const MCP_WRITE_LIMIT_PER_MINUTE = 60;
const WINDOW_MS = 60_000;
const DAY_MS = 86_400_000;

// Counts one write call of this credential, or throws the refusal. Runs
// before the tool, so a failure to count (D1 down) refuses the call too.
export async function countWrite(ctx: ToolContext, now = Date.now()): Promise<void> {
  const windowStart = Math.floor(now / WINDOW_MS) * WINDOW_MS;
  const key: CounterKey = { key: `mcpw:${ctx.tokenId}`, windowStart, lim: MCP_WRITE_LIMIT_PER_MINUTE, endsAt: windowStart + WINDOW_MS };
  const db = await database(ctx.env);
  const res = await db.batch(counterStatements(db, [key]));
  if ((res[1].results as unknown[]).length === 1) return;
  const retryAfterSeconds = Math.max(1, Math.ceil((key.endsAt - now) / 1000));
  const retryAt = new Date(key.endsAt).toISOString();
  await noticeOnce(ctx, now);
  throw new ToolError(
    "rate.limited",
    `This MCP connection made ${MCP_WRITE_LIMIT_PER_MINUTE} calls that change something in the last minute, the most it may. Try again in ${retryAfterSeconds} seconds (at ${retryAt}). Tools that only read still work.`,
    { retryAfterSeconds, retryAt, limitPerMinute: MCP_WRITE_LIMIT_PER_MINUTE },
  );
}

// The Owners' notice, at most once a UTC day per credential. A failure to
// tell them never changes the refusal.
async function noticeOnce(ctx: ToolContext, now: number): Promise<void> {
  try {
    const db = await database(ctx.env);
    const day = Math.floor(now / DAY_MS) * DAY_MS;
    const claimed = await db.prepare("INSERT OR IGNORE INTO form_counters (key, window_start, lim, n, ends_at) VALUES (?, ?, 1, 1, ?)").bind(`notice:mcpw:${ctx.tokenId}`, day, day + DAY_MS).run();
    if (claimed.meta.changes === 0) return;
    const row = await db.prepare("SELECT label, client_id FROM mcp_tokens WHERE id = ?").bind(ctx.tokenId).first<{ label: string; client_id: string | null }>();
    const what = row?.client_id ? `The app "${row.label}" signed in as ${ctx.user.email}` : `The MCP token "${row?.label ?? ctx.tokenId}" of ${ctx.user.email}`;
    await notifyTeam(ctx.env, "core", {
      title: "An MCP client reached its write limit",
      body: `${what} made more than ${MCP_WRITE_LIMIT_PER_MINUTE} calls a minute that change something, so further ones were refused until the minute ended. Calls that only read still worked. This can be an AI client that retries or loops. If you did not expect it, revoke it on the MCP tokens page. You get this notice at most once a day per token or app.`,
    });
  } catch (err) {
    console.error(`mcp: could not tell the Owners about the write limit of ${ctx.tokenId}: ${errorMessage(err)}`);
  }
}
