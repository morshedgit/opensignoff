// The publish check's first half: input shape, path, public origin and the
// kernel sanitizer (issue #76). It reads nothing, so a plugin preview can run
// it (preview.ts never imports the store). pages.ts adds the checks that need
// the store.
import { pagePathProblem } from "../../contract/v0/validate.ts";
import type { FormSnapshot } from "./forms.ts";
import { checkPage, type PageLink, type PageProblem } from "./page-sanitizer.ts";

export const ORIGIN_NOT_CONFIGURED =
  "The public address of this workspace is not configured yet, so pages cannot be checked or published. The person who deploys opensignoff sets publicOrigin in deploy.local.json (docs/deploy.md).";

export type PageAsset = { assetId: string; contentType: string; sha256: string };

// A page that passed every check, exactly as it will be served. Stored in the
// ticket; approving stores these same bytes.
export type PreparedPage = {
  path: string;
  // The full public URL, from PUBLIC_ORIGIN at the time of the check.
  url: string;
  title: string;
  description: string | null;
  fragment: string;
  css: string;
  document: string;
  styleHash: string;
  links: PageLink[];
  offSiteHosts: string[];
  assets: PageAsset[];
  forms: string[];
  // Each placed form as the kernel rendered it into `document` (issue #78,
  // forms.ts). Absent in the pure half (a plugin preview), where the
  // document keeps the <os-form> placeholder.
  formSnapshots?: FormSnapshot[];
};

type Refused = { ok: false; problems: PageProblem[] };
const refused = (code: string, message: string, where: string): Refused => ({ ok: false, problems: [{ code, message, where }] });

export const SERIALIZED_MAX_BYTES = 250 * 1024;
export const DOCUMENT_MAX_BYTES = 400 * 1024;

const INPUT_KEYS = new Set(["path", "title", "description", "html", "css"]);

export async function checkPageInput(env: { PUBLIC_ORIGIN?: string }, input: unknown): Promise<{ ok: true; page: Omit<PreparedPage, "assets"> & { assetIds: string[] } } | Refused> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return refused("page.input", "The input must be an object { path, title, description?, html, css? }.", "input");
  const o = input as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !INPUT_KEYS.has(k));
  if (unknown.length) return refused("page.input", `Unknown field${unknown.length === 1 ? "" : "s"}: ${unknown.slice(0, 5).join(", ")}. A page has path, title, description, html and css.`, "input");
  if (typeof o.path !== "string") return refused("page.path", "path must be text, such as /holidays.", "path");
  const pathProblem = pagePathProblem(o.path);
  if (pathProblem) return refused("page.path", `The path is not allowed: ${pathProblem}.`, "path");
  if (typeof o.title !== "string") return refused("page.title", "title must be text.", "title");
  const origin = env.PUBLIC_ORIGIN?.trim();
  if (!origin) return refused("page.origin", ORIGIN_NOT_CONFIGURED, "publicOrigin");
  const r = await checkPage({ html: o.html, title: o.title, description: o.description, css: o.css }, { publicOrigin: origin, path: o.path });
  if (!r.ok) return r;
  // Escaping can make the output larger than the input (a ">" in text is
  // written "&gt;"). The sign-off shows the serialized HTML and CSS, capped
  // at 250 KiB per side (docs/public.md section 6), and the ticket row holds
  // the page and its document, so the output is bounded too.
  const bytes = (s: string) => new TextEncoder().encode(s).length;
  if (bytes(r.fragment) + bytes(r.css) > SERIALIZED_MAX_BYTES || bytes(r.document) > DOCUMENT_MAX_BYTES) {
    return refused("page.too-large", `The page is too large once written out: the HTML and CSS can be at most ${SERIALIZED_MAX_BYTES / 1024} KiB together after escaping (characters such as < > & and quotes take more room).`, "html");
  }
  return {
    ok: true,
    page: {
      path: o.path,
      url: new URL(o.path, new URL(origin).origin + "/").href,
      title: r.title,
      description: r.description,
      fragment: r.fragment,
      css: r.css,
      document: r.document,
      styleHash: r.styleHash,
      links: r.links,
      offSiteHosts: r.offSiteHosts,
      forms: r.forms,
      assetIds: r.assets,
    },
  };
}
