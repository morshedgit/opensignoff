// Phone numbers in full international form (E.164, issue #183).
//
// The kernel writes and looks up every phone number in one form, "+" and the
// digits (country code first), so a suppression, a do-not-contact entry or a
// consent for "+15551230100" is the same number as a contact written as
// "(555) 123-0100". Rules, hand-written (no dependency):
//
// - spaces, dots, dashes and parentheses are dropped;
// - a leading "+" keeps the number; a leading "00" becomes "+";
// - anything else is a national number: the workspace's default country
//   calling code (an Owner setting, `phone_settings`) is put in front, and one
//   leading trunk "0" is dropped first;
// - the digits after "+" are 7 to 15, the first one not 0.
//
// There is no default country. Until the Owner sets one, a number written
// without "+" or "00" cannot be put in full form: a contact may still keep it
// as typed (the old rule), but it is not an SMS address, so it cannot be
// suppressed, consented to or listed, and no text message can go to it.
// `phoneForms` lists the forms the same number may already be stored in
// (before this rule, or before the country was set), so lookups match every
// one of them and no stored row has to be rewritten (docs/kernel.md
// section 17).
import type { KernelEnv } from "./env.ts";
import { database } from "./schema.ts";

export class PhoneSettingsError extends Error {}

export type PhoneParts = { e164: string | null; local: string };

const strip = (s: string) => s.trim().replace(/[\s().-]/g, "");
const INTERNATIONAL = /^[1-9][0-9]{6,14}$/;

// The country calling code as "1" to "999" (no "+"), or null when it is not
// one. Accepts "+44" and "44".
export function normalizeCountryCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const m = /^\+?([1-9][0-9]{0,2})$/.exec(strip(raw));
  return m ? m[1]! : null;
}

// null: not a phone number. `e164` is null when the number is national and no
// default country is given; `local` is then the number as typed (stripped).
export function parsePhone(phone: unknown, defaultCode: string | null = null): PhoneParts | null {
  if (typeof phone !== "string") return null;
  const p = strip(phone);
  const inter = /^\+[0-9]+$/.test(p) ? p.slice(1) : /^00[0-9]+$/.test(p) ? p.slice(2) : null;
  if (inter !== null) return INTERNATIONAL.test(inter) ? { e164: `+${inter}`, local: p } : null;
  if (!/^[0-9]{7,15}$/.test(p)) return null;
  if (defaultCode === null) return { e164: null, local: p };
  const full = `${defaultCode}${p.startsWith("0") ? p.slice(1) : p}`;
  return INTERNATIONAL.test(full) ? { e164: `+${full}`, local: p } : { e164: null, local: p };
}

// The one form to store: full international when it can be, else as typed.
export function normalizePhone(phone: unknown, defaultCode: string | null = null): string | null {
  const parts = parsePhone(phone, defaultCode);
  return parts === null ? null : (parts.e164 ?? parts.local);
}

// Every form a row for this number may be stored in, the full form first.
// The national forms need the default country.
export function phoneForms(phone: unknown, defaultCode: string | null = null): string[] {
  const parts = parsePhone(phone, defaultCode);
  if (parts === null) return [];
  const out = new Set<string>();
  if (parts.e164 !== null) {
    const digits = parts.e164.slice(1);
    out.add(parts.e164).add(digits).add(`00${digits}`);
    if (defaultCode !== null && digits.startsWith(defaultCode)) {
      const national = digits.slice(defaultCode.length);
      out.add(national).add(`0${national}`);
    }
  }
  out.add(parts.local);
  return [...out];
}

// The full forms a number may mean. A national number that already starts
// with the default code (typed without + or 00) may be that code written
// twice by mistake, or the full number without its +: both are candidates, so
// a list entry for either one still stops it.
export function e164Candidates(phone: unknown, defaultCode: string | null = null): string[] {
  const parts = parsePhone(phone, defaultCode);
  if (parts === null) return [];
  const out: string[] = [];
  if (parts.e164 !== null) out.push(parts.e164);
  if (defaultCode !== null && /^[0-9]+$/.test(parts.local) && parts.local.startsWith(defaultCode) && INTERNATIONAL.test(parts.local)) out.push(`+${parts.local}`);
  return [...new Set(out)];
}

// ---------------------------------------------------------------------------
// The Owner setting
// ---------------------------------------------------------------------------

export type PhoneSettings = { defaultCountryCode: string | null; updatedAt: string | null; updatedBy: string | null };

export async function defaultCountryCode(env: Pick<KernelEnv, "DB">): Promise<string | null> {
  const db = await database(env);
  const r = await db.prepare("SELECT default_country_code AS c FROM phone_settings WHERE id = 1").first<{ c: string | null }>();
  return r?.c ?? null;
}

export async function phoneSettings(env: Pick<KernelEnv, "DB">): Promise<PhoneSettings> {
  const db = await database(env);
  const r = await db.prepare("SELECT default_country_code, updated_at, updated_by FROM phone_settings WHERE id = 1").first<{ default_country_code: string | null; updated_at: string; updated_by: string }>();
  return r ? { defaultCountryCode: r.default_country_code, updatedAt: r.updated_at, updatedBy: r.updated_by } : { defaultCountryCode: null, updatedAt: null, updatedBy: null };
}

// Owner only (api.ts). `defaultCountryCode`: "+1", "44", or null to clear.
// Stored rows are not rewritten: lookups match every form (phoneForms), and a
// number is stored in full form the next time it is written. One write leaves
// it as stored: a save for a contact who asked to stop text messages, by the
// MCP save_contact tool or by a Marketer or Staff in the app (crm.ts
// saveContact and its guard, contact-save.ts).
export async function setPhoneSettings(env: Pick<KernelEnv, "DB">, input: unknown, userId: string): Promise<PhoneSettings> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new PhoneSettingsError("settings must be an object");
  const i = input as Record<string, unknown>;
  for (const k of Object.keys(i)) if (k !== "defaultCountryCode") throw new PhoneSettingsError(`unknown field ${k}`);
  let code: string | null = null;
  if (i.defaultCountryCode !== null) {
    code = normalizeCountryCode(i.defaultCountryCode);
    if (code === null) throw new PhoneSettingsError("defaultCountryCode must be a country calling code such as +1 or 44, or null");
  }
  const db = await database(env);
  // Changing one set code to another would give every stored number without a
  // + (kept as typed, or written under the old code) a new meaning.
  const current = await defaultCountryCode(env);
  if (current !== null && code !== null && code !== current && (await db.prepare("SELECT 1 FROM contacts WHERE phone IS NOT NULL AND phone NOT LIKE '+%' LIMIT 1").first())) {
    throw new PhoneSettingsError("Some contacts have phone numbers written without a country code, so changing the default country would change which numbers they are. Clear the default country first, or rewrite those numbers with a + and the country code.");
  }
  const now = new Date().toISOString();
  await db
    .prepare("INSERT INTO phone_settings (id, default_country_code, updated_at, updated_by) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET default_country_code = excluded.default_country_code, updated_at = excluded.updated_at, updated_by = excluded.updated_by")
    .bind(code, now, userId)
    .run();
  return { defaultCountryCode: code, updatedAt: now, updatedBy: userId };
}
