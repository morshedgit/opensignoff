// The sign-off card for a public page (issue #93, docs/public.md section 6).
// CLAUDE.md risk 3: the approver sees the real page and the real diff, not a
// summary. The card shows, from the ticket's payload:
//
// 1. the full public address;
// 2. the page itself, at desktop and phone widths, in a frame from the
//    kernel's preview route (the exact served bytes, only image addresses
//    changed), sandboxed with every restriction on;
// 3. the HTML and CSS diff against the page live at that path now (or "new
//    page"), with hidden characters marked;
// 4. every link: off-site hosts, mailto and tel targets, and same-site links
//    that are not published pages flagged;
// 5. every form with its fields and consent text, word for word;
// 6. every image.
//
// Everything the plugin wrote (title, description, HTML, CSS, link targets,
// form text) is shown as text inside "Written by the plugin" regions, with
// hidden characters as <U+XXXX> markers. Nothing is parsed as HTML.
import type { PageLink, PagePublishPayload } from "./client.ts";
import { byPlugin, diffView, formView } from "./approvals.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { h, isPreviewPath, previewFrame, type VNode } from "./vdom.ts";
import { hiddenChars, reveal } from "./visible.ts";

// a23 (owner ask, 2026-12-04): may a page that contains hidden format
// characters (bidi controls such as U+202E, U+2066 to U+2069, U+FEFF) be
// approved? Until the owner answers, Approve is withdrawn, as for every other
// payload. The card always shows the markers in the diff and the notice beside
// the preview; setting this to true keeps Approve with them as the warning.
export const APPROVE_PAGE_WITH_HIDDEN_CHARACTERS = false;

const isStr = (v: unknown): v is string => typeof v === "string";
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const strArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });

const ASSET_ID = /^[A-Za-z0-9_-]{1,100}$/;

// The preview route the shell builds for a ticket. The kernel names the same
// path in the payload; a different one is refused (approvalProblems).
export const previewPath = (approvalId: string) => `/api/pages/preview/${encodeURIComponent(approvalId)}`;

function isLink(v: unknown): v is PageLink {
  if (!isObj(v)) return false;
  switch (v.kind) {
    case "same-site":
      return isStr(v.path);
    case "off-site":
      return isStr(v.url) && isStr(v.host);
    case "mailto":
    case "tel":
      return isStr(v.url);
    default:
      return false;
  }
}

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

// Why the page sign-off cannot be shown in full (so Approve is withdrawn).
export function pageShapeProblems(p: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (!isStr(p.url) || !isHttpUrl(p.url) || !isStr(p.path) || !isStr(p.title)) out.push("The page's address, path or title is missing.");
  if (!(p.description === null || isStr(p.description))) out.push("The page's description is not text.");
  if (!isStr(p.document) || !isStr(p.fragment) || !isStr(p.css)) out.push("The page's HTML or CSS is missing.");
  if (!Array.isArray(p.links) || !p.links.every(isLink) || !strArray(p.offSiteHosts) || !strArray(p.sameSiteNotPublished)) out.push("The page's links are missing or not in a known shape.");
  if (!Array.isArray(p.assets) || !p.assets.every((a) => isObj(a) && isStr(a.assetId) && ASSET_ID.test(a.assetId) && isStr(a.contentType) && isStr(a.sha256))) out.push("The page's images are missing or not in a known shape.");
  if (!Array.isArray(p.forms) || !p.forms.every((f) => isObj(f) && isStr(f.id) && (f.declaration === undefined || f.declaration === null || isObj(f.declaration)))) {
    out.push("The page's forms are missing or not in a known shape.");
  } else {
    for (const f of p.forms as { id: string; declaration?: unknown }[]) {
      if (f.declaration === null) out.push(`The form ${one(f.id)} is not declared by the plugin's installed version, so approving would fail.`);
    }
  }
  if (p.businessIdentity !== undefined && !(isObj(p.businessIdentity) && isStr(p.businessIdentity.name) && isStr(p.businessIdentity.address))) out.push("The business name and address are not in a known shape.");
  const live = p.live;
  if (!(live === null || (isObj(live) && isStr(live.plugin) && isStr(live.title) && (live.description === null || isStr(live.description)) && isStr(live.fragment) && isStr(live.css) && isStr(live.document) && isStr(live.publishedAt)))) {
    out.push("The page live at this path now is not in a known shape, so the diff cannot be shown.");
  }
  if (!Array.isArray(p.hiddenCharacters) || !p.hiddenCharacters.every((c) => isObj(c) && isStr(c.field) && isNum(c.line) && isNum(c.column) && isStr(c.marker)) || !isNum(p.hiddenCharacterCount) || p.hiddenCharacterCount < p.hiddenCharacters.length) {
    out.push("The list of hidden characters is missing.");
  }
  if (!isStr(p.preview) || !isPreviewPath(p.preview)) out.push("The page preview address is missing.");
  return out;
}

