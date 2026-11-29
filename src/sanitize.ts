// Everything a teammate's client writes into the shared document is
// untrusted input. It gets rendered into this agent's context, so a hostile
// or buggy peer must not be able to break the layout, flood the context, or
// crash the server with a wrongly shaped record. Every read goes through
// these helpers.

/** Collapse to one printable line and cap the length. */
export function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  let s = value
    // Control characters, including newlines and escape sequences.
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    // Bidi overrides and invisible characters that can hide text, and the
    // Unicode tag block, which can carry text that no terminal displays.
    .replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "")
    .replace(/[\u{e0000}-\u{e007f}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length > max) s = s.slice(0, Math.max(0, max - 1)).trimEnd() + "\u2026";
  return s;
}

export function cleanInt(value: unknown, min: number, max: number, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function cleanBool(value: unknown): boolean {
  return value === true;
}

/** A relative path as shared between peers: forward slashes, no traversal,
 *  no leading slash. Returns "" for anything else. */
export function cleanRelPath(value: unknown, max = 400): string {
  if (typeof value !== "string") return "";
  const s = cleanText(value.replace(/\\/g, "/"), max);
  if (!s || s.startsWith("/") || /^[A-Za-z]:\//.test(s)) return "";
  const parts = s.split("/");
  if (parts.some((p) => p === ".." || p === "")) return "";
  return s;
}

export function cleanList<T>(value: unknown, max: number, each: (v: unknown) => T | null): T[] {
  if (!Array.isArray(value)) return [];
  const out: T[] = [];
  for (const v of value) {
    if (out.length >= max) break;
    const item = each(v);
    if (item !== null && item !== ("" as unknown)) out.push(item);
  }
  return out;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Truncate from the left so the file name stays visible. */
export function shortenPath(path: string, max = 70): string {
  if (path.length <= max) return path;
  return "\u2026" + path.slice(path.length - max + 1);
}
