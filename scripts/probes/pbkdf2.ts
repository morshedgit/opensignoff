// PBKDF2 iteration probe for the deployed Workers runtime (docs/deploy.md
// section 6). The kernel hashes passwords with 100,000 iterations
// (worker/kernel/identity.ts), which docs/kernel.md calls the most the
// deployed runtime accepts; the local runtime accepts more. This Worker is
// deployed on its own, under its own name, run against and then deleted. It
// has no bindings and no secrets and hashes a fixed input only.
//
//   GET /?iterations=100000  ->  { iterations, ok, ms } or { iterations, ok: false, error }
export default {
  async fetch(request: Request): Promise<Response> {
    const n = Number(new URL(request.url).searchParams.get("iterations") ?? "100000");
    if (!Number.isInteger(n) || n < 1 || n > 1_000_000) return Response.json({ error: "iterations must be an integer from 1 to 1000000" }, { status: 400 });
    try {
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("probe"), "PBKDF2", false, ["deriveBits"]);
      const start = Date.now();
      await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new Uint8Array(16), iterations: n }, key, 256);
      return Response.json({ iterations: n, ok: true, ms: Date.now() - start });
    } catch (err) {
      const e = err as { name?: string; message?: string };
      return Response.json({ iterations: n, ok: false, error: `${e?.name}: ${e?.message}` });
    }
  },
};
