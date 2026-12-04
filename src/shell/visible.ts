// Makes hidden characters visible. A lone carriage return, the Unicode line
// and paragraph separators (U+2028, U+2029), bidirectional controls (U+202A
// to U+202E, U+2066 to U+2069), zero-width characters and other control or
// format characters either render as nothing or reorder what is shown
// (Trojan Source). In the approval inbox each one is shown as a marker such
// as <U+202E>, so the approver sees what the text really contains.
//
// Exception 1 (issue #18, tightened in #55): a zero width joiner (U+200D)
// that sits directly between two emoji is not hidden, so a family or
// profession emoji in a contact's message does not withdraw Approve. Each
// side must be an emoji by itself (Emoji_Presentation, Emoji_Modifier_Base
// or Emoji_Modifier) or a pictograph followed by U+FE0F. So copyright sign,
// joiner, registered sign is hidden, and so is a joiner next to an unassigned
// pictographic code point. An emoji may be followed by U+FE0F before the
// joiner. At most 10 joiners in one chain pass (working assumption: real
// sequences have at most 4); the 11th and later stay hidden. Doubled,
// leading, trailing, after a space or between letters, U+200D stays hidden.
//
// Exception 2 (#55): a variation selector (U+FE00 to U+FE0F, U+E0100 to
// U+E01EF) is hidden unless it follows an Extended_Pictographic code point,
// an emoji modifier, or (U+FE0F only) a keycap base 0-9, # or * that is
// followed by U+20E3. So "a" U+FE0F "b" shows a marker, and so do CJK
// ideographic variation sequences (working assumption: flagging them is the
// safe side). Every other hidden character stays hidden. This file is the
// only definition of the rule: the shell and the kernel both import it.

const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);

// Control (Cc) and format (Cf) characters plus the two Unicode line
// terminators. Built with char codes so this file holds no such characters.
const HIDDEN = new RegExp(`[\\p{Cc}\\p{Cf}${LS}${PS}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]`, "gu");

const ZWJ = 0x200d;
const VS16 = 0xfe0f;
const KEYCAP = 0x20e3;
const MAX_JOINERS = 10;
const PICTO = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}]$/u;
const EMOJI_ALONE = /^[\p{Emoji_Presentation}\p{Emoji_Modifier_Base}\p{Emoji_Modifier}]$/u;
const KEYCAP_BASE = /^[0-9#*]$/;

function before(s: string, i: number): number | undefined {
  const lo = s.charCodeAt(i - 1);
  if (i >= 2 && lo >= 0xdc00 && lo <= 0xdfff) {
    const hi = s.charCodeAt(i - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return s.codePointAt(i - 2);
  }
  return i >= 1 ? lo : undefined;
}

function isPicto(cp: number | undefined): boolean {
  return cp !== undefined && PICTO.test(String.fromCodePoint(cp));
}

// An emoji on its own, or a pictograph that the caller saw followed by U+FE0F.
function isEmojiSide(cp: number | undefined, withVs16: boolean): boolean {
  if (cp === undefined) return false;
  if (EMOJI_ALONE.test(String.fromCodePoint(cp))) return true;
  return withVs16 && isPicto(cp);
}

function len(cp: number): number {
  return cp > 0xffff ? 2 : 1;
}

// Joiners in the run of emoji, modifiers, U+FE0F and joiners that ends at `i`
// (the joiner at `i` included).
function chainLength(s: string, i: number): number {
  let n = 1;
  let pos = i;
  for (;;) {
    const cp = before(s, pos);
    if (cp === undefined) return n;
    if (cp === ZWJ) n++;
    else if (cp !== VS16 && !isPicto(cp)) return n;
    if (n > MAX_JOINERS) return n;
    pos -= len(cp);
  }
}

// True when the joiner at index `i` of `s` belongs to an emoji sequence.
// `before` is the code point ahead of it, for a chain such as
// man ZWJ woman ZWJ girl or heart VS16 ZWJ fire.
function inEmoji(s: string, i: number): boolean {
  const prev = before(s, i);
  const left = prev === VS16 ? isEmojiSide(before(s, i - 1), true) : isEmojiSide(prev, false);
  if (!left) return false;
  const next = s.codePointAt(i + 1);
  if (!isEmojiSide(next, next !== undefined && s.codePointAt(i + 1 + len(next)) === VS16)) return false;
  return chainLength(s, i) <= MAX_JOINERS;
}

// True when the variation selector `ch` at index `i` follows something that
// takes one.
function vsOk(ch: string, s: string, i: number): boolean {
  const prev = before(s, i);
  if (isPicto(prev)) return true;
  return ch.codePointAt(0) === VS16 && prev !== undefined && KEYCAP_BASE.test(String.fromCodePoint(prev)) && s.codePointAt(i + 1) === KEYCAP;
}

function counts(ch: string, newlines: boolean, s: string, i: number): boolean {
  if (ch === "\t" || (ch === "\n" && newlines)) return false;
  const cp = ch.codePointAt(0)!;
  if (cp === ZWJ) return !inEmoji(s, i);
  if ((cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef)) return !vsOk(ch, s, i);
  return true;
}

export function marker(ch: string): string {
  return `<U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`;
}

// Hidden characters in `s`, as markers, in order. CRLF is an ordinary line
// ending and is not reported; tab is not reported. With `newlines: false`
// a line feed counts as hidden too (for one-line values such as headers).
export function hiddenChars(s: string, opts: { newlines?: boolean } = {}): string[] {
  const keepNewlines = opts.newlines !== false;
  const t = s.replace(/\r\n/g, "\n");
  return [...t.matchAll(HIDDEN)].filter((m) => counts(m[0], keepNewlines, t, m.index!)).map((m) => marker(m[0]));
}

// `s` with every hidden character replaced by its marker. CRLF becomes LF.
export function reveal(s: string, opts: { newlines?: boolean } = {}): string {
  const keepNewlines = opts.newlines !== false;
  return s.replace(/\r\n/g, "\n").replace(HIDDEN, (ch, i: number, t: string) => (counts(ch, keepNewlines, t, i) ? marker(ch) : ch));
}

// Where each hidden character is in `s` (CRLF is first made LF): its UTF-16
// index, line and column (both from 1) and its marker. The same rule as
// `hiddenChars`; the kernel uses it to list them on a page sign-off (issue #76).
export function hiddenPositions(s: string, opts: { newlines?: boolean } = {}): { index: number; line: number; column: number; marker: string }[] {
  const keepNewlines = opts.newlines !== false;
  const t = s.replace(/\r\n/g, "\n");
  const out: { index: number; line: number; column: number; marker: string }[] = [];
  let line = 1;
  let lineStart = 0;
  let scanned = 0;
  for (const m of t.matchAll(HIDDEN)) {
    if (!counts(m[0], keepNewlines, t, m.index!)) continue;
    for (let i = scanned; i < m.index!; i++) if (t.charCodeAt(i) === 10) (line++, (lineStart = i + 1));
    scanned = m.index!;
    out.push({ index: m.index!, line, column: m.index! - lineStart + 1, marker: marker(m[0]) });
  }
  return out;
}
