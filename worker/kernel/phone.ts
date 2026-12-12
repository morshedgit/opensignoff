// Phone numbers on contacts (issue #183).
//
// The kernel stores a phone number in full international form (E.164: "+"
// and the digits, country code first) when it is written that way, so
// "+1 (555) 123-0100" and "+15551230100" are the same number. Rules,
// hand-written (no dependency):
//
// - spaces, dots, dashes and parentheses are dropped;
// - a leading "+" keeps the number; a leading "00" becomes "+";
// - the digits after "+" are 7 to 15, the first one not 0;
// - anything else of 7 to 15 digits is kept as typed (stripped).
//
// `phoneForms` lists the forms the same number may already be stored in, so
// lookups match every one of them and no stored row has to be rewritten.

export type PhoneParts = { e164: string | null; local: string };

const strip = (s: string) => s.trim().replace(/[\s().-]/g, "");
const INTERNATIONAL = /^[1-9][0-9]{6,14}$/;

// null: not a phone number. `e164` is null when the number is national;
// `local` is then the number as typed (stripped).
export function parsePhone(phone: unknown): PhoneParts | null {
  if (typeof phone !== "string") return null;
  const p = strip(phone);
  const inter = /^\+[0-9]+$/.test(p) ? p.slice(1) : /^00[0-9]+$/.test(p) ? p.slice(2) : null;
  if (inter !== null) return INTERNATIONAL.test(inter) ? { e164: `+${inter}`, local: p } : null;
  return /^[0-9]{7,15}$/.test(p) ? { e164: null, local: p } : null;
}

// The one form to store: full international when it can be, else as typed.
export function normalizePhone(phone: unknown): string | null {
  const parts = parsePhone(phone);
  return parts === null ? null : (parts.e164 ?? parts.local);
}

// Every form a row for this number may be stored in, the full form first.
export function phoneForms(phone: unknown): string[] {
  const parts = parsePhone(phone);
  if (parts === null) return [];
  const out = new Set<string>();
  if (parts.e164 !== null) {
    const digits = parts.e164.slice(1);
    out.add(parts.e164).add(digits).add(`00${digits}`);
  }
  out.add(parts.local);
  return [...out];
}
