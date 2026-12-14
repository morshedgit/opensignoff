// Issue #307: the example flow from the issue, shared by the unit test and
// the kernel test. Sign-up, email X; after 2 days, if they did not engage,
// send again; day 4, again; day 5, send the offer.
import type { Flow } from "../../contract/v0/flow.ts";

export const mail = (subject: string) => ({ subject, html: `<p>Hi {{first_name|there}}, ${subject}</p>`, text: `Hi {{first_name|there}}, ${subject}` });

export const EXAMPLE: Flow = {
  steps: [
    { id: "welcome", send: mail("welcome"), next: "two-days" },
    { id: "two-days", wait: "2 days", next: "engaged" },
    { id: "engaged", if: { event: "email.clicked", since: "welcome", thisFlow: true }, then: "done", else: "again" },
    { id: "again", send: mail("a reminder"), next: "back" },
    { id: "back", loop: "two-days", max: 1, next: "one-day" },
    { id: "one-day", wait: "1 day", next: "engaged-still" },
    { id: "engaged-still", if: { event: "email.clicked", since: "welcome", thisFlow: true }, then: "done", else: "offer" },
    { id: "offer", send: mail("the offer"), next: "done" },
    { id: "done", end: true },
  ],
};
