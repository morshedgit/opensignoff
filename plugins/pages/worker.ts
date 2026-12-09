// pages: the first-party plugin for web pages on the business's own website
// (docs/public.md section 9a). It is written on the same contract as any
// generated plugin: imports are type-only, it has no network, and it reaches
// the kernel only through the PAGES stub its scopes grant.
//
// Drafts live in the plugin's own SQLite, one row per saved version, so every
// earlier version can be checked and published again (roll back). The kernel
// owns everything public: it checks and serializes the HTML (refusing, never
// stripping), queues every publish for sign-off with the rendered page and the
// diff, serves the approved bytes, and renders and handles the two forms
// declared in manifest.json. No code here runs on a visitor's request: a form
// submission is written by the kernel (contact, timeline entry, consent
// record) and announced with the form's event.
//
// Action input arrives already checked against the manifest's inputSchema.
// It was typed by a person or an AI client and is stored as data only.
import type { JsonObject, Plugin, PluginContext, PublishProblem } from "@opensignoff/contract/v0";

type Scopes = "pages.publish" | "forms.collect" | "events.emit";
type Ctx = PluginContext<Scopes>;

type DraftRow = {
  path: string;
  version: number;
  title: string;
  description: string | null;
  html: string;
  css: string | null;
  forms: string;
  saved_at: string;
  saved_by: string | null;
};

type Problem = { code: string; message: string; where: string };

// The forms a draft places, for the drafts list. The kernel's sanitizer is
// the authority on what the HTML may hold; this is only a label.
function placedForms(html: string): string[] {
  const ids = new Set<string>();
  for (const m of html.matchAll(/<os-form\s+ref="([a-z][a-z0-9-]{0,39})"/g)) ids.add(m[1]);
  return [...ids].sort();
}

function draftAt(ctx: Ctx, path: string, version?: number): DraftRow | null {
  const rows =
    version === undefined
      ? ctx.sql.exec<DraftRow>("SELECT * FROM draft_versions WHERE path = ? ORDER BY version DESC LIMIT 1", path).toArray()
      : ctx.sql.exec<DraftRow>("SELECT * FROM draft_versions WHERE path = ? AND version = ?", path, version).toArray();
  return rows[0] ?? null;
}

function noDraft(path: string, version?: number): { ok: false; problems: Problem[] } {
  return {
    ok: false,
    problems: [
      version === undefined
        ? { code: "draft.unknown", message: `There is no draft at ${path}. Save one with saveDraft first.`, where: "path" }
        : { code: "draft.version-unknown", message: `The draft at ${path} has no version ${version}. getDraft lists its versions.`, where: "version" },
    ],
  };
}

function pageInput(d: DraftRow) {
  return {
    path: d.path,
    title: d.title,
    ...(d.description !== null ? { description: d.description } : {}),
    html: d.html,
    ...(d.css !== null ? { css: d.css } : {}),
  };
}

const problemsOf = (ps: readonly PublishProblem[]): Problem[] => ps.map((p) => ({ code: p.code, message: p.message, where: p.where }));

async function livePaths(ctx: Ctx): Promise<Map<string, { title: string; publishedAt: string }>> {
  const live = await ctx.env.PAGES.list();
  return new Map(live.map((p) => [p.path, { title: p.title, publishedAt: p.publishedAt }]));
}

