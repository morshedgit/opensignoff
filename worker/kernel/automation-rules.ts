// The pure rules of automations (issue #167, automations.ts): which declared
// message a prepared message is, whether a run was started the way the
// automation says and with the steps it approved, who a covered message may
// go to, and the bounds of a cap and an end date. No bindings, so
// scripts/automations.unit.test.ts runs them in Node.
import { AUTOMATION_BLANKS, type AutomationDefinition, type AutomationMessage, type AutomationTrigger } from "../../contract/v0/validate.ts";
import type { StoredContactMessage } from "./notify.ts";
import { DAY_MS } from "./time.ts";

// What started a workflow run, recorded by the kernel when the run starts
// (WORKFLOWS.start from an action, an event handler or a cron), never taken
// from the plugin. `contactId`: the contact the starting event names
// (a form submission, a contact event), when it names one.
export type RunTrigger = { kind: "action" | "event" | "cron"; name: string; contactId?: string; eventId?: string };
// Set on the stubs of one workflow call step (supervisor.ts). `steps` are
// the run's own steps, fixed when it started (an upgrade does not change a
// run already sleeping).
export type RunStep = { instanceId: string; workflow: string; step: number; action: string; trigger: RunTrigger | null; steps?: unknown[] };

export const MAX_DAILY_CAP = 100_000;
export const MAX_AUTOMATION_DAYS = 365;

export class AutomationInputError extends Error {}

// The entry recorded for a run an event handler starts.
export function eventEntry(event: { type: string; eventId?: string; payload?: unknown }): RunTrigger {
  const p = event.payload as { contactId?: unknown; value?: { contactId?: unknown } } | undefined;
  const contactId = typeof p?.contactId === "string" ? p.contactId : typeof p?.value?.contactId === "string" ? p.value.contactId : undefined;
  return { kind: "event", name: event.type, ...(contactId ? { contactId } : {}), ...(typeof event.eventId === "string" && event.eventId ? { eventId: event.eventId } : {}) };
}

// Why a covered send that an earlier row already holds is not made again
// (issue #194): kernel text that says how the earlier one ended. `byEvent`:
// the earlier row is another run started by the same event.
export function repeatReason(status: string, byEvent: boolean): string {
  const how = status === "sending" ? "already started sending this message to this contact" : status === "not_sent" ? "already tried to send this message to this contact and it did not go" : status === "ticketed" ? "already turned this message into a ticket for its own sign-off" : "already sent this message to this contact";
  return byEvent ? `The event that started this run was delivered more than once. An earlier run it started ${how}, so it was not sent again.` : `This step of the run ${how}, so it was not sent again.`;
}

export const triggerMatches = (declared: AutomationTrigger, run: RunTrigger | null): boolean => {
  if (!run) return false;
  const d = declared as Record<string, unknown>;
  return d[run.kind] === run.name;
};

// The run was started with the steps the approval covers (their timing is
// part of what was approved). A run started before an update keeps its old
// steps, so it is not covered by an approval of the new ones.
export const stepsMatch = (d: Pick<AutomationDefinition, "steps">, run: Pick<RunStep, "steps">): boolean => run.steps !== undefined && JSON.stringify(run.steps) === JSON.stringify(d.steps);

// A blank the kernel fills from its own records; values and contact.fields
// are written by the plugin, per person.
export const kernelBlanksOnly = (s: Pick<StoredContactMessage, "template">): boolean => !s.template || s.template.vars.every((v) => AUTOMATION_BLANKS.includes(v.name));

// Which declared message of this step the prepared message is, or -1. A
// plain message must be byte for byte a declared body and subject; a message
// written from a template (issue #159) must carry byte for byte a declared
// template, with only the kernel's blanks filled (the contact's name, the
// business), by the same renderer and checks as for a ticket.
export function matchMessage(declared: readonly AutomationMessage[], action: string, s: Pick<StoredContactMessage, "message" | "template">): number {
  const m = s.message;
  return declared.findIndex((d) => {
    if (d.action !== action || d.channel !== m.channel || d.messageClass !== m.messageClass) return false;
    if (d.template === undefined) return s.template === undefined && d.body === m.body && d.subject === m.subject;
    return s.template !== undefined && s.template.body === d.template.body && s.template.subject === d.template.subject && kernelBlanksOnly(s);
  });
}

// Who a covered message may go to (manager decision on PR #193): only the
// contact the starting event names, when it names one. Otherwise any one
// contact per run step and message (sendUnderAutomation holds that).
export function recipientProblem(run: Pick<RunStep, "trigger">, contactId: string): string | null {
  const bound = run.trigger?.contactId;
  return bound !== undefined && bound !== contactId ? "It goes to a contact other than the one the event that started the run is about" : null;
}

export function checkCap(v: unknown): number {
  if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > MAX_DAILY_CAP) throw new AutomationInputError(`dailyCap must be a whole number from 1 to ${MAX_DAILY_CAP.toLocaleString("en-US")}`);
  return v as number;
}

// An ISO date ("2027-03-31", the end of that day UTC) or date-time, after now
// and at most MAX_AUTOMATION_DAYS ahead.
export function checkEndsAt(v: unknown, now = Date.now()): string {
  if (typeof v !== "string" || v.length > 40) throw new AutomationInputError("endsAt must be a date such as 2027-03-31 or an ISO date-time");
  const t = /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T23:59:59.999Z`) : Date.parse(v);
  if (!Number.isFinite(t)) throw new AutomationInputError("endsAt must be a date such as 2027-03-31 or an ISO date-time");
  if (t <= now) throw new AutomationInputError("endsAt must be in the future");
  if (t > now + MAX_AUTOMATION_DAYS * DAY_MS) throw new AutomationInputError(`endsAt must be at most ${MAX_AUTOMATION_DAYS} days from now`);
  return new Date(t).toISOString();
}
