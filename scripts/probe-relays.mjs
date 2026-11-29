// Soak-test Nostr relays for use as claude-rooms defaults.
//
//   node scripts/probe-relays.mjs                 test the built-in defaults
//   node scripts/probe-relays.mjs wss://a wss://b test specific relays
//   SOAK_SECONDS=120 node scripts/probe-relays.mjs
//
// A relay earns a place in DEFAULT_RELAYS only if, for a brand new anonymous
// key, it keeps accepting and delivering events for the whole run. Many
// relays accept the first event or two from an unknown key and then start
// refusing (web-of-trust or paid allowlists), which a one-shot probe misses.

import { DEFAULT_RELAYS, NostrBus } from "../src/transport/nostr.ts";

const relays = process.argv.slice(2).length > 0 ? process.argv.slice(2) : [...DEFAULT_RELAYS];
const seconds = Number(process.env.SOAK_SECONDS ?? 45);
const intervalMs = Number(process.env.SOAK_INTERVAL_MS ?? 1500);
const sizes = [300, 2_000, 30_000];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function soak(url) {
  const topic = `soak${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const a = new NostrBus({ topic, relays: [url] });
  const b = new NostrBus({ topic, relays: [url] });
  let delivered = 0;
  b.start({ onBlob: () => (delivered += 1), onUp: () => {} });
  a.start({ onBlob: () => {}, onUp: () => {} });
  const started = Date.now();
  let connectMs = -1;
  let sent = 0;
  while (Date.now() - started < seconds * 1000) {
    await sleep(intervalMs);
    if (a.status().open > 0 && b.status().open > 0) {
      if (connectMs < 0) connectMs = Date.now() - started;
      a.publish(new Uint8Array(sizes[sent % sizes.length]).fill(sent % 251));
      sent += 1;
    }
  }
  await sleep(2500);
  const st = a.status().relays[0];
  await Promise.all([a.stop(), b.stop()]);
  return { url, connectMs, sent, accepted: st.accepted, rejected: st.rejected, delivered, reason: st.last_reject_reason || st.last_error };
}

console.log(`Soaking ${relays.length} relays for ${seconds}s each, one event every ${intervalMs}ms...`);
const results = await Promise.all(relays.map(soak));
results.sort((x, y) => y.delivered / Math.max(1, y.sent) - x.delivered / Math.max(1, x.sent));
for (const r of results) {
  const ratio = r.sent > 0 ? r.delivered / r.sent : 0;
  const verdict = r.sent === 0 ? "NO CONNECTION" : ratio >= 0.95 && r.rejected === 0 ? "GOOD" : ratio >= 0.8 ? "FLAKY" : "BAD";
  console.log(`${verdict.padEnd(14)} ${r.url.padEnd(34)} connect ${String(r.connectMs).padStart(5)}ms  sent ${String(r.sent).padStart(3)}  accepted ${String(r.accepted).padStart(3)}  refused ${String(r.rejected).padStart(3)}  delivered ${String(r.delivered).padStart(3)}  ${r.reason}`);
}
process.exit(0);
