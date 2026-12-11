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

// Issue #151: the custom domains the site's Worker has now, set in the
// dashboard or by an earlier deploy. Wrangler has no read-only command that
// lists them, so this takes the person's own login (`wrangler auth token
// --json`, never printed) and asks the Cloudflare API, read-only, the way
// `wrangler deploy` does before it syncs custom domains. The account is the
// config's account_id, CLOUDFLARE_ACCOUNT_ID, or the login's only account.
// Returns { hosts: [hostname] } or { problem } (no login, several accounts,
// no network, an answer it cannot read): the caller then keeps the domains
// it knows and says so.
export const CF_API = "https://api.cloudflare.com/client/v4";
export async function readWorkerDomains(io, worker, accountId) {
  if (typeof worker !== "string" || !worker) return { problem: "the config has no Worker name" };
  if (typeof io.fetch !== "function") return { problem: "no network access here" };
  const json = (...args) => {
    const r = io.run("npx", ["wrangler", ...args], { capture: true, input: "" });
    if (r.status !== 0) return null;
    const s = String(r.stdout ?? "");
    try {
      return JSON.parse(s.slice(s.indexOf("{")));
    } catch {
      return null;
    }
  };
  const auth = json("auth", "token", "--json");
  let headers;
  if (auth?.type === "api_key" && auth.key && auth.email) headers = { "X-Auth-Key": auth.key, "X-Auth-Email": auth.email };
  else if (typeof auth?.token === "string" && auth.token) headers = { Authorization: `Bearer ${auth.token}` };
  else return { problem: "could not read the Wrangler login" };
  let account = typeof accountId === "string" && accountId ? accountId : io.env.CLOUDFLARE_ACCOUNT_ID || null;
  if (!account) {
    const accounts = json("whoami", "--json")?.accounts;
    if (!Array.isArray(accounts) || !accounts.length) return { problem: "could not list the login's accounts" };
    if (accounts.length > 1) return { problem: `the login has ${accounts.length} accounts and the config names none (account_id)` };
    account = accounts[0]?.id;
  }
  if (typeof account !== "string" || !/^[0-9a-f]{32}$/i.test(account)) return { problem: "could not tell the account id" };
  const hosts = [];
  try {
    for (let page = 1; page <= 50; page++) {
      const q = new URLSearchParams({ service: worker, page: String(page), per_page: "100" });
      const res = await io.fetch(`${CF_API}/accounts/${account}/workers/domains?${q}`, { headers });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.success || !Array.isArray(body.result)) return { problem: `could not list the Worker's custom domains (HTTP ${res.status})` };
      for (const d of body.result) {
        if (d?.service !== worker || (d.environment && d.environment !== "production") || typeof d.hostname !== "string") continue;
        hosts.push(d.hostname.toLowerCase());
      }
      const pages = body.result_info?.total_pages;
      if (!body.result.length || typeof pages !== "number" || page >= pages) break;
    }
  } catch (err) {
    return { problem: `could not reach the Cloudflare API (${err && err.message ? err.message : String(err)})` };
  }
  return { hosts: [...new Set(hosts)] };
}

// The commands that remove what was found. Deleting the database deletes
// its data.
export function deleteCommands(found) {
  return [...(found.database ? [`npx wrangler d1 delete ${found.database}`] : []), ...[...found.ours, ...found.others].map((w) => `npx wrangler workflows delete ${w.name}`)];
}
