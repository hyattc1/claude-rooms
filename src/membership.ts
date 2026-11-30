// Which room a session is in, on disk, so that resuming a session
// (`claude --continue`, `claude --resume`) puts it back in its room with the
// same identity. One small file per session id, readable only by the user.
// It holds the room code, which is the room's only secret.

import { readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { dataDir, ensurePrivateDir, isSafeId, sessionsDir } from "./paths.ts";

export interface Membership {
  room_code: string;
  name: string;
  peer_id: string;
  joined_at_ms: number;
  /** Last time this session was seen active in the room. */
  updated_at_ms: number;
  /** Run id this identity last used on the wire. See RoomSync.epoch. */
  epoch?: number;
}

/** A session resumed after this long does not rejoin on its own. */
export const REJOIN_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const FILE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function fileFor(sessionId: string): string | null {
  return isSafeId(sessionId) ? join(sessionsDir(), `${sessionId}.json`) : null;
}

export function readMembership(sessionId: string): Membership | null {
  const p = fileFor(sessionId);
  if (!p) return null;
  try {
    const m = JSON.parse(readFileSync(p, "utf8")) as Partial<Membership>;
    if (typeof m.room_code !== "string" || typeof m.name !== "string" || typeof m.peer_id !== "string") return null;
    return {
      room_code: m.room_code,
      name: m.name,
      peer_id: m.peer_id,
      joined_at_ms: typeof m.joined_at_ms === "number" ? m.joined_at_ms : 0,
      updated_at_ms: typeof m.updated_at_ms === "number" ? m.updated_at_ms : 0,
      ...(typeof m.epoch === "number" && Number.isFinite(m.epoch) ? { epoch: m.epoch } : {}),
    };
  } catch {
    return null;
  }
}

export function writeMembership(sessionId: string, m: Membership): void {
  const p = fileFor(sessionId);
  if (!p) return;
  try {
    ensurePrivateDir(sessionsDir());
    writeFileSync(p, JSON.stringify(m, null, 2), { encoding: "utf8", mode: 0o600 });
  } catch {
    // Losing this only costs the automatic rejoin on resume.
  }
}

export function removeMembership(sessionId: string): void {
  const p = fileFor(sessionId);
  if (!p) return;
  try {
    unlinkSync(p);
  } catch {
    // not there
  }
}

/** Delete session files and redaction logs nobody will come back for. */
export function sweepOldFiles(now = Date.now()): void {
  for (const [dir, test] of [
    [sessionsDir(), (n: string) => n.endsWith(".json")],
    [dataDir(), (n: string) => /^redactions-.*\.log$/.test(n)],
  ] as const) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!test(name)) continue;
      const full = join(dir, name);
      try {
        if (now - statSync(full).mtimeMs > FILE_MAX_AGE_MS) unlinkSync(full);
      } catch {
        // raced with another process
      }
    }
  }
}
