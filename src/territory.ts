// Glob matching for territory claims. Patterns are repo-relative and follow
// the conventions people know from .gitignore:
//
//   src/auth/**     everything under src/auth
//   src/auth        the same (a bare path covers the file or the directory)
//   *.md            any markdown file at any depth
//   docs/*.md       markdown files directly under docs
//   src/**/*.test.ts
//
// Supported wildcards: `*` (any run of characters within one path segment),
// `**` (any run of characters, across segments) and `?` (one character that
// is not a slash). Everything else is literal.
//
// The patterns come from teammates, so they are untrusted. This matcher
// never compiles a pattern to a regular expression: a general glob-to-regex
// translation can be driven into exponential backtracking by a short hostile
// pattern, which would freeze the server and with it every hook. Matching
// here is a single pass over the pattern keeping the set of reachable
// positions in the path, so the cost is at most pattern length times path
// length, whatever the input.

export const MAX_GLOB_LENGTH = 120;
/** Characters a stored glob may contain. No spaces or quotes: globs are
 *  shown to agents outside quotes and must not be able to carry a sentence. */
const GLOB_CHARSET = /[^A-Za-z0-9._/*?@+=~-]+/g;

type Token = { kind: "lit"; ch: string } | { kind: "one" } | { kind: "star" } | { kind: "globstar" } | { kind: "dirs" };

/** Reduce a glob to its safe, canonical form, or "" if nothing is left. */
export function normalizeGlob(raw: string): string {
  let g = raw.trim().replace(/\\/g, "/").replace(GLOB_CHARSET, "");
  g = g.replace(/^(\.\/)+/, "").replace(/^\/+/, "").replace(/\/{2,}/g, "/").replace(/\*{3,}/g, "**");
  if (g.length > MAX_GLOB_LENGTH) g = g.slice(0, MAX_GLOB_LENGTH);
  return g;
}

function tokenize(glob: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === "*" && glob[i + 1] === "*") {
      const atStart = i === 0 || glob[i - 1] === "/";
      const followedBySlash = glob[i + 2] === "/";
      if (atStart && followedBySlash) {
        // "**/" matches zero or more whole directories.
        tokens.push({ kind: "dirs" });
        i += 3;
      } else {
        tokens.push({ kind: "globstar" });
        i += 2;
      }
    } else if (ch === "*") {
      tokens.push({ kind: "star" });
      i += 1;
    } else if (ch === "?") {
      tokens.push({ kind: "one" });
      i += 1;
    } else {
      tokens.push({ kind: "lit", ch });
      i += 1;
    }
  }
  return tokens;
}

/** Does `tokens` match the whole of `s`? */
function matchTokens(tokens: Token[], s: string): boolean {
  const n = s.length;
  let reach = new Uint8Array(n + 1);
  reach[0] = 1;
  for (const tok of tokens) {
    const next = new Uint8Array(n + 1);
    switch (tok.kind) {
      case "lit":
        for (let j = 0; j < n; j += 1) if (reach[j] && s[j] === tok.ch) next[j + 1] = 1;
        break;
      case "one":
        for (let j = 0; j < n; j += 1) if (reach[j] && s[j] !== "/") next[j + 1] = 1;
        break;
      case "star":
        for (let j = 0; j <= n; j += 1) {
          if (reach[j] || (j > 0 && next[j - 1] && s[j - 1] !== "/")) next[j] = 1;
        }
        break;
      case "globstar":
        for (let j = 0; j <= n; j += 1) {
          if (reach[j] || (j > 0 && next[j - 1])) next[j] = 1;
        }
        break;
      case "dirs": {
        // Empty, or anything that ends with a slash.
        let before = false;
        for (let j = 0; j <= n; j += 1) {
          if (reach[j] || (before && j > 0 && s[j - 1] === "/")) next[j] = 1;
          if (reach[j]) before = true;
        }
        break;
      }
    }
    reach = next;
  }
  return reach[n] === 1;
}

const cache = new Map<string, (path: string) => boolean>();

function compile(rawGlob: string): (path: string) => boolean {
  const hit = cache.get(rawGlob);
  if (hit) return hit;
  const glob = normalizeGlob(rawGlob);
  let fn: (path: string) => boolean;
  if (!glob) {
    fn = () => false;
  } else {
    const hasWildcard = /[*?]/.test(glob);
    const hasSlash = glob.replace(/\/+$/, "").includes("/");
    if (!hasWildcard) {
      // A bare path covers the file itself and everything beneath it. A bare
      // name with no slash also matches that name as a directory or file at
      // any depth, as .gitignore does.
      const bare = glob.replace(/\/+$/, "");
      fn = (path) => path === bare || path.startsWith(bare + "/") || (!hasSlash && (path.endsWith("/" + bare) || path.includes("/" + bare + "/")));
    } else {
      const pattern = glob.endsWith("/") ? glob + "**" : glob;
      const tokens = tokenize(pattern);
      // A pattern without a slash matches against the file name alone.
      fn = hasSlash ? (path) => matchTokens(tokens, path) : (path) => matchTokens(tokens, path.slice(path.lastIndexOf("/") + 1));
    }
  }
  if (cache.size > 500) cache.clear();
  cache.set(rawGlob, fn);
  return fn;
}

export function globsMatch(path: string, globs: readonly string[]): boolean {
  const p = path.replace(/\\/g, "/");
  if (p.length > 1024) return false;
  for (const g of globs) {
    if (typeof g === "string" && g && compile(g)(p)) return true;
  }
  return false;
}
