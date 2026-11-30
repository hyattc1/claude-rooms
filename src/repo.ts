// Git inspection, and the mapping from a file on this machine to an identity
// that means the same thing on a teammate's machine.
//
// Two developers never share absolute paths. /Users/connor/app/src/a.ts and
// /home/ryan/code/app/src/a.ts are the same file for coordination purposes
// only if they belong to the same repository and have the same path inside
// it. So every file that reaches the shared document is expressed as
// (repo id, repo-relative path). Files outside any repository are not shared.
//
// Every git call here is asynchronous, bounded by a timeout, and run with
// --no-optional-locks so a background status check never holds index.lock
// while the user or their agent is running a git command of their own.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { cleanDirtyPath, cleanRelPath, refText } from "./sanitize.ts";

export interface RepoInfo {
  /** Absolute, symlink-resolved root of the working tree. */
  root: string;
  /** Stable identity shared by every clone, e.g. "github.com/acme/app". */
  id: string;
  /** Short display name, e.g. "app". */
  name: string;
}

export interface GitSnapshot {
  repo_id: string;
  repo: string;
  branch: string;
  head: string;
  dirty: boolean;
  /** Repo-relative paths with uncommitted changes, capped. */
  dirty_files: string[];
  /** True when dirty_files was cut off at the cap. */
  dirty_truncated: boolean;
  /** Every uncommitted path, uncapped. Used locally, never shared. */
  all_dirty_files: string[];
  /** Root of the working tree this was read from. Local only. */
  root: string;
  /** Fingerprint of this machine and working tree. See SharedGit.tree. */
  tree: string;
  /** Most recent commit subjects, newest first. */
  recent_commits: string[];
}

export const DIRTY_FILES_CAP = 60;
const GIT_TIMEOUT_MS = 2500;

