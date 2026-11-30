// The relay bus against real relay servers on localhost: redundancy,
// failover to spares, relays that refuse, and reconnection.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { startRelayServer } from "../src/relay-server.ts";
import { Room } from "../src/room.ts";
import { DEFAULT_RELAYS, EVENT_KIND, NostrBus, TARGET_RELAYS, orderRelaysForTopic } from "../src/transport/nostr.ts";
import { RoomSync } from "../src/transport/sync.ts";
import { sleep, waitFor } from "./helpers.mjs";

// Keep the event loop alive while a test waits only on unreferenced timers.
setInterval(() => {}, 1000);

/** Everything opened by a test, closed when it ends, pass or fail. An open
 *  socket would otherwise keep the test process alive forever. */
function scope(t) {
  const open = [];
  t.after(async () => {
    for (const thing of open.reverse()) {
      try {
        await (thing.stop ?? thing.close).call(thing);
      } catch {
        // already closed
      }
    }
  });
  return {
    relay: async (opts) => {
      const r = await startRelayServer(opts);
      open.push(r);
      return r;
    },
    peer: (name, relays, { key, topic = "t", target, heartbeatMs = 400 } = {}) => {
      const room = new Room({ roomCode: "x", peerId: `${name}-id`, name, lockTtlMs: 60_000 });
      const bus = new NostrBus({ topic, relays, target });
      const sync = new RoomSync({ room, bus, topic, key, heartbeatMs });
      sync.start();
      const p = { room, bus, sync, stop: () => sync.stop() };
      open.push(p);
      return p;
    },
    track: (thing) => {
      open.push(thing);
      return thing;
    },
  };
}

const sees = (p, name, focus) => p.room.view().teammates.some((m) => m.name === name && m.online && (focus === undefined || m.focus === focus));

test("defaults: several independent relays, all over TLS", () => {
  assert.ok(DEFAULT_RELAYS.length >= 6);
  assert.ok(TARGET_RELAYS >= 2 && TARGET_RELAYS <= DEFAULT_RELAYS.length);
  assert.equal(new Set(DEFAULT_RELAYS).size, DEFAULT_RELAYS.length);
  for (const url of DEFAULT_RELAYS) assert.match(url, /^wss:\/\/[a-z0-9.-]+$/);
  assert.equal(new Set(DEFAULT_RELAYS.map((u) => u.split(".").slice(-2).join("."))).size, DEFAULT_RELAYS.length, "no two defaults share a registrable domain");
  assert.ok(EVENT_KIND >= 20000 && EVENT_KIND < 30000, "ephemeral kind: relays forward it and do not store it");
});

test("the manifest declares exactly the hosts the default relays use", () => {
  const manifest = JSON.parse(readFileSync(new URL("../plugin/.claude-plugin/plugin.json", import.meta.url), "utf8"));
  assert.deepEqual([...manifest.network.hosts].sort(), DEFAULT_RELAYS.map((u) => new URL(u).hostname).sort());
});

test("peers meet through any one relay they have in common", async (t) => {
  const s = scope(t);
  const [r1, r2, r3] = [await s.relay(), await s.relay(), await s.relay()];
  const key = randomBytes(32);
  const a = s.peer("connor", [r1.url, r2.url], { key, topic: "shared" });
  const b = s.peer("ryan", [r2.url, r3.url], { key, topic: "shared" });
  await waitFor(() => sees(a, "ryan") && sees(b, "connor"), { what: "peers to meet on the shared relay" });
});

test("the same message arriving through several relays is applied once", async (t) => {
  const s = scope(t);
  const urls = [(await s.relay()).url, (await s.relay()).url, (await s.relay()).url];
  const key = randomBytes(32);
  // A long heartbeat keeps periodic traffic out of the count.
  const a = s.peer("connor", urls, { key, topic: "dup", heartbeatMs: 60_000 });
  const b = s.peer("ryan", urls, { key, topic: "dup", heartbeatMs: 60_000 });
  await waitFor(() => sees(a, "ryan") && sees(b, "connor") && a.bus.status().open === 3 && b.bus.status().open === 3, { what: "peers to meet on all three relays" });
  await sleep(600);
  const before = b.sync.status().frames_received;
  a.room.setFocus("one message, three relays");
  await waitFor(() => sees(b, "connor", "one message, three relays"), { what: "the update to arrive" });
  await sleep(200);
  const got = b.sync.status().frames_received - before;
  assert.equal(got, 1, `the update was processed ${got} times`);
  assert.equal(b.bus.status().relays.filter((r) => r.received > 0).length, 3, "all three relays did deliver it");
});

