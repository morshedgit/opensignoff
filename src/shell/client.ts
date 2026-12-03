// The shell's only way to talk to the kernel. docs/shell.md documents these
// routes so the kernel (issues #3 and #4) can implement them. In this PR they
// are served by a test fixture (scripts/fixtures/fake-kernel.ts), not by the
// Worker.
import type { ApprovalItem, ApprovalState, ContactMessage, HttpSendRequest } from "../../contract/v0/types.ts";
import { CONTRACT_DIGEST, CONTRACT_HEADER } from "../../contract/digest.ts";

export type PluginSummary = {
  readonly name: string;
  readonly displayName: string;
  readonly version: string;
};

// GET /api/plugins/:name/ui. `ui` is the plugin's ui.json as stored; the
// shell validates it again before rendering.
export type PluginUi = PluginSummary & { readonly ui: unknown };

// A bundle as validate.ts takes it: relative path to file text.
export type BundleFiles = Record<string, string>;

// An approval asset carries a URL the shell can load, served by the kernel.
export type ShellApprovalItem =
  | Exclude<ApprovalItem, { kind: "asset" }>
  | { readonly kind: "asset"; readonly label: string; readonly assetId: string; readonly url: string; readonly contentType: string };

// What the approver is asked to sign off, as raw material. The shell builds
// every view from this and never shows a summary in its place (risk 3).
export type ApprovalPayload =
  // notify.contact: the exact message the kernel will send.
  | {
      readonly kind: "contact_message";
      readonly message: ContactMessage;
      readonly recipient: { readonly contactId: string; readonly name: string | null; readonly email: string | null; readonly phone: string | null };
    }
  // http.write: the exact request the gateway will send. The secret is never
  // included; `credential` only names it.
  | { readonly kind: "http_send"; readonly request: HttpSendRequest }
  // approvals.request: the plugin's items (text, link, diff, asset).
  | { readonly kind: "request"; readonly title: string; readonly items: readonly ShellApprovalItem[] }
  // Kernel install and upgrade: the full bundles. The shell diffs them and
  // reads consent text from its own copy of contract/v0/scopes.json.
  | { readonly kind: "plugin_install"; readonly next: BundleFiles }
  // `rollback` is set by the kernel when the update restores an earlier
  // version's code (MCP rollback_plugin). `newerMigrations` are the applied
  // migrations the restored code was not written for; they stay applied.
  | { readonly kind: "plugin_upgrade"; readonly installed: BundleFiles; readonly next: BundleFiles; readonly rollback?: RollbackLabel };

export type RollbackLabel = { readonly restoredVersion: string; readonly fromVersion: string; readonly newerMigrations: readonly string[] };

// The workspace user who asked for an ad-hoc sign-off, from the kernel's
// users table. `you` is true when the signed-in user asked for it.
export type Requester = { readonly userId: string; readonly email: string | null; readonly name: string | null; readonly role: string | null; readonly you: boolean };

export type ShellApproval = {
  readonly approvalId: string;
  readonly state: ApprovalState;
  // Scope that created it; null for kernel actions (install, upgrade).
  readonly scope: string | null;
  // Plugin that asked; for install and upgrade, the plugin being installed.
  readonly plugin: PluginSummary;
  readonly createdAt: string;
  readonly decidedAt?: string;
  readonly decidedBy?: { readonly userId: string };
  readonly comment?: string;
  // Set for a sign-off a workspace user asked for (plugin "core").
  readonly requestedBy?: Requester;
  readonly payload: ApprovalPayload;
};

export type Decision = "approve" | "reject" | "request_changes";
export type ApprovalFilter = { readonly state?: ApprovalState | "all"; readonly plugin?: string };

