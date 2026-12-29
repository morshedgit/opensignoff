// A kind may sit under another of its plugin's kinds (docs/store.md section
// 1, `menu.under`): it is then a tab on that one's list, not an entry of the
// menu.
import type { KindInfo } from "./client.ts";

// The kinds that share a list's tabs: the one with the entry in the menu,
// then those under it. A kind whose `under` is not there has its own entry.
export function kindTabs(kinds: readonly KindInfo[], name: string): readonly KindInfo[] {
  const k = kinds.find((x) => x.name === name);
  if (!k) return [];
  const top = topKind(kinds, k);
  const under = kinds.filter((x) => x !== top && topKind(kinds, x) === top);
  return under.length ? [top, ...under.sort((a, b) => (a.menu?.order ?? 1e9) - (b.menu?.order ?? 1e9) || a.plural.localeCompare(b.plural))] : [];
}
export function topKind(kinds: readonly KindInfo[], k: KindInfo): KindInfo {
  if (!k.menu?.under) return k;
  return kinds.find((x) => x.name === `${k.owner}.${k.menu!.under}` && x.menu && !x.menu.under) ?? k;
}
