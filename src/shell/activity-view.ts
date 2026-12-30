// Activity (issue #261, docs/shell.md section 3d): work that goes on after a
// tap, one record each (docs/kernel.md section 24): emails under an approval,
// workflow runs, longer plugin work, approvals waiting.
//
// - ActivityView is the Activity screen (#/activity), newest first.
// - activityLine is the short status a row shows for its item.
// - ActivityPoller asks the kernel again at a modest rate, only while
//   something moves (queued or running), and never while the page is hidden.
//   It changes the parts that show activity by their ids and never draws the
//   whole page again, so a half-typed form is left as it is.
//
// Titles and messages can quote a plugin or a person: they are text, with
// hidden characters shown as markers.
import { homeTabs } from "./home-view.ts";
import type { ActivityInfo, ActivityNotice, ActivitySummary, KernelClient } from "./client.ts";
import { errorBox, errorMessages } from "./common.ts";
import { h, hOn, type VNode } from "./vdom.ts";
import { lines, screen } from "./arrange.ts";
import { pluginLabel } from "./names.ts";
import { reveal } from "./visible.ts";

const one = (s: string) => reveal(s, { newlines: false });

const STATE_LABEL: Record<ActivityInfo["state"], string> = { queued: "Queued", running: "Running", waiting: "Waiting", done: "Done", failed: "Failed" };
export const moving = (e: Pick<ActivityInfo, "state">) => e.state === "queued" || e.state === "running";

// "Running: 40 of 240, Importing rows" (the message carries the numbers
// when the kernel wrote it: "3 of 5 sent, the rest tomorrow").
export function activityLine(e: ActivityInfo): string {
  const parts: string[] = [];
  const message = e.message === null ? "" : one(e.message);
  const counted = e.done !== null && e.total !== null ? `${e.done} of ${e.total}` : e.done !== null ? `${e.done} done` : "";
  if (counted && !message.includes(counted)) parts.push(counted);
  if (message) parts.push(message);
  return `${STATE_LABEL[e.state]}${parts.length ? `: ${parts.join(", ")}` : ""}`;
}

// The status a store row shows for its thing: the newest record for it,
// or an empty line (the element is always there, so a poll can fill it).
export function rowActivity(thingId: string, entries: readonly ActivityInfo[] | null): VNode {
  const e = entries?.find((x) => x.item === thingId);
  return h(
    "div",
    { id: `activity-${thingId}`, class: e ? `row-activity ${e.state}` : "row-activity", role: e?.state === "failed" ? "alert" : "status", "aria-live": "polite" },
    e ? activityLine(e) : null,
  );
}

// Times are the kernel's, in UTC, and say so.
const when = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

export class ActivityView {
  readonly #client: KernelClient;

  constructor(client: KernelClient) {
    this.#client = client;
  }

  async render(): Promise<VNode> {
    let r: { activity: readonly ActivityInfo[]; running: number };
    try {
      r = await this.#client.listActivity();
    } catch (err) {
      return h("section", {}, h("h1", {}, "Home"), homeTabs("activity"), errorBox("Could not load the activity.", errorMessages(err)));
    }
    return screen("activity", { class: "activity" }, {
      title: h("h1", {}, "Home"),
      tabs: homeTabs("activity"),
      intro: h("p", { class: "muted" }, "What is running now and what finished in the last 7 days. It updates by itself."),
      list: this.list(r.activity),
    });
  }

  // The list, by its id: a poll puts a new one in its place.
  list(entries: readonly ActivityInfo[]): VNode {
    if (!entries.length) return h("div", { id: "activity-list" }, h("p", { class: "muted" }, "Nothing is running, and nothing finished in the last 7 days."));
    return h(
      "div",
      { id: "activity-list" },
      lines("activity", "list", entries.map((e) => ({ title: one(e.title), text: [activityLine(e), e.plugin ? `. Plugin ${pluginLabel(e.plugin) ?? "unknown"}` : null], when: h("time", { datetime: e.startedAt }, when(e.startedAt)), tone: e.state === "failed" ? "bad" : e.state === "done" ? "good" : "wait", href: e.link })), h(
        "table",
        {},
        h("thead", {}, h("tr", {}, h("th", {}, "Started"), h("th", {}, "What"), h("th", {}, "State"), h("th", {}, "Progress"), h("th", {}, ""))),
        h(
          "tbody",
          {},
          entries.map((e) =>
            h(
              "tr",
              { id: `work-${e.id.replace(/[^A-Za-z0-9_-]/g, "-")}`, class: `work-${e.state}` },
              h("td", {}, h("time", { datetime: e.startedAt }, when(e.startedAt))),
              h("td", {}, h("strong", {}, one(e.title)), e.plugin ? h("small", { class: "muted" }, ` plugin ${pluginLabel(e.plugin) ?? "unknown"}`) : null),
              h("td", {}, h("span", { class: `state ${e.state}` }, STATE_LABEL[e.state])),
              h("td", { role: e.state === "failed" ? "alert" : null }, e.done !== null && e.total !== null ? `${e.done} of ${e.total}` : null, e.message ? h("div", { class: e.state === "failed" ? "bad small" : "muted small" }, one(e.message)) : null),
              h("td", {}, e.link ? h("a", { href: e.link }, "Open") : null),
            ),
          ),
        ),
      )),
    );
  }
}

