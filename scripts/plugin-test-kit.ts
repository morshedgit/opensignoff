// The kit a plugin's own tests use (scripts/fixtures/<name>/tests/*.test.ts, run by
// `npm test`; docs/contract.md section 13). A hand-written plugin and a
// plugin the builder generates use the same few calls, so the builder has a
// fixed target to write tests against.
//
// It starts the real kernel in Wrangler's local runtime (scripts/harness.ts),
// signs in an Owner and a Staff user, and installs the plugin the way a
// person would: the bundle is read from scripts/fixtures/<name>/ (tests/ left out),
// the kernel makes an install ticket, and the Owner approves it through
// POST /api/approvals/:id/decision with the digest of the payload the Owner
// was shown. Everything after that goes through the kernel API (/api) as a
// signed-in user. The few /test routes it uses (to create the install
// ticket, read a workflow run's outcome and the test outbound channel) exist
// only while SPIKE_ROUTES is on.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Bundle } from "../contract/v0/validate.ts";
import { httpClient, type KernelClient } from "../src/shell/client.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, setBusiness, type Session } from "./kit.ts";
import { readPluginBundle } from "./plugin-bundle.ts";

export type PluginTestKernel = Awaited<ReturnType<typeof pluginTestKernel>>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// `timeScale` divides every workflow sleep (test-only TEST_TIME_SCALE,
// docs/kernel.md section 10): 86400 makes "24 hours" one second. The
// manifest keeps its real durations. `vars`, `workerName` and `registry` go
// to startKernel: for example PUBLIC_ORIGIN for a plugin that publishes
// pages, and a Worker name and private dev registry so a stand-in business
// site can bind to the kernel's PublicSite entrypoint (issue #80).
// `bundle` (issue #343): a bundle read elsewhere, such as a catalog plugin's
// (scripts/catalog-kit.ts); `name` is then its manifest name.
export async function pluginTestKernel(name: string, opts: { timeScale?: number; vars?: Record<string, string>; workerName?: string; registry?: string; bundle?: Bundle } = {}) {
  const vars: Record<string, string> = { ...opts.vars };
  if (opts.timeScale !== undefined) vars.TEST_TIME_SCALE = String(opts.timeScale);
  const k: Started = await startKernel({ vars, name: opts.workerName, registry: opts.registry });
  const A = api(k);
  const owner = await A.setup("owner@example.test");
  const staff = await A.addUser(owner, "staff", "front-desk@example.test");
  // A marketing email needs the business name and address.
  await setBusiness(A, owner);
  const bundle: Bundle = opts.bundle ?? readPluginBundle(name);

  // Polls until `fn` returns something truthy.
  async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 15_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await sleep(200);
    }
  }

  // Every approval the session may see, each as its card opened in the
  // shell shows it (the list is summaries, issue #331: each ticket is read
  // in full, side by side).
  async function approvals(as: Session = owner): Promise<any[]> {
    const r = await A.get("/approvals?state=all&limit=200", as);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return Promise.all(
      (r.body.approvals as { approvalId: string }[]).map(async (a) => {
        const one = await A.get(`/approvals/${encodeURIComponent(a.approvalId)}`, as);
        assert.equal(one.status, 200, JSON.stringify(one.body));
        return one.body.approval;
      }),
    );
  }

  // A decision as the shell sends it: with the digest of the payload shown.
  async function decide(approvalId: string, decision: "approve" | "reject" | "request_changes", o: { as?: Session; comment?: string } = {}) {
    const as = o.as ?? owner;
    assert.ok((await approvals(as)).some((a) => a.approvalId === approvalId), `approval ${approvalId} is not visible`);
    // The card as opened (GET /api/approvals/:id): a page sign-off is a summary in the list (issue #93).
    const one = await A.get(`/approvals/${encodeURIComponent(approvalId)}`, as);
    assert.equal(one.status, 200, JSON.stringify(one.body));
    const shown = one.body.approval;
    const body: Record<string, unknown> = { decision, shownDigest: await payloadDigest(shown.payload) };
    if (o.comment !== undefined) body.comment = o.comment;
    return A.post(`/approvals/${approvalId}/decision`, body, as);
  }

  // Install through the approval queue. Returns the approved install ticket.
  async function install(b: Bundle = bundle) {
    const res = await k.post("/test/plugins/install", { bundle: b });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const id = res.body.ticket.approvalId as string;
    const r = await decide(id, "approve");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.approval.state, "approved");
    return r.body.approval;
  }

  // Runs one of the plugin's actions as a signed-in user (Staff by default),
  // through the same route the shell uses.
  async function act<T = any>(action: string, input: Record<string, unknown> = {}, as: Session = staff): Promise<T> {
    const r = await A.post(`/plugins/${name}/actions/${action}`, { input }, as);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.result as T;
  }

  // The raw answer, for tests that expect a refusal.
  const tryAct = (action: string, input: unknown, as: Session = staff) => A.post(`/plugins/${name}/actions/${action}`, { input }, as);

  // A contact with its timeline, as the Owner sees it.
  async function contact(contactId: string) {
    const r = await A.get(`/contacts/${contactId}`, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body as { contact: any; history: any[] };
  }

  // The plugin's run log (GET /api/plugins/:name/log, Owner only), newest
  // first, following `next` so every page is read.
  async function log(): Promise<{ at: string; kind: string; message: string; data: any }[]> {
    const out: { at: string; kind: string; message: string; data: any }[] = [];
    let before: string | null = null;
    do {
      const r: { status: number; body: any } = await A.get(`/plugins/${name}/log${before ? `?before=${encodeURIComponent(before)}` : ""}`, owner);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      out.push(...r.body.log);
      before = r.body.next;
    } while (before);
    return out;
  }

  // Messages the test outbound channel was given (nothing real is sent).
  async function sent(): Promise<{ to: string; channel: string; approvalId: string; message: any }[]> {
    const entries = (await k.get(`/test/fake-core/log?plugin=${name}`)).body.entries as { binding: string; args: any[] }[];
    return entries.filter((e) => e.binding === "OUTBOUND").map((e) => e.args[0]);
  }

  // The kernel's record of a workflow run, with its outcome once it ended.
  const run = async (instanceId: string) => (await k.get(`/test/workflow-runs/${name}/${instanceId}`)).body;

  // The instance id WORKFLOWS.start gives a run started with `key`.
  const runId = (workflow: string, key: string) => `w-${createHash("sha256").update(`${name}\n${workflow}\n${key}`).digest("hex")}`;

  // The shell's own client against this kernel, signed in as `as`: the
  // renderer in src/shell can then be driven against the real API.
  function shellClient(as: Session): KernelClient {
    return httpClient(new URL("/api", k.url).href, (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("cookie", as.cookie);
      if ((init?.method ?? "GET") !== "GET") headers.set("origin", k.url.origin);
      return fetch(input, { ...init, headers });
    });
  }

  return { k, A, owner, staff, bundle, until, approvals, decide, install, act, tryAct, contact, log, sent, run, runId, shellClient, stop: () => k.stop() };
}
