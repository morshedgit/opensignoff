// Sending limits: three Owner settings, one row in `sending_settings`
// (defaults below when there is no row), each change kept in
// `sending_limit_changes`:
//
// - dailyMessages: emails to contacts sent per UTC day over every plugin. An
//   approved send over it waits for the next UTC day and the every-minute
//   cron sends it. Counted in `send_counters` when the email is handed to the
//   channel; an email the channel refuses gives its place back.
// - pendingPerPlugin: send requests (gate.send and http.write tickets) one
//   plugin may have waiting for sign-off. A new one over it is refused with
//   the kernel's reason, and the Owners get one notice per plugin per UTC day.
// - sendRecipients: the most recipients one GATE.send may have
//   (sends.ts checks it when the send is asked for).
// - trackClicks (issue #309, engagement.ts): links in marketing email go
//   through the kernel's click redirect. On unless an Owner turns it off;
//   kept as 1 or 0 in the same change record.
// - trackOpens (issue #335, engagement.ts): HTML marketing email carries a
//   tiny signed image that reports an open. On unless an Owner turns it
//   off; kept like trackClicks.
// - trackTransactional (issue #336, engagement.ts): transactional email
//   gets the same click and open tracking, under trackClicks and
//   trackOpens. Off unless an Owner turns it on; kept like trackClicks.
// - perPersonDaily (issue #322): the most emails one person is sent in 24
//   hours, over every plugin and item; 20 by default, 0 is off. The backstop
//   for a chain cycle detection cannot see (events.ts, "Lineage"). An email
//   over it is skipped, and the sending plugin's log says so (sends.ts).
import { errorMessage, type KernelEnv } from "./env.ts";
import { database } from "./schema.ts";
import { notifyTeam } from "./team.ts";

export type SendingSettings = { sendRecipients: number; dailyMessages: number; pendingPerPlugin: number; perPersonDaily: number; trackClicks: boolean; trackOpens: boolean; trackTransactional: boolean; updatedAt: string | null; updatedBy: string | null };
export type SettingName = "sendRecipients" | "dailyMessages" | "pendingPerPlugin" | "perPersonDaily";
export const SETTING_NAMES: readonly SettingName[] = ["sendRecipients", "dailyMessages", "pendingPerPlugin", "perPersonDaily"];
export const DEFAULT_TRACK_CLICKS = true;
export const DEFAULT_TRACK_OPENS = true;
export const DEFAULT_TRACK_TRANSACTIONAL = false;
// The on/off settings, kept in the change record as 1 or 0.
export type SwitchName = "trackClicks" | "trackOpens" | "trackTransactional";
export const SWITCH_NAMES: readonly SwitchName[] = ["trackClicks", "trackOpens", "trackTransactional"];
const isSwitch = (n: string): n is SwitchName => (SWITCH_NAMES as readonly string[]).includes(n);
export const DEFAULT_SENDING_SETTINGS: Record<SettingName, number> = { sendRecipients: 2000, dailyMessages: 1000, pendingPerPlugin: 50, perPersonDaily: 20 };
// Bounds a setting must stay within. Zero is not allowed for the first
// three: an Owner who wants no sends rejects them, or removes the plugin.
// Zero turns the per-person ceiling off.
export const SETTING_MAX: Record<SettingName, number> = { sendRecipients: 1_000_000, dailyMessages: 1_000_000, pendingPerPlugin: 10_000, perPersonDaily: 1000 };
export const SETTING_MIN: Record<SettingName, number> = { sendRecipients: 1, dailyMessages: 1, pendingPerPlugin: 1, perPersonDaily: 0 };

export const ceilingText = (n: number) =>
  `This person was already sent ${n.toLocaleString("en-US")} email${n === 1 ? "" : "s"} in the last 24 hours, the most the Owner allows for one person (Settings, Sending limits).`;

// The scopes that count as a send request for the per-plugin pending cap
// (issue #350: a share item asked for counts too).
// (issue #367: and an internal item, ticket scope gate.internal).
export const SEND_SCOPES: readonly string[] = ["gate.send", "gate.share", "gate.internal", "http.write"];

export class SendingInputError extends Error {}
const bad = (m: string): never => {
  throw new SendingInputError(m);
};

