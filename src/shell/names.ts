// The names plugins show for themselves, by plugin id (issue #280). The
// everyday screens name a plugin by the name it shows, never by its id;
// only the Plugins screens and the approval cards show the id (an approval
// names the plugin by the kernel's fact, which a plugin cannot choose).
// The shell sets the list each time it reads the plugins (routes.ts).
import { reveal } from "./visible.ts";

let names = new Map<string, string>();

export function setPluginNames(list: readonly { name: string; displayName: string }[] | null): void {
  names = new Map((list ?? []).map((p) => [p.name, p.displayName]));
}

// The plugin's own name for itself as text (hidden characters as markers),
// or null when the plugin is not known.
export function pluginLabel(name: string): string | null {
  const d = names.get(name);
  return d === undefined ? null : reveal(d, { newlines: false });
}
