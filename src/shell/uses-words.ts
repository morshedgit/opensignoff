// Issue #349: what an uninstall changes for the installed plugins that use
// the plugin, in the same words on the app's card and in the MCP approve
// tool's summary. By what they list of it: its kinds, its events, or only
// its name.
export function usedByChanges(entries: readonly { kinds?: readonly unknown[]; events?: readonly unknown[] }[]): string {
  const kinds = entries.some((u) => (u.kinds ?? []).length > 0);
  const events = entries.some((u) => (u.events ?? []).length > 0);
  const neither = entries.some((u) => !(u.kinds ?? []).length && !(u.events ?? []).length);
  return [
    kinds ? "Those that use its kinds keep the frozen copies of what was already approved, but new items that need its kinds can't be made." : "",
    events ? "Those that receive its events stop receiving them." : "",
    neither ? "Those that only name it as one they work with lose nothing they declared." : "",
  ]
    .filter(Boolean)
    .join(" ");
}
