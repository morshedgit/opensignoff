// Pure Node unit test of the sending limits (worker/kernel/send-limits.ts,
// issue #164) on the node:sqlite stand-in for D1: the defaults, the Owner's
// changes and their record, the per-campaign recipient check (for #160), and
// the daily counter by UTC day, all or nothing over a channel's own limit.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  campaignRefusal,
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

test("defaults: 2,000 recipients per campaign, 1,000 messages a day, 50 waiting send requests per plugin", async () => {
  const e = env();
  assert.deepEqual(DEFAULT_SENDING_SETTINGS, { campaignRecipients: 2000, dailyMessages: 1000, pendingPerPlugin: 50 });
  assert.deepEqual(await sendingSettings(e), { ...DEFAULT_SENDING_SETTINGS, updatedAt: null, updatedBy: null });
  assert.deepEqual(await limitChanges(e), []);
});

test("an Owner's change keeps unnamed fields and records every changed value, raised or lowered", async () => {
  const e = env();
  const r = await setSendingSettings(e, { dailyMessages: 1500, pendingPerPlugin: 20 }, "owner-1");
  assert.equal(r.settings.dailyMessages, 1500);
  assert.equal(r.settings.pendingPerPlugin, 20);
  assert.equal(r.settings.campaignRecipients, 2000, "left out: unchanged");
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
  for (const bad of [null, [], "x", { dailyLimit: 5 }, { dailyMessages: 0 }, { dailyMessages: -1 }, { dailyMessages: 1.5 }, { dailyMessages: "10" }, { pendingPerPlugin: 10_001 }, { campaignRecipients: 1_000_001 }]) {
    await assert.rejects(setSendingSettings(e, bad, "owner-1"), SendingInputError, JSON.stringify(bad));
  }
  assert.deepEqual(await limitChanges(e), []);
});

test("campaignRefusal (issue #160 calls it): at the limit is fine, one over is refused with the kernel's reason", () => {
  const s = { campaignRecipients: 2000 };
  assert.equal(campaignRefusal(s, 0), null);
  assert.equal(campaignRefusal(s, 2000), null);
  assert.match(campaignRefusal(s, 2001)!, /2,001 recipients, more than the 2,000 an Owner allows in one campaign\. Nothing was created\./);
  assert.match(campaignRefusal(s, 1.5)!, /whole number/);
  assert.match(campaignRefusal({ campaignRecipients: 10 }, 11)!, /more than the 10/);
});

test("the daily counter: places up to the limit, then SendDeferred until the next UTC midnight; a released place is reused", async () => {
  const e = env();
  await setSendingSettings(e, { dailyMessages: 2 }, "owner-1");
  const ch = { name: "test-sms" };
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
  await takeSendSlot(e, { name: "test-sms" }, NOON);
  assert.equal(await sentToday(e, NOON), 2, "another channel still sends");
});

test("UTC day helpers", () => {
  assert.equal(new Date(utcDay(NOON)).toISOString(), "2026-12-11T00:00:00.000Z");
  assert.equal(new Date(nextUtcDay(Date.parse("2026-12-11T23:59:59.999Z"))).toISOString(), "2026-12-12T00:00:00.000Z");
});
