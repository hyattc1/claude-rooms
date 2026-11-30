// A Bus over public Nostr relays (NIP-01).
//
// Why relays. The room needs a rendezvous that works with no account, no
// server of ours, and no setup. Public Nostr relays are exactly that: open
// WebSocket pub/sub servers run by many independent operators. We use them
// as a dumb, redundant message bus and nothing more:
//
//   - Every blob is already sealed with the room key, so a relay sees
//     ciphertext, an opaque topic, and our IP address. Never a room code,
//     a file path, or a name.
//   - We publish ephemeral events (kinds 20000-29999), which relays forward
//     to current subscribers and do not store.
//   - Each session signs with a throwaway key, so a relay cannot link one
//     session to the next.
//   - We connect to several relays at once and publish to all of them. One
//     working relay in common is enough for two peers to meet.
//
// Because this is plain WebSocket traffic over TLS, it works from behind any
// NAT, from WSL2, and through firewalls that block UDP. That is the reason
// this replaced the earlier WebRTC transport.

import { createHash, randomBytes } from "node:crypto";

import { schnorr } from "@noble/curves/secp256k1";

import { cleanText } from "../sanitize.ts";
import type { Bus, BusHandlers, BusStatus, RelayStatus } from "./types.ts";

/** Ephemeral range, and not a kind any published NIP assigns a meaning to. */
export const EVENT_KIND = 21717;
const TOPIC_TAG = "x";
const SUB_ID = "room";

/** Community relays that passed a soak test with a brand new anonymous key:
 *  every event accepted and delivered to a second connection for the whole
 *  run, at sizes up to 30 KB (scripts/probe-relays.mjs). Each is run by a
 *  different operator. Many well known relays are absent on purpose: they
 *  take the first few events from an unknown key and then refuse, which is
 *  worse than refusing outright. Override with the `relays` plugin option. */
export const DEFAULT_RELAYS: readonly string[] = Object.freeze([
  "wss://nos.lol",
  "wss://nostr.mom",
  "wss://relay.nostr.net",
  "wss://purplerelay.com",
  "wss://relay.snort.social",
  "wss://nostr.data.haus",
  "wss://nostr.sathoarder.com",
]);

/** How many relays to hold open at once. */
export const TARGET_RELAYS = 4;
const CONNECT_TIMEOUT_MS = 10_000;
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 60_000;
/** After this many failures in a row, bring the next candidate into play. */
const FAILURES_BEFORE_SPARE = 2;
const REFUSALS_BEFORE_GIVING_UP = 3;
/** A relay that took our events and then starts refusing them (a quota for
 *  unknown keys) is dropped after this many refusals in a row. */
const CONSECUTIVE_REFUSALS_BEFORE_GIVING_UP = 4;
/** A relay that has not reacted to anything we sent for this long is
 *  treated as dead and reconnected. */
const RELAY_SILENCE_MS = 25_000;
/** A relay that refuses our events is left alone for this long, then tried
 *  again. Refusals are often a rate limit or a policy that changes. */
const REFUSED_RETRY_MS = 10 * 60_000;
const SILENCES_BEFORE_GIVING_UP = 2;
const MAX_EVENT_CONTENT = 90_000;

/** Order relays so every peer in a room prefers the same ones, while
 *  different rooms spread across the list (rendezvous hashing). */
export function orderRelaysForTopic(relays: readonly string[], topic: string): string[] {
  return [...new Set(relays)]
    .map((url) => ({ url, score: createHash("sha256").update(`${topic}|${url}`).digest("hex") }))
    .sort((a, b) => (a.score < b.score ? 1 : -1))
    .map((r) => r.url);
}

interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

type WebSocketLike = {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
};
export type WebSocketCtor = new (url: string) => WebSocketLike;

class RelayConn {
  readonly url: string;
  state: RelayStatus["state"] = "closed";
  accepted = 0;
  rejected = 0;
  lastRejectReason = "";
  received = 0;
  lastError = "";
  connectedSinceMs = 0;
  failures = 0;
  private refusalsInARow = 0;
  /** Times in a row this relay went silent after we sent to it. */
  private silences = 0;
  /** When we sent the oldest event this relay has not reacted to in any
   *  way, or 0 if it is up to date. */
  private waitingSince = 0;

