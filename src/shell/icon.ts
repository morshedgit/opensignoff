// A plugin's icon (issue #270). The icon is always an image the kernel
// serves (`<img>` of /api/plugins/<name>/icon, /api/approvals/<id>/icon or,
// for the catalog (issue #343), /api/catalog/<name>/icon),
// never markup in the page, so an SVG icon runs and loads nothing here. A
// plugin without one gets a tile of its initials, on one of a few colour
// pairs from the theme's --os-* values (shell.css `.plugin-icon.tone-N`),
// picked from its name, so the same plugin always gets the same tile.
import { h, type VNode } from "./vdom.ts";

export const ICON_TONES = 4;

// One or two letters or digits: the first of the first two words of the
// name the plugin shows, else of its id.
export function initials(displayName: string, name: string): string {
  const words = (s: string) => s.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const w = words(displayName).length ? words(displayName) : words(name);
  const first = (s: string) => [...s][0] ?? "";
  const out = w.length >= 2 ? first(w[0]) + first(w[1]) : [...(w[0] ?? "?")].slice(0, 2).join("");
  return out.toUpperCase() || "?";
}

// A stable tone for a plugin id (FNV-1a).
export function toneOf(name: string): number {
  let x = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) x = Math.imul(x ^ name.charCodeAt(i), 0x01000193) >>> 0;
  return x % ICON_TONES;
}

// `size`: tile (the Plugins grid), head (the plugin's own page), card (an
// install or upgrade card). The name is always shown next to it by the
// caller, so the image carries no text of its own.
// Only the kernel's own icon addresses: never another site or a data: URL.
export const ICON_URL = /^\/api\/(plugins|approvals|catalog)\/[A-Za-z0-9_-]{1,64}\/icon(\?v=[\w.+%-]{1,80})?$/;

// mini: a Home card's corner and the plugin-text label (issue #280).
export function pluginIcon(p: { name: string; displayName: string; icon?: string | null }, size: "tile" | "head" | "card" | "mini"): VNode {
  if (p.icon && ICON_URL.test(p.icon)) return h("img", { class: `plugin-icon ${size}`, src: p.icon, alt: "" });
  return h("span", { class: `plugin-icon ${size} initials tone-${toneOf(p.name)}`, "aria-hidden": "true" }, initials(p.displayName, p.name));
}
