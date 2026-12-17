// Test fixture, not the kernel (issue #331): a ticket's line as the kernel
// writes it (worker/kernel/approval-view.ts lineOf), made here from the
// card's payload, so the fake kernel and the hand-built tickets of the shell
// tests can list summaries and answer the full ticket with its line.
// scripts/approval-cards.test.ts checks, on the real kernel, that each
// kind's line is the one this gives for its payload.
import type { ApprovalLine } from "../../src/shell/client.ts";

const FIELD_TEXT_MAX = 200;
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const version = (files: unknown): string | null => {
  try {
    const m = JSON.parse(String((files as Record<string, unknown>)["manifest.json"]));
    return typeof m?.version === "string" ? m.version : null;
  } catch {
    return null;
  }
};
const field = (f: { name: string; title: string; type: string; value: unknown }) => {
  const v = f.value;
  if (typeof v === "string" && v.length > FIELD_TEXT_MAX) return { name: f.name, title: f.title, type: f.type, value: `${v.slice(0, FIELD_TEXT_MAX)}…`, cut: true as const };
  if (v !== null && typeof v === "object" && JSON.stringify(v).length > FIELD_TEXT_MAX) return { name: f.name, title: f.title, type: f.type, value: null, cut: true as const };
  return { name: f.name, title: f.title, type: f.type, value: v };
};

export function lineOfPayload(payload: unknown): ApprovalLine {
  const p = isObj(payload) ? payload : {};
  switch (p.kind) {
    case "email_item":
      return {
        kind: "email_item",
        item: p.item,
        purpose: p.purpose,
        on: p.on ?? null,
        sender: isObj(p.sender) ? { address: p.sender.address, name: p.sender.name ?? null } : null,
        recipients: p.recipients,
        flow: isObj(p.flow) ? { maxEmails: p.flow.maxEmails } : null,
        fields: Array.isArray(p.fields) ? p.fields.map(field) : [],
      };
    case "share_item":
      return { kind: "share_item", item: p.item, files: Array.isArray(p.share) ? p.share.length : 0, fields: Array.isArray(p.fields) ? p.fields.map(field) : [] };
    case "page_publish":
      return { kind: "page_publish", path: p.path, title: p.title };
    case "http_send":
      return { kind: "http_send", method: String(p.request?.method ?? ""), url: String(p.request?.url ?? "") };
    case "request":
      return { kind: "request" };
    case "plugin_install":
      return { kind: "plugin_install", version: version(p.next), keptData: p.keptData?.choice === "restore" || p.keptData?.choice === "clean" ? p.keptData.choice : null };
    case "plugin_upgrade":
      return { kind: "plugin_upgrade", version: version(p.next), installedVersion: version(p.installed), rollback: isObj(p.rollback) ? { restoredVersion: p.rollback.restoredVersion, fromVersion: p.rollback.fromVersion } : null };
    case "plugin_uninstall":
      return { kind: "plugin_uninstall", fromVersion: p.fromVersion, deleteData: p.deleteData === true };
    case "sender_add":
      return { kind: "sender_add", channel: p.channel, address: p.address, everyone: !Array.isArray(p.users) };
    default:
      return { kind: `unknown:${String(p.kind)}` };
  }
}

// A full ticket with its line, as GET /api/approvals/:id answers.
export function withLine<T extends { payload?: unknown }>(a: T): T & { summary: ApprovalLine } {
  return { ...a, summary: (a as { summary?: ApprovalLine }).summary ?? lineOfPayload(a.payload) };
}

// A ticket as GET /api/approvals lists it: its line, never its payload.
export function asSummary<T extends { payload?: unknown; standing?: unknown }>(a: T): Omit<T, "payload" | "standing"> & { summary: ApprovalLine; title: { kind: "untrusted_text"; text: string; source: string } } {
  if (!isObj(a)) return a as never;
  const { payload: _p, standing: _s, ...rest } = withLine(a);
  return { ...rest, title: { kind: "untrusted_text", text: String((a as { title?: unknown }).title ?? ""), source: "plugin" } } as never;
}
