// The account check of `add` (docs/embed.md section 4.6, issue #147): before
// anything is written, read-only lookups with the person's Wrangler login
// say whether the database or Workflow names derived from the admin host
// already exist on the Cloudflare account. The same lookups as
// scripts/predeploy-check.ts readAccountResources (issue #124), through
// `io.run` so tests use a stand-in.

// The JSON a `wrangler ... --json` command printed, or null. Wrangler may
// print a line before it, so the output is read from the first [ on. The
// same as scripts/predeploy-check.ts parseWranglerList.
export function parseWranglerList(stdout) {
  const start = String(stdout ?? "").indexOf("[");
  if (start < 0) return null;
  try {
    const parsed = JSON.parse(stdout.slice(start));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// { databases: [{ name }], workflows: [{ name, script_name }] }, or
// { problem } when a lookup fails (not logged in, no network). stdin gets an
// empty input, so Wrangler never starts a login in the middle of add.
export function readAccount(io) {
  const list = (...args) => {
    const r = io.run("npx", ["wrangler", ...args], { capture: true, input: "" });
    return r.status === 0 ? parseWranglerList(r.stdout) : null;
  };
  const databases = list("d1", "list", "--json");
  if (!databases) return { problem: "could not list the D1 databases" };
  const workflows = [];
  // Every page until an empty one: the API may cap the page size below what
  // is asked for, so a short page is not taken as the last.
  for (let page = 1; ; page++) {
    if (page > 200) return { problem: "could not list every page of the Workflows" };
    const rows = list("workflows", "list", "--json", "--per-page", "100", "--page", String(page));
    if (!rows) return { problem: "could not list the Workflows" };
    if (!rows.length) break;
    workflows.push(...rows);
  }
  return { databases, workflows };
}

// What of `names` (accountNames in merge.js) the account already has.
// `worker` is the site's Worker name: a Workflow that belongs to it is an
// earlier install of this site; one that belongs to another Worker is not.
export function existingNames(account, names, worker) {
  const database = account.databases.some((d) => d?.name === names.database) ? names.database : null;
  const workflows = account.workflows.filter((w) => names.workflows.includes(w?.name)).map((w) => ({ name: w.name, worker: w.script_name ?? null }));
  return { database, ours: workflows.filter((w) => w.worker === worker), others: workflows.filter((w) => w.worker !== worker), any: Boolean(database || workflows.length) };
}

// The commands that remove what was found. Deleting the database deletes
// its data.
export function deleteCommands(found) {
  return [...(found.database ? [`npx wrangler d1 delete ${found.database}`] : []), ...[...found.ours, ...found.others].map((w) => `npx wrangler workflows delete ${w.name}`)];
}
