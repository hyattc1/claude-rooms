// A minimal Nostr relay: just enough of NIP-01 to carry claude-rooms traffic.
// It keeps nothing on disk and forwards each event to the current
// subscribers whose filters match.
//
// Two uses. Teams that do not want their (encrypted) room traffic on public
// relays run this on a machine everyone can reach and point the `relays`
// option at it. And the test suite runs it on localhost so the real
// transport is exercised end to end without touching the internet.

import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";

import { WebSocketServer, type WebSocket } from "ws";

interface Filter {
  kinds?: number[];
  tags: Map<string, Set<string>>;
}

const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_SUBS_PER_CONN = 16;
const MAX_CONNS = 2000;

function parseFilter(raw: unknown): Filter | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const f: Filter = { tags: new Map() };
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === "kinds" && Array.isArray(v)) f.kinds = v.filter((n): n is number => typeof n === "number");
    else if (/^#[A-Za-z]$/.test(k) && Array.isArray(v)) f.tags.set(k.slice(1), new Set(v.filter((s): s is string => typeof s === "string")));
  }
  return f;
}

interface RelayEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

function validEvent(ev: unknown): ev is RelayEvent {
  if (typeof ev !== "object" || ev === null) return false;
  const e = ev as Record<string, unknown>;
  if (typeof e.id !== "string" || typeof e.pubkey !== "string" || typeof e.sig !== "string") return false;
  if (typeof e.created_at !== "number" || typeof e.kind !== "number" || typeof e.content !== "string") return false;
  if (!Array.isArray(e.tags) || !e.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === "string"))) return false;
  // The id must be the hash of the canonical serialization. Signatures are
  // not checked: payloads are sealed, so a forged event is just noise that
  // fails to decrypt on arrival.
  const id = createHash("sha256").update(JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content])).digest("hex");
  return id === e.id;
}

function matches(f: Filter, ev: RelayEvent): boolean {
  if (f.kinds && !f.kinds.includes(ev.kind)) return false;
  for (const [name, values] of f.tags) {
    if (!ev.tags.some((t) => t[0] === name && values.has(t[1]))) return false;
  }
  return true;
}

export interface RelayServer {
  port: number;
  url: string;
  /** Events forwarded so far. */
  stats(): { connections: number; events: number };
  /** Drop every connection without stopping the server (for tests). */
  dropConnections(): void;
  close(): Promise<void>;
}

export function startRelayServer(opts: { port?: number; host?: string; rejectAll?: string; mute?: boolean } = {}): Promise<RelayServer> {
  const host = opts.host ?? "127.0.0.1";
  const subs = new Map<WebSocket, Map<string, Filter[]>>();
  let events = 0;
  const wss = new WebSocketServer({ port: opts.port ?? 0, host, maxPayload: MAX_MESSAGE_BYTES });

  wss.on("connection", (ws) => {
    if (subs.size >= MAX_CONNS) {
      ws.close(1013, "relay full");
      return;
    }
    subs.set(ws, new Map());
    const send = (msg: unknown[]): void => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
    };
    ws.on("message", (data) => {
      let msg: unknown;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        send(["NOTICE", "invalid: not JSON"]);
        return;
      }
      if (!Array.isArray(msg)) return;
      const mine = subs.get(ws);
      if (!mine) return;
      if (msg[0] === "REQ" && typeof msg[1] === "string") {
        if (!mine.has(msg[1]) && mine.size >= MAX_SUBS_PER_CONN) {
          send(["CLOSED", msg[1], "error: too many subscriptions"]);
          return;
        }
        const filters = msg.slice(2).map(parseFilter).filter((f): f is Filter => f !== null);
        mine.set(msg[1], filters);
        // Nothing is stored, so there is never anything to replay.
        send(["EOSE", msg[1]]);
      } else if (msg[0] === "CLOSE" && typeof msg[1] === "string") {
        mine.delete(msg[1]);
      } else if (msg[0] === "EVENT") {
        const ev = msg[1];
        if (!validEvent(ev)) {
          const id = typeof (ev as { id?: unknown } | null)?.id === "string" ? (ev as { id: string }).id : "";
          send(["OK", id, false, "invalid: bad event"]);
          return;
        }
        // For tests: a relay that takes events and never reacts to them.
        if (opts.mute) return;
        if (opts.rejectAll) {
          // For tests: behave like a relay with an allowlist.
          send(["OK", ev.id, false, opts.rejectAll]);
          return;
        }
        send(["OK", ev.id, true, ""]);
        events += 1;
        const frames = new Map<string, string>();
        for (const [peer, peerSubs] of subs) {
          if (peer.readyState !== peer.OPEN) continue;
          for (const [subId, filters] of peerSubs) {
            if (!filters.some((f) => matches(f, ev))) continue;
            let frame = frames.get(subId);
            if (!frame) frames.set(subId, (frame = JSON.stringify(["EVENT", subId, ev])));
            peer.send(frame);
          }
        }
      }
    });
    const drop = (): void => {
      subs.delete(ws);
    };
    ws.on("close", drop);
    ws.on("error", drop);
  });

  return new Promise((resolve, reject) => {
    wss.once("error", reject);
    wss.once("listening", () => {
      wss.off("error", reject);
      wss.on("error", () => {});
      const port = (wss.address() as AddressInfo).port;
      resolve({
        port,
        url: `ws://${host === "0.0.0.0" || host === "::" ? "localhost" : host}:${port}`,
        stats: () => ({ connections: subs.size, events }),
        dropConnections: () => {
          for (const ws of subs.keys()) ws.terminate();
        },
        close: () =>
          new Promise<void>((done) => {
            for (const ws of subs.keys()) ws.terminate();
            wss.close(() => done());
          }),
      });
    });
  });
}