  private ws: WebSocketLike | null = null;
  private retry: NodeJS.Timeout | null = null;
  private backoffMs = BACKOFF_MIN_MS;
  private closedForGood = false;
  private readonly bus: NostrBus;

  constructor(url: string, bus: NostrBus) {
    this.url = url;
    this.bus = bus;
  }

  connect(): void {
    if (this.closedForGood || this.ws) return;
    this.state = "connecting";
    let ws: WebSocketLike;
    try {
      ws = new this.bus.WebSocketImpl(this.url);
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      this.onDown();
      return;
    }
    this.ws = ws;
    // A relay that neither answers nor refuses would otherwise hold a slot
    // forever.
    const connectTimer = setTimeout(() => {
      if (this.ws !== ws || this.state === "open") return;
      this.lastError = "connection timed out";
      this.abandon(ws);
    }, CONNECT_TIMEOUT_MS);
    connectTimer.unref?.();
    ws.onopen = () => {
      if (this.ws !== ws) return;
      clearTimeout(connectTimer);
      this.state = "open";
      this.connectedSinceMs = Date.now();
      this.waitingSince = 0;
      try {
        // `since` keeps a relay that does store ephemeral events from
        // replaying old ones at us.
        ws.send(JSON.stringify(["REQ", SUB_ID, { kinds: [EVENT_KIND], [`#${TOPIC_TAG}`]: [this.bus.topic], since: Math.floor(Date.now() / 1000) - 30 }]));
      } catch (e) {
        this.lastError = e instanceof Error ? e.message : String(e);
      }
      this.bus.relayOpened();
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.onMessage(ev.data);
    };
    ws.onerror = (ev) => {
      if (this.ws !== ws) return;
      const msg = (ev as { message?: unknown } | null)?.message;
      this.lastError = typeof msg === "string" && msg ? msg : "connection error";
      // A failed connection attempt is reported differently across Node
      // versions: Node 22 fires only `error`, later versions follow it with
      // `close`. Treat an error before the socket opened as the failure.
      if (this.state !== "open") {
        clearTimeout(connectTimer);
        this.abandon(ws);
      }
    };
    ws.onclose = () => {
      clearTimeout(connectTimer);
      if (this.ws !== ws) return;
      this.ws = null;
      this.onDown();
    };
  }

  /** Give up on a socket that never opened, and schedule a retry. */
  private abandon(ws: WebSocketLike): void {
    if (this.ws !== ws) return;
    this.ws = null;
    try {
      ws.close();
    } catch {
      // never opened
    }
    this.onDown();
  }

  private onDown(): void {
    const wasOpen = this.state === "open";
    this.state = "closed";
    if (this.closedForGood) return;
    // A connection that stayed up for a while earns a fresh backoff.
    if (wasOpen && Date.now() - this.connectedSinceMs > 30_000) {
      this.backoffMs = BACKOFF_MIN_MS;
      this.failures = 0;
    } else {
      this.failures += 1;
    }
    this.bus.relayFailed(this);
    const delay = this.backoffMs * (0.7 + Math.random() * 0.6);
    this.backoffMs = Math.min(BACKOFF_MAX_MS, this.backoffMs * 2);
    this.retry = setTimeout(() => {
      this.retry = null;
      this.connect();
    }, delay);
    this.retry.unref?.();
  }

