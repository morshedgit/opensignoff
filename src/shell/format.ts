// Formats a value from a plugin's query result for display. The result is
// always a plain string that becomes a text node.
import type { Format } from "./ui.ts";

export type FormatOptions = { locale?: string; timeZone?: string };

// Unwraps contract wrappers: UntrustedText shows its text, UntrustedData its
// value. Both are still shown as text.
export function plain(value: unknown): unknown {
  if (value && typeof value === "object") {
    const v = value as { kind?: unknown; text?: unknown; value?: unknown };
    if (v.kind === "untrusted_text" && typeof v.text === "string") return v.text;
    if (v.kind === "untrusted_data") return v.value;
  }
  return value;
}

export function formatValue(raw: unknown, format: Format = "text", opts: FormatOptions = {}): string {
  const value = plain(raw);
  if (value === null || value === undefined) return "";
  switch (format) {
    case "number":
    case "currency": {
      // currency: contract v0 does not say which currency or whether values
      // are minor units, so it is shown as a number with two decimals.
      const n = typeof value === "number" ? value : Number(value);
      if (!Number.isFinite(n)) return toText(value);
      const digits = format === "currency" ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : {};
      return new Intl.NumberFormat(opts.locale, digits).format(n);
    }
    case "date":
    case "datetime": {
      const d = new Date(typeof value === "number" ? value : String(value));
      if (Number.isNaN(d.getTime())) return toText(value);
      const style: Intl.DateTimeFormatOptions = format === "date" ? { dateStyle: "medium" } : { dateStyle: "medium", timeStyle: "short" };
      // A date without a time ("2026-12-02") is parsed as UTC midnight; show
      // it in UTC so it does not move to the previous day west of Greenwich.
      const dateOnly = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
      return new Intl.DateTimeFormat(opts.locale, { ...style, timeZone: dateOnly ? "UTC" : opts.timeZone }).format(d);
    }
    default:
      return toText(value);
  }
}

export function toText(value: unknown): string {
  const v = plain(value);
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  if (typeof v === "boolean") return v ? "Yes" : "No";
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
