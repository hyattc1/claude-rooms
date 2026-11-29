// A Bus moves opaque byte blobs between everyone subscribed to one topic.
// Delivery is best effort: a blob may be dropped, duplicated, or arrive out
// of order. The sync protocol in sync.ts is built to converge anyway, and it
// seals every blob before handing it to the bus, so a bus never sees
// plaintext.

export interface RelayStatus {
  url: string;
  state: "connecting" | "open" | "closed";
  /** Events this relay accepted from us. */
  accepted: number;
  /** Events this relay refused, with its last stated reason. */
  rejected: number;
  last_reject_reason: string;
  /** Events delivered to us by this relay, our own echoes included. */
  received: number;
  last_error: string;
  connected_since_ms: number;
}

export interface BusStatus {
  kind: "nostr" | "memory";
  open: number;
  relays: RelayStatus[];
}

export interface BusHandlers {
  /** A blob arrived from another subscriber. */
  onBlob(blob: Uint8Array): void;
  /** The bus went from having no working connection to having one. */
  onUp(): void;
}

export interface Bus {
  start(handlers: BusHandlers): void;
  /** Best effort. Silently dropped when nothing is connected. */
  publish(blob: Uint8Array): void;
  stop(): Promise<void>;
  status(): BusStatus;
}

/** Largest blob a bus must carry. Public relays commonly cap an event at
 *  64 KB, and a blob is base64-encoded inside one, so sync.ts splits anything
 *  larger than this into chunks. */
export const MAX_BLOB_BYTES = 40_000;
