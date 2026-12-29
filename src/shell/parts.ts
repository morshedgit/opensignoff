// The design kit's parts on the app's own screens (docs/kernel.md section
// 26). A plugin writes the kit's class names in its HTML; the app's screens
// are written with the app's names (a card, a badge, a notice), and this one
// table says which part each is. dom.ts adds the kit's name as it draws, so
// one rule, .kit-box, styles a card in Contacts and in Campaigns alike.
// Only looks come from the kit (worker/kernel/kit-look.ts): where things sit
// is shell.css.

// By the app's class name.
const BY_CLASS: Readonly<Record<string, string>> = {
  card: "kit-box",
  "kanban-card": "kit-box",
  "table-card": "kit-box",
  "home-wait": "kit-box",
  badge: "kit-status",
  state: "kit-status",
  notice: "kit-note",
  meta: "kit-facts",
  stats: "kit-numbers",
  "stat-value": "kit-number",
  empty: "kit-empty",
  fold: "kit-more",
  tabs: "kit-tabbar",
  tab: "kit-tab",
  button: "kit-button",
};
// How a status or a note stands, by the app's names for it.
const TONE: Readonly<Record<string, string>> = {
  "state-approved": "good",
  "tone-ok": "good",
  done: "good",
  ok: "good",
  "state-pending": "wait",
  running: "wait",
  queued: "wait",
  warn: "wait",
  "state-rejected": "bad",
  "state-expired": "bad",
  "tone-bad": "bad",
  failed: "bad",
  error: "bad",
};
const BY_TAG: Readonly<Record<string, string>> = { h1: "kit-title big", h2: "kit-title", button: "kit-button", select: "kit-input", textarea: "kit-input", table: "kit-table" };
// An icon named "card" or "tile" is not a card, and a button that is part of
// the frame (the menu, a dimmed page, a search result) is not a button to
// look at.
const NOT = new Set(["plugin-icon", "gh", "ni", "scrim", "palette-scrim", "seg"]);
const PLAIN_INPUTS = new Set(["checkbox", "radio", "hidden", "file", "range", "color"]);

export function partClass(tag: string, attrs: Readonly<Record<string, string>>): string {
  const own = (attrs.class ?? "").split(/\s+/).filter(Boolean);
  if (own.some((c) => NOT.has(c))) return attrs.class ?? "";
  const add = new Set<string>();
  const byTag = tag === "input" ? (PLAIN_INPUTS.has(attrs.type ?? "text") ? undefined : "kit-input") : BY_TAG[tag];
  if (byTag) for (const c of byTag.split(" ")) add.add(c);
  for (const c of own) if (Object.hasOwn(BY_CLASS, c)) add.add(BY_CLASS[c]);
  if (add.has("kit-status") || add.has("kit-note")) for (const c of own) if (Object.hasOwn(TONE, c)) add.add(TONE[c]);
  return [...own, ...[...add].filter((c) => !own.includes(c))].join(" ");
}
