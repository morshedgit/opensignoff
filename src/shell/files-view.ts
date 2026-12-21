// The files a page or an item uses, on its sign-off card (issue #262): a
// thumbnail for a raster image, else the name, with the type and size. The
// kernel froze the list when the sign-off was asked for, and the yes makes
// exactly these public on the business site.
import { shareLifetimeText } from "../../contract/v0/validate.ts";
import type { CardFile } from "./client.ts";
import { h, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

const RASTER = /^image\/(png|jpeg|gif|webp|avif)$/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TYPE_LABEL: Record<string, string> = {
  "image/png": "PNG image",
  "image/jpeg": "JPEG image",
  "image/gif": "GIF image",
  "image/webp": "WebP image",
  "image/avif": "AVIF image",
  "image/svg+xml": "SVG image, a download",
  "application/pdf": "PDF, a download",
  "text/plain": "text file, a download",
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function isCardFile(v: unknown): v is CardFile {
  return isObj(v) && typeof v.id === "string" && ID.test(v.id) && typeof v.name === "string" && typeof v.contentType === "string" && typeof v.size === "number" && typeof v.previewUrl === "string" && typeof v.publicPath === "string";
}

// A problem for payloadProblems, or null. An older ticket has no list.
export function filesProblem(files: unknown): string | null {
  if (files === undefined) return null;
  return Array.isArray(files) && files.every(isCardFile) ? null : "The files it uses are not in a known shape.";
}

export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
}

// Issue #350: `share`, the files an item hands out links to: their own
// heading and words, and an id of their own. It is how long each link
// works, in minutes (issue #461).
export function filesView(approvalId: string, files: unknown, share?: number): VNode | null {
  if (!Array.isArray(files) || files.length === 0) return null;
  const list = files.filter(isCardFile);
  return h(
    "section",
    { class: "files", id: `${share !== undefined ? "share" : "files"}-${approvalId}` },
    h("h4", {}, `${share !== undefined ? "Files anyone given a link can download" : "Files it uses"} (${list.length})`),
    h(
      "p",
      { class: "muted" },
      share !== undefined
        ? `Each at the version shown here. They do not become public: only a link the plugin gives out opens one, for ${shareLifetimeText(share)}. Images show in place; other files are downloads.`
        : "Approving makes these files public on your site, at their own addresses, and they stay public. Images show in place; other files are downloads.",
    ),
    h(
      "ul",
      { class: "file-list" },
      list.map((f) => {
        // Only the kernel's own address for the file, on this origin, at the
        // version the ask pinned (issue #297), so the card shows the bytes
        // being approved even after the file gets a newer version.
        const v = (f as { version?: unknown }).version;
        const src = `/api/files/${f.id}${typeof v === "number" && Number.isInteger(v) && v > 0 ? `?v=${v}` : ""}`;
        const name = reveal(f.name, { newlines: false });
        return h(
          "li",
          {},
          RASTER.test(f.contentType) ? h("img", { src, alt: name, class: "asset thumb", referrerpolicy: "no-referrer" }) : null,
          h("a", { href: src, target: "_blank", rel: "noopener noreferrer" }, name),
          ` (${TYPE_LABEL[f.contentType] ?? reveal(f.contentType, { newlines: false })}, ${sizeText(f.size)}${typeof v === "number" && v > 1 ? `, version ${v}` : ""})`,
        );
      }),
    ),
  );
}