export interface KernelClient {
  listPlugins(): Promise<PluginSummary[]>;
  getPluginUi(plugin: string): Promise<PluginUi>;
  // Query and command actions alike. Resolves with the action's result.
  runAction(plugin: string, action: string, input: Record<string, unknown>): Promise<unknown>;
  listApprovals(filter?: ApprovalFilter): Promise<ShellApproval[]>;
  // `shownDigest` is payloadDigest() of the payload the approver saw
  // (src/shell/digest.ts); the kernel refuses the decision if it differs.
  decide(approvalId: string, decision: Decision, comment?: string, shownDigest?: string): Promise<ShellApproval>;
  // The contract digest the kernel sent with its last answer
  // (x-opensignoff-contract), or null when it sent none. docs/deploy.md
  // section 1.
  kernelContract(): string | null;
}

export type Issue = { readonly path: string; readonly message: string };

export class KernelApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues: readonly Issue[];
  constructor(status: number, code: string, message: string, issues: readonly Issue[] = []) {
    super(message);
    this.name = "KernelApiError";
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

// `base` is the API root, for example "/api" or "http://127.0.0.1:8787/api".
export function httpClient(base: string, fetchImpl: FetchLike = (input, init) => fetch(input, init)): KernelClient {
  const root = base.replace(/\/+$/, "");
  const seg = encodeURIComponent;
  let kernelContract: string | null = null;

  async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(root + path, {
        method,
        // The shell's own contract digest: the kernel refuses a
        // state-changing request built for another contract.
        headers: body === undefined ? { accept: "application/json", [CONTRACT_HEADER]: CONTRACT_DIGEST } : { accept: "application/json", "content-type": "application/json", [CONTRACT_HEADER]: CONTRACT_DIGEST },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "same-origin",
      });
    } catch (err) {
      throw new KernelApiError(0, "network", `Could not reach the kernel API: ${(err as Error).message}`);
    }
    kernelContract = res.headers.get(CONTRACT_HEADER);
    let parsed: unknown = undefined;
    const raw = await res.text();
    try {
      parsed = raw ? JSON.parse(raw) : undefined;
    } catch {
      throw new KernelApiError(res.status, "bad_response", `The kernel API answered ${res.status} with a body that is not JSON.`);
    }
    if (!res.ok) {
      const e = (parsed as { error?: { code?: unknown; message?: unknown; issues?: unknown } } | undefined)?.error;
      const issues = Array.isArray(e?.issues) ? (e!.issues as unknown[]).filter(isIssue) : [];
      throw new KernelApiError(res.status, typeof e?.code === "string" ? e.code : "http_" + res.status, typeof e?.message === "string" ? e.message : `Request failed with status ${res.status}.`, issues);
    }
    return parsed as T;
  }

  return {
    kernelContract: () => kernelContract,
    async listPlugins() {
      return (await call<{ plugins: PluginSummary[] }>("GET", "/plugins")).plugins;
    },
    async getPluginUi(plugin) {
      return call<PluginUi>("GET", `/plugins/${seg(plugin)}/ui`);
    },
    async runAction(plugin, action, input) {
      return (await call<{ result: unknown }>("POST", `/plugins/${seg(plugin)}/actions/${seg(action)}`, { input })).result;
    },
    async listApprovals(filter = {}) {
      const q = new URLSearchParams();
      if (filter.state) q.set("state", filter.state);
      if (filter.plugin) q.set("plugin", filter.plugin);
      const qs = q.toString();
      return (await call<{ approvals: ShellApproval[] }>("GET", `/approvals${qs ? "?" + qs : ""}`)).approvals;
    },
    async decide(approvalId, decision, comment, shownDigest) {
      const body: Record<string, string> = { decision };
      if (comment !== undefined && comment !== "") body.comment = comment;
      if (shownDigest !== undefined) body.shownDigest = shownDigest;
      return (await call<{ approval: ShellApproval }>("POST", `/approvals/${seg(approvalId)}/decision`, body)).approval;
    },
  };
}

function isIssue(v: unknown): v is Issue {
  return typeof v === "object" && v !== null && typeof (v as Issue).path === "string" && typeof (v as Issue).message === "string";
}
