// Keeps one Room's document in step with its peers over a best-effort Bus.
//
// Four message types, all sealed with the room key:
//
//   STATE   broadcast   "here is my state vector"      on connect, then every 20s
//   UPDATE  broadcast   "here is a change I just made"
//   SYNC    addressed   "here is what you are missing"
//   BYE     broadcast   "I am leaving"
//
// The bus may drop messages, so correctness never depends on any single
// UPDATE arriving. Every STATE carries the sender's state vector. A peer that
// sees someone is behind sends them the difference; a peer that sees it is
// behind itself re-announces its own state so someone sends it the
// difference. Left alone, any two peers that can hear each other converge
// within a heartbeat or two. A STATE also doubles as the presence heartbeat.
//
// Large payloads (a newcomer's first sync of a long-lived room) are split
// into CHUNK frames so they fit a relay's event size limit.

import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";

import type { Room } from "../room.ts";
import { open, seal } from "./seal.ts";
import { MAX_BLOB_BYTES, type Bus, type BusStatus } from "./types.ts";

const FRAME_VERSION = 2;
const T_STATE = 1;
const T_UPDATE = 2;
const T_SYNC = 3;
const T_BYE = 4;
const T_CHUNK = 5;

export const HEARTBEAT_MS = 20_000;
/** Long enough to merge a burst of writes into one message, short enough
 *  that a file hold reaches teammates before they are likely to want it. */
const UPDATE_DEBOUNCE_MS = 30;
/** Do not answer the same peer's lag more often than this. */
const SYNC_REPLY_MIN_INTERVAL_MS = 1500;
const STATE_MIN_INTERVAL_MS = 1500;
const STATE_REQUEST_MIN_INTERVAL_MS = 300;
const STALE_PEER_STATE_MS = 800;
const CONFIRM_AFTER_UPDATE_MS = 2000;
const CHUNK_INTERVAL_MS = 60;
const SEEN_NONCES_MAX = 4000;
/** Bookkeeping per sender is bounded, whatever names show up. */
const MAX_TRACKED_SENDERS = 64;
/** At most one answer to a sender we have no record of in this long. */
const STRANGER_REPLY_MIN_INTERVAL_MS = 5000;
const DEFER_REPLY_MS = 1500;
const CHUNK_PAYLOAD_BYTES = MAX_BLOB_BYTES - 400;
const MAX_REASSEMBLY_BYTES = 4 * 1024 * 1024;
const MAX_PARTIALS = 8;
const REASSEMBLY_TTL_MS = 30_000;
const REMOTE = Symbol("remote");
/** Rate limits and ages inside this file are measured on the monotonic
 *  clock. They are about elapsed time, and must not move when the wall clock
 *  is adjusted (or, in tests, frozen). */
const mono = (): number => performance.now();

export interface SyncOpts {
  room: Room;
  bus: Bus;
  topic: string;
  key: Buffer;
  heartbeatMs?: number;
  now?: () => number;
  /** The run id must exceed this. A resumed session passes the run id it
   *  used last time, so that it is still newer if the clock has been set
   *  back in between. Receivers ignore runs older than the newest they know. */
  afterEpoch?: number;
  /** Called once if the same identity turns out to be live in another,
   *  newer process. */
  onTwin?: () => void;
}

export interface SyncStatus {
  bus: BusStatus;
  frames_sent: number;
  frames_received: number;
  frames_rejected: number;
  last_received_ms: number;
  synced_with_peer: boolean;
}

interface Partial {
  parts: Array<Uint8Array | undefined>;
  have: number;
  bytes: number;
  at: number;
}

export class RoomSync {
  private readonly room: Room;
  private readonly bus: Bus;
  private readonly topic: string;
  private readonly key: Buffer;
  private readonly heartbeatMs: number;
  private readonly now: () => number;
  private readonly onTwin: (() => void) | undefined;

