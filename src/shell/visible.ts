// Makes hidden characters visible. A lone carriage return, the Unicode line
// and paragraph separators (U+2028, U+2029), bidirectional controls (U+202A
// to U+202E, U+2066 to U+2069), zero-width characters and other control or
// format characters either render as nothing or reorder what is shown
// (Trojan Source). In the approval inbox each one is shown as a marker such
// as <U+202E>, so the approver sees what the text really contains.

const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);

// Control (Cc) and format (Cf) characters plus the two Unicode line
// terminators. Built with char codes so this file holds no such characters.
const HIDDEN = new RegExp(`[\\p{Cc}\\p{Cf}${LS}${PS}]`, "gu");

function counts(ch: string, newlines: boolean): boolean {
  return ch !== "\t" && !(ch === "\n" && newlines);
}

export function marker(ch: string): string {
  return `<U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`;
}

// Hidden characters in `s`, as markers, in order. CRLF is an ordinary line
// ending and is not reported; tab is not reported. With `newlines: false`
// a line feed counts as hidden too (for one-line values such as headers).
export function hiddenChars(s: string, opts: { newlines?: boolean } = {}): string[] {
  const keepNewlines = opts.newlines !== false;
  return [...s.replace(/\r\n/g, "\n").matchAll(HIDDEN)].map((m) => m[0]).filter((ch) => counts(ch, keepNewlines)).map(marker);
}

// `s` with every hidden character replaced by its marker. CRLF becomes LF.
export function reveal(s: string, opts: { newlines?: boolean } = {}): string {
  const keepNewlines = opts.newlines !== false;
  return s.replace(/\r\n/g, "\n").replace(HIDDEN, (ch) => (counts(ch, keepNewlines) ? marker(ch) : ch));
}
