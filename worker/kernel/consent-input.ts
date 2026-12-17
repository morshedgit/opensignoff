// What consent calls may say, checked the same way wherever they come from:
// the app and the MCP client (consent.ts), a plugin's CRM.recordConsent and
// withdrawConsent (issue #342, consent.ts), and a preview's stand-in for
// them (preview.ts). Pure: no database, so a preview can use it without
// reaching the real CRM.
import { hasHidden } from "../../contract/v0/hidden.ts";

export type Channel = "email";
export type Purpose = "marketing";

export class ConsentInputError extends Error {}
export const bad = (m: string): never => {
  throw new ConsentInputError(m);
};

export const channelOf = (v: unknown): Channel => (v === "email" ? v : bad("channel must be email"));

// The exact statement the person agreed to, and the plugin's short name for
// where it came from (such as the hook's name).
export const CONSENT_TEXT_MAX = 1000;
export const CONSENT_SOURCE_MAX = 60;

export type PluginConsent = { contactId: string; channel: Channel; purpose: Purpose; source: string };
export type PluginAgreed = PluginConsent & { text: string };

// The kernel's words when a plugin's "agreed" is not recorded, shared with
// the preview's stand-in.
export const NO_ADDRESS = "This contact has no email address, so consent to marketing email has nothing to be recorded for.";
export const PLUGIN_NO_LIFT = "This contact asked to stop getting marketing email. A plugin cannot record that they agreed again: a person records it in the opensignoff app.";

const length = (s: string) => [...s].length;

// CRM.recordConsent's input (`text` given) or withdrawConsent's (no
// `text`). Every field is required; an unknown one is refused.
export function pluginConsentInput(input: unknown, withText: true): PluginAgreed;
export function pluginConsentInput(input: unknown, withText: false): PluginConsent;
export function pluginConsentInput(input: unknown, withText: boolean): PluginConsent | PluginAgreed {
  if (typeof input !== "object" || input === null || Array.isArray(input)) bad("input must be an object");
  const i = input as Record<string, unknown>;
  const keys = withText ? ["contactId", "channel", "purpose", "text", "source"] : ["contactId", "channel", "purpose", "source"];
  for (const k of Object.keys(i)) if (!keys.includes(k)) bad(`unknown field ${k}`);
  if (typeof i.contactId !== "string" || i.contactId === "" || i.contactId.length > 100) bad("contactId must be a contact id");
  const channel = channelOf(i.channel);
  if (i.purpose !== "marketing") bad("purpose must be marketing, the workspace's only purpose");
  if (typeof i.source !== "string" || i.source.trim() !== i.source || i.source === "" || length(i.source) > CONSENT_SOURCE_MAX || hasHidden(i.source)) {
    bad(`source must be 1 to ${CONSENT_SOURCE_MAX} characters on one line, with no hidden characters and no spaces at either end`);
  }
  const out: PluginConsent = { contactId: i.contactId as string, channel, purpose: "marketing", source: i.source as string };
  if (!withText) return out;
  // Newlines are kept: the text is recorded exactly as the person saw it.
  const text = i.text;
  if (typeof text !== "string" || text.trim() === "" || length(text) > CONSENT_TEXT_MAX || hasHidden(text.replace(/\r?\n/g, " "))) {
    bad(`text must be the exact statement the person agreed to: 1 to ${CONSENT_TEXT_MAX.toLocaleString("en-US")} characters, with no hidden characters`);
  }
  return { ...out, text: text as string };
}
