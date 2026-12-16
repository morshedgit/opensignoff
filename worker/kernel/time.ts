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

// How long a plugin workflow `sleep` of `ms` really sleeps. In production it
// is `ms`. Only when the test routes are on (SPIKE_ROUTES "1") does
// TEST_TIME_SCALE divide it, so a test can run "24 hours" and "17 days" in
// seconds with their proportions kept. A value that is not a number above 1
// is ignored. Never below one second, the shortest wait the kernel uses.
export function testSleepMs(ms: number, env: { SPIKE_ROUTES?: string; TEST_TIME_SCALE?: string }): number {
  if (env.SPIKE_ROUTES !== "1" || env.TEST_TIME_SCALE === undefined) return ms;
  const scale = Number(env.TEST_TIME_SCALE);
  if (!Number.isFinite(scale) || scale <= 1) return ms;
  return Math.max(1000, Math.round(ms / scale));
}

// Workflows accept a timeout between 1 second and 365 days.
export const MAX_WAIT_MS = 365 * DAY_MS;

// How long a workflow's `sleepFrom` step waits for the value it names in the
// run's input: a duration ("2 hours") or an ISO-8601 time to wait until.
// Between 1 second and MAX_WAIT_MS (a time already past waits 1 second).
// Null when the value is neither; WORKFLOWS.start refuses that input
// (sleepFromProblem), so a run never meets one.
export function sleepFromMs(raw: unknown, now = Date.now()): number | null {
  if (typeof raw !== "string") return null;
  const d = parseDuration(raw);
  if (d !== null) return Math.min(MAX_WAIT_MS, d);
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2}(\.\d{1,3})?)?(Z|([+-])(\d{2}):(\d{2}))$/.exec(raw);
  if (!m) return null;
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return null;
  // An impossible date or time ("2026-02-30") parses by rolling over; read
  // the wall-clock time back in the given offset and refuse it unless it is
  // the one written.
  const offsetMs = m[4] === "Z" ? 0 : (m[5] === "-" ? -1 : 1) * (Number(m[6]) * 60 + Number(m[7])) * 60_000;
  if (new Date(at + offsetMs).toISOString().slice(0, 16) !== m[1]) return null;
  return Math.max(1000, Math.min(MAX_WAIT_MS, at - now));
}

// Why a run's input cannot start a workflow with these steps, or null: each
// `sleepFrom` must name an input property holding a duration or a time.
export function sleepFromProblem(steps: readonly ({ sleep: string } | { sleepFrom: string } | { call: string })[], input: Record<string, unknown>): string | null {
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (!("sleepFrom" in s)) continue;
    if (sleepFromMs(input[s.sleepFrom]) === null) return `step ${i + 1} waits for input.${s.sleepFrom}, which must be a duration such as "2 hours" or an ISO-8601 time such as "2026-12-24T09:00:00Z"`;
  }
  return null;
}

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
