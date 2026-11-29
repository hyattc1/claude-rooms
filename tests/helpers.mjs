// Shared helpers for the test suite.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const made = [];

/** A fresh temp directory, symlinks resolved, removed when the process exits. */
export function tmpDir(prefix = "rooms-test-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

process.on("exit", () => {
  for (const dir of made) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

export function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
  });
}

export function write(root, rel, content = "x\n") {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

/** Create a git repository with one commit. `remote` sets origin, which is
 *  what gives two clones on different "machines" the same identity. */
export function makeRepo({ remote, files = { "README.md": "hi\n" }, userName, branch = "main" } = {}) {
  const root = tmpDir("rooms-repo-");
  git(root, "init", "-q", "-b", branch);
  if (userName) git(root, "config", "user.name", userName);
  if (remote) git(root, "remote", "add", "origin", remote);
  for (const [rel, content] of Object.entries(files)) write(root, rel, content);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "initial commit");
  return root;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll until `fn` returns something truthy. Throws with `what` on timeout. */
export async function waitFor(fn, { timeoutMs = 4000, intervalMs = 20, what = "condition" } = {}) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(intervalMs);
  }
}
