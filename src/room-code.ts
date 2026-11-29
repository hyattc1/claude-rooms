// Room codes, and the keys derived from them.
//
// A room code is the only secret in the system. Whoever knows it can join.
// It is therefore never sent to a rendezvous server. Instead a slow,
// memory-hard KDF turns the code into two independent values:
//
//   topic  what peers subscribe to on the rendezvous servers
//   key    what encrypts every signaling message end to end
//
// A rendezvous operator sees the topic and ciphertext. Getting from the topic
// back to the code means running scrypt over the whole code space, which is
// what makes a four-word code (about 41 bits) adequate for a room that only
// exists while people are in it.

import { randomInt, scrypt } from "node:crypto";

import { ROOM_CODE_DEFAULT_WORDS, ROOM_CODE_MAX_WORDS, ROOM_CODE_MIN_WORDS } from "./config.ts";
import { WORDLIST } from "./wordlist.ts";

/** Bump when the wire format changes incompatibly. Peers on different
 *  versions derive different topics and simply never meet. */
export const PROTOCOL_VERSION = 4;

const ROOM_CODE_RE = /^[a-z]{3,8}(?:-[a-z]{3,8}){1,7}$/;

export function generateRoomCode(words = ROOM_CODE_DEFAULT_WORDS): string {
  const n = Math.max(ROOM_CODE_MIN_WORDS, Math.min(ROOM_CODE_MAX_WORDS, Math.trunc(words) || ROOM_CODE_DEFAULT_WORDS));
  const parts: string[] = [];
  for (let i = 0; i < n; i += 1) parts.push(WORDLIST[randomInt(0, WORDLIST.length)]);
  return parts.join("-");
}

export function isValidRoomCode(code: string): boolean {
  return ROOM_CODE_RE.test(code);
}

/** Accept what people actually type or paste: any case, spaces or
 *  underscores instead of hyphens, stray quotes or backticks. */
export function normalizeRoomCode(input: string): string | null {
  const s = input
    .trim()
    .toLowerCase()
    .replace(/^[`'"<\[(]+|[`'">\]).,;]+$/g, "")
    .replace(/[\s_]+/g, "-")
    .replace(/-{2,}/g, "-");
  return isValidRoomCode(s) ? s : null;
}

/** Bits of entropy in a generated code of `words` words. */
export function roomCodeEntropyBits(words: number): number {
  return words * Math.log2(WORDLIST.length);
}

export interface RoomKeys {
  /** Hex string peers use as the rendezvous topic. */
  topic: string;
  /** 32-byte key for authenticated encryption of signaling messages. */
  key: Buffer;
}

const SCRYPT_PARAMS = { N: 1 << 16, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

/** Derive the rendezvous topic and encryption key from a room code. Takes
 *  on the order of 100ms by design. */
export function deriveRoomKeys(code: string): Promise<RoomKeys> {
  const salt = `claude-rooms/v${PROTOCOL_VERSION}/room`;
  return new Promise((resolve, reject) => {
    scrypt(code, salt, 64, SCRYPT_PARAMS, (err, out) => {
      if (err) return reject(err);
      resolve({ topic: out.subarray(0, 16).toString("hex"), key: Buffer.from(out.subarray(32, 64)) });
    });
  });
}
