// The stand-in business site behind scripts/public-site.test.ts (see
// site-worker.jsonc). It forwards every request, unchanged and with its
// cookies, to env.SIGNOFF (the kernel's PublicSite entrypoint) and answers
// with a JSON envelope of what came back, read here inside workerd so the dev
// proxy and Node add nothing to the headers under test:
//   { status, headers: [[name, value], ...], setCookies, body (base64) }
// The kernel itself must drop the cookies (docs/public.md section 3), so this
// stand-in deliberately does not. The test sends every request as POST with
// the method to forward in x-test-method, so a HEAD still gets the envelope,
// and may set the client IP with x-test-ip (issue #78).
interface Env {
  SIGNOFF: Fetcher;
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const method = request.headers.get("x-test-method") ?? request.method;
    const headers = new Headers(request.headers);
    headers.delete("x-test-method");
    // Issue #78: the client IP a test wants the kernel to see. "none" sends
    // the request without one; absent leaves whatever the runtime set.
    const ip = request.headers.get("x-test-ip");
    headers.delete("x-test-ip");
    if (ip === "none") headers.delete("cf-connecting-ip");
    else if (ip !== null) headers.set("cf-connecting-ip", ip);
    const hasBody = method !== "GET" && method !== "HEAD";
    const res = await env.SIGNOFF.fetch(new Request(request.url, { method, headers, body: hasBody ? await request.arrayBuffer() : null, redirect: "manual" }));
    const body = new Uint8Array(await res.arrayBuffer());
    return Response.json({
      status: res.status,
      headers: [...res.headers],
      setCookies: res.headers.getSetCookie(),
      body: b64(body),
      seenPath: new URL(request.url).pathname,
      seenIp: request.headers.get("cf-connecting-ip"),
    });
  },
} satisfies ExportedHandler<Env>;
