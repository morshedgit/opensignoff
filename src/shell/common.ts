// Small view helpers shared by the plugin view and the approval inbox.
import { KernelApiError } from "./client.ts";
import { h, type VNode } from "./vdom.ts";

export function errorBox(title: string, problems: readonly string[]): VNode {
  return h("div", { class: "notice error", role: "alert" }, h("strong", {}, title), problems.length ? h("ul", {}, problems.map((p) => h("li", {}, p))) : null);
}

export function errorMessage(err: unknown): string {
  return errorMessages(err).join(" ");
}

export function errorMessages(err: unknown): string[] {
  if (err instanceof KernelApiError) return [err.message, ...err.issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message))];
  return [err instanceof Error ? err.message : String(err)];
}

export function stateLabel(state: string): string {
  return { pending: "Waiting", approved: "Approved", rejected: "Rejected", changes_requested: "Changes requested", expired: "Expired", withdrawn: "Withdrawn" }[state] ?? state;
}

