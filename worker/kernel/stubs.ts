// The core stubs a plugin finds in ctx.env. Each class is a WorkerEntrypoint
// in the kernel; the supervisor mints one per granted binding with
// `this.ctx.exports.<Class>({ props })` (spike point 2 and 5). The plugin only
// holds the stub and never sees the props.
//
// One class serves every scope that shares a binding (CRM serves six scopes),
// so every public method starts with `allow()`, which checks the method
// against the methods of the scopes actually granted (props.methods, from
// contract `bindingsFor`). A method that is not in the plugin's scopes is
// rejected even though the class implements it.
//
// Methods of scopes with requiresApproval (NOTIFY.contact, HTTP.send) never
// perform anything: they store the exact request in the approval queue and
// return a ticket. approvals.ts performs it after sign-off.
//
// CRM, EVENTS, WORKFLOWS and NOTIFY.team are backed by FakeCore (fake-core.ts)
// until the real modules exist.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { ApprovalRequest, ApprovalState, ApprovalStatus, ApprovalTicket, ContactMessage } from "../../contract/v0/types.ts";
import { approvalQueue, isKernelScope, toStatus } from "./approvals.ts";
import type { KernelEnv } from "./env.ts";
import { fakeCore } from "./fake-core.ts";
import { checkRequest, gatewayFetch, type GatewayRequest, type HttpConfig } from "./gateway.ts";

export type StubProps = {
  plugin: string;
  // Methods of the granted scopes for this binding.
  methods: string[];
  http: HttpConfig | null;
  // Event types the manifest lists under events.emits.
  emits: string[];
};

// Binding name to the kernel class that serves it.
export const STUB_CLASSES: Record<string, string> = {
  CRM: "CrmStub",
  EVENTS: "EventsStub",
  WORKFLOWS: "WorkflowsStub",
  APPROVALS: "ApprovalsStub",
  NOTIFY: "NotifyStub",
  HTTP: "HttpStub",
};

function allow(props: StubProps, binding: string, method: string): void {
  if (!props.methods.includes(method)) throw new Error(`${binding}.${method} is not granted to plugin ${props.plugin}`);
}

async function fake(env: KernelEnv, props: StubProps, binding: string, method: string, args: unknown[]): Promise<number> {
  return fakeCore(env).record(props.plugin, binding, method, args);
}

export class CrmStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  async getContact(id: string) {
    allow(this.ctx.props, "CRM", "getContact");
    await fake(this.env, this.ctx.props, "CRM", "getContact", [id]);
    return fakeCore(this.env).getContact(id);
  }
  async findContacts(query: unknown) {
    allow(this.ctx.props, "CRM", "findContacts");
    await fake(this.env, this.ctx.props, "CRM", "findContacts", [query]);
    return [];
  }
  async upsertContact(input: { email?: string; phone?: string; name?: string; notes?: string; tags?: string[] }) {
    allow(this.ctx.props, "CRM", "upsertContact");
    await fake(this.env, this.ctx.props, "CRM", "upsertContact", [input]);
    return fakeCore(this.env).upsertContact(input);
  }
  async getHistory(contactId: string, options?: unknown) {
    allow(this.ctx.props, "CRM", "getHistory");
    await fake(this.env, this.ctx.props, "CRM", "getHistory", [contactId, options ?? null]);
    return [];
  }
  async appendHistory(contactId: string, entry: { kind: string; summary: string; data?: unknown; at?: string }) {
    allow(this.ctx.props, "CRM", "appendHistory");
    const seq = await fake(this.env, this.ctx.props, "CRM", "appendHistory", [contactId, entry]);
    return {
      id: `fake-history-${seq}`,
      contactId,
      source: this.ctx.props.plugin,
      kind: entry.kind,
      summary: { kind: "untrusted_text", text: entry.summary, source: "plugin" },
      data: entry.data === undefined ? null : { kind: "untrusted_data", value: entry.data, source: "plugin" },
      at: entry.at ?? new Date().toISOString(),
    };
  }
  async getDeal(id: string) {
    allow(this.ctx.props, "CRM", "getDeal");
    await fake(this.env, this.ctx.props, "CRM", "getDeal", [id]);
    return null;
  }
  async findDeals(query: unknown) {
    allow(this.ctx.props, "CRM", "findDeals");
    await fake(this.env, this.ctx.props, "CRM", "findDeals", [query]);
    return [];
  }
  async upsertDeal(input: { id?: string; contactId: string; title: string; stage: string; amount?: number; currency?: string }) {
    allow(this.ctx.props, "CRM", "upsertDeal");
    const seq = await fake(this.env, this.ctx.props, "CRM", "upsertDeal", [input]);
    return {
      id: input.id ?? `fake-deal-${seq}`,
      contactId: input.contactId,
      title: { kind: "untrusted_text", text: input.title, source: "plugin" },
      stage: input.stage,
      amount: input.amount ?? null,
      currency: input.currency ?? null,
      updatedAt: new Date().toISOString(),
    };
  }
}

