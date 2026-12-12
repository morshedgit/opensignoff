// Small view helpers shared by the plugin view and the approval inbox.
import { KernelApiError } from "./client.ts";
import { formatValue, plain, type FormatOptions } from "./format.ts";
import { h, type VNode } from "./vdom.ts";

// A date, or a date and time, as a `time` element: the stylesheet keeps one
// on a single line, so a table cell does not split it (issue #221). A value
// that is no date is shown as its text, and nothing as nothing.
export function timeNode(raw: unknown, format: "date" | "datetime", opts?: FormatOptions): VNode | string {
  const text = formatValue(raw, format, opts);
  const value = plain(raw);
  const d = new Date(typeof value === "number" ? value : String(value));
  return text === "" || Number.isNaN(d.getTime()) ? text : h("time", { datetime: d.toISOString() }, text);
}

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