// Hidden characters in what this approval would publish: the kernel's count,
// or the shell's own count of the page and its forms when that is higher.
// The page live now is not counted: it is what gets replaced.
export function pageHiddenCount(p: PagePublishPayload): number {
  const own = [p.title, p.description ?? "", p.fragment, p.css].flatMap((s) => hiddenChars(String(s))).length;
  const forms = allStrings(p.forms).flatMap((s) => hiddenChars(s)).length;
  return Math.max(isNum(p.hiddenCharacterCount) ? p.hiddenCharacterCount : 0, own) + forms;
}

// The Approve rule for a page (a23 above). `keepApprove` is for tests of
// the other branch; the inbox always uses the switch.
export function pageApproveProblems(p: PagePublishPayload, keepApprove = APPROVE_PAGE_WITH_HIDDEN_CHARACTERS): string[] {
  const n = pageHiddenCount(p);
  if (n === 0 || keepApprove) return [];
  return [`The page contains ${n} hidden character${n === 1 ? "" : "s"} (listed beside the preview). They can hide text or reorder what is displayed.`];
}

function allStrings(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(allStrings);
  if (isObj(v)) return Object.entries(v).flatMap(([k, x]) => [k, ...allStrings(x)]);
  return [];
}

const FIELD_LABEL: Record<string, string> = { title: "title", description: "description", html: "HTML", css: "CSS" };

// Same-site link targets as the kernel compares them: the path alone.
function pathOf(p: string): string {
  try {
    return new URL(p, "https://x.invalid").pathname;
  } catch {
    return p;
  }
}

export function pagePublishView(approvalId: string, p: PagePublishPayload, format?: FormatOptions): VNode {
  const fmt = (s: string) => formatValue(s, "datetime", format);
  const live = p.live;
  const src = previewPath(approvalId);
  const hiddenTotal = pageHiddenCount(p);
  const listed = p.hiddenCharacters;
  // The kernel lists at most 200, with the total.
  const more = Math.max(0, p.hiddenCharacterCount - listed.length);
  // Found by the shell's own count (the form text, or a kernel that listed fewer).
  const extra = Math.max(0, hiddenTotal - Math.max(p.hiddenCharacterCount, listed.length));

  const hiddenNotice = hiddenTotal
    ? h(
        "aside",
        { class: "notice error hidden-chars", role: "alert", id: `hidden-${approvalId}` },
        h("strong", {}, `This page contains ${hiddenTotal} hidden character${hiddenTotal === 1 ? "" : "s"}.`),
        h("p", {}, "The preview shows the page exactly as it will be served, so they are invisible there. They can hide text or change the order in which it is displayed. Each one, where it is:"),
        h("ul", {}, listed.map((c) => h("li", {}, `${FIELD_LABEL[c.field] ?? one(c.field)}, line ${c.line}, column ${c.column}: `, h("code", {}, one(c.marker))))),
        more ? h("p", {}, `and ${more} more.`) : null,
        extra ? h("p", {}, `${extra} more in the text of the page's forms or found by the shell's own check.`) : null,
        h("p", {}, "In the changes below they are shown as <U+XXXX> markers on lines marked !."),
      )
    : null;

  const frames = h(
    "div",
    { class: "page-preview" },
    h(
      "div",
      { class: "preview-frames" },
      h("figure", { class: "preview desktop" }, h("figcaption", {}, "Desktop width"), h("div", { class: "frame-scroll" }, previewFrame(src, "Preview of the page at desktop width", "preview-frame desktop"))),
      h("figure", { class: "preview phone" }, h("figcaption", {}, "Phone width"), h("div", { class: "frame-scroll" }, previewFrame(src, "Preview of the page at phone width", "preview-frame phone"))),
    ),
    hiddenNotice,
  );

  const changes = h(
    "section",
    { class: "page-changes" },
    h("h3", {}, live ? "Changes against the page live at this address now" : "New page: nothing is live at this address now, so every line is added"),
    live ? h("p", { class: "muted" }, `Live now: published by plugin ${one(live.plugin)} on ${fmt(live.publishedAt)}. Approving replaces it.`) : null,
    h("h4", {}, "Title"),
    diffView(live?.title ?? "", p.title),
    h("h4", {}, "Description"),
    diffView(live?.description ?? "", p.description ?? ""),
    h("h4", {}, "HTML"),
    diffView(live?.fragment ?? "", p.fragment),
    h("h4", {}, "CSS"),
    p.css === "" && !live?.css ? h("p", { class: "muted" }, "No CSS.") : diffView(live?.css ?? "", p.css),
    h("details", {}, h("summary", {}, "The whole document as it will be served"), diffView(live?.document ?? "", p.document)),
  );

  return h(
    "div",
    { class: "payload page-signoff" },
    h("p", {}, "If you approve, opensignoff publishes this exact page at this public address:"),
    h("dl", { class: "meta" }, h("dt", {}, "Public address"), h("dd", {}, h("code", {}, one(p.url)))),
    byPlugin(
      "the page's title and description",
      h("dl", { class: "meta" }, h("dt", {}, "Title"), h("dd", {}, reveal(p.title)), h("dt", {}, "Description"), h("dd", {}, p.description === null ? h("span", { class: "muted" }, "none") : reveal(p.description))),
    ),
    h("h3", {}, "The page"),
    h("p", { class: "muted" }, "This is the page as it will be served, with only the image addresses changed. It runs no scripts and its forms cannot be sent from here."),
    frames,
    byPlugin("the page's HTML, CSS and text", changes),
    linksView(p),
    formsView(p),
    imagesView(p),
  );
}