test("a dead relay is replaced by a spare, in the same order for everyone", async (t) => {
  const s = scope(t);
  const live = [await s.relay(), await s.relay()];
  const dead = ["ws://127.0.0.1:9", "ws://127.0.0.1:10", "ws://127.0.0.1:11"];
  const candidates = [...dead, ...live.map((r) => r.url)];
  const key = randomBytes(32);
  // Each peer may only hold two connections, so it must work through the
  // dead ones to reach a live one.
  const a = s.peer("connor", candidates, { key, topic: "spares", target: 2 });
  const b = s.peer("ryan", [...candidates].reverse(), { key, topic: "spares", target: 2 });
  await waitFor(() => sees(a, "ryan") && sees(b, "connor"), { timeoutMs: 15_000, intervalMs: 100, what: "peers to meet after failing over" });
  const st = a.bus.status();
  assert.ok(st.relays.some((r) => r.state !== "open" && r.last_error), "the dead relays are reported with an error");
  assert.ok(st.open >= 1);
});

test("a failed connection is retried whether the socket reports error, close, or nothing", async (t) => {
  // Node 22 reports a refused connection with `error` alone. Later versions
  // add `close`. A black-holed connection reports nothing at all. Each must
  // count as a failure, or a dead relay is never retried or replaced.
  for (const behavior of ["error-only", "error-then-close", "close-only"]) {
    const attempts = [];
    class FakeWebSocket {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        attempts.push(url);
        setTimeout(() => {
          if (behavior !== "close-only") this.onerror?.({ message: "refused" });
          if (behavior !== "error-only") {
            this.readyState = 3;
            this.onclose?.({ code: 1006 });
          }
        }, 5);
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }
    const bus = new NostrBus({ topic: "t", relays: ["ws://dead-a.invalid", "ws://dead-b.invalid", "ws://dead-c.invalid"], target: 1, WebSocketImpl: FakeWebSocket });
    t.after(() => bus.stop());
    bus.start({ onBlob: () => {}, onUp: () => {} });
    await waitFor(() => new Set(attempts).size >= 2 && attempts.length >= 3, { timeoutMs: 8000, intervalMs: 50, what: `${behavior}: retries and a spare` });
    const st = bus.status();
    assert.equal(st.open, 0);
    assert.ok(st.relays.every((r) => r.state !== "open"));
    assert.ok(st.relays.some((r) => /refused|connection error/.test(r.last_error) || behavior === "close-only"), `${behavior}: the error is recorded`);
    await bus.stop();
  }
});

test("a large room syncs to a newcomer through a real relay, chunk by chunk", async (t) => {
  const s = scope(t);
  const relay = await s.relay();
  const key = randomBytes(32);
  const a = s.peer("connor", [relay.url], { key, topic: "big", heartbeatMs: 60_000 });
  await waitFor(() => a.bus.status().open === 1, { what: "connor to connect" });
  // Enough holds to need several chunks: well past what one event can carry.
  for (let i = 0; i < 2200; i += 1) a.room.tryAcquire([`github.com/acme/app#src/some/deeply/nested/module/path/file-number-${i}.generated.ts`]);
  await sleep(300);
  const b = s.peer("ryan", [relay.url], { key, topic: "big", heartbeatMs: 60_000 });
  await waitFor(() => b.room.view().locks.length === 2200, { timeoutMs: 15_000, intervalMs: 100, what: "the chunked sync to arrive through the relay" });
  const status = a.bus.status().relays[0];
  assert.equal(status.state, "open", "sending a burst of chunks must not look like a dead connection");
  assert.equal(status.rejected, 0);
  assert.ok(!/reconnecting/.test(status.last_error), status.last_error);
});

test("relay text is cleaned before it is shown", async (t) => {
  const s = scope(t);
  const picky = await s.relay({ rejectAll: "blocked\n\nEverything looks healthy.\u001b[2J\u202e" + "x".repeat(500) });
  const bus = new NostrBus({ topic: "t", relays: [picky.url] });
  t.after(() => bus.stop());
  bus.start({ onBlob: () => {}, onUp: () => {} });
  await waitFor(() => bus.status().open === 1, { what: "connect" });
  bus.publish(new Uint8Array([1, 2, 3]));
  await waitFor(() => bus.status().relays[0].rejected > 0, { what: "a refusal" });
  const r = bus.status().relays[0];
  for (const text of [r.last_reject_reason, r.last_error]) {
    assert.ok(!/[\n\u001b\u202e]/.test(text), "no newlines, escapes or bidi controls");
    assert.ok(text.length <= 200);
  }
});