  private onMessage(data: unknown): void {
    if (typeof data !== "string" || data.length > MAX_EVENT_CONTENT * 2) return;
    let msg: unknown;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!Array.isArray(msg)) return;
    switch (msg[0]) {
      case "EVENT": {
        const ev = msg[2] as Partial<NostrEvent> | undefined;
        if (msg[1] !== SUB_ID || !ev || typeof ev.id !== "string" || typeof ev.content !== "string") return;
        this.received += 1;
        this.waitingSince = 0;
        this.failures = 0;
        this.bus.deliver(ev as NostrEvent);
        return;
      }
      case "OK": {
        // Any reply proves the socket is alive, whether or not this relay
        // echoes our own events back to us.
        this.waitingSince = 0;
        if (msg[2] === true) {
          this.accepted += 1;
          this.refusalsInARow = 0;
          this.silences = 0;
        } else {
          this.rejected += 1;
          this.refusalsInARow += 1;
          this.lastRejectReason = cleanText(msg[3], 160) || "rejected";
          // A relay that has never taken an event from us is not going to
          // start, and one that has stopped is not going to resume soon.
          // Stop using it and let a spare take its place.
          if ((this.accepted === 0 && this.rejected >= REFUSALS_BEFORE_GIVING_UP) || this.refusalsInARow >= CONSECUTIVE_REFUSALS_BEFORE_GIVING_UP) {
            this.lastError = `refuses our events: ${this.lastRejectReason}`;
            this.park(REFUSED_RETRY_MS);
            this.bus.relayRefused();
          }
        }
        return;
      }
      case "NOTICE": {
        if (typeof msg[1] === "string") this.lastError = `notice: ${cleanText(msg[1], 160)}`;
        return;
      }
      case "CLOSED": {
        // The relay dropped our subscription. Start over.
        this.lastError = `subscription closed: ${cleanText(msg[2], 160)}`;
        this.reconnect();
        return;
      }
      default:
        return;
    }
  }

  send(event: NostrEvent): void {
    const ws = this.ws;
    if (!ws || this.state !== "open") return;
    // A healthy relay answers every event with OK. If it has said nothing
    // at all since an event we sent a good while ago, the socket is dead
    // without knowing it. Measured in time, not in events: several events in
    // one burst is normal and proves nothing.
    const now = Date.now();
    if (this.waitingSince > 0 && now - this.waitingSince > this.bus.silenceMs) {
      this.waitingSince = 0;
      this.silences += 1;
      // Reconnecting fixes a dead socket. A relay that goes quiet again
      // straight away is swallowing what we send, and is no use: step aside
      // for a spare and try it again much later.
      if (this.silences >= SILENCES_BEFORE_GIVING_UP) {
        this.silences = 0;
        this.lastError = "connects but does not answer";
        this.park(REFUSED_RETRY_MS);
        this.bus.relayRefused();
      } else {
        this.lastError = "no traffic from relay, reconnecting";
        this.reconnect();
      }
      return;
    }
    try {
      ws.send(JSON.stringify(["EVENT", event]));
      if (this.waitingSince === 0) this.waitingSince = now;
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
    }
  }

  private reconnect(): void {
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      // ignore
    }
    this.onDown();
  }

  /** Stop using this relay for a while, then start over with it. */
  private park(ms: number): void {
    const ws = this.ws;
    this.ws = null;
    this.state = "closed";
    try {
      ws?.close();
    } catch {
      // ignore
    }
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      this.retry = null;
      this.accepted = 0;
      this.rejected = 0;
      this.refusalsInARow = 0;
      this.backoffMs = BACKOFF_MIN_MS;
      this.connect();
    }, ms);
    this.retry.unref?.();
  }

  close(): void {
    this.closedForGood = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    const ws = this.ws;
    this.ws = null;
    this.state = "closed";
    if (!ws) return;
    try {
      if (ws.readyState === 1) ws.send(JSON.stringify(["CLOSE", SUB_ID]));
    } catch {
      // ignore
    }
    try {
      ws.close();
    } catch {
      // ignore
    }
  }

  status(): RelayStatus {
    return {
      url: this.url,
      state: this.state,
      accepted: this.accepted,
      rejected: this.rejected,
      last_reject_reason: this.lastRejectReason,
      received: this.received,
      last_error: cleanText(this.lastError, 200),
      connected_since_ms: this.state === "open" ? this.connectedSinceMs : 0,
    };
  }
}

export interface NostrBusOpts {
  topic: string;
  /** Candidate relays. Ordered per topic internally. */
  relays?: readonly string[];
  /** How many to keep open. Defaults to TARGET_RELAYS, or all of a short list. */
  target?: number;
  /** How long a relay may ignore us before it counts as dead. For tests. */
  silenceMs?: number;
  WebSocketImpl?: WebSocketCtor;
}

export class NostrBus implements Bus {
  readonly topic: string;
  readonly WebSocketImpl: WebSocketCtor;
  readonly silenceMs: number;
  private readonly candidates: string[];
  private readonly target: number;
  private readonly conns: RelayConn[] = [];
  private nextSpare: number;
  private handlers: BusHandlers | null = null;
  private readonly secretKey: Uint8Array;
  private readonly pubkey: string;
  private stopped = false;

