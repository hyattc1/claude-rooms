// An in-process Bus for tests. A MemoryHub stands in for the relays: every
// bus created from it with the same topic hears the others. Loss, delay and
// partitions can be injected to exercise the sync protocol's recovery.

import type { Bus, BusHandlers, BusStatus } from "./types.ts";

export class MemoryHub {
  /** Probability in [0, 1] that a blob is dropped on the way to a subscriber. */
  lossRate = 0;
  /** Delivery delay in milliseconds. */
  delayMs = 0;
  private readonly topics = new Map<string, Set<MemoryBus>>();
  private readonly isolated = new Set<MemoryBus>();
  /** Every blob published, for assertions about what crosses the wire. */
  readonly wire: Uint8Array[] = [];

  bus(topic: string): MemoryBus {
    return new MemoryBus(this, topic);
  }

  /** Cut a bus off from everyone without telling it. */
  isolate(bus: MemoryBus, on = true): void {
    if (on) this.isolated.add(bus);
    else {
      this.isolated.delete(bus);
      bus.handlers?.onUp();
    }
  }

  join(bus: MemoryBus): void {
    let set = this.topics.get(bus.topic);
    if (!set) this.topics.set(bus.topic, (set = new Set()));
    set.add(bus);
  }

  leave(bus: MemoryBus): void {
    this.topics.get(bus.topic)?.delete(bus);
  }

  route(from: MemoryBus, blob: Uint8Array): void {
    this.wire.push(blob);
    if (this.isolated.has(from)) return;
    for (const to of this.topics.get(from.topic) ?? []) {
      if (to === from || this.isolated.has(to)) continue;
      if (this.lossRate > 0 && Math.random() < this.lossRate) continue;
      const copy = new Uint8Array(blob);
      const deliver = (): void => {
        if (!to.stopped) to.handlers?.onBlob(copy);
      };
      if (this.delayMs > 0) setTimeout(deliver, this.delayMs);
      else setImmediate(deliver);
    }
  }
}

export class MemoryBus implements Bus {
  handlers: BusHandlers | null = null;
  stopped = false;
  published = 0;
  readonly topic: string;
  private readonly hub: MemoryHub;

  constructor(hub: MemoryHub, topic: string) {
    this.hub = hub;
    this.topic = topic;
  }

  start(handlers: BusHandlers): void {
    this.handlers = handlers;
    this.hub.join(this);
    setImmediate(() => {
      if (!this.stopped) handlers.onUp();
    });
  }

  publish(blob: Uint8Array): void {
    if (this.stopped) return;
    this.published += 1;
    this.hub.route(this, blob);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.hub.leave(this);
  }

  status(): BusStatus {
    return { kind: "memory", open: this.stopped ? 0 : 1, relays: [] };
  }
}
