// One person's run through a flow (issue #307, docs/kernel.md section 30),
// with the durable parts given from outside: the kernel runs it inside a
// Cloudflare Workflow (flows.ts: step.do and step.sleep), the unit tests with
// a fake clock. No imports from the runtime, so plain Node tests run it.
//
// Before every step the run asks whether it must stop (an exit: the person
// unsubscribed or withdrew, bounced, was deleted, the approval ended, or an
// exit event the flow declares). A wait is a durable sleep. A send happens
// once per step pass: its durable step is named after the pass, and the
// kernel's send row is unique on item, step pass, person and triggering
// event. The run never sends more emails than the card's maximum.
import { flowLimits, loopTarget, waitMs, type FlowCondition, type FlowTagAction, type FrozenFlowEmail, type FrozenFlowSteps } from "../../contract/v0/flow.ts";

export type FlowIO = {
  // A durable step: its result is kept, so a replay returns it again
  // without running `fn`.
  once<T>(name: string, fn: () => Promise<T>): Promise<T>;
  sleep(name: string, ms: number): Promise<void>;
  // The time now, as ISO text (called inside `once`).
  now(): string;
  // Why the run must stop before step `step`, or null. `since`: when the
  // run started (for the flow's own exit events).
  stopReason(step: string, since: string): Promise<string | null>;
  // Sends the step's email for this pass ("again#2").
  send(step: { id: string; send: FrozenFlowEmail }, pass: string): Promise<void>;
  // Adds/removes tags on the run's contact.
  tag?(action: FlowTagAction): Promise<void>;
  // Whether a condition holds; `since` is when the step it names last ran,
  // or `sinceOf` resolves per-event `since` for compound (all/any/not) conditions.
  holds(c: FlowCondition, since: string, sinceOf?: (stepId?: string) => string): Promise<boolean>;
};

export type FlowOutcome = { outcome: "done"; sent: number } | { outcome: "exited"; step: string; reason: string; sent: number };

export async function walkFlow(flow: FrozenFlowSteps, io: FlowIO): Promise<FlowOutcome> {
  const limits = flowLimits(flow);
  if (!limits) return { outcome: "exited", step: flow.steps[0]?.id ?? "", reason: "the flow is too intricate to count", sent: 0 };
  const byId = new Map(flow.steps.map((s) => [s.id, s]));
  const started = await io.once("started", async () => io.now());
  const lastRan = new Map<string, string>();
  const passes = new Map<string, number>();
  const loops = new Map<string, number>();
  let sent = 0;
  let cur = flow.steps[0].id;
  for (let n = 1; ; n++) {
    const s = byId.get(cur)!;
    if (n > limits.maxSteps) return { outcome: "exited", step: cur, reason: "the run took more steps than the approved flow allows", sent };
    const pass = (passes.get(cur) ?? 0) + 1;
    passes.set(cur, pass);
    const tag = `${n} ${cur}#${pass}`;
    const check = await io.once(`check ${tag}`, async () => ({ at: io.now(), stop: await io.stopReason(cur, started) }));
    if (check.stop !== null) return { outcome: "exited", step: cur, reason: check.stop, sent };
    lastRan.set(cur, check.at);
    if ("end" in s) return { outcome: "done", sent };
    if ("send" in s) {
      if (sent >= limits.maxEmails) return { outcome: "exited", step: cur, reason: "the run reached the most emails the card allows", sent };
      await io.once(`send ${tag}`, () => io.send(s, `${cur}#${pass}`));
      sent++;
      cur = s.next;
    } else if ("wait" in s) {
      await io.sleep(`wait ${tag}`, waitMs(s.wait)!);
      cur = s.next;
    } else if ("tag" in s) {
      await io.once(`tag ${tag}`, async () => {
        if (io.tag) await io.tag(s.tag);
      });
      cur = s.next;
    } else if ("if" in s) {
      const c = s.if;
      const sinceOf = (stepId?: string) => (stepId !== undefined ? (lastRan.get(stepId) ?? started) : started);
      const since = "event" in c ? sinceOf(c.since) : started;
      const yes = await io.once(`if ${tag}`, () => io.holds(c, since, sinceOf));
      cur = yes ? s.then : s.else;
    } else {
      const done = loops.get(cur) ?? 0;
      const t = loopTarget(s, done);
      if (t.back) loops.set(cur, done + 1);
      cur = t.to;
    }
  }
}
