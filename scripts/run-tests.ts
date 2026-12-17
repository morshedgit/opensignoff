// Runs the test files with `node --test`, a few files at a time (issue #67).
//
// About 16 test files each start their own Wrangler runtime (scripts/harness.ts:
// a random port, no persisted state), so two files never share a runtime and
// can run side by side. Most of their time is real waits (workflow sleeps,
// call limits, "nothing else arrives" windows), not CPU, which is why running
// them together cuts the test step from about 240 s to about 90 s.
//
// Memory is the limit. Measured on a 16 GB laptop: the drop in available
// memory at the peak of a full run was about 1.0 GB one file at a time, 1.5 GB
// with 2, 2.4 GB with 3 and 3.1 GB with 4. So the default is 3 files at a time,
// fewer when there is not room for about 0.8 GB a file plus 1 GB to spare.
//
// TEST_CONCURRENCY=1 (or any whole number) overrides the choice. Arguments,
// when given, replace the default file globs:
//   node scripts/run-tests.ts scripts/flow.test.ts
import { spawnSync } from "node:child_process";
import { freemem } from "node:os";

const MAX = 3;
const PER_FILE_MB = 800;
const SPARE_MB = 1024;
// Issue #343: a catalog plugin's own tests sit next to its bundle.
const FILES = ["scripts/**/*.test.ts", "catalog/*/tests/*.test.ts"];

// Throws on a bad TEST_CONCURRENCY; the caller prints it and exits 2.
export function concurrency(freeMb: number, set: string | undefined = process.env.TEST_CONCURRENCY): number {
  if (set !== undefined && set !== "") {
    const n = Number(set);
    if (!Number.isInteger(n) || n < 1) {
      throw new Error(`TEST_CONCURRENCY must be a whole number of at least 1, got ${JSON.stringify(set)}`);
    }
    return n;
  }
  return Math.max(1, Math.min(MAX, Math.floor((freeMb - SPARE_MB) / PER_FILE_MB)));
}

if (import.meta.main) {
  const freeMb = Math.round(freemem() / 1048576);
  let n: number;
  try {
    n = concurrency(freeMb);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
  const files = process.argv.length > 2 ? process.argv.slice(2) : FILES;
  console.log(`run-tests: ${n} file(s) at a time (${freeMb} MB free${process.env.TEST_CONCURRENCY ? ", set by TEST_CONCURRENCY" : ""})`);
  const r = spawnSync(process.execPath, ["--test", `--test-concurrency=${n}`, ...files], { stdio: "inherit" });
  if (r.error) throw r.error;
  process.exit(r.status ?? 1);
}
