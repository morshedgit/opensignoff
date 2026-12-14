// Issue #307: the example flow from the issue, shared by the unit test and
// the kernel test. Sign-up, email X; after 2 days, if they did not engage,
// send again; day 4, again; day 5, send the offer.
import type { Flow, FlowEmail, FrozenFlowSteps } from "../../contract/v0/flow.ts";

export const mail = (subject: string): FlowEmail => ({ subject, html: `<p>Hi {{first_name|there}}, ${subject}</p>`, text: `Hi {{first_name|there}}, ${subject}` });

// The three templates' copy, by the name the flow gives each.
export const COPY = { welcome: mail("welcome"), again: mail("a reminder"), offer: mail("the offer") };

// The flow as a plugin writes it: each send step names a template item.
export function exampleFlow(t: { welcome: string; again: string; offer: string } = { welcome: "t-welcome", again: "t-again", offer: "t-offer" }): Flow {
  return {
    steps: [
      { id: "welcome", send: { template: t.welcome }, next: "two-days" },
      { id: "two-days", wait: "2 days", next: "engaged" },
      { id: "engaged", if: { event: "email.clicked", since: "welcome", thisFlow: true }, then: "done", else: "again" },
      { id: "again", send: { template: t.again }, next: "back" },
      { id: "back", loop: "two-days", max: 1, next: "one-day" },
      { id: "one-day", wait: "1 day", next: "engaged-still" },
      { id: "engaged-still", if: { event: "email.clicked", since: "welcome", thisFlow: true }, then: "done", else: "offer" },
      { id: "offer", send: { template: t.offer }, next: "done" },
      { id: "done", end: true },
    ],
  };
}

export const EXAMPLE = exampleFlow();

// The flow as the kernel freezes it at the ask: each template's copy in its
// step. `copy` maps a template id to its email.
export function freeze(flow: Flow, copy: Record<string, FlowEmail>): FrozenFlowSteps {
  return { ...flow, steps: flow.steps.map((s) => ("send" in s ? { ...s, send: { template: s.send.template, ...copy[s.send.template] } } : s)) };
}

export const FROZEN = freeze(EXAMPLE, { "t-welcome": COPY.welcome, "t-again": COPY.again, "t-offer": COPY.offer });