// Notices about work this person started that ended, at the top of every
// page until dismissed. The region is always there, so a poll can fill it.
export function noticesRegion(notices: readonly ActivityNotice[], dismiss: (id: string) => void | Promise<void>): VNode {
  return h(
    "div",
    { id: "activity-notices", "aria-live": "polite" },
    notices.map((n) =>
      h(
        "div",
        { class: /^Failed/.test(n.title) ? "notice error" : "notice ok", role: /^Failed/.test(n.title) ? "alert" : "status", id: `notice-${n.id}` },
        h("strong", {}, one(n.title)),
        n.body ? h("p", {}, one(n.body)) : null,
        h("p", {}, h("a", { href: "#/activity" }, "Activity"), " ", hOn("button", { type: "button", class: "small", id: `notice-dismiss-${n.id}` }, { click: () => dismiss(n.id), busy: "Dismissing…" }, "Dismiss")),
      ),
    ),
  );
}

export type Timer = (ms: number, run: () => void) => () => void;

export type PollerOptions = {
  client: KernelClient;
  // Whether the page is shown (document.visibilityState). A hidden page is
  // not polled; the app kicks the poller when it is shown again.
  visible: () => boolean;
  // Whether the page now shown holds records by item or the Activity list,
  // so a tick reads the list too, and not only the summary.
  // What the page shows: the whole list (the Activity screen), the status of
  // these store things (a store list), or nothing.
  wantsList: () => "all" | readonly string[] | null;
  // What the tick read: the summary always, the list when wanted.
  apply: (summary: ActivitySummary, list: readonly ActivityInfo[] | null) => void;
  after: Timer;
  intervalMs?: number;
};

export const POLL_MS = 5000;

// Polls while something moves: queued or running work, never only waiting
// work (an approval, the daily limit) and never a hidden page.
export class ActivityPoller {
  readonly #o: PollerOptions;
  #cancel: (() => void) | null = null;
  #ticking = false;

  constructor(o: PollerOptions) {
    this.#o = o;
  }

  get scheduled(): boolean {
    return this.#cancel !== null;
  }

  // After a render: keep polling if something moves, else stop.
  watch(movingNow: boolean): void {
    if (movingNow) this.#schedule();
    else this.stop();
  }

  // Something was just started (or the page is shown again): ask soon.
  kick(): void {
    this.stop();
    this.#schedule(Math.min(1000, this.#o.intervalMs ?? POLL_MS));
  }

  stop(): void {
    this.#cancel?.();
    this.#cancel = null;
  }

  #schedule(ms = this.#o.intervalMs ?? POLL_MS): void {
    if (this.#cancel) return;
    this.#cancel = this.#o.after(ms, () => {
      this.#cancel = null;
      void this.tick();
    });
  }

  #listFor(want: "all" | readonly string[] | null): Promise<readonly ActivityInfo[] | null> {
    if (want === null || (want !== "all" && want.length === 0)) return Promise.resolve(want === null ? null : []);
    return this.#o.client.listActivity(want === "all" ? undefined : want).then((r) => r.activity);
  }

  // One poll. Public so tests can drive it without a clock.
  async tick(): Promise<void> {
    // A tick run by hand replaces the one waiting on the timer.
    this.stop();
    if (this.#ticking || !this.#o.visible()) return;
    this.#ticking = true;
    let again = false;
    try {
      const [summary, list] = await Promise.all([this.#o.client.activitySummary(), this.#listFor(this.#o.wantsList())]);
      this.#o.apply(summary, list);
      again = summary.moving > 0 || (list ?? []).some(moving);
    } catch {
      // The next render tries again.
    } finally {
      this.#ticking = false;
    }
    if (again) this.#schedule();
  }
}
