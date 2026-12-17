// What an installed plugin is to the catalog (issue #343, catalog.ts), on its
// own so Node tests can load it without the Worker.
import { compareSemver } from "../../contract/v0/validate.ts";

export type CatalogState =
  // Not installed: an Owner may install it.
  | "available"
  // Installed, and its bundle is this catalog version's.
  | "catalog"
  // Installed from an earlier catalog version; this one is newer.
  | "update"
  // Installed, and its bundle is not one the catalog shipped: never from the
  // catalog, or changed in this workspace since (`basedOn`).
  | "own";

// What an installed plugin is to the catalog, from bundle hashes alone:
// `hash`, the installed bundle's; `earlier`, the hashes of its earlier
// installed versions, newest first; `known`, every catalog bundle hash the
// kernel recorded for this name (the current catalog's included) with its
// version; `version`, the catalog's current version.
export function installedState(hash: string, earlier: readonly string[], known: ReadonlyMap<string, string>, version: string): { state: CatalogState; basedOn: string | null; offer: "upgrade" | null } {
  const follows = known.get(hash);
  if (follows !== undefined) {
    const newer = compareSemver(version, follows) > 0;
    return { state: newer ? "update" : "catalog", basedOn: follows, offer: newer ? "upgrade" : null };
  }
  return { state: "own", basedOn: earlier.map((h) => known.get(h)).find((v) => v !== undefined) ?? null, offer: "upgrade" };
}
