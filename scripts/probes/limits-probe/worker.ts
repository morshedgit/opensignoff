// Probe for issue #15. A bounded loop, not a clock loop: on deployed Workers
// the clock does not advance during synchronous code, so a loop that waits
// for Date.now() would only stop at the platform's own CPU limit.
export default {
  actions: {
    quick() { return { ok: true }; },
    // o.n iterations of arithmetic. Reports n and the elapsed time as seen by
    // the plugin (which may read 0 on a deployed Worker).
    burn(input: any) {
      const n = Number(input.o?.n ?? 0);
      const t = Date.now();
      let x = 0;
      for (let i = 0; i < n; i++) x = (x * 31 + i) % 1000003;
      return { n, x, ms: Date.now() - t };
    },
    // o.count stub calls: each one is a subrequest.
    async spam(input: any, ctx: any) {
      const count = Number(input.o?.count ?? 0);
      let done = 0;
      for (let i = 0; i < count; i++) {
        await ctx.env.CRM.findContacts({ email: "nobody@example.test" });
        done++;
      }
      return { done };
    },
  },
};
