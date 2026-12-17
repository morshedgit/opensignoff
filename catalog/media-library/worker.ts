// Media Import: copies images and files from a listed website into the
// workspace's Media (media.import). Media itself, with upload, search and
// delete, is the app's own screen; this plugin only brings files in.
import type { Plugin, PluginContext, MediaFile, JsonObject } from "@opensignoff/contract/v0";

type Scopes = "media.read" | "media.import";
type Ctx = PluginContext<Scopes>;

const clean = (s: unknown) => (typeof s === "string" ? s.trim() : "");
const size = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

async function allFiles(ctx: Ctx): Promise<MediaFile[]> {
  const out: MediaFile[] = [];
  let after: string | undefined;
  for (let i = 0; i < 20; i++) {
    const page = await ctx.env.MEDIA.list({ after, limit: 100 });
    out.push(...page.files);
    if (!page.next) break;
    after = page.next;
  }
  return out;
}

export default {
  actions: {
    async mediaStats(_input: Record<string, never>, ctx: Ctx): Promise<JsonObject> {
      const files = await allFiles(ctx);
      const imported = (ctx.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM imports").one().n as number) ?? 0;
      return { files: files.length, images: files.filter((f) => f.contentType.startsWith("image/")).length, imported };
    },
    async recentImports(_input: Record<string, never>, ctx: Ctx): Promise<JsonObject> {
      const rows = ctx.sql.exec<{ name: string; source: string; size: number; at: string }>("SELECT name, source, size, at FROM imports ORDER BY at DESC LIMIT 100").toArray()
        .map((r) => ({ name: r.name as string, source: r.source as string, size: size(r.size as number), at: r.at as string }));
      return { rows };
    },
    async importFile(input: { url: string; name?: string }, ctx: Ctx) {
      const url = input.url.trim();
      if (!/^https:\/\//i.test(url)) throw new Error("Use a direct https address.");
      // Bracket access: the validator once read "import (" after a dot as a dynamic import().
      const f = await ctx.env.MEDIA["import"]({ url, name: clean(input.name) || undefined });
      ctx.sql.exec("INSERT OR REPLACE INTO imports (file, name, source, size, at) VALUES (?, ?, ?, ?, ?)", f.id, f.name, (url.match(/^https:\/\/([^\/?#]+)/i)?.[1] ?? ""), f.size, new Date().toISOString());
      return { message: `Copied ${f.name} (${size(f.size)}) into Media. Find it in Media.`, id: f.id };
    },
  },
} satisfies Plugin<Scopes>;