  private started = false;
  private stopped = false;
  private heartbeat: NodeJS.Timeout | null = null;
  private updateTimer: NodeJS.Timeout | null = null;
  private stateTimer: NodeJS.Timeout | null = null;
  private confirmTimer: NodeJS.Timeout | null = null;
  private pendingUpdates: Uint8Array[] = [];
  /** Monotonic time of the last STATE we sent. Never, to begin with: the
   *  monotonic clock starts near zero, so zero would look recent. */
  private lastStateSentMs = Number.NEGATIVE_INFINITY;
  private readonly lastSyncReplyMs = new Map<string, number>();
  private readonly replyTimers = new Map<string, NodeJS.Timeout>();
  private readonly latestPeerSv = new Map<string, Uint8Array>();
  /** When each state vector above was received, on the monotonic clock. */
  private readonly latestPeerSvAt = new Map<string, number>();
  private readonly partials = new Map<string, Partial>();
  private chunkSeq = 0;
  /** This run's id (when it started, and always greater than the previous
   *  run's), and how many frames it has sent. */
  readonly epoch: number;
  private seq = 0;
  private readonly senders = new Map<string, { epoch: number; maxSeq: number; byeSeq: number }>();
  private lastStrangerReplyMs = Number.NEGATIVE_INFINITY;
  private twinReported = false;
  private readonly seenNonces = new Set<string>();
  private outbox: Uint8Array[] = [];
  private outboxTimer: NodeJS.Timeout | null = null;

  private framesSent = 0;
  private framesReceived = 0;
  private framesRejected = 0;
  private lastReceivedMs = 0;
  private syncedWithPeer = false;
  private announcedSelf = false;
  private readonly syncWaiters = new Set<() => void>();

