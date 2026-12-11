#!/usr/bin/env node
// The opensignoff command (docs/embed.md sections 3, 4, 8 and 9), run as
//   npx github:morshedgit/opensignoff#<tag> <command>
// Plain JavaScript with no dependencies: npx runs it from the release tag's
// tree with nothing to install or build (design fact 8). The commands are in
// lib/cli.js; this file connects them to the terminal, git and Wrangler.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { main } from "../lib/cli.js";

const io = {
  cwd: process.cwd(),
  env: process.env,
  isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  out: (text) => process.stdout.write(text),
  async ask(question) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(question);
    } finally {
      rl.close();
    }
  },
  run(cmd, args, o = {}) {
    // Wrangler's own output goes to the terminal; git's is read (o.capture).
    const out = o.capture ? "pipe" : "inherit";
    // On Windows npx runs through the shell, as one command line; the
    // arguments are this CLI's own names, never user text with spaces.
    const shell = process.platform === "win32" && cmd !== "git";
    const opts = { cwd: process.cwd(), input: o.input, encoding: "utf8", shell, stdio: [o.input === undefined ? "inherit" : "pipe", out, out] };
    const r = shell ? spawnSync([cmd, ...args].join(" "), opts) : spawnSync(cmd, args, opts);
    return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? String(r.error ?? "") };
  },
  random: (n) => randomBytes(n),
  // Read-only Cloudflare API lookups of add (lib/account.js).
  fetch: (url, init) => fetch(url, init),
};

process.exitCode = await main(process.argv.slice(2), io);
