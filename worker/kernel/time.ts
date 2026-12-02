// Durations ("24 hours", "18 days") and five-field cron schedules, as the
// contract writes them (manifest.schema.json: workflow `sleep`, crons
// `schedule`, ApprovalRequest `expiresIn`).

const UNIT_MS = { second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000 } as const;

// Same pattern as the manifest's workflow `sleep`. Returns null when the text
// does not match.
export function parseDuration(text: unknown): number | null {
  if (typeof text !== "string") return null;
  const m = /^([1-9][0-9]{0,3}) (second|minute|hour|day|week)s?$/.exec(text);
  return m ? Number(m[1]) * UNIT_MS[m[2] as keyof typeof UNIT_MS] : null;
}

export const DAY_MS = UNIT_MS.day;

// Workflows accept a timeout between 1 second and 365 days.
export const MAX_WAIT_MS = 365 * DAY_MS;

type Field = { min: number; max: number };
const FIELDS: Field[] = [
  { min: 0, max: 59 }, // minute
  { min: 0, max: 23 }, // hour
  { min: 1, max: 31 }, // day of month
  { min: 1, max: 12 }, // month
  { min: 0, max: 7 }, // day of week, 0 and 7 are Sunday
];

function parseField(text: string, f: Field): Set<number> | null {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    let lo = f.min;
    let hi = f.max;
    if (m[1] !== "*") {
      lo = Number(m[2]);
      hi = m[3] !== undefined ? Number(m[3]) : m[4] !== undefined ? f.max : lo;
    }
    const step = m[4] !== undefined ? Number(m[4]) : 1;
    if (lo < f.min || hi > f.max || lo > hi || step < 1) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

// True when `schedule` fires in the UTC minute that contains `at`. Day of
// month and day of week follow the usual cron rule: when both are
// restricted, either one matching is enough.
export function cronMatches(schedule: string, at: Date): boolean {
  const parts = schedule.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const sets = parts.map((p, i) => parseField(p, FIELDS[i]));
  if (sets.some((s) => s === null)) return false;
  const [min, hour, dom, mon, dow] = sets as Set<number>[];
  if (dow.has(7)) dow.add(0);
  const domStar = parts[2] === "*";
  const dowStar = parts[4] === "*";
  const dayOk = domStar && dowStar ? true : domStar ? dow.has(at.getUTCDay()) : dowStar ? dom.has(at.getUTCDate()) : dom.has(at.getUTCDate()) || dow.has(at.getUTCDay());
  return min.has(at.getUTCMinutes()) && hour.has(at.getUTCHours()) && mon.has(at.getUTCMonth() + 1) && dayOk;
}

// Local runtime (wrangler 4.170.0) throws an error named "Error" whose message
// is "WorkflowTimeoutError: Execution timed out after <n>ms". Accept that or a
// proper WorkflowTimeoutError name, and nothing else (issue #10 stays open).
// Here, not in workflows.ts, so a plain Node test can import it.
export function isWaitTimeout(err: unknown): boolean {
  const e = err as { name?: unknown; message?: unknown } | null;
  if (typeof e?.message !== "string") return false;
  return e.name === "WorkflowTimeoutError" || /^WorkflowTimeoutError: Execution timed out after \d+ms$/.test(e.message);
}
