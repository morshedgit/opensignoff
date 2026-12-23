// Issue #351: the backup format in plain Node (worker/kernel/backup-format.ts):
// the key, wrapping, sealed parts, framing, checksums, the schedule and the
// retention rule. The runs themselves are in scripts/backups.test.ts.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  addTally,
  BackupKeyError,
  cellOf,
  gunzip,
  gzip,
  headerSignature,
  lastDue,
  newBackupId,
  newBackupKey,
  newDataKey,
  open,
  openManifest,
  PartWriter,
  readBackupKey,
  readHeader,
  readRecords,
  retentionProblem,
  rowHash,
  scheduleProblem,
  seal,
  sealManifest,
  newestFirst,
  toDelete,
  unwrapKey,
  valueOf,
  BACKUP_ID,
  type BackupManifest,
} from "../worker/kernel/backup-format.ts";

describe("the backup key", () => {
  test("the key text gives back the public key the kernel keeps; another key does not", async () => {
    const { key, publicKey } = await newBackupKey();
    assert.match(key, /^osbk1_[A-Za-z0-9_-]{43}$/);
    assert.equal((await readBackupKey(key)).publicKey, publicKey);
    const other = await newBackupKey();
    assert.notEqual((await readBackupKey(other.key)).publicKey, publicKey);
  });

  test("text that is not a key is refused with a plain reason", async () => {
    for (const bad of ["", "abc", "osbk1_", "osbk1_!!!!", "osbk1_AAAA"]) await assert.rejects(readBackupKey(bad), BackupKeyError, bad);
  });

  test("a data key wrapped for the public key opens only with its private key and its backup id", async () => {
    const owner = await newBackupKey();
    const id = newBackupId();
    assert.match(id, BACKUP_ID);
    const { raw, wrapped } = await newDataKey(owner.publicKey, id);
    const priv = (await readBackupKey(owner.key)).privateKey;
    assert.deepEqual(await unwrapKey(wrapped, priv, owner.publicKey, id), raw);
    await assert.rejects(unwrapKey(wrapped, priv, owner.publicKey, newBackupId()), BackupKeyError);
    const wrong = await newBackupKey();
    await assert.rejects(unwrapKey(wrapped, (await readBackupKey(wrong.key)).privateKey, owner.publicKey, id), BackupKeyError);
  });
});

describe("sealed parts and the manifest", () => {
  test("a part opens only as itself: another index or backup, or a changed byte, fails", async () => {
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const plain = new TextEncoder().encode("hello");
    const sealed = await seal(raw, "bk-a", 1, plain);
    assert.deepEqual(await open(raw, "bk-a", 1, sealed), plain);
    await assert.rejects(open(raw, "bk-a", 2, sealed), /part 2 does not decrypt/);
    await assert.rejects(open(raw, "bk-b", 1, sealed), /does not decrypt/);
    const changed = sealed.slice();
    changed[20] ^= 1;
    await assert.rejects(open(raw, "bk-a", 1, changed), /does not decrypt/);
  });

  test("the manifest header is plain, its counts are not", async () => {
    const owner = await newBackupKey();
    const id = newBackupId();
    const { raw, wrapped } = await newDataKey(owner.publicKey, id);
    const m = { format: 1, backupId: id, sections: { "d1:contacts": { rows: 7, sum: "1" } } } as unknown as BackupManifest;
    const bytes = await sealManifest(raw, { backupId: id, createdAt: "2026-12-17T00:00:00.000Z", publicKey: owner.publicKey, key: wrapped }, m, owner.signKey);
    const text = new TextDecoder().decode(bytes);
    assert.ok(!text.includes("contacts"), "the section names are encrypted");
    const h = readHeader(bytes);
    const opened = await unwrapKey(h.key, (await readBackupKey(owner.key)).privateKey, h.publicKey, h.backupId);
    assert.deepEqual(await openManifest(opened, h), m);
  });

  test("issue #425: the header is signed with a key from the Owner's private key; unsigned, another key's or a changed header fails", async () => {
    const owner = await newBackupKey();
    const typed = await readBackupKey(owner.key);
    assert.deepEqual(typed.signKey, owner.signKey, "the key typed gives the same signing key");
    assert.notDeepEqual((await readBackupKey((await newBackupKey()).key)).signKey, owner.signKey);
    const id = newBackupId();
    const { raw, wrapped } = await newDataKey(owner.publicKey, id);
    const m = { format: 1, backupId: id, sections: {} } as unknown as BackupManifest;
    const h = readHeader(await sealManifest(raw, { backupId: id, createdAt: "2026-12-17T00:00:00.000Z", publicKey: owner.publicKey, key: wrapped }, m, owner.signKey));
    assert.equal(await headerSignature(typed.signKey, h), "ok");
    assert.equal(await headerSignature(typed.signKey, { ...h, sig: undefined }), "unsigned");
    assert.equal(await headerSignature(typed.signKey, { ...h, sig: "not base64url!" }), "wrong");
    assert.equal(await headerSignature(crypto.getRandomValues(new Uint8Array(32)), h), "wrong");
    for (const changed of [{ ...h, createdAt: "2020-01-01T00:00:00.000Z" }, { ...h, backupId: newBackupId() }, { ...h, key: { ...h.key, data: h.key.data.slice(1) } }, { ...h, manifest: h.manifest.slice(0, -2) }]) assert.equal(await headerSignature(typed.signKey, changed), "wrong");
  });

  test("gzip round-trips", async () => {
    const b = new TextEncoder().encode("x".repeat(10000));
    const z = await gzip(b);
    assert.ok(z.length < 200);
    assert.deepEqual(await gunzip(z), b);
  });
});

