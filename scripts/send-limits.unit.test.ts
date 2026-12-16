// Pure Node unit test of the sending limits (worker/kernel/send-limits.ts,
// issue #164) on the node:sqlite stand-in for D1: the defaults, the Owner's
// changes and their record, and the daily counter by UTC day, all or nothing
// over a channel's own limit.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_SENDING_SETTINGS,
  limitChanges,
  nextUtcDay,
  purgeSendCounters,
  SendDeferred,
  sendingSettings,
  SendingInputError,
  sentToday,
  setSendingSettings,
  takeSendSlot,
  utcDay,
} from "../worker/kernel/send-limits.ts";
import { fakeD1 } from "./fake-d1.ts";

const env = () => ({ DB: fakeD1() }) as any;
const NOON = Date.parse("2026-12-11T12:00:00Z");

test("defaults: 2,000 recipients per send, 1,000 messages a day, 50 waiting send requests per plugin, 20 emails to one person a day, link tracking on", async () => {
  const e = env();
  assert.deepEqual(DEFAULT_SENDING_SETTINGS, { sendRecipients: 2000, dailyMessages: 1000, pendingPerPlugin: 50, perPersonDaily: 20 });
  assert.deepEqual(await sendingSettings(e), { ...DEFAULT_SENDING_SETTINGS, trackClicks: true, trackOpens: true, trackTransactional: false, updatedAt: null, updatedBy: null });
  assert.deepEqual(await limitChanges(e), []);
});

test("an Owner's change keeps unnamed fields and records every changed value, raised or lowered", async () => {
  const e = env();
  const r = await setSendingSettings(e, { dailyMessages: 1500, pendingPerPlugin: 20 }, "owner-1");
  assert.equal(r.settings.dailyMessages, 1500);
  assert.equal(r.settings.pendingPerPlugin, 20);
  assert.equal(r.settings.sendRecipients, 2000, "left out: unchanged");
  assert.equal((await sendingSettings(e)).dailyMessages, 1500);
  const changes = await limitChanges(e);
  assert.deepEqual(
    changes.map((c) => [c.setting, c.from, c.to, c.raised, c.by]).sort(),
    [
      ["dailyMessages", 1000, 1500, true, "owner-1"],
      ["pendingPerPlugin", 50, 20, false, "owner-1"],
    ],
  );
  const same = await setSendingSettings(e, { dailyMessages: 1500 }, "owner-2");
  assert.deepEqual(same.changes, [], "no change, nothing recorded");
  assert.equal((await limitChanges(e)).length, 2);
});

test("negative: unknown fields, zero, negatives, fractions, text and huge values are refused", async () => {
  const e = env();
  for (const bad of [null, [], "x", { dailyLimit: 5 }, { dailyMessages: 0 }, { dailyMessages: -1 }, { dailyMessages: 1.5 }, { dailyMessages: "10" }, { pendingPerPlugin: 10_001 }, { sendRecipients: 1_000_001 }, { perPersonDaily: -1 }, { perPersonDaily: 1.5 }, { perPersonDaily: 1001 }]) {
    await assert.rejects(setSendingSettings(e, bad, "owner-1"), SendingInputError, JSON.stringify(bad));
  }
  assert.deepEqual(await limitChanges(e), []);
});

// Issue #322: the per-person ceiling may be 0 (off), and its changes are
// recorded like any other.
// Turning it off (0, no ceiling) is a raise; turning it on from 0 lowers it.
test("the per-person ceiling: set, recorded, turned off with 0 (a raise) and on again (a lowering)", async () => {
  const e = env();
  assert.equal((await setSendingSettings(e, { perPersonDaily: 3 }, "owner-1")).changes[0].raised, false);
  const off = await setSendingSettings(e, { perPersonDaily: 0 }, "owner-1");
  assert.equal(off.settings.perPersonDaily, 0);
  assert.equal(off.changes[0].raised, true);
  assert.equal((await setSendingSettings(e, { perPersonDaily: 50 }, "owner-1")).changes[0].raised, false);
  assert.deepEqual(
    (await limitChanges(e)).map((c) => [c.setting, c.from, c.to, c.raised]).sort(),
    [
      ["perPersonDaily", 0, 50, false],
      ["perPersonDaily", 20, 3, false],
      ["perPersonDaily", 3, 0, true],
    ],
  );
});

test("the daily counter: places up to the limit, then SendDeferred until the next UTC midnight; a released place is reused", async () => {
  const e = env();
  await setSendingSettings(e, { dailyMessages: 2 }, "owner-1");
  const ch = { name: "test-mail" };
  const a = await takeSendSlot(e, ch, NOON);
  await takeSendSlot(e, ch, NOON);
  assert.equal(await sentToday(e, NOON), 2);
  const err = await takeSendSlot(e, ch, NOON).then(() => null, (x) => x);
  assert.ok(err instanceof SendDeferred);
  assert.equal(err.until, "2026-12-12T00:00:00.000Z");
  assert.equal(err.limit, 2);
  await a.release();
  assert.equal(await sentToday(e, NOON), 1);
  await takeSendSlot(e, ch, NOON);
  // A raised limit applies at once, to the day already counted.
  await setSendingSettings(e, { dailyMessages: 3 }, "owner-1");
  await takeSendSlot(e, ch, NOON);
  assert.equal(await sentToday(e, NOON), 3);
  // The next UTC day starts at zero, and the cron drops ended days.
  const tomorrow = nextUtcDay(NOON) + 60_000;
  assert.equal(await sentToday(e, tomorrow), 0);
  await takeSendSlot(e, ch, tomorrow);
  assert.ok((await purgeSendCounters(e, tomorrow)) >= 1);
  assert.equal(await sentToday(e, NOON), 0, "yesterday's counter is gone");
  assert.equal(await sentToday(e, tomorrow), 1);
});

test("a channel's own lower daily limit holds too, and a refusal takes no place from either counter", async () => {
  const e = env();
  const ch = { name: "test-email", dailyLimit: 1 };
  await takeSendSlot(e, ch, NOON);
  await assert.rejects(takeSendSlot(e, ch, NOON), (x: unknown) => x instanceof SendDeferred && x.limit === 1);
  assert.equal(await sentToday(e, NOON), 1, "the refused send did not count against the overall limit");
  await takeSendSlot(e, { name: "test-mail" }, NOON);
  assert.equal(await sentToday(e, NOON), 2, "another channel still sends");
});

test("UTC day helpers", () => {
  assert.equal(new Date(utcDay(NOON)).toISOString(), "2026-12-11T00:00:00.000Z");
  assert.equal(new Date(nextUtcDay(Date.parse("2026-12-11T23:59:59.999Z"))).toISOString(), "2026-12-12T00:00:00.000Z");
});
