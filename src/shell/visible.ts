// Makes hidden characters visible. A lone carriage return, the Unicode line
// and paragraph separators (U+2028, U+2029), bidirectional controls (U+202A
// to U+202E, U+2066 to U+2069), zero-width characters and other control or
// format characters either render as nothing or reorder what is shown
// (Trojan Source). In the approval inbox each one is shown as a marker such
// as <U+202E>, so the approver sees what the text really contains.
//
// One exception (issue #18): a zero width joiner (U+200D) that sits directly
// between two emoji is not hidden, so a family or profession emoji in a
// contact's message does not withdraw Approve. An emoji may be followed by
// U+FE0F before the joiner (U+FE0F is a nonspacing mark, not a format
// character, so it was never hidden). Doubled, leading, trailing, after a
// space or between letters, U+200D stays hidden, as does every other
// character here. This file is the only definition of the rule: the shell
// and the kernel both import it.

const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);

// Control (Cc) and format (Cf) characters plus the two Unicode line
// terminators. Built with char codes so this file holds no such characters.
const HIDDEN = new RegExp(`[\\p{Cc}\\p{Cf}${LS}${PS}]`, "gu");

const ZWJ = 0x200d;
const VS16 = 0xfe0f;
const PICTO = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}]$/u;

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

// True when the joiner at index `i` of `s` belongs to an emoji
// sequence. `before` is the code point ahead of it, for a chain such as
// man ZWJ woman ZWJ girl or heart VS16 ZWJ fire.
function inEmoji(s: string, i: number): boolean {
  const cp = s.codePointAt(i)!;
  const prev = before(s, i);
  if (cp !== ZWJ) return false;
  return (isPicto(prev) || (prev === VS16 && isPicto(before(s, i - 1)))) && isPicto(s.codePointAt(i + 1));
}

function counts(ch: string, newlines: boolean, s: string, i: number): boolean {
  return ch !== "\t" && !(ch === "\n" && newlines) && !inEmoji(s, i);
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