describe("records, values and checksums", () => {
  test("records round-trip, with blobs, reals and nulls kept apart", () => {
    const w = new PartWriter();
    const blob = new Uint8Array([0, 1, 2, 255]).buffer;
    const rows = [[1, 1.5, "a", null, cellOf(blob)]];
    w.addJson({ t: "rows", s: "d1:x", cols: ["a", "b", "c", "d", "e"] }, rows);
    w.add({ t: "file", s: "file:f:1", fileId: "f", version: 1, key: "files/f", offset: 0, total: 3 }, new Uint8Array([9, 8, 7]));
    const out = [...readRecords(w.bytes())];
    assert.equal(out.length, 2);
    const back = JSON.parse(new TextDecoder().decode(out[0].body));
    assert.deepEqual(back, rows);
    assert.deepEqual(new Uint8Array(valueOf(back[0][4]) as ArrayBuffer), new Uint8Array(blob));
    assert.deepEqual([...out[1].body], [9, 8, 7]);
  });

  test("a section's tally does not depend on the order or the pages it was read in", () => {
    const rows = [[1, "a"], [2, "b"], [3, "c"]].map((r) => rowHash(r));
    const one = addTally(undefined, rows);
    const two = addTally(addTally(undefined, [rows[2]]), [rows[1], rows[0]]);
    assert.deepEqual(one, two);
    assert.notDeepEqual(addTally(undefined, [rowHash([1, "a"])]), addTally(undefined, [rowHash([1, "A"])]));
    assert.notDeepEqual(rowHash([1]), rowHash([1.5]));
    assert.notDeepEqual(rowHash(["1"]), rowHash([1]));
  });
});

describe("the schedule", () => {
  const NOW = Date.UTC(2026, 11, 17, 12, 0); // a Thursday, 12:00 UTC
  test("daily, weekly and monthly, in the workspace's time zone", () => {
    assert.equal(lastDue({ frequency: "daily", day: 0, time: "03:00", timeZone: "UTC" }, NOW), Date.UTC(2026, 11, 17, 3, 0));
    assert.equal(lastDue({ frequency: "daily", day: 0, time: "13:00", timeZone: "UTC" }, NOW), Date.UTC(2026, 11, 16, 13, 0));
    // 03:00 in Toronto is 08:00 UTC in December.
    assert.equal(lastDue({ frequency: "daily", day: 0, time: "03:00", timeZone: "America/Toronto" }, NOW), Date.UTC(2026, 11, 17, 8, 0));
    // Weekly on Monday (1).
    assert.equal(lastDue({ frequency: "weekly", day: 1, time: "02:30", timeZone: "UTC" }, NOW), Date.UTC(2026, 11, 14, 2, 30));
    assert.equal(lastDue({ frequency: "monthly", day: 20, time: "01:00", timeZone: "UTC" }, NOW), Date.UTC(2026, 10, 20, 1, 0));
  });

  test("a bad schedule or retention says what is wrong", () => {
    assert.match(scheduleProblem({ frequency: "weekly", day: 9, time: "03:00", timeZone: "UTC" })!, /day of the week/);
    assert.match(scheduleProblem({ frequency: "daily", day: 0, time: "3am", timeZone: "UTC" })!, /HH:MM/);
    assert.match(scheduleProblem({ frequency: "daily", day: 0, time: "03:00", timeZone: "Mars/Base" })!, /time zone/);
    assert.equal(scheduleProblem({ frequency: "monthly", day: 28, time: "23:59", timeZone: "Europe/Paris" }), null);
    assert.match(retentionProblem({ daily: 0, weekly: 0, monthly: 0, yearly: 0 })!, /at least one/);
    assert.equal(retentionProblem({ daily: 7, weekly: 4, monthly: 12, yearly: 2 }), null);
  });
});

describe("retention", () => {
  test("keeps the newest of each of the newest N days, weeks, months and years", () => {
    const backups = Array.from({ length: 60 }, (_, i) => ({ id: `b${i}`, createdAt: new Date(Date.UTC(2026, 11, 17, 3) - i * 86_400_000).toISOString() }));
    // Two on the newest day: the older one goes.
    backups.push({ id: "same-day", createdAt: new Date(Date.UTC(2026, 11, 17, 1)).toISOString() });
    const gone = new Set(toDelete(backups, { daily: 3, weekly: 0, monthly: 2, yearly: 0 }, "UTC"));
    const kept = backups.filter((b) => !gone.has(b.id)).map((b) => b.id);
    // b0, b1, b2 (3 days); the newest of December (b0) and of November (b17: Nov 30).
    assert.deepEqual(kept.sort(), ["b0", "b1", "b17", "b2"].sort());
    assert.ok(gone.has("same-day"));
    assert.deepEqual(toDelete([{ id: "only", createdAt: "2020-01-01T00:00:00Z" }], { daily: 0, weekly: 0, monthly: 0, yearly: 1 }, "UTC"), []);
  });

  test("two backups made in the same second: the one with the later id is the newest, whatever the input order", () => {
    const at = "2026-12-18T23:56:29.000Z";
    const a = { id: "bk-20261218T235629Z-aaaaaa", createdAt: at };
    const b = { id: "bk-20261218T235629Z-bbbbbb", createdAt: at };
    const r = { daily: 1, weekly: 0, monthly: 0, yearly: 0 };
    assert.deepEqual(toDelete([a, b], r, "UTC"), [a.id]);
    assert.deepEqual(toDelete([b, a], r, "UTC"), [a.id]);
    assert.deepEqual([a, b].sort(newestFirst).map((x) => x.id), [b.id, a.id]);
    assert.deepEqual([b, a].sort(newestFirst).map((x) => x.id), [b.id, a.id]);
  });
});
