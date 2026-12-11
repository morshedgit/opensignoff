// The pure rules of automations (issue #167, automations.ts): which declared
// message a prepared message is, whether a run was started the way the
// automation says, and the bounds of a cap and an end date. No bindings, so
// scripts/automations.unit.test.ts runs them in Node.
import type { AutomationMessage, AutomationTrigger } from "../../contract/v0/validate.ts";
import type { StoredContactMessage } from "./notify.ts";
import { DAY_MS } from "./time.ts";

// What started a workflow run, recorded by the kernel when the run starts
// (WORKFLOWS.start from an action, an event handler or a cron), never taken
// from the plugin.
export type RunTrigger = { kind: "action" | "event" | "cron"; name: string };
// Set on the stubs of one workflow call step (supervisor.ts).
export type RunStep = { instanceId: string; workflow: string; step: number; action: string; trigger: RunTrigger | null };

export const MAX_DAILY_CAP = 100_000;
export const MAX_AUTOMATION_DAYS = 365;

export class AutomationInputError extends Error {}

export const triggerMatches = (declared: AutomationTrigger, run: RunTrigger | null): boolean => {
  if (!run) return false;
  const d = declared as Record<string, unknown>;
  return d[run.kind] === run.name;
};

// Which declared message of this step the prepared message is, or -1. A
// plain message must be byte for byte a declared body and subject; a message
// written from a template (issue #159) must carry byte for byte a declared
// template, and no blank may have been filled from the plugin's `values`
// (text the plugin writes per person always gets its own ticket). The
// kernel's blanks (the contact's name, the business) are filled when the
// message is prepared, by the same renderer and checks as for a ticket.
export function matchMessage(declared: readonly AutomationMessage[], action: string, s: Pick<StoredContactMessage, "message" | "template">): number {
  const m = s.message;
  return declared.findIndex((d) => {
    if (d.action !== action || d.channel !== m.channel || d.messageClass !== m.messageClass) return false;
    if (d.template === undefined) return s.template === undefined && d.body === m.body && d.subject === m.subject;
    return s.template !== undefined && s.template.body === d.template.body && s.template.subject === d.template.subject && !s.template.vars.some((v) => v.source === "plugin");
  });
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
