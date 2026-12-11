// Sending limits (issue #164, contract 0.3; owner decision 2026-12-11,
// design review Q8: "Owner settings, defaults 2,000 recipients per campaign,
// 1,000 messages per day, 50 waiting send requests per plugin").
//
// Three Owner settings, one row in `sending_settings` (defaults below when
// there is no row), each change kept in `sending_limit_changes`:
//
// - dailyMessages: messages to contacts sent per UTC day over every plugin
//   and channel (or a channel's own lower limit, when a channel declares
//   one). An approved send over it is not lost: it waits for the next UTC
//   day (SendDeferred below; approvals.ts keeps it on the ticket and the
//   every-minute cron sends it). Counted in `send_counters` when the message
//   is handed to the channel; a send the channel refuses gives its place back.
// - pendingPerPlugin: send requests (notify.contact and http.write tickets)
//   one plugin may have waiting for sign-off. A new one over it is refused
//   with the kernel's reason, and the Owners get one notice per plugin per
//   UTC day.
// - campaignRecipients: the most recipients one campaign may have.
//   campaignRefusal is the check; campaigns.ts (issue #160, contract 0.4)
//   calls it when a campaign is made, on its card and when it is approved.
//
// Day windows are UTC days, as for the public form caps (forms.ts, a24).
import { errorMessage, type KernelEnv } from "./env.ts";
import { database } from "./schema.ts";
import { notifyTeam } from "./team.ts";

export type SendingSettings = { campaignRecipients: number; dailyMessages: number; pendingPerPlugin: number; updatedAt: string | null; updatedBy: string | null };
export type SettingName = "campaignRecipients" | "dailyMessages" | "pendingPerPlugin";
export const SETTING_NAMES: readonly SettingName[] = ["campaignRecipients", "dailyMessages", "pendingPerPlugin"];
export const DEFAULT_SENDING_SETTINGS: Record<SettingName, number> = { campaignRecipients: 2000, dailyMessages: 1000, pendingPerPlugin: 50 };
// Bounds a setting must stay within. Zero is not allowed: an Owner who wants
// no sends rejects them, or removes the plugin.
export const SETTING_MAX: Record<SettingName, number> = { campaignRecipients: 1_000_000, dailyMessages: 1_000_000, pendingPerPlugin: 10_000 };

// The scopes that count as a send request for the per-plugin pending cap.
export const SEND_SCOPES: readonly string[] = ["notify.contact", "http.write"];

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

type SettingsRow = { campaign_recipients: number; daily_messages: number; pending_per_plugin: number; updated_at: string; updated_by: string };

export async function sendingSettings(env: Pick<KernelEnv, "DB">): Promise<SendingSettings> {
  const db = await database(env);
  const r = await db.prepare("SELECT campaign_recipients, daily_messages, pending_per_plugin, updated_at, updated_by FROM sending_settings WHERE id = 1").first<SettingsRow>();
  if (!r) return { ...DEFAULT_SENDING_SETTINGS, updatedAt: null, updatedBy: null };
  return { campaignRecipients: r.campaign_recipients, dailyMessages: r.daily_messages, pendingPerPlugin: r.pending_per_plugin, updatedAt: r.updated_at, updatedBy: r.updated_by };
}

export type LimitChange = { at: string; by: string; byName: string | null; setting: SettingName; from: number; to: number; raised: boolean };

// The newest changes first, for the Settings screen.
export async function limitChanges(env: Pick<KernelEnv, "DB">, limit = 20): Promise<LimitChange[]> {
  const db = await database(env);
  const rows = (
    await db
      .prepare("SELECT c.at, c.by, u.name AS by_name, c.setting, c.from_value, c.to_value FROM sending_limit_changes c LEFT JOIN users u ON u.id = c.by ORDER BY c.at DESC, c.id DESC LIMIT ?")
      .bind(limit)
      .all<{ at: string; by: string; by_name: string | null; setting: SettingName; from_value: number; to_value: number }>()
  ).results;
  return rows.map((r) => ({ at: r.at, by: r.by, byName: r.by_name, setting: r.setting, from: r.from_value, to: r.to_value, raised: r.to_value > r.from_value }));
}

const whole = (v: unknown, name: SettingName): number =>
  Number.isInteger(v) && (v as number) >= 1 && (v as number) <= SETTING_MAX[name] ? (v as number) : bad(`${name} must be a whole number from 1 to ${SETTING_MAX[name].toLocaleString("en-US")}`);

// Owner only (api.ts). Every field is optional; a field left out keeps its
// value. Every changed value is recorded with who changed it, from and to, in
// the same batch as the change, so raising a limit is always logged. A
// raised daily limit applies at once, to the day already counted.
export async function setSendingSettings(env: Pick<KernelEnv, "DB">, input: unknown, userId: string): Promise<{ settings: SendingSettings; changes: LimitChange[] }> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) bad("settings must be an object");
  const i = input as Record<string, unknown>;
  for (const k of Object.keys(i)) if (!(SETTING_NAMES as readonly string[]).includes(k)) bad(`unknown field ${k}`);
  const before = await sendingSettings(env);
  const next = { ...before };
  for (const n of SETTING_NAMES) if (i[n] !== undefined) next[n] = whole(i[n], n);
  const changed = SETTING_NAMES.filter((n) => next[n] !== before[n]);
  if (changed.length === 0) return { settings: before, changes: [] };
  const db = await database(env);
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        "INSERT INTO sending_settings (id, campaign_recipients, daily_messages, pending_per_plugin, updated_at, updated_by) VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET campaign_recipients = excluded.campaign_recipients, daily_messages = excluded.daily_messages, pending_per_plugin = excluded.pending_per_plugin, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
      )
      .bind(next.campaignRecipients, next.dailyMessages, next.pendingPerPlugin, now, userId),
    ...changed.map((n) => db.prepare("INSERT INTO sending_limit_changes (id, at, by, setting, from_value, to_value) VALUES (?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), now, userId, n, before[n], next[n])),
  ]);
  for (const n of changed) if (next[n] > before[n]) console.log(`sending limit ${n} raised from ${before[n]} to ${next[n]} by ${userId}`);
  return {
    settings: { ...next, updatedAt: now, updatedBy: userId },
    changes: changed.map((n) => ({ at: now, by: userId, byName: null, setting: n, from: before[n], to: next[n], raised: next[n] > before[n] })),
  };
}

// ---------------------------------------------------------------------------
// Campaign recipients (for issue #160)
// ---------------------------------------------------------------------------

// Campaigns (issue #160, contract 0.4) call this when one is made and refuse
// it, with this text, when it is not null; the card and the performer ask
// again.
export function campaignRefusal(settings: Pick<SendingSettings, "campaignRecipients">, recipients: number): string | null {
  if (!Number.isInteger(recipients) || recipients < 0) return "The number of recipients must be a whole number.";
  if (recipients <= settings.campaignRecipients) return null;
  return `This campaign has ${recipients.toLocaleString("en-US")} recipients, more than the ${settings.campaignRecipients.toLocaleString("en-US")} an Owner allows in one campaign. Nothing was created. Split it, or ask an Owner to raise the limit in Settings.`;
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