const DAY_MS = 86_400_000;
export const utcDay = (now: number) => Math.floor(now / DAY_MS) * DAY_MS;
export const nextUtcDay = (now: number) => utcDay(now) + DAY_MS;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

type SettingsRow = { send_recipients: number; daily_messages: number; pending_per_plugin: number; per_person_daily: number; track_clicks: number; track_opens: number; track_transactional: number; updated_at: string; updated_by: string };

export async function sendingSettings(env: Pick<KernelEnv, "DB">): Promise<SendingSettings> {
  const db = await database(env);
  const r = await db.prepare("SELECT send_recipients, daily_messages, pending_per_plugin, per_person_daily, track_clicks, track_opens, track_transactional, updated_at, updated_by FROM sending_settings WHERE id = 1").first<SettingsRow>();
  if (!r) return { ...DEFAULT_SENDING_SETTINGS, trackClicks: DEFAULT_TRACK_CLICKS, trackOpens: DEFAULT_TRACK_OPENS, trackTransactional: DEFAULT_TRACK_TRANSACTIONAL, updatedAt: null, updatedBy: null };
  return { sendRecipients: r.send_recipients, dailyMessages: r.daily_messages, pendingPerPlugin: r.pending_per_plugin, perPersonDaily: r.per_person_daily, trackClicks: r.track_clicks === 1, trackOpens: r.track_opens === 1, trackTransactional: r.track_transactional === 1, updatedAt: r.updated_at, updatedBy: r.updated_by };
}

// The switches (`trackClicks`, `trackOpens`, `trackTransactional`) are
// recorded as 1 (on) or 0 (off).
export type LimitChange = { at: string; by: string; byName: string | null; setting: SettingName | SwitchName; from: number; to: number; raised: boolean };

// The newest changes first, for the Settings screen.
export async function limitChanges(env: Pick<KernelEnv, "DB">, limit = 20): Promise<LimitChange[]> {
  const db = await database(env);
  const rows = (
    await db
      .prepare("SELECT c.at, c.by, u.name AS by_name, c.setting, c.from_value, c.to_value FROM sending_limit_changes c LEFT JOIN users u ON u.id = c.by ORDER BY c.at DESC, c.id DESC LIMIT ?")
      .bind(limit)
      .all<{ at: string; by: string; by_name: string | null; setting: LimitChange["setting"]; from_value: number; to_value: number }>()
  ).results;
  return rows.map((r) => ({ at: r.at, by: r.by, byName: r.by_name, setting: r.setting, from: r.from_value, to: r.to_value, raised: isRaise(r.setting, r.from_value, r.to_value) }));
}

// Whether a change raises a limit. For perPersonDaily, 0 means no ceiling,
// so turning it off is the largest raise and setting it from 0 lowers it.
export function isRaise(setting: string, from: number, to: number): boolean {
  if (setting === "perPersonDaily" && (from === 0 || to === 0)) return to === 0 && from !== 0;
  return to > from;
}

const whole = (v: unknown, name: SettingName): number =>
  Number.isInteger(v) && (v as number) >= SETTING_MIN[name] && (v as number) <= SETTING_MAX[name] ? (v as number) : bad(`${name} must be a whole number from ${SETTING_MIN[name]} to ${SETTING_MAX[name].toLocaleString("en-US")}`);

