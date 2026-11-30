// Live check against the real public relays. Not part of `npm test`, because
// it depends on the internet and on servers we do not run.
//
//   npm run test:live
//
// Run it before a release, and whenever the default relay list changes.

import assert from "node:assert/strict";
import { test } from "node:test";

import { Session } from "../../src/session.ts";
import { DEFAULT_RELAYS, NostrBus } from "../../src/transport/nostr.ts";
import { makeRepo, sleep, tmpDir, waitFor, write } from "../helpers.mjs";

const LIVE = process.env.ROOMS_LIVE === "1";
process.env.CLAUDE_PLUGIN_DATA = tmpDir("rooms-live-data-");

test("every default relay accepts and delivers an encrypted-size event", { skip: !LIVE, timeout: 60_000 }, async () => {
  const results = [];
  await Promise.all(
    DEFAULT_RELAYS.map(async (url) => {
      const topic = `livecheck${Math.random().toString(36).slice(2)}`;
      const a = new NostrBus({ topic, relays: [url] });
      const b = new NostrBus({ topic, relays: [url] });
      let got = 0;
      b.start({ onBlob: () => (got += 1), onUp: () => {} });
      a.start({ onBlob: () => {}, onUp: () => {} });
      const start = Date.now();
      let sent = 0;
      while (Date.now() - start < 12_000 && got === 0) {
        await sleep(500);
        if (a.status().open > 0 && b.status().open > 0 && sent < 8) {
          a.publish(new Uint8Array(30_000).fill(7));
          sent += 1;
        }
      }
      const st = a.status().relays[0];
      results.push({ url, ok: got > 0, ms: Date.now() - start, detail: got > 0 ? "delivered" : st.state !== "open" ? st.last_error || "no connection" : st.last_reject_reason || "accepted but not delivered" });
      await Promise.all([a.stop(), b.stop()]);
    })
  );
  results.sort((x, y) => x.url.localeCompare(y.url));
  for (const r of results) console.log(`${r.ok ? "ok  " : "FAIL"} ${r.url}  ${r.detail}  (${r.ms}ms)`);
  const working = results.filter((r) => r.ok).length;
  assert.ok(working >= Math.ceil(DEFAULT_RELAYS.length * 0.6), `only ${working} of ${DEFAULT_RELAYS.length} default relays work`);
});

test("two sessions find each other and coordinate over the public relays", { skip: !LIVE, timeout: 90_000 }, async () => {
  const remote = "git@github.com:acme/live-test.git";
  const mk = (name) => {
    const repo = makeRepo({ remote, files: { "src/a.ts": "a\n" } });
    const session = new Session({ version: "live", envOptions: { ACTOR_NAME: name }, defaultCwd: repo, timers: false, peerWaitMs: 15_000 });
    return { repo, session, sid: `live-${name}-${Date.now()}` };
  };
  const a = mk("connor");
  const b = mk("ryan");
  const t0 = Date.now();
  const created = await a.session.handleCli({ command: "create", session_id: a.sid, cwd: a.repo });
  const code = /Room created: ([a-z-]+)/.exec(created.text)[1];
  assert.ok(!/could not reach any relay/.test(created.text), created.text);
  console.log(`created in ${Date.now() - t0}ms`);
  const t1 = Date.now();
  const joined = await b.session.handleCli({ command: "join", args: [code], session_id: b.sid, cwd: b.repo });
  console.log(`joined in ${Date.now() - t1}ms: ${joined.text.split("\n")[1]}`);
  assert.match(joined.text, /1 teammate online: connor/);

  const t2 = Date.now();
  write(a.repo, "src/a.ts", "changed\n");
  await a.session.handleHook({ event: "PreToolUse", session_id: a.sid, cwd: a.repo, tool_name: "Edit", file_paths: ["src/a.ts"] });
  // Watch for the hold without touching it. Asking to edit in a loop would
  // make ryan take the file himself on the first try, before connor's hold
  // has had time to arrive, and the two would then race for it.
  await waitFor(() => b.session.room.view().locks.some((l) => !l.mine && l.path === "src/a.ts"), { timeoutMs: 15_000, intervalMs: 25, what: "the hold to cross the public relays" });
  const denied = await b.session.handleHook({ event: "PreToolUse", session_id: b.sid, cwd: b.repo, tool_name: "Edit", file_paths: ["src/a.ts"] });
  assert.equal(denied?.hookSpecificOutput?.permissionDecision, "deny");
  console.log(`hold propagated in ${Date.now() - t2}ms`);
  const doctor = await a.session.handleCli({ command: "doctor", session_id: a.sid, cwd: a.repo });
  console.log(doctor.text.split("\n").filter((l) => /^\s+(ok|DOWN)/.test(l)).join("\n"));
  await a.session.shutdown();
  await waitFor(() => !b.session.room.isOnline(a.session.sessionId) && b.session.room.view().online_count === 0, { timeoutMs: 15_000, what: "the departure to cross the public relays" });
  await b.session.shutdown();
});
