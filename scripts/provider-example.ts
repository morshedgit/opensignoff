// Issue #155: the example provider description of docs/contract.md section 3
// (a fictional SMS service at api.example.com), read from the doc so the doc
// and the tests cannot drift. Used by scripts/providers.unit.test.ts and
// scripts/providers.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Bundle, ProviderDecl } from "../contract/v0/validate.ts";
import { bundle } from "./kit.ts";

// The JSON block under "### `provider` (contract 0.4)".
export function docExample(): { http: unknown; provider: ProviderDecl } {
  const doc = readFileSync(new URL("../docs/contract.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const at = doc.indexOf("### `provider` (contract 0.4)");
  assert.ok(at >= 0, "the provider section is in docs/contract.md");
  const m = /```json\n([\s\S]*?)\n```/.exec(doc.slice(at));
  assert.ok(m, "the provider section has a JSON example");
  return JSON.parse(m[1]);
}

// A 0.4 bundle with the example's http and provider, no scopes and no actions.
export function providerBundle(o: { name?: string; contractVersion?: "0.3" | "0.4"; provider?: unknown; http?: unknown; version?: string } = {}): Bundle {
  const ex = docExample();
  const b = bundle({ name: o.name ?? "example-sms", contractVersion: o.contractVersion ?? "0.4", version: o.version, http: o.http ?? ex.http, scopes: [], actions: [], worker: "export default { actions: {} };\n" });
  const m = JSON.parse(b["manifest.json"]);
  m.provider = o.provider ?? ex.provider;
  b["manifest.json"] = JSON.stringify(m);
  return b;
}
