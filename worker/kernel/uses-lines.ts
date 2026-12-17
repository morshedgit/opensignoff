// Issue #349: what the MCP approve tool's summary says of a plugin's
// "Works with" (install card) and "Used by" (uninstall card), in the same
// words as the app's cards. Pure, so the tests read it without a runtime.

export function worksWithLines(v: unknown): string[] {
  const entries = Array.isArray(v) ? (v as { plugin?: unknown; installed?: unknown; required?: unknown }[]) : [];
  if (!entries.length) return [];
  return [
    "Works with:",
    ...entries.map((u) => `- ${String(u.plugin)}: ${u.installed === true ? "installed" : "not installed"}${u.required === true ? ", required" : ", optional"}${u.required === true && u.installed !== true ? ". It cannot do its job until that plugin is installed too; installing it first is allowed." : ""}`),
  ];
}

export function usedByLines(v: unknown): string[] {
  const entries = Array.isArray(v) ? (v as { plugin?: unknown; required?: unknown }[]) : [];
  if (!entries.length) return [];
  const required = entries.filter((u) => u.required === true).map((u) => String(u.plugin));
  return [
    `Installed plugins that use it: ${entries.map((u) => `${String(u.plugin)}${u.required === true ? " (requires it)" : ""}`).join(", ")}. What they already had approved keeps its frozen copies; new items that need it can't be made.`,
    ...(required.length ? [`Required by ${required.join(", ")}: ${required.length === 1 ? "that plugin" : "those plugins"} cannot do ${required.length === 1 ? "its" : "their"} job without it.`] : []),
  ];
}
