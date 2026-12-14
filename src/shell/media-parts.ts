// What the shell draws from the workspace's files and a kind's card
// declarations (issue #288): an image's thumbnail, a card's cover, its meta
// chips and its people.
//
// Thumbnails use the plain /api/files/<id> address. The shell is the app's
// own page, on the kernel's origin, so the browser sends the session cookie
// with it and the app's CSP (img-src 'self') allows it. A signed address
// (issue #278) is only for a View's sealed frame, which has an opaque origin
// and no cookie; nothing here is in a frame.
import type { KindFieldInfo, KindInfo, ThingInfo, ThingRefs } from "./client.ts";
import { initials, toneOf, ICON_TONES } from "./icon.ts";
import { h, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const one = (s: string) => reveal(s, { newlines: false });
const EMPTY_REFS: ThingRefs = { files: {}, things: {}, contacts: {} };
export const refsOr = (r: ThingRefs | undefined): ThingRefs => r ?? EMPTY_REFS;

// A wrapped value as plain (store-view.ts has the same; kept here so this
// module does not import the store screen).
function plain(v: unknown): unknown {
  if (v && typeof v === "object" && (v as { kind?: unknown }).kind === "untrusted_text") return String((v as { text: unknown }).text);
  if (v && typeof v === "object" && (v as { kind?: unknown }).kind === "untrusted_data") return (v as { data?: unknown; value?: unknown }).data ?? (v as { value?: unknown }).value;
  return v;
}

// The kernel's own address for a file, on this origin; null for anything
// that is not a file id.
export function fileSrc(id: unknown): string | null {
  return typeof id === "string" && ID.test(id) ? `/api/files/${id}` : null;
}

// An image's thumbnail, or null when the id is not a file's.
export function thumb(id: unknown, alt: string, cls = "thumb"): VNode | null {
  const src = fileSrc(id);
  return src ? h("img", { src, alt, class: cls, referrerpolicy: "no-referrer" }) : null;
}

// A quiet placeholder with an icon (the kind's menu area's, else layers).
export function placeholder(icon: string, label: string, cls = "cover-empty"): VNode {
  return h("div", { class: cls, role: "img", "aria-label": label }, h("span", { class: `ic ic-${/^[a-z]{2,12}$/.test(icon) ? icon : "layers"}`, "aria-hidden": "true" }));
}

// A card's cover (issue #288): the cover field's image at 16:9, or the
// placeholder when it has none or its file is gone. `small` on a board.
export function coverNode(k: KindInfo, t: ThingInfo, refs: ThingRefs, icon: string, small = false): VNode | null {
  const name = k.list?.cover;
  const f = name ? k.fields.find((x) => x.name === name && x.type === "image") : undefined;
  if (!f) return null;
  const id = plain(t.data[f.name]);
  const known = typeof id === "string" ? refs.files[id] : undefined;
  return h(
    "div",
    { class: small ? "card-cover small" : "card-cover" },
    known ? thumb(known.id, "", "cover-img") : placeholder(icon, typeof id === "string" ? "The image is gone" : "No image"),
  );
}

// A meta chip's text: a choice, a date, a number, or a link's target by
// name ("(gone)" when it no longer exists). Empty: no chip.
export function metaText(f: KindFieldInfo, v: unknown, refs: ThingRefs): string {
  const x = plain(v);
  if (x === undefined || x === null || x === "") return "";
  if (f.type === "link") {
    if (typeof x !== "string") return "";
    const name = plain(refs.things[x]);
    return typeof name === "string" ? one(name) : "(gone)";
  }
  return one(typeof x === "string" ? x : typeof x === "number" ? String(x) : "");
}

// Up to 3 chips (issue #288), each its value with the field's title for a
// screen reader and as a tooltip.
export function metaChips(k: KindInfo, t: ThingInfo, refs: ThingRefs): VNode | null {
  const fields = (k.list?.meta ?? []).slice(0, 3).flatMap((n) => {
    const f = k.fields.find((x) => x.name === n);
    return f ? [f] : [];
  });
  const chips = fields.flatMap((f) => {
    const text = metaText(f, t.data[f.name], refs);
    return text ? [h("li", { class: "chip", title: one(f.title) }, h("span", { class: "sr-only" }, `${one(f.title)}: `), text)] : [];
  });
  return chips.length ? h("ul", { class: "chips card-meta", id: `meta-${t.id}` }, chips) : null;
}

// The people of a card (issue #288): a json field of contact ids as a stack
// of up to 3 avatars (initials, a tone from the id) and "+N", or a number
// field as a count.
export function peopleNode(k: KindInfo, t: ThingInfo, refs: ThingRefs): VNode | null {
  const f = k.fields.find((x) => x.name === k.list?.people);
  if (!f) return null;
  const v = plain(t.data[f.name]);
  const title = one(f.title);
  if (f.type === "number") return typeof v === "number" && Number.isFinite(v) ? h("span", { class: "people-count", id: `people-${t.id}`, title }, h("span", { class: "ic ic-case", "aria-hidden": "true" }), h("span", { class: "sr-only" }, `${title}: `), String(v)) : null;
  if (!Array.isArray(v)) return null;
  const ids = v.filter((x): x is string => typeof x === "string");
  if (!ids.length) return null;
  const shown = ids.slice(0, 3);
  const names = shown.map((id) => {
    const n = plain(refs.contacts[id]?.name);
    return typeof n === "string" && n.trim() !== "" ? one(n) : null;
  });
  const more = ids.length - shown.length;
  const label = `${title}: ${names.map((n) => n ?? "a contact").join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  return h(
    "div",
    { class: "people", id: `people-${t.id}`, role: "img", "aria-label": label, title: label },
    shown.map((id, i) => h("span", { class: `avatar tone-${toneOf(id) % ICON_TONES}`, "aria-hidden": "true" }, names[i] ? initials(names[i]!, "") : "?")),
    more > 0 ? h("span", { class: "avatar more", "aria-hidden": "true" }, `+${more}`) : null,
  );
}

export const IMAGE_ACCEPT = "image/png,image/jpeg,image/gif,image/webp,image/avif";