export default {
  actions: {
    saveDraft(input: { path: string; title: string; description?: string; html: string; css?: string }, ctx: Ctx) {
      const last = draftAt(ctx, input.path);
      const description = input.description ?? null;
      const css = input.css ?? null;
      const forms = placedForms(input.html);
      // Saving the same content again keeps the current version.
      if (last && last.title === input.title && last.description === description && last.html === input.html && last.css === css) {
        return { path: input.path, version: last.version, forms, unchanged: true };
      }
      const version = (last?.version ?? 0) + 1;
      ctx.sql.exec(
        "INSERT INTO draft_versions (path, version, title, description, html, css, forms, saved_at, saved_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        input.path,
        version,
        input.title,
        description,
        input.html,
        css,
        JSON.stringify(forms),
        new Date().toISOString(),
        ctx.actor?.userId ?? null,
      );
      return { path: input.path, version, forms, unchanged: false };
    },

    async listDrafts(input: { limit?: number }, ctx: Ctx) {
      const rows = ctx.sql
        .exec<DraftRow>(
          "SELECT d.* FROM draft_versions d WHERE d.version = (SELECT MAX(version) FROM draft_versions WHERE path = d.path) ORDER BY d.saved_at DESC, d.path LIMIT ?",
          input.limit ?? 50,
        )
        .toArray();
      const live = await livePaths(ctx);
      return {
        rows: rows.map((d) => ({
          path: d.path,
          title: d.title,
          version: d.version,
          forms: (JSON.parse(d.forms) as string[]).join(", "),
          status: live.has(d.path) ? "live" : "draft",
          updatedAt: d.saved_at,
        })),
      };
    },

    async getDraft(input: { path: string; version?: number }, ctx: Ctx) {
      const d = draftAt(ctx, input.path, input.version);
      if (!d) return noDraft(input.path, input.version);
      const versions = ctx.sql
        .exec<{ version: number; title: string; saved_at: string; saved_by: string | null }>("SELECT version, title, saved_at, saved_by FROM draft_versions WHERE path = ? ORDER BY version DESC", input.path)
        .toArray()
        .map((v) => ({ version: v.version, title: v.title, savedAt: v.saved_at, savedBy: v.saved_by }));
      const requests = ctx.sql
        .exec<{ approval_id: string; version: number; requested_at: string; requested_by: string | null }>(
          "SELECT approval_id, version, requested_at, requested_by FROM publish_requests WHERE path = ? ORDER BY requested_at DESC LIMIT 20",
          input.path,
        )
        .toArray()
        .map((r) => ({ approvalId: r.approval_id, version: r.version, requestedAt: r.requested_at, requestedBy: r.requested_by }));
      const live = (await livePaths(ctx)).get(input.path) ?? null;
      return {
        ok: true,
        draft: { ...pageInput(d), version: d.version, forms: JSON.parse(d.forms) as string[], savedAt: d.saved_at, savedBy: d.saved_by },
        versions,
        live,
        publishRequests: requests,
      };
    },

    async checkDraft(input: { path: string; version?: number }, ctx: Ctx): Promise<JsonObject> {
      const d = draftAt(ctx, input.path, input.version);
      if (!d) return noDraft(input.path, input.version);
      const r = await ctx.env.PAGES.check(pageInput(d));
      if (!r.ok) return { ok: false, version: d.version, problems: problemsOf(r.problems) };
      return { ok: true, version: d.version, previewId: r.previewId, previewPath: `/api/pages/preview/p/${r.previewId}`, html: r.html };
    },

    async requestPublish(input: { path: string; version?: number }, ctx: Ctx): Promise<JsonObject> {
      const d = draftAt(ctx, input.path, input.version);
      if (!d) return noDraft(input.path, input.version);
      const r = await ctx.env.PAGES.requestPublish(pageInput(d));
      if ("ok" in r) return { ok: false, version: d.version, problems: problemsOf(r.problems) };
      ctx.sql.exec(
        "INSERT INTO publish_requests (approval_id, path, version, requested_at, requested_by) VALUES (?, ?, ?, ?, ?)",
        r.approvalId,
        d.path,
        d.version,
        new Date().toISOString(),
        ctx.actor?.userId ?? null,
      );
      return { ok: true, version: d.version, status: r.status, approvalId: r.approvalId };
    },

    async unpublish(input: { path: string }, ctx: Ctx): Promise<JsonObject> {
      // The kernel's own unpublish (the shell's Pages view and MCP
      // unpublish_page) is for Owners and Marketers; this action keeps the
      // same rule, although any workspace user may run a plugin action. An
      // allowlist: a call with no actor (not run by a signed-in person) is
      // refused too.
      const role = ctx.actor?.role;
      if (role !== "owner" && role !== "marketer") {
        return { ok: false, problems: [{ code: "role.not-allowed", message: "Only an Owner or a Marketer can take a page down.", where: "actor" }] };
      }
      const live = await livePaths(ctx);
      if (!live.has(input.path)) {
        return { ok: false, problems: [{ code: "page.not-live", message: `This plugin has no live page at ${input.path}.`, where: "path" }] };
      }
      // The kernel checks the role again (issue #109); pass its refusal on.
      const refused = await ctx.env.PAGES.unpublish(input.path);
      if (refused) return { ok: false, problems: problemsOf(refused.problems) };
      return { ok: true, path: input.path };
    },
  },
} satisfies Plugin<Scopes>;