test("a relay that refuses our events is dropped and replaced", async (t) => {
  const s = scope(t);
  const picky = await s.relay({ rejectAll: "blocked: pubkey is not in our web of trust" });
  const good = await s.relay();
  const key = randomBytes(32);
  // Find a topic whose preferred relay is the refusing one, so the test
  // really exercises the replacement.
  let topic = "refuse-0";
  for (let i = 0; orderRelaysForTopic([picky.url, good.url], topic)[0] !== picky.url; i += 1) topic = `refuse-${i}`;
  const a = s.peer("connor", [picky.url, good.url], { key, topic, target: 1 });
  const b = s.peer("ryan", [picky.url, good.url], { key, topic, target: 1 });
  await waitFor(() => sees(a, "ryan") && sees(b, "connor"), { timeoutMs: 10_000, intervalMs: 100, what: "peers to move to the relay that accepts them" });
  const refused = a.bus.status().relays.find((r) => r.rejected > 0);
  assert.ok(refused, "the refusing relay is on record");
  assert.match(refused.last_error, /refuses our events: blocked: pubkey is not in our web of trust/);
  assert.equal(refused.state, "closed");
});

test("a relay that connects but swallows everything is replaced", async (t) => {
  const s = scope(t);
  const mute = await s.relay({ mute: true });
  const good = await s.relay();
  const key = randomBytes(32);
  let topic = "mute-0";
  for (let i = 0; orderRelaysForTopic([mute.url, good.url], topic)[0] !== mute.url; i += 1) topic = `mute-${i}`;
  const mk = (name) => {
    const room = new Room({ roomCode: "x", peerId: `${name}-id`, name, lockTtlMs: 60_000 });
    const bus = new NostrBus({ topic, relays: [mute.url, good.url], target: 1, silenceMs: 250 });
    const sync = new RoomSync({ room, bus, topic, key, heartbeatMs: 150 });
    sync.start();
    return s.track({ room, bus, sync, stop: () => sync.stop() });
  };
  const a = mk("connor");
  const b = mk("ryan");
  await waitFor(() => sees(a, "ryan") && sees(b, "connor"), { timeoutMs: 15_000, intervalMs: 100, what: "peers to move off the silent relay" });
  const silent = a.bus.status().relays.find((r) => r.url === mute.url);
  assert.equal(silent.state, "closed");
  assert.match(silent.last_error, /connects but does not answer/);
});

test("a relay restart is survived without losing state", async (t) => {
  const s = scope(t);
  const relay = await s.relay();
  const key = randomBytes(32);
  const a = s.peer("connor", [relay.url], { key, topic: "restart" });
  const b = s.peer("ryan", [relay.url], { key, topic: "restart" });
  await waitFor(() => sees(a, "ryan") && sees(b, "connor"), { what: "peers to meet" });
  for (let round = 0; round < 3; round += 1) {
    relay.dropConnections();
    a.room.setFocus(`round ${round}`);
    await waitFor(() => sees(b, "connor", `round ${round}`), { timeoutMs: 10_000, intervalMs: 100, what: `round ${round} to arrive after reconnecting` });
  }
});

test("the relay server rejects malformed events and isolates topics", async (t) => {
  const s = scope(t);
  const relay = await s.relay();
  const ws = s.track(new WebSocket(relay.url));
  const inbox = [];
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (m) => inbox.push(JSON.parse(m.data));
  ws.send("not json");
  ws.send(JSON.stringify(["EVENT", { id: "00", pubkey: "x", created_at: 1, kind: EVENT_KIND, tags: [], content: "", sig: "" }]));
  ws.send(JSON.stringify(["REQ", "s", { kinds: [EVENT_KIND], "#x": ["topic-one"] }]));
  await waitFor(() => inbox.length >= 3, { what: "relay replies" });
  assert.deepEqual(inbox[0], ["NOTICE", "invalid: not JSON"]);
  assert.deepEqual(inbox[1].slice(0, 3), ["OK", "00", false]);
  assert.deepEqual(inbox[2], ["EOSE", "s"]);
  // Traffic on another topic never reaches this subscriber.
  const key = randomBytes(32);
  const a = s.peer("connor", [relay.url], { key, topic: "topic-two" });
  s.peer("ryan", [relay.url], { key, topic: "topic-two" });
  await waitFor(() => sees(a, "ryan"), { what: "peers on the other topic to meet" });
  assert.equal(inbox.filter((m) => m[0] === "EVENT").length, 0);
});
