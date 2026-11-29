// Glob matching for territory claims. Patterns are repo-relative and follow
// the conventions people know from .gitignore:
//
//   src/auth/**     everything under src/auth
//   src/auth        the same (a bare path covers the file or the directory)
//   *.md            any markdown file at any depth
//   docs/*.md       markdown files directly under docs

import picomatch from "picomatch";

const cache = new Map<string, (path: string) => boolean>();

function compile(glob: string): (path: string) => boolean {
  const hit = cache.get(glob);
  if (hit) return hit;
  let g = glob.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  const patterns: string[] = [];
  if (g.endsWith("/")) g = g + "**";
  patterns.push(g);
  // A bare path with no wildcard also covers everything beneath it.
  if (!/[*?[\]{}!]/.test(g)) patterns.push(g.replace(/\/+$/, "") + "/**");
  let fn: (path: string) => boolean;
  try {
    const matchers = patterns.map((p) => picomatch(p, { dot: true, basename: !p.includes("/"), nonegate: true }));
    fn = (path) => matchers.some((m) => m(path));
  } catch {
    fn = () => false;
  }
  if (cache.size > 500) cache.clear();
  cache.set(glob, fn);
  return fn;
}

export function globsMatch(path: string, globs: readonly string[]): boolean {
  const p = path.replace(/\\/g, "/");
  for (const g of globs) {
    if (g && compile(g)(p)) return true;
  }
  return false;
}