// Owner only (api.ts). Every field is optional; a field left out keeps its
// value. Every changed value is recorded with who changed it, from and to, in
// the same batch as the change, so raising a limit is always logged. A
// raised daily limit applies at once, to the day already counted.
export async function setSendingSettings(env: Pick<KernelEnv, "DB">, input: unknown, userId: string): Promise<{ settings: SendingSettings; changes: LimitChange[] }> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) bad("settings must be an object");
  const i = input as Record<string, unknown>;
  for (const k of Object.keys(i)) if (!(SETTING_NAMES as readonly string[]).includes(k) && !(SWITCH_NAMES as readonly string[]).includes(k)) bad(`unknown field ${k}`);
  for (const n of SWITCH_NAMES) if (i[n] !== undefined && typeof i[n] !== "boolean") bad(`${n} must be true or false`);
  const before = await sendingSettings(env);
  const next = { ...before };
  for (const n of SETTING_NAMES) if (i[n] !== undefined) next[n] = whole(i[n], n);
  for (const n of SWITCH_NAMES) {
    const v = i[n];
    if (typeof v === "boolean") next[n] = v;
  }
  // Every setting as a number, as the change record keeps it.
  const num = (s: SendingSettings, n: LimitChange["setting"]) => (isSwitch(n) ? Number(s[n]) : s[n]);
  const changed = [...SETTING_NAMES, ...SWITCH_NAMES].filter((n) => num(next, n) !== num(before, n));
  if (changed.length === 0) return { settings: before, changes: [] };
  const db = await database(env);
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        "INSERT INTO sending_settings (id, send_recipients, daily_messages, pending_per_plugin, per_person_daily, track_clicks, track_opens, track_transactional, updated_at, updated_by) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET send_recipients = excluded.send_recipients, daily_messages = excluded.daily_messages, pending_per_plugin = excluded.pending_per_plugin, per_person_daily = excluded.per_person_daily, track_clicks = excluded.track_clicks, track_opens = excluded.track_opens, track_transactional = excluded.track_transactional, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
      )
      .bind(next.sendRecipients, next.dailyMessages, next.pendingPerPlugin, next.perPersonDaily, Number(next.trackClicks), Number(next.trackOpens), Number(next.trackTransactional), now, userId),
    ...changed.map((n) => db.prepare("INSERT INTO sending_limit_changes (id, at, by, setting, from_value, to_value) VALUES (?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), now, userId, n, num(before, n), num(next, n))),
  ]);
  for (const n of changed) if (isRaise(n, num(before, n), num(next, n))) console.log(`sending limit ${n} raised from ${num(before, n)} to ${num(next, n)} by ${userId}`);
  return {
    settings: { ...next, updatedAt: now, updatedBy: userId },
    changes: changed.map((n) => ({ at: now, by: userId, byName: null, setting: n, from: num(before, n), to: num(next, n), raised: isRaise(n, num(before, n), num(next, n)) })),
  };
}

// ---------------------------------------------------------------------------
// The per-plugin pending cap
// ---------------------------------------------------------------------------

export const pendingCapText = (plugin: string, cap: number) =>
  `Plugin ${plugin} already has ${cap.toLocaleString("en-US")} send requests waiting for sign-off, the most an Owner allows for one plugin. Nothing was queued. Ask again once some are decided.`;

// One notice to the Owners per plugin per UTC day, claimed with an
// INSERT OR IGNORE marker so refusals at the same moment send it once. A
// failure here never changes the refusal.
export async function noticePendingCap(env: KernelEnv, plugin: string, cap: number, now = Date.now()): Promise<void> {
  try {
    if (!(await claimMarker(env, `notice:pending:${plugin}`, now))) return;
    await notifyTeam(env, "core", {
      title: `Plugin ${plugin} reached its waiting send limit`,
      body: `Plugin ${plugin} has ${cap.toLocaleString("en-US")} send requests waiting for sign-off, the most allowed for one plugin, so its new send requests are refused until some are decided. Open the approval inbox to decide them, or change the limit in Settings. You get this notice at most once a day per plugin.`,
    });
  } catch (err) {
    console.error(`could not send the pending limit notice for ${plugin}: ${errorMessage(err)}`);
  }
}

async function claimMarker(env: Pick<KernelEnv, "DB">, key: string, now: number): Promise<boolean> {
  const db = await database(env);
  const day = utcDay(now);
  const r = await db.prepare("INSERT OR IGNORE INTO send_counters (key, day, n) VALUES (?, ?, 1)").bind(key, day).run();
  return r.meta.changes > 0;
}

// ---------------------------------------------------------------------------
// The daily limit
// ---------------------------------------------------------------------------

// Thrown by the performer of an approved send that is over the daily limit.
// approvals.ts keeps the ticket approved with no result and `deferredUntil`,
// and the cron performs it again from then on.
export class SendDeferred extends Error {
  readonly until: string;
  readonly limit: number;
  constructor(until: string, limit: number) {
    super(`the daily sending limit of ${limit} messages is reached; it waits until ${until}`);
    this.name = "SendDeferred";
    this.until = until;
    this.limit = limit;
  }
}

