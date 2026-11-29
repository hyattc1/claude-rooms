// Where claude-rooms keeps its local files. Everything lives under
// CLAUDE_PLUGIN_DATA (set by Claude Code for hooks and MCP servers). The
// fallback only matters for the CLI when it is run by hand outside Claude Code.

import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PLUGIN_NAME = "rooms";

export function dataDir(): string {
  const env = process.env.CLAUDE_PLUGIN_DATA;
  if (env && env.trim()) return env;
  return join(homedir(), ".claude", "plugins", "data", `${PLUGIN_NAME}-fallback`);
}

export function socketsDir(): string {
  return join(dataDir(), "sockets");
}

export function sessionsDir(): string {
  return join(dataDir(), "sessions");
}

export function logsDir(): string {
  return join(dataDir(), "logs");
}

/** Create a directory that only the current user can read. Best effort on
 *  platforms where chmod is a no-op. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Windows, or a directory we do not own. Not fatal.
  }
}

/** Session ids and peer ids end up in file names. Refuse anything that could
 *  escape the directory. */
export function isSafeId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 128 && /^[A-Za-z0-9_.-]+$/.test(id) && !id.startsWith(".");
}