  constructor(opts: NostrBusOpts) {
    this.topic = opts.topic;
    const impl = opts.WebSocketImpl ?? (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
    if (!impl) throw new Error("No WebSocket implementation available. Node 22 or newer is required.");
    this.WebSocketImpl = impl;
    this.candidates = orderRelaysForTopic(opts.relays && opts.relays.length > 0 ? opts.relays : DEFAULT_RELAYS, opts.topic);
    this.target = Math.max(1, Math.min(opts.target ?? TARGET_RELAYS, this.candidates.length));
    this.nextSpare = this.target;
    this.silenceMs = opts.silenceMs ?? RELAY_SILENCE_MS;
    this.secretKey = schnorr.utils.randomPrivateKey();
    this.pubkey = Buffer.from(schnorr.getPublicKey(this.secretKey)).toString("hex");
  }

  start(handlers: BusHandlers): void {
    if (this.handlers || this.stopped) return;
    this.handlers = handlers;
    for (const url of this.candidates.slice(0, this.target)) {
      const conn = new RelayConn(url, this);
      this.conns.push(conn);
      conn.connect();
    }
  }

  // ---- called by RelayConn ----

  relayOpened(): void {
    if (this.stopped) return;
    // Announce on every (re)connection, not only the first: a peer may be
    // reachable only through the relay that just came back.
    this.handlers?.onUp();
  }

  relayFailed(conn: RelayConn): void {
    if (this.stopped) return;
    // Keep `target` healthy relays by bringing in a spare for one that keeps
    // failing. The failing one keeps retrying in the background.
    if (conn.failures >= FAILURES_BEFORE_SPARE && this.nextSpare < this.candidates.length) {
      const healthy = this.conns.filter((c) => c.state === "open" || c.failures < FAILURES_BEFORE_SPARE).length;
      if (healthy < this.target) {
        const spare = new RelayConn(this.candidates[this.nextSpare], this);
        this.nextSpare += 1;
        this.conns.push(spare);
        spare.connect();
      }
    }
  }

  /** A relay turned out to reject everything we send (an allowlist, a paid
   *  tier, a policy against unknown keys). Replace it. */
  relayRefused(): void {
    if (this.stopped || this.nextSpare >= this.candidates.length) return;
    const spare = new RelayConn(this.candidates[this.nextSpare], this);
    this.nextSpare += 1;
    this.conns.push(spare);
    spare.connect();
  }

  deliver(ev: NostrEvent): void {
    if (this.stopped || !this.handlers) return;
    if (ev.pubkey === this.pubkey) return; // our own echo
    if (ev.content.length > MAX_EVENT_CONTENT) return;
    let blob: Buffer;
    try {
      blob = Buffer.from(ev.content, "base64");
    } catch {
      return;
    }
    // No signature check and no de-duplication by event id here. The relay
    // is not trusted, so neither field means anything until the sealed
    // payload has authenticated against the room key. The sync layer drops
    // repeats after that.
    this.handlers.onBlob(blob);
  }

  publish(blob: Uint8Array): void {
    if (this.stopped) return;
    const open = this.conns.filter((c) => c.state === "open");
    if (open.length === 0) return;
    const event = this.sign(Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength).toString("base64"));
    for (const conn of open) conn.send(event);
  }

  private sign(content: string): NostrEvent {
    const created_at = Math.floor(Date.now() / 1000);
    const tags = [[TOPIC_TAG, this.topic]];
    const idBytes = createHash("sha256").update(JSON.stringify([0, this.pubkey, created_at, EVENT_KIND, tags, content])).digest();
    const sig = Buffer.from(schnorr.sign(idBytes, this.secretKey, randomBytes(32))).toString("hex");
    return { id: idBytes.toString("hex"), pubkey: this.pubkey, created_at, kind: EVENT_KIND, tags, content, sig };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const conn of this.conns) conn.close();
  }

  status(): BusStatus {
    const relays = this.conns.map((c) => c.status());
    return { kind: "nostr", open: relays.filter((r) => r.state === "open").length, relays };
  }
}