function git(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<string | null> {
  return new Promise((resolvePromise) => {
    execFile(
      "git",
      ["--no-optional-locks", ...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      },
      (err, stdout) => resolvePromise(err ? null : stdout)
    );
  });
}

/** Turn any git remote URL into "host/owner/name", so https and ssh clones
 *  of the same repository agree. Credentials and ports are dropped. */
export function normalizeRemoteUrl(url: string): string {
  let s = url.trim();
  if (!s) return "";
  // scp-like syntax: git@github.com:owner/name.git
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(s);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    s = `${scp[1]}/${scp[2]}`;
  } else {
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
    s = s.replace(/^[^@/]*@/, ""); // user:password@
    s = s.replace(/^([^/:]+):\d+\//, "$1/"); // :port
  }
  s = s.replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  s = s.replace(/\/{2,}/g, "/").replace(/^\/+/, "");
  // Hosts are case-insensitive. Paths are too on every major forge.
  return s.toLowerCase();
}

/** The native realpath also returns the on-disk spelling of each component,
 *  so on a case-insensitive filesystem `src/Auth.ts` and `src/auth.ts` come
 *  out as the same path. */
function realpathOrSelf(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

/** Resolve symlinks for a path that may not exist yet (a file about to be
 *  created) by resolving its nearest existing ancestor. */
export function realpathLenient(p: string): string {
  const abs = resolve(p);
  let cur = abs;
  const tail: string[] = [];
  for (let i = 0; i < 64; i += 1) {
    if (existsSync(cur)) {
      const real = realpathOrSelf(cur);
      return tail.length ? resolve(real, ...tail.reverse()) : real;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.push(basename(cur));
    cur = parent;
  }
  return abs;
}

/** Walk up from `dir` to the nearest directory containing `.git`. */
export function findRepoRoot(dir: string): string | null {
  let cur = realpathLenient(dir);
  for (let i = 0; i < 64; i += 1) {
    if (existsSync(resolve(cur, ".git"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}

export interface SharedFile {
  repo: RepoInfo;
  /** Repo-relative path with forward slashes. */
  path: string;
  /** Key used for locks: unique across repositories. */
  key: string;
}

/** Repository ids are part of every lock key and are shown to agents. */
export const REPO_ID_MAX = 120;
export function repoIdText(id: string): string {
  return refText(id, REPO_ID_MAX);
}

export function fileKey(repoId: string, relPath: string): string {
  return `${repoId}#${relPath}`;
}

export function splitFileKey(key: string): { repoId: string; path: string } {
  const i = key.indexOf("#");
  return i === -1 ? { repoId: "", path: key } : { repoId: key.slice(0, i), path: key.slice(i + 1) };
}

interface CacheEntry<T> {
  value: T;
  at: number;
}

/** Caches repo identity and ignore checks so the edit hooks stay fast. */
export class RepoResolver {
  private readonly repoByRoot = new Map<string, CacheEntry<RepoInfo>>();
  private readonly ignored = new Map<string, CacheEntry<boolean>>();
  private readonly repoTtlMs: number;

  constructor(opts: { repoTtlMs?: number } = {}) {
    this.repoTtlMs = opts.repoTtlMs ?? 60_000;
  }

  /** The repository containing `dir`, or null. */
  async repoFor(dir: string): Promise<RepoInfo | null> {
    const root = findRepoRoot(dir);
    if (!root) return null;
    const hit = this.repoByRoot.get(root);
    if (hit && Date.now() - hit.at < this.repoTtlMs) return hit.value;
    const info = await this.identify(root);
    this.repoByRoot.set(root, { value: info, at: Date.now() });
    return info;
  }

  private async identify(root: string): Promise<RepoInfo> {
    const name = basename(root) || "repo";
    // Prefer origin. Fall back to the first remote, then to the root commit
    // (identical in every clone even with no remote), then to the folder name.
    let remote = (await git(root, ["config", "--get", "remote.origin.url"]))?.trim() ?? "";
    if (!remote) {
      const first = (await git(root, ["remote"]))?.split("\n").map((l) => l.trim()).find(Boolean);
      if (first) remote = (await git(root, ["config", "--get", `remote.${first}.url`]))?.trim() ?? "";
    }
    const normalized = remote ? normalizeRemoteUrl(remote) : "";
    if (normalized) {
      // The same cleaning the reading side applies, so the id in a lock key
      // and the id in a teammate's record are always the same string.
      const id = repoIdText(normalized);
      return { root, id, name: id.split("/").pop() || name };
    }
    const rootCommit = (await git(root, ["rev-list", "--max-parents=0", "--max-count=1", "HEAD"], 4000))?.trim();
    if (rootCommit && /^[0-9a-f]{7,64}$/.test(rootCommit)) {
      return { root, id: `commit:${rootCommit.slice(0, 16)}`, name };
    }
    return { root, id: repoIdText(`dir:${name.toLowerCase()}`), name };
  }

  /** Map an absolute or cwd-relative file path to its shared identity.
   *  Returns null for files outside a repository, inside .git, or ignored. */
  async shared(file: string, cwd: string): Promise<SharedFile | null> {
    const abs = realpathLenient(isAbsolute(file) ? file : resolve(cwd, file));
    const repo = await this.repoFor(dirname(abs));
    if (!repo) return null;
    const rel = relative(repo.root, abs);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    // The shared form of the path. A name that cleaning would change (a
    // control character, doubled spaces) is shared in its cleaned form, the
    // same on every machine.
    const path = cleanRelPath(rel.split(sep).join("/"));
    if (!path || path === ".git" || path.startsWith(".git/")) return null;
    if (await this.isIgnored(repo, path)) return null;
    return { repo, path, key: fileKey(repo.id, path) };
  }

  /** Gitignored files (build output, .env, caches) are local by definition:
   *  they never reach a teammate, so they are neither locked nor announced. */
  private async isIgnored(repo: RepoInfo, path: string): Promise<boolean> {
    const k = `${repo.root}\n${path}`;
    const hit = this.ignored.get(k);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.value;
    // Exit 0: ignored. Exit 1: not ignored. Anything else: treat as not ignored.
    const ignored = await new Promise<boolean>((done) => {
      execFile(
        "git",
        ["--no-optional-locks", "check-ignore", "-q", "--", path],
        { cwd: repo.root, timeout: 1000, windowsHide: true },
        (err) => done(!err)
      );
    });
    if (this.ignored.size > 2000) this.ignored.clear();
    this.ignored.set(k, { value: ignored, at: Date.now() });
    return ignored;
  }

  /** Branch, head, and uncommitted files for the repository at `dir`. */
  async snapshot(dir: string, opts: { commits?: boolean } = {}): Promise<GitSnapshot | null> {
    const repo = await this.repoFor(dir);
    if (!repo) return null;
    const status = await git(repo.root, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal"]);
    if (status === null) return null;
    const parsed = parseStatusV2(status);
    // In the same shared form as lock keys, so the two can be compared.
    parsed.files = parsed.files.map((f) => cleanDirtyPath(f)).filter(Boolean);
    let recent_commits: string[] = [];
    if (opts.commits && parsed.head) {
      const log = await git(repo.root, ["log", "-5", "--format=%s", "--no-color"]);
      if (log) recent_commits = log.split("\n").map((l) => l.trim()).filter(Boolean);
    }
    return {
      repo_id: repo.id,
      repo: repo.name,
      branch: parsed.branch,
      head: parsed.head,
      dirty: parsed.files.length > 0,
      dirty_files: parsed.files.slice(0, DIRTY_FILES_CAP),
      dirty_truncated: parsed.files.length > DIRTY_FILES_CAP,
      all_dirty_files: parsed.files,
      root: repo.root,
      tree: createHash("sha256").update(`${hostname()}\0${repo.root}`).digest("hex").slice(0, 16),
      recent_commits,
    };
  }
}

/** Parse `git status --porcelain=v2 --branch -z`. */
export function parseStatusV2(out: string): { branch: string; head: string; files: string[] } {
  let branch = "";
  let head = "";
  const files: string[] = [];
  const records = out.split("\0");
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (!rec) continue;
    if (rec.startsWith("# branch.oid ")) {
      const oid = rec.slice("# branch.oid ".length).trim();
      head = oid === "(initial)" ? "" : oid.slice(0, 8);
    } else if (rec.startsWith("# branch.head ")) {
      const b = rec.slice("# branch.head ".length).trim();
      branch = b === "(detached)" ? "" : b;
    } else if (rec.startsWith("1 ")) {
      // 1 XY sub mH mI mW hH hI path
      files.push(rec.split(" ").slice(8).join(" "));
    } else if (rec.startsWith("2 ")) {
      // 2 XY sub mH mI mW hH hI Xscore path NUL origPath
      files.push(rec.split(" ").slice(9).join(" "));
      i += 1; // skip the original path record
    } else if (rec.startsWith("u ")) {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      files.push(rec.split(" ").slice(10).join(" "));
    } else if (rec.startsWith("? ")) {
      files.push(rec.slice(2));
    }
  }
  return { branch, head, files: files.filter(Boolean) };
}

/** `git config user.name`, or "" when unset. */
export async function gitUserName(cwd: string): Promise<string> {
  return (await git(cwd, ["config", "--get", "user.name"], 1500))?.trim() ?? "";
}
