// The characters a reader cannot see: control (Cc) and format (Cf)
// characters (bidi controls, zero-width characters and the like), the
// Unicode line and paragraph separators (U+2028, U+2029) and the variation
// selectors (U+FE00 to U+FE0F, U+E0100 to U+E01EF). One definition for the
// validator (a menu section label may hold none of them) and the shell's
// src/shell/visible.ts (which shows each as a marker, with its emoji
// exceptions), so the two cannot drift. Written with escapes, so this file
// holds no such characters.
export const HIDDEN_CLASS: string = "[\\p{Cc}\\p{Cf}\\u{2028}\\u{2029}\\u{FE00}-\\u{FE0F}\\u{E0100}-\\u{E01EF}]";

// True when `s` holds one of them anywhere. A new non-global RegExp each
// time, so no lastIndex is carried between calls.
export function hasHidden(s: string): boolean {
  return new RegExp(HIDDEN_CLASS, "u").test(s);
}