export const deferredText = (until: string, limit: number) =>
  `The daily sending limit (${limit.toLocaleString("en-US")} messages a day, UTC) was reached, so this approved message waits and goes out after ${until} (UTC).`;

const ALL_KEY = "sends:all";

// The keys one message counts against: every send, and the channel's own
// key when the channel declares a lower daily limit of its own.
function sendKeys(settings: Pick<SendingSettings, "dailyMessages">, channel: { name: string; dailyLimit?: number }): { key: string; lim: number }[] {
  const keys = [{ key: ALL_KEY, lim: settings.dailyMessages }];
  if (typeof channel.dailyLimit === "number" && channel.dailyLimit >= 0) keys.push({ key: `sends:channel:${channel.name}`, lim: channel.dailyLimit });
  return keys;
}

export type SendSlot = { release: () => Promise<void> };

// Takes one place for today in every key, or none: one guarded UPDATE
// checks every key against the limit now (not a limit stored with the row,
// so a raised limit applies at once) and moves them all. Throws SendDeferred
// when any key is full.
export async function takeSendSlot(env: KernelEnv, channel: { name: string; dailyLimit?: number }, now = Date.now()): Promise<SendSlot> {
  const settings = await sendingSettings(env);
  const keys = sendKeys(settings, channel);
  const db = await database(env);
  const day = utcDay(now);
  const inList = keys.map(() => "?").join(", ");
  const full = keys.map(() => "(key = ? AND n >= ?)").join(" OR ");
  const res = await db.batch([
    db.prepare(`INSERT OR IGNORE INTO send_counters (key, day, n) VALUES ${keys.map(() => "(?, ?, 0)").join(", ")}`).bind(...keys.flatMap((k) => [k.key, day])),
    db
      .prepare(`UPDATE send_counters SET n = n + 1 WHERE day = ? AND key IN (${inList}) AND NOT EXISTS (SELECT 1 FROM send_counters WHERE day = ? AND (${full})) RETURNING key`)
      .bind(day, ...keys.map((k) => k.key), day, ...keys.flatMap((k) => [k.key, k.lim])),
  ]);
  if ((res[1].results as unknown[]).length !== keys.length) {
    const limit = Math.min(...keys.map((k) => k.lim));
    await noticeDailyLimit(env, limit, now);
    throw new SendDeferred(new Date(nextUtcDay(now)).toISOString(), limit);
  }
  return {
    release: async () => {
      try {
        await db.prepare(`UPDATE send_counters SET n = n - 1 WHERE day = ? AND key IN (${inList}) AND n > 0`).bind(day, ...keys.map((k) => k.key)).run();
      } catch (err) {
        console.error(`could not give back a sending place: ${errorMessage(err)}`);
      }
    },
  };
}

// Messages counted today (UTC), for the Settings screen.
export async function sentToday(env: Pick<KernelEnv, "DB">, now = Date.now()): Promise<number> {
  const db = await database(env);
  const r = await db.prepare("SELECT n FROM send_counters WHERE key = ? AND day = ?").bind(ALL_KEY, utcDay(now)).first<{ n: number }>();
  return r?.n ?? 0;
}

// One notice to the Owners per UTC day when sends start waiting.
async function noticeDailyLimit(env: KernelEnv, limit: number, now: number): Promise<void> {
  try {
    if (!(await claimMarker(env, "notice:daily-sends", now))) return;
    await notifyTeam(env, "core", {
      title: "Messages reached the daily sending limit",
      body: `Approved messages to contacts reached ${limit.toLocaleString("en-US")} today (UTC), the most this workspace sends in a day. Further approved messages are not lost: they wait and go out after midnight UTC, and each card says when. Change the limit in Settings. You get this notice at most once a day.`,
    });
  } catch (err) {
    console.error(`could not send the daily sending limit notice: ${errorMessage(err)}`);
  }
}

// The cron: days that have ended are deleted (counters and notice markers).
export async function purgeSendCounters(env: Pick<KernelEnv, "DB">, now = Date.now()): Promise<number> {
  const db = await database(env);
  return (await db.prepare("DELETE FROM send_counters WHERE day < ?").bind(utcDay(now)).run()).meta.changes;
}
