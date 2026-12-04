// The test Worker behind scripts/page-sanitizer.test.ts (see page-worker.jsonc).
//   POST /check     [{ input, opts }, ...] -> the checkPage result of each case
//   POST /rewriter  the events HTMLRewriter reports for one HTML string, the
//                   evidence for the parser choice in page-sanitizer.ts
import { checkPage, type PageInput, type PageOptions } from "../../worker/kernel/page-sanitizer.ts";

async function rewriterEvents(html: string): Promise<string[]> {
  const events: string[] = [];
  const rw = new HTMLRewriter()
    .on("*", {
      element(el) {
        const attrs = [...el.attributes].map(([k, v]) => ` ${k}=${JSON.stringify(v)}`).join("");
        events.push(`start ${el.tagName}${attrs}`);
        try {
          el.onEndTag((e) => {
            events.push(`end ${e.name}`);
          });
        } catch {
          events.push(`void ${el.tagName}`);
        }
      },
    })
    .onDocument({
      doctype(d) {
        events.push(`doctype ${d.name}`);
      },
      comments(c) {
        events.push(`comment ${JSON.stringify(c.text)}`);
      },
      text(t) {
        if (t.text) events.push(`text ${JSON.stringify(t.text)}`);
      },
    });
  await rw.transform(new Response(html)).text();
  // Text arrives in chunks; join neighbouring ones so the events are stable.
  return events.reduce<string[]>((out, e) => {
    const last = out[out.length - 1];
    if (last?.startsWith("text ") && e.startsWith("text ")) out[out.length - 1] = `text ${JSON.stringify(JSON.parse(last.slice(5)) + JSON.parse(e.slice(5)))}`;
    else out.push(e);
    return out;
  }, []);
}

export default {
  async fetch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (req.method === "POST" && path === "/check") {
      const cases = await req.json<{ input: PageInput; opts: PageOptions }[]>();
      const out = [];
      for (const c of cases) out.push(await checkPage(c.input, c.opts));
      return Response.json(out);
    }
    if (req.method === "POST" && path === "/rewriter") return Response.json(await rewriterEvents(await req.text()));
    return new Response("not found", { status: 404 });
  },
};
