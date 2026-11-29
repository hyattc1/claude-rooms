// Display names. Lowercase kebab-case so a name is easy to say, type, and
// tell apart from prose when it appears in an agent's context.

import { randomBytes } from "node:crypto";

export function kebabize(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
}

export function fallbackName(): string {
  return `dev-${randomBytes(3).toString("hex").slice(0, 4)}`;
}

/** First usable candidate, kebab-cased, or a random fallback. */
export function chooseName(...candidates: Array<string | null | undefined>): string {
  for (const c of candidates) {
    if (!c) continue;
    const k = kebabize(c);
    if (k.length >= 2) return k;
  }
  return fallbackName();
}

export function newPeerId(): string {
  return randomBytes(12).toString("hex");
}
