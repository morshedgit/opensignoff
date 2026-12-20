// Issue #427 (F-01): finding a deleted contact's id, email and phone in
// stored text as whole values only (docs/kernel.md section 20), so deleting
// ann@example.com never touches joann@example.com or ann@example.com.au,
// and deleting 5551234 never touches 55512345.
//
// - An email matches, in any case, when neither side continues an address:
//   no address character before it, and after it no address character and
//   no "." followed by a letter or digit (a sentence's last period is fine).
// - A phone number matches when no digit is on either side, in each form it
//   may be written in (phone.ts phoneForms). A number stored in JSON as a
//   number matches when it is one of those forms exactly.
// - The contact id matches when no letter, digit or "-" is on either side.
// JSON is parsed and its strings (keys too) and numbers rewritten one by
// one, so it stays valid JSON; text that is not JSON is rewritten as text.
// Pure: no kernel imports, so plain Node tests can run it.

export type Needles = { id: string; email: string | null; phones: readonly string[] };

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Characters that may be part of an email address on its left (its local
// part: anything the kernel's own address check allows, identity.ts EMAIL,
// so also ', ` and letters outside ASCII) and on its right (its domain).
const BEFORE_EMAIL = '(?<![^\\s@<>()[\\]\\\\,;:"])';
const AFTER_EMAIL = "(?![A-Za-z0-9_\\-@]|\\.[A-Za-z0-9])";

type Matcher = { re: RegExp; digits: string | null };

export function matchers(n: Needles): Matcher[] {
  const out: Matcher[] = [];
  // Longest first: the short form of a number is inside its long forms.
  const phones = [...new Set(n.phones.filter((p) => p !== ""))].sort((a, b) => b.length - a.length);
  if (n.id) out.push({ re: new RegExp(`(?<![A-Za-z0-9-])${escape(n.id)}(?![A-Za-z0-9-])`, "g"), digits: null });
  if (n.email) out.push({ re: new RegExp(`${BEFORE_EMAIL}${escape(n.email)}${AFTER_EMAIL}`, "gi"), digits: null });
  for (const p of phones) out.push({ re: new RegExp(`(?<![0-9])${escape(p)}(?![0-9])`, "g"), digits: /^\+?[0-9]+$/.test(p) ? p.replace(/^\+/, "") : null });
  return out;
}

export function scrubText(text: string, ms: readonly Matcher[], marker: string): string {
  let out = text;
  for (const m of ms) out = out.replace(m.re, marker);
  return out;
}

function scrubValue(v: unknown, ms: readonly Matcher[], marker: string): unknown {
  if (typeof v === "string") return scrubText(v, ms, marker);
  if (typeof v === "number") return Number.isInteger(v) && ms.some((m) => m.digits !== null && String(v) === m.digits) ? marker : v;
  if (Array.isArray(v)) return v.map((x) => scrubValue(x, ms, marker));
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrubText(k, ms, marker), scrubValue(x, ms, marker)]));
  return v;
}

// Stored text that may be JSON: rewritten as JSON when it parses.
export function scrubStored(text: string | null, ms: readonly Matcher[], marker: string): string | null {
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return scrubText(text, ms, marker);
  }
  if (parsed === null || typeof parsed !== "object") return typeof parsed === "string" ? JSON.stringify(scrubText(parsed, ms, marker)) : text;
  const next = scrubValue(parsed, ms, marker);
  return JSON.stringify(next) === JSON.stringify(parsed) ? text : JSON.stringify(next);
}

// Whether a JSON value holds the contact's id anywhere (as a whole value),
// or its email or a form of its phone as a whole string value (a structured
// field naming the person), never as part of a longer text.
export function namesContact(v: unknown, n: Needles): boolean {
  const ms = matchers({ id: n.id, email: null, phones: [] });
  const phones = new Set(n.phones);
  const walk = (x: unknown): boolean => {
    if (typeof x === "string") return scrubText(x, ms, "\u0000") !== x || (n.email !== null && x.trim().toLowerCase() === n.email.toLowerCase()) || phones.has(x.trim());
    if (typeof x === "number") return phones.has(String(x)) || phones.has(`+${x}`);
    if (Array.isArray(x)) return x.some(walk);
    if (x !== null && typeof x === "object") return Object.values(x).some(walk);
    return false;
  };
  return walk(v);
}

// For a SQL prefilter: the needles as plain substrings (lowercased), so a
// row is read only when it may hold one of them.
export function prefilterTerms(n: Needles): string[] {
  return [...new Set([n.id, n.email, ...n.phones].filter((x): x is string => typeof x === "string" && x !== "").map((x) => x.toLowerCase()))];
}