  private readonly onDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === REMOTE || this.stopped) return;
    this.pendingUpdates.push(update);
    if (!this.updateTimer) {
      this.updateTimer = setTimeout(() => this.flushUpdates(), UPDATE_DEBOUNCE_MS);
      this.updateTimer.unref?.();
    }
  };

  constructor(opts: SyncOpts) {
    this.room = opts.room;
    this.bus = opts.bus;
    this.topic = opts.topic;
    this.key = opts.key;
    this.epoch = Math.max(Date.now(), (opts.afterEpoch ?? 0) + 1);
    this.onTwin = opts.onTwin;
    this.heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.room.doc.on("update", this.onDocUpdate);
    this.bus.start({
      onBlob: (blob) => this.receive(blob),
      onUp: () => this.onBusUp(),
    });
    // Jitter the heartbeat so peers that joined together do not stay in step.
    const period = this.heartbeatMs * (0.85 + Math.random() * 0.3);
    this.heartbeat = setInterval(() => {
      this.sendState(true);
      this.expirePartials();
    }, period);
    this.heartbeat.unref?.();
  }

  private onBusUp(): void {
    if (this.stopped) return;
    if (!this.announcedSelf) {
      // What we wrote before the bus came up (our own record) was never
      // broadcast. Send it now so peers do not have to ask for it.
      this.announcedSelf = true;
      this.pendingUpdates = [];
      const all = Y.encodeStateAsUpdate(this.room.doc);
      if (all.length <= MAX_BLOB_BYTES) this.send(this.frame(T_UPDATE, (enc) => encoding.writeVarUint8Array(enc, all)));
    }
    this.sendState(true);
  }

  /** Resolves once we have exchanged state with at least one peer, or after
   *  `timeoutMs`. Returns whether a peer was found. */
  waitForPeer(timeoutMs: number): Promise<boolean> {
    if (this.syncedWithPeer) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.syncWaiters.delete(done);
        resolve(this.syncedWithPeer);
      };
      const timer = setTimeout(done, timeoutMs);
      this.syncWaiters.add(done);
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    // Push out anything still buffered, then say goodbye, before the flag
    // stops further sends.
    this.flushUpdates();
    this.send(this.frame(T_BYE));
    this.stopped = true;
    this.room.doc.off("update", this.onDocUpdate);
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.updateTimer) clearTimeout(this.updateTimer);
    if (this.stateTimer) clearTimeout(this.stateTimer);
    if (this.confirmTimer) clearTimeout(this.confirmTimer);
    if (this.outboxTimer) clearTimeout(this.outboxTimer);
    this.outbox = [];
    for (const t of this.replyTimers.values()) clearTimeout(t);
    this.replyTimers.clear();
    for (const done of [...this.syncWaiters]) done();
    // Give the sockets a moment to flush the goodbye.
    await new Promise((r) => setTimeout(r, 120));
    await this.bus.stop();
  }

  status(): SyncStatus {
    return {
      bus: this.bus.status(),
      frames_sent: this.framesSent,
      frames_received: this.framesReceived,
      frames_rejected: this.framesRejected,
      last_received_ms: this.lastReceivedMs,
      synced_with_peer: this.syncedWithPeer,
    };
  }

  // ---------- sending ----------

  /** Every frame starts: version, type, sender, epoch, sequence number.
   *  The epoch is when this run of the sender started and the sequence
   *  number counts its frames. Both sit inside the seal, so a relay cannot
   *  alter them. They let a receiver tell a replayed goodbye from a real one. */
  private frame(type: number, body?: (enc: encoding.Encoder) => void): Uint8Array {
    const enc = encoding.createEncoder();
    encoding.writeUint8(enc, FRAME_VERSION);
    encoding.writeUint8(enc, type);
    encoding.writeVarString(enc, this.room.peerId);
    encoding.writeFloat64(enc, this.epoch);
    encoding.writeVarUint(enc, (this.seq += 1));
    body?.(enc);
    return encoding.toUint8Array(enc);
  }

  private send(frame: Uint8Array): void {
    if (this.stopped) return;
    if (frame.length <= MAX_BLOB_BYTES) {
      this.publish(frame);
      return;
    }
    const total = Math.ceil(frame.length / CHUNK_PAYLOAD_BYTES);
    const id = `${this.room.peerId.slice(0, 8)}.${(this.chunkSeq += 1).toString(36)}.${this.now().toString(36)}`;
    for (let i = 0; i < total; i += 1) {
      const part = frame.subarray(i * CHUNK_PAYLOAD_BYTES, (i + 1) * CHUNK_PAYLOAD_BYTES);
      this.outbox.push(
        this.frame(T_CHUNK, (enc) => {
          encoding.writeVarString(enc, id);
          encoding.writeVarUint(enc, i);
          encoding.writeVarUint(enc, total);
          encoding.writeVarUint8Array(enc, part);
        })
      );
    }
    this.drainOutbox();
  }

  /** Chunks go out one at a time with a short gap. A relay sent a burst of
   *  large events in one tick may throttle or drop them. */
  private drainOutbox(): void {
    if (this.outboxTimer || this.stopped) return;
    const next = this.outbox.shift();
    if (!next) return;
    this.publish(next);
    if (this.outbox.length === 0) return;
    this.outboxTimer = setTimeout(() => {
      this.outboxTimer = null;
      this.drainOutbox();
    }, CHUNK_INTERVAL_MS);
    this.outboxTimer.unref?.();
  }

  private publish(frame: Uint8Array): void {
    try {
      this.bus.publish(seal(this.key, frame, this.topic));
      this.framesSent += 1;
    } catch {
      // A bus that cannot send right now recovers through the next STATE.
    }
  }

  private flushUpdates(): void {
    if (this.updateTimer) {
      clearTimeout(this.updateTimer);
      this.updateTimer = null;
    }
    if (this.pendingUpdates.length === 0) return;
    const merged = this.pendingUpdates.length === 1 ? this.pendingUpdates[0] : Y.mergeUpdates(this.pendingUpdates);
    this.pendingUpdates = [];
    this.send(this.frame(T_UPDATE, (enc) => encoding.writeVarUint8Array(enc, merged)));
    this.scheduleConfirmation();
  }

  /** An update can be lost on the way. Waiting for the next heartbeat to
   *  notice would leave a file hold unknown to a teammate for up to twenty
   *  seconds, so shortly after a burst of changes we announce our state once
   *  more. A peer that got everything ignores it. One that did not asks. */
  private scheduleConfirmation(): void {
    if (this.confirmTimer || this.stopped) return;
    this.confirmTimer = setTimeout(() => {
      this.confirmTimer = null;
      this.sendState(false);
    }, CONFIRM_AFTER_UPDATE_MS);
    this.confirmTimer.unref?.();
  }

  /** Announce our state vector. `force` bypasses the rate limit, for the
   *  heartbeat and for a fresh connection. */
  private sendState(force = false, minIntervalMs = STATE_MIN_INTERVAL_MS): void {
    if (this.stopped) return;
    const t = mono();
    const wait = minIntervalMs - (t - this.lastStateSentMs);
    if (!force && wait > 0) {
      if (!this.stateTimer) {
        this.stateTimer = setTimeout(() => {
          this.stateTimer = null;
          this.sendState(true);
        }, wait);
        this.stateTimer.unref?.();
      }
      return;
    }
    this.lastStateSentMs = t;
    // Flush first, so the state vector we announce never runs ahead of the
    // updates we have actually published.
    this.flushUpdates();
    const sv = Y.encodeStateVector(this.room.doc);
    this.send(this.frame(T_STATE, (enc) => encoding.writeVarUint8Array(enc, sv)));
  }

  // ---------- receiving ----------

  private receive(blob: Uint8Array): void {
    if (this.stopped) return;
    const plain = open(this.key, blob, this.topic);
    if (!plain) {
      this.framesRejected += 1;
      return;
    }
    // The same frame arrives once per relay. Recognize repeats by the nonce,
    // and only now that the frame has authenticated: a relay must not be
    // able to make us discard a genuine frame by sending junk first.
    const nonce = Buffer.from(blob.buffer, blob.byteOffset, 12).toString("base64");
    if (this.seenNonces.has(nonce)) return;
    this.seenNonces.add(nonce);
    if (this.seenNonces.size > SEEN_NONCES_MAX) {
      let drop = SEEN_NONCES_MAX / 2;
      for (const old of this.seenNonces) {
        this.seenNonces.delete(old);
        if ((drop -= 1) <= 0) break;
      }
    }
    try {
      this.handle(plain, 0);
    } catch {
      // A malformed frame from a peer must never take the server down.
      this.framesRejected += 1;
    }
  }

  private handle(plain: Uint8Array, depth: number): void {
    const dec = decoding.createDecoder(plain);
    if (decoding.readUint8(dec) !== FRAME_VERSION) return;
    const type = decoding.readUint8(dec);
    const from = decoding.readVarString(dec);
    const epoch = decoding.readFloat64(dec);
    const seq = decoding.readVarUint(dec);
    if (!from || from.length > 64 || !Number.isFinite(epoch)) return;
    if (from === this.room.peerId) {
      // Our own identity, from a newer run than ours: the same session is
      // open in another process. Teammates follow the newest run and ignore
      // the rest, so we would be invisible. Let the owner take a new identity.
      if (epoch > this.epoch && !this.twinReported) {
        this.twinReported = true;
        this.onTwin?.();
      }
      return;
    }

    this.framesReceived += 1;
    this.lastReceivedMs = this.now();

    // Where this frame sits in the sender's history. A frame from an earlier
    // run of the sender, or from before its goodbye, is a late arrival or a
    // replay: its document content is still safe to apply (updates are
    // idempotent), but it says nothing about whether the sender is here now.
    let seen = this.senders.get(from);
    if (!seen || epoch > seen.epoch) {
      seen = { epoch, maxSeq: 0, byeSeq: 0 };
      this.senders.delete(from);
      this.senders.set(from, seen);
      // A new run of this peer starts from nothing. What we sent the last
      // one does not count against answering it promptly.
      this.lastSyncReplyMs.delete(from);
      if (this.senders.size > MAX_TRACKED_SENDERS) this.forgetOldestSender();
    }
    const current = epoch === seen.epoch;
    const stale = !current || seq <= seen.byeSeq;
    if (current && seq > seen.maxSeq) seen.maxSeq = seq;

    if (type === T_BYE) {
      // Only the newest frame of the current run can be a real goodbye.
      if (!current || seq < seen.maxSeq) return;
      seen.byeSeq = seq;
      this.room.presence.gone(from);
      this.latestPeerSv.delete(from);
      this.latestPeerSvAt.delete(from);
      return;
    }
    if (!stale) {
      const known = this.room.presence.isOnline(from);
      this.room.presence.heard(from);
      // Someone new can hear us. Say hello now, so they need not wait for
      // our next heartbeat to learn we are here.
      if (!known) this.sendState(false, STATE_REQUEST_MIN_INTERVAL_MS);
    }

    switch (type) {
      case T_STATE: {
        if (!stale) this.onPeerState(from, decoding.readVarUint8Array(dec));
        return;
      }
      case T_UPDATE: {
        Y.applyUpdate(this.room.doc, decoding.readVarUint8Array(dec), REMOTE);
        return;
      }
      case T_SYNC: {
        const to = decoding.readVarString(dec);
        if (to !== this.room.peerId) {
          // Someone else has just sent this peer what it was missing. Our
          // own answer to the same request would be a copy.
          const pending = this.replyTimers.get(to);
          if (pending) {
            clearTimeout(pending);
            this.replyTimers.delete(to);
          }
          return;
        }
        Y.applyUpdate(this.room.doc, decoding.readVarUint8Array(dec), REMOTE);
        this.markSynced();
        return;
      }
      case T_CHUNK: {
        if (depth > 0) return; // chunks never nest
        if (this.replyTimers.size > 0) this.deferReplies();
        const id = decoding.readVarString(dec);
        const index = decoding.readVarUint(dec);
        const total = decoding.readVarUint(dec);
        const part = decoding.readVarUint8Array(dec);
        const whole = this.reassemble(`${from}/${id}`, index, total, part);
        if (whole) this.handle(whole, depth + 1);
        return;
      }
      default:
        return;
    }
  }

  private onPeerState(from: string, theirSv: Uint8Array): void {
    const mine = Y.decodeStateVector(Y.encodeStateVector(this.room.doc));
    const theirs = Y.decodeStateVector(theirSv);
    let theyAreBehind = false;
    let iAmBehind = false;
    for (const [client, clock] of mine) {
      if ((theirs.get(client) ?? 0) < clock) {
        theyAreBehind = true;
        break;
      }
    }
    for (const [client, clock] of theirs) {
      if ((mine.get(client) ?? 0) < clock) {
        iAmBehind = true;
        break;
      }
    }
    this.latestPeerSv.set(from, theirSv);
    this.latestPeerSvAt.set(from, performance.now());
    // "Synced" means we hold everything this peer holds. Having sent them
    // something proves nothing about what we have received.
    if (!iAmBehind) this.markSynced();
    if (theyAreBehind) this.scheduleSyncReply(from);
    // Ask for what we lack by announcing our own state. Whoever has it answers.
    // Asking is urgent (we are missing something), so it may go out sooner
    // than a routine announcement.
    if (iAmBehind) this.sendState(false, STATE_REQUEST_MIN_INTERVAL_MS);
  }

  /** Send `to` what it is missing, after a short random delay. In a room of
   *  several peers the delay lets the first answer land, so the newcomer's
   *  next STATE cancels the rest instead of everyone sending the same data. */
  private scheduleSyncReply(to: string): void {
    if (this.replyTimers.has(to)) return;
    // A sender with no record in the room is answered too, but sparingly.
    // It has to be answered: two groups that formed apart (one side asleep
    // while the other joined) each know only their own members, and would
    // otherwise never merge. It has to be sparing: a stream of made-up
    // sender names must not turn each one into a full copy of the document
    // from every member.
    if (!this.room.knowsActor(to)) {
      const t = mono();
      if (t - this.lastStrangerReplyMs < STRANGER_REPLY_MIN_INTERVAL_MS) return;
      this.lastStrangerReplyMs = t;
    }
    const since = mono() - (this.lastSyncReplyMs.get(to) ?? Number.NEGATIVE_INFINITY);
    const delay = Math.max(0, SYNC_REPLY_MIN_INTERVAL_MS - since) + Math.floor(Math.random() * 250);
    this.armReply(to, delay);
  }

  private armReply(to: string, delay: number): void {
    const timer = setTimeout(() => {
      this.replyTimers.delete(to);
      this.fireSyncReply(to);
    }, delay);
    timer.unref?.();
    this.replyTimers.set(to, timer);
  }

  /** Another member is in the middle of sending someone a large answer. Hold
   *  ours back until it has landed, at which point ours is usually moot. */
  private deferReplies(): void {
    for (const [to, timer] of this.replyTimers) {
      clearTimeout(timer);
      this.armReply(to, DEFER_REPLY_MS + Math.floor(Math.random() * 250));
    }
  }

  private fireSyncReply(to: string): void {
    if (this.stopped) return;
    const sv = this.latestPeerSv.get(to);
    if (!sv) return;
    // If the reply was held back, what we know of the peer is old, and it
    // has probably caught up since. Announce our state instead of resending
    // data it may have: a peer that is still behind answers at once and gets
    // a fresh diff.
    if (performance.now() - (this.latestPeerSvAt.get(to) ?? 0) > STALE_PEER_STATE_MS) {
      this.sendState(false, STATE_REQUEST_MIN_INTERVAL_MS);
      return;
    }
    this.flushUpdates();
    const diff = Y.encodeStateAsUpdate(this.room.doc, sv);
    // An update that carries nothing is two zero bytes.
    if (diff.length <= 2) return;
    this.lastSyncReplyMs.set(to, mono());
    this.send(
      this.frame(T_SYNC, (enc) => {
        encoding.writeVarString(enc, to);
        encoding.writeVarUint8Array(enc, diff);
      })
    );
  }

  private forgetOldestSender(): void {
    const oldest = this.senders.keys().next().value;
    if (oldest === undefined) return;
    this.senders.delete(oldest);
    this.latestPeerSv.delete(oldest);
    this.latestPeerSvAt.delete(oldest);
    this.lastSyncReplyMs.delete(oldest);
  }

  private markSynced(): void {
    if (this.syncedWithPeer) return;
    this.syncedWithPeer = true;
    for (const done of [...this.syncWaiters]) done();
  }

  // ---------- chunk reassembly ----------

  private reassemble(id: string, index: number, total: number, part: Uint8Array): Uint8Array | null {
    if (total < 2 || total > 1024 || index >= total) return null;
    let p = this.partials.get(id);
    if (!p) {
      if (this.partials.size >= MAX_PARTIALS) return null;
      p = { parts: new Array<Uint8Array | undefined>(total), have: 0, bytes: 0, at: mono() };
      this.partials.set(id, p);
    }
    if (p.parts.length !== total || p.parts[index]) return null;
    p.parts[index] = part;
    p.have += 1;
    p.bytes += part.length;
    if (p.bytes > MAX_REASSEMBLY_BYTES) {
      this.partials.delete(id);
      return null;
    }
    if (p.have < total) return null;
    this.partials.delete(id);
    const whole = new Uint8Array(p.bytes);
    let offset = 0;
    for (const piece of p.parts) {
      whole.set(piece as Uint8Array, offset);
      offset += (piece as Uint8Array).length;
    }
    return whole;
  }

  private expirePartials(): void {
    const t = mono();
    for (const [id, p] of this.partials) {
      if (t - p.at > REASSEMBLY_TTL_MS) this.partials.delete(id);
    }
  }
}