// The kernel sorts every link by where it resolves; the targets themselves
// are what the plugin wrote, so they sit in plugin regions, as text.
function linksView(p: PagePublishPayload): VNode {
  const offSite = p.links.filter((l): l is Extract<PageLink, { kind: "off-site" }> => l.kind === "off-site");
  const mail = p.links.filter((l) => l.kind === "mailto" || l.kind === "tel") as Extract<PageLink, { kind: "mailto" | "tel" }>[];
  const notPublished = new Set(p.sameSiteNotPublished);
  const sameSite = [...new Set(p.links.flatMap((l) => (l.kind === "same-site" ? [l.path] : [])))];
  const flagged = sameSite.filter((x) => notPublished.has(pathOf(x)));
  const published = sameSite.filter((x) => !notPublished.has(pathOf(x)));
  const list = (items: string[]) => h("ul", {}, items.map((x) => h("li", {}, h("code", {}, one(x)))));
  return h(
    "section",
    { class: "page-links" },
    h("h3", {}, `Links on this page (${p.links.length})`),
    p.links.length === 0 ? h("p", { class: "muted" }, "No links.") : null,
    flagged.length
      ? h(
          "div",
          { class: "notice error", role: "alert", id: "links-not-published" },
          h("strong", {}, `${flagged.length} link${flagged.length === 1 ? " goes" : "s go"} to an address on your site that is not a published page:`),
          byPlugin("the link targets", list(flagged)),
        )
      : null,
    p.offSiteHosts.length
      ? [
          h("h4", {}, `Other websites it links to (${p.offSiteHosts.length})`),
          byPlugin("the websites and links", list([...p.offSiteHosts]), h("details", {}, h("summary", {}, `Every off-site link (${offSite.length})`), list(offSite.map((l) => l.url)))),
        ]
      : null,
    mail.length
      ? [
          h("h4", {}, "Email addresses and phone numbers"),
          byPlugin("the targets", h("ul", {}, mail.map((l) => h("li", {}, l.kind === "mailto" ? "Email: " : "Phone: ", h("code", {}, one(l.url)))))),
        ]
      : null,
    published.length ? [h("h4", {}, "Links to published pages on your site"), byPlugin("the link targets", list(published))] : null,
  );
}

function formsView(p: PagePublishPayload): VNode {
  return h(
    "section",
    { class: "page-forms" },
    h("h3", {}, `Forms on this page (${p.forms.length})`),
    p.forms.length === 0
      ? h("p", { class: "muted" }, "No forms.")
      : [
          h("p", { class: "muted" }, "Each submission adds a new contact or fills in missing details of an existing one. The preview does not send forms."),
          p.forms.map((f) =>
            f.declaration
              ? formView({ ...(f.declaration as Record<string, unknown>), id: f.id })
              : f.declaration === null
                ? h("div", { class: "notice error", role: "alert" }, "The form ", h("code", {}, one(f.id)), " is not declared by the plugin's installed version. Approving would fail.")
                : h("p", {}, "Form ", h("code", {}, one(f.id)), h("span", { class: "muted" }, " (its fields and consent text are shown to Owners)")),
          ),
          p.businessIdentity
            ? h("p", {}, "Under each consent form, opensignoff adds your business name and address: ", h("strong", {}, one(p.businessIdentity.name)), ", ", one(p.businessIdentity.address), ".")
            : null,
        ],
  );
}

function imagesView(p: PagePublishPayload): VNode {
  return h(
    "section",
    { class: "page-images" },
    h("h3", {}, `Images on this page (${p.assets.length})`),
    p.assets.length === 0
      ? h("p", { class: "muted" }, "No images.")
      : h(
          "div",
          { class: "page-image-list" },
          p.assets.map((a) =>
            h(
              "figure",
              { class: "item" },
              h("img", { src: `/api/assets/${encodeURIComponent(a.assetId)}`, alt: `Image ${a.assetId}`, class: "asset", referrerpolicy: "no-referrer" }),
              h("figcaption", {}, h("code", {}, one(a.contentType)), " SHA-256 ", h("code", { class: "hash" }, one(a.sha256))),
            ),
          ),
        ),
  );
}
