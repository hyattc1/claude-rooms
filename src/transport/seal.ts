// Authenticated encryption for everything that leaves the machine.
// AES-256-GCM with a random 96-bit nonce per message, keyed by the value
// derived from the room code (see room-code.ts). The topic is bound in as
// associated data so a blob cannot be replayed into a different room.
//
// Layout: nonce (12) | ciphertext | tag (16)

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export function seal(key: Buffer, plaintext: Uint8Array, topic: string): Uint8Array {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(topic, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}

/** Returns null for anything that does not authenticate: wrong room, wrong
 *  key, truncated, or tampered with. Never throws. */
export function open(key: Buffer, sealed: Uint8Array, topic: string): Uint8Array | null {
  if (sealed.length < NONCE_BYTES + TAG_BYTES) return null;
  try {
    const buf = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
    const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0, NONCE_BYTES));
    decipher.setAAD(Buffer.from(topic, "utf8"));
    decipher.setAuthTag(buf.subarray(buf.length - TAG_BYTES));
    return Buffer.concat([decipher.update(buf.subarray(NONCE_BYTES, buf.length - TAG_BYTES)), decipher.final()]);
  } catch {
    return null;
  }
}