export class EventsStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  async emit(type: string, payload: unknown) {
    allow(this.ctx.props, "EVENTS", "emit");
    if (!this.ctx.props.emits.includes(type)) throw new Error(`event type ${type} is not listed in events.emits of plugin ${this.ctx.props.plugin}`);
    const seq = await fake(this.env, this.ctx.props, "EVENTS", "emit", [type, payload]);
    return { eventId: `fake-event-${seq}` };
  }
}

export class WorkflowsStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  async start(name: string, input: unknown, options?: { key?: string }) {
    allow(this.ctx.props, "WORKFLOWS", "start");
    const seq = await fake(this.env, this.ctx.props, "WORKFLOWS", "start", [name, input, options ?? null]);
    return { instanceId: `fake-workflow-${seq}` };
  }
  async get(instanceId: string) {
    allow(this.ctx.props, "WORKFLOWS", "get");
    await fake(this.env, this.ctx.props, "WORKFLOWS", "get", [instanceId]);
    return null;
  }
  async cancel(instanceId: string) {
    allow(this.ctx.props, "WORKFLOWS", "cancel");
    await fake(this.env, this.ctx.props, "WORKFLOWS", "cancel", [instanceId]);
  }
}

export class ApprovalsStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  async request(request: ApprovalRequest): Promise<ApprovalTicket> {
    allow(this.ctx.props, "APPROVALS", "request");
    if (typeof request?.title !== "string" || !Array.isArray(request.items)) throw new Error("an approval request needs a title and items");
    return approvalQueue(this.env).create({ plugin: this.ctx.props.plugin, scope: "approvals.request", title: request.title, request });
  }
  // Only approvals this plugin's own calls created; not the kernel's install
  // and upgrade tickets, and nothing of other plugins.
  async get(approvalId: string): Promise<ApprovalStatus | null> {
    allow(this.ctx.props, "APPROVALS", "get");
    const a = await approvalQueue(this.env).get(approvalId);
    return a && a.plugin === this.ctx.props.plugin && !isKernelScope(a.scope) ? toStatus(a) : null;
  }
  async list(filter?: { state?: ApprovalState; limit?: number }): Promise<ApprovalStatus[]> {
    allow(this.ctx.props, "APPROVALS", "list");
    const rows = await approvalQueue(this.env).list({ plugin: this.ctx.props.plugin, state: filter?.state, limit: filter?.limit, pluginCreated: true });
    return rows.map(toStatus);
  }
}

export class NotifyStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  async team(message: { title: string; body: string; roles?: string[] }) {
    allow(this.ctx.props, "NOTIFY", "team");
    await fake(this.env, this.ctx.props, "NOTIFY", "team", [message]);
  }
  // Gated (notify.contact requires approval): queue it, send nothing.
  async contact(message: ContactMessage): Promise<ApprovalTicket> {
    allow(this.ctx.props, "NOTIFY", "contact");
    if (typeof message?.contactId !== "string" || typeof message.body !== "string" || !["email", "sms"].includes(message.channel)) {
      throw new Error("a contact message needs contactId, channel (email or sms) and body");
    }
    const exact: ContactMessage = { contactId: message.contactId, channel: message.channel, body: message.body, ...(message.subject !== undefined ? { subject: message.subject } : {}) };
    return approvalQueue(this.env).create({
      plugin: this.ctx.props.plugin,
      scope: "notify.contact",
      title: `Send ${exact.channel} to contact ${exact.contactId}`,
      request: exact,
    });
  }
}

export class HttpStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  async get(request: { url: string; headers?: Record<string, string>; credential?: string }) {
    allow(this.ctx.props, "HTTP", "get");
    const req: GatewayRequest = { url: request?.url, method: "GET", headers: request?.headers, credential: request?.credential };
    return gatewayFetch(this.env, this.ctx.props.plugin, this.ctx.props.http, req);
  }
  // Gated (http.write requires approval): check it could be sent, queue it,
  // send nothing.
  async send(request: { url: string; method: "POST" | "PUT" | "PATCH" | "DELETE"; headers?: Record<string, string>; body?: string; credential?: string; purpose: string }): Promise<ApprovalTicket> {
    allow(this.ctx.props, "HTTP", "send");
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(request?.method)) throw new Error("method must be POST, PUT, PATCH or DELETE");
    if (typeof request.purpose !== "string" || request.purpose === "") throw new Error("purpose is required");
    if (request.body !== undefined && typeof request.body !== "string") throw new Error("body must be a string");
    const exact = {
      url: request.url,
      method: request.method,
      ...(request.headers !== undefined ? { headers: request.headers } : {}),
      ...(request.body !== undefined ? { body: request.body } : {}),
      ...(request.credential !== undefined ? { credential: request.credential } : {}),
      purpose: request.purpose,
    };
    checkRequest(this.ctx.props.plugin, this.ctx.props.http, exact);
    return approvalQueue(this.env).create({
      plugin: this.ctx.props.plugin,
      scope: "http.write",
      title: `${exact.method} ${exact.url}`,
      request: exact,
    });
  }
}
