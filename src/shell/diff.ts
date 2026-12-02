// Line diff for the approval inbox: the approver sees exactly which lines a
// plugin update adds and removes. Longest common subsequence over lines,
// after trimming the shared start and end. Very large changes fall back to
// "all old lines removed, all new lines added", which is still exact.

export type DiffLine = { op: "same" | "add" | "del"; text: string };
export type Hunk = { kind: "lines"; lines: DiffLine[] } | { kind: "skip"; count: number };

const MAX_CELLS = 4_000_000;
// LF, CR, U+2028 and U+2029, captured so that split keeps them. Built from
// char codes so the source file holds no invisible characters.
const TERMINATORS = new RegExp("(" + [0x0a, 0x0d, 0x2028, 0x2029].map((c) => String.fromCharCode(c)).join("|") + ")");

// Splits on every JavaScript line terminator: CRLF, LF, a lone CR, U+2028
// and U+2029. A browser draws a lone CR or U+2028 as nothing, but the
// TypeScript compiler starts a new line there, so the diff must too. Any
// terminator other than LF and CRLF is kept at the end of its line, so the
// view shows it as a marker and the line counts as changed.
export function splitLines(s: string): string[] {
  if (s === "") return [];
  const parts = s.replace(/\r\n/g, "\n").split(TERMINATORS);
  const lines: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const term = parts[i + 1];
    lines.push(term === undefined || term === "\n" ? parts[i] : parts[i] + term);
  }
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function diffLines(before: string, after: string): DiffLine[] {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const head: DiffLine[] = a.slice(0, start).map((text) => ({ op: "same", text }));
  const tail: DiffLine[] = a.slice(endA).map((text) => ({ op: "same", text }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  return [...head, ...middle(midA, midB), ...tail];
}

function middle(a: string[], b: string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((text) => ({ op: "add", text }));
  if (m === 0) return a.map((text) => ({ op: "del", text }));
  if ((n + 1) * (m + 1) > MAX_CELLS) return [...a.map((text): DiffLine => ({ op: "del", text })), ...b.map((text): DiffLine => ({ op: "add", text }))];
  // lcs[i][j] = LCS length of a[i..] and b[j..], flattened.
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: "same", text: a[i] });
      i++;
      j++;
    } else if (lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) {
      out.push({ op: "del", text: a[i++] });
    } else {
      out.push({ op: "add", text: b[j++] });
    }
  }
  while (i < n) out.push({ op: "del", text: a[i++] });
  while (j < m) out.push({ op: "add", text: b[j++] });
  return out;
}

// Keeps `context` unchanged lines around each change and folds the rest.
export function hunks(lines: DiffLine[], context = 3): Hunk[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((l, i) => {
    if (l.op === "same") return;
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep[k] = true;
  });
  const out: Hunk[] = [];
  let i = 0;
  while (i < lines.length) {
    if (keep[i]) {
      const chunk: DiffLine[] = [];
      while (i < lines.length && keep[i]) chunk.push(lines[i++]);
      out.push({ kind: "lines", lines: chunk });
    } else {
      let count = 0;
      while (i < lines.length && !keep[i]) {
        count++;
        i++;
      }
      out.push({ kind: "skip", count });
    }
  }
  return out;
}
