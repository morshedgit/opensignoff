// Small view helpers shared by the plugin view and the approval inbox.
import { KernelApiError } from "./client.ts";
import { formatValue, plain, type FormatOptions } from "./format.ts";
import { h, hOn, type Child, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

// A date, or a date and time, as a `time` element: the stylesheet keeps one
// on a single line, so a table cell does not split it (issue #221). A value
// that is no date is shown as its text, and nothing as nothing.
export function timeNode(raw: unknown, format: "date" | "datetime", opts?: FormatOptions): VNode | string {
  const text = formatValue(raw, format, opts);
  const value = plain(raw);
  const d = new Date(typeof value === "number" ? value : String(value));
  return text === "" || Number.isNaN(d.getTime()) ? text : h("time", { datetime: d.toISOString() }, text);
}

// Issue #433: a StatCard's source may say what its figure leaves out, as a
// `note` string in its result ("Counts the first 400 campaigns; there are
// more."). Every StatCard reading that result shows it under the figure: the
// plugin's text, on one line, cut at STAT_NOTE_MAX characters.
export const STAT_NOTE_MAX = 200;
// The same note, after a figure on one line.
export const noted = (obj: Record<string, unknown>): Child[] => {
  const note = statNote(obj);
  return note ? [" ", note] : [];
};
export function statNote(result: unknown): VNode | null {
  const note = result && typeof result === "object" ? (result as Record<string, unknown>).note : undefined;
  if (typeof note !== "string" || note.trim() === "") return null;
  // Cut by characters, never inside a surrogate pair.
  const chars = Array.from(reveal(note.trim(), { newlines: false }));
  return h("small", { class: "muted stat-note" }, chars.length > STAT_NOTE_MAX ? `${chars.slice(0, STAT_NOTE_MAX - 3).join("")}...` : chars.join(""));
}

// What most people never need is folded under a line that says what it is.
// Which folds the person opened is kept, so drawing the page again leaves
// them as they were. `button`: the line looks like a button, for a form that
// opens only when it is asked for.
export class Folds {
  readonly #open = new Map<string, boolean>();
  clear(): void {
    this.#open.clear();
  }
  node(id: string, title: string, body: Child, o: { open?: boolean; button?: boolean } = {}): VNode {
    return hOn("details", { id, class: o.button ? "fold ask" : "fold", open: this.#open.get(id) ?? o.open === true }, { toggle: (open) => void this.#open.set(id, open) }, h("summary", {}, title), body);
  }
}

// A plugin's description, up to its first sentence: what it is for.
export function firstSentence(text: string): string {
  const said = reveal(text, { newlines: false });
  const end = said.search(/[.:]\s/);
  return end > 0 ? `${said.slice(0, end)}.` : said;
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

// Issue #376: a plugin that talks to one service in many regions lists many
// near-identical websites. A list of more than this many is folded into one
// line per domain; a shorter one stays a plain list.
export const FOLD_HOSTS_OVER = 3;

// Second-to-last labels that sit under a two-letter country ending, so
// "a.co.uk" belongs to "a.co.uk" and not to "co.uk". A rule, not a list of
// providers.
const COUNTRY_SECOND_LEVELS = new Set(["co", "com", "org", "net", "gov", "edu", "ac", "or", "ne", "go"]);

// The domain a website belongs to: its last two labels, or its last three
// when the ending is a two-letter country and the label before it is a
// second level such as co. A leading "*." and a port are ignored. An IP
// address (IPv4 or IPv6) is its own group, never merged with another.
//
// This is a heuristic, not the public suffix list. A shared hosting suffix
// (a cloud or pages domain) groups different customers under one line; the
// fold still lists every address, so nothing is hidden.
export function registrableDomain(host: string): string {
  const lower = host.toLowerCase();
  if (lower.startsWith("[") || (lower.match(/:/g) ?? []).length > 1) return lower;
  const bare = lower.replace(/^\*\./, "").replace(/:\d+$/, "");
  if (bare.includes(":") || bare.includes("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(bare)) return bare;
  const labels = bare.split(".");
  if (labels.length <= 2) return bare;
  const keep = labels[labels.length - 1].length === 2 && COUNTRY_SECOND_LEVELS.has(labels[labels.length - 2]) ? 3 : 2;
  return labels.slice(-keep).join(".");
}

// Websites grouped by domain, in the order each domain first appears. Every
// address is kept exactly as given.
export function groupHosts(hosts: readonly string[]): { domain: string; hosts: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const host of hosts) {
    const d = registrableDomain(host);
    groups.set(d, [...(groups.get(d) ?? []), host]);
  }
  return [...groups].map(([domain, list]) => ({ domain, hosts: list }));
}

// The websites a plugin can reach. A few stay a plain list. More are folded
// to one line per domain with a count, and the exact addresses sit in a
// fold. A domain with a new address (isNew) is open, so a new address is
// never hidden.
export function hostList(hosts: readonly string[], isNew: (host: string) => boolean = () => false): VNode {
  const item = (host: string) => h("li", {}, h("code", {}, host), isNew(host) ? h("span", { class: "badge state-pending" }, " new") : null);
  if (hosts.length <= FOLD_HOSTS_OVER) return h("ul", {}, hosts.map(item));
  return h(
    "ul",
    {},
    groupHosts(hosts).map((g) =>
      g.hosts.length === 1
        ? item(g.hosts[0])
        : h("li", {}, h("details", { open: g.hosts.some(isNew) }, h("summary", {}, h("code", {}, g.domain), `, ${g.hosts.length} addresses`), h("ul", {}, g.hosts.map(item)))),
    ),
  );
}

export function stateLabel(state: string): string {
  return { pending: "Waiting", approved: "Approved", rejected: "Rejected", changes_requested: "Changes requested", expired: "Expired", withdrawn: "Withdrawn" }[state] ?? state;
}

