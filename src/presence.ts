// Who is in the room right now. Presence is derived from traffic: a peer is
// online while we keep hearing from it, and offline once it says goodbye or
// goes quiet for longer than the timeout. Nothing about presence is stored in
// the shared document, so a crashed peer can never be stuck "online".

export const PRESENCE_TIMEOUT_MS = 75_000;
const MAX_TRACKED_PEERS = 256;

export class Presence {
  private readonly lastHeard = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private readonly selfId: string;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(selfId: string, opts: { now?: () => number; timeoutMs?: number } = {}) {
    this.selfId = selfId;
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? PRESENCE_TIMEOUT_MS;
  }

  /** Any valid message from a peer proves it is alive. */
  heard(peerId: string): void {
    if (!peerId || peerId === this.selfId) return;
    const wasOnline = this.isOnline(peerId);
    // Bounded, whatever names turn up: forget the longest-silent first.
    if (!this.lastHeard.has(peerId) && this.lastHeard.size >= MAX_TRACKED_PEERS) {
      let oldest = "";
      let oldestAt = Infinity;
      for (const [peer, at] of this.lastHeard) {
        if (at < oldestAt) {
          oldest = peer;
          oldestAt = at;
        }
      }
      this.lastHeard.delete(oldest);
    }
    this.lastHeard.set(peerId, this.now());
    if (!wasOnline) this.emit();
  }

  /** The peer announced it is leaving. */
  gone(peerId: string): void {
    if (this.lastHeard.delete(peerId)) this.emit();
  }

  isOnline(peerId: string): boolean {
    if (peerId === this.selfId) return true;
    const t = this.lastHeard.get(peerId);
    return t !== undefined && this.now() - t <= this.timeoutMs;
  }

  online(): Set<string> {
    const out = new Set<string>([this.selfId]);
    const t = this.now();
    for (const [peer, heard] of this.lastHeard) {
      if (t - heard <= this.timeoutMs) out.add(peer);
    }
    return out;
  }

  /** Drop peers that timed out. Returns true if anyone was dropped. Call on a
   *  timer so listeners learn about silent departures. */
  prune(): boolean {
    const t = this.now();
    let dropped = false;
    for (const [peer, heard] of this.lastHeard) {
      if (t - heard > this.timeoutMs) {
        this.lastHeard.delete(peer);
        dropped = true;
      }
    }
    if (dropped) this.emit();
    return dropped;
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // listeners must not break presence tracking
      }
    }
  }
}
