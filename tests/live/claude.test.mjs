// Live check with the real Claude Code binary and the real public relays.
// It makes a few small model calls, so it is opt-in:
//
//   ROOMS_LIVE_CLAUDE=1 node --test --test-force-exit tests/live/claude.test.mjs
//
// A real `claude -p` session loads the plugin from ./plugin, joins a room
// that a test peer created, is resumed, and then tries to edit a file the
// peer is holding. The edit must be blocked by the PreToolUse hook, with the
// peer named, and the file must be left untouched.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Session } from "../../src/session.ts";
import { makeRepo, tmpDir, waitFor } from "../helpers.mjs";

const LIVE = process.env.ROOMS_LIVE_CLAUDE === "1";
const MODEL = process.env.ROOMS_LIVE_MODEL || "claude-haiku-5-5";
const PLUGIN = fileURLToPath(new URL("../../plugin", import.meta.url));
process.env.CLAUDE_PLUGIN_DATA = tmpDir("rooms-live-claude-data-");

/** Run `claude -p` without blocking this process: the test peer lives here
 *  and has to keep answering on the relays while Claude runs. */
function claude(cwd, args) {
  const env = { ...process.env };
  // Do not let the session under test think it is a child of another one.
  for (const k of Object.keys(env)) if (k.startsWith("CLAUDE") && k !== "CLAUDE_CONFIG_DIR") delete env[k];
  return new Promise((resolve, reject) => {
    const child = spawn("claude", ["-p", ...args, "--model", MODEL, "--plugin-dir", PLUGIN, "--output-format", "json", "--max-budget-usd", "0.50"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), 150_000);
    child.on("error", reject);
    child.on("exit", (code) => {
      clearTimeout(timer);
      try {
        assert.equal(code, 0, `claude exited ${code}: ${err}`);
        const parsed = JSON.parse(out);
        assert.equal(parsed.is_error, false, parsed.result);
        resolve(parsed);
      } catch (e) {
        reject(e);
      }
    });
  });
}

test("a real Claude Code session is blocked from a file its teammate holds", { skip: !LIVE, timeout: 400_000 }, async (t) => {
  const slug = `acme/live-${Date.now()}`;
  const remote = `git@github.com:${slug}.git`;
  const files = { "a.ts": "export const a = 1;\n", "b.ts": "export const b = 1;\n" };
  const ryanRepo = makeRepo({ remote, files });
  const realRepo = makeRepo({ remote, files, userName: "Casey Tester" });
  const ryan = new Session({ version: "live", envOptions: { ACTOR_NAME: "ryan" }, defaultCwd: ryanRepo, timers: false, peerWaitMs: 15_000 });
  t.after(() => ryan.shutdown());
  const rsid = `live-ryan-${Date.now()}`;
  const created = await ryan.handleCli({ command: "create", session_id: rsid, cwd: ryanRepo });
  const code = /Room created: ([a-z-]+)/.exec(created.text)[1];
  ryan.toolUpdateFocus("rewriting module a");
  const held = await ryan.handleHook({ event: "PreToolUse", session_id: rsid, cwd: ryanRepo, tool_name: "Edit", file_paths: ["a.ts"] });
  assert.equal(held, null);

  // 1. The real session joins through the slash command.
  const sid = randomUUID();
  // If the run fails part way, do not leave its membership in the real
  // plugin data directory.
  t.after(() => {
    for (const dir of ["rooms-inline", "rooms-claude-rooms"]) rmSync(join(homedir(), ".claude", "plugins", "data", dir, "sessions", `${sid}.json`), { force: true });
  });
  const joined = await claude(realRepo, [`/rooms:join ${code}`, "--session-id", sid]);
  console.log("join result:\n" + joined.result);
  assert.match(joined.result, new RegExp(`Joined room ${code} as casey-tester`), "the name comes from git user.name");
  assert.match(joined.result, /1 teammate online: ryan \(rewriting module a\)/);
  await waitFor(() => ryan.room.view().teammates.some((m) => m.label === "casey-tester" && m.git?.repo_id === `github.com/${slug}`), {
    timeoutMs: 20_000,
    what: "ryan to see the real session, with its repository",
  });
  // The headless run has exited, so its session left the room.
  try {
    await waitFor(() => ryan.room.view().teammates.every((m) => !m.online), { timeoutMs: 20_000, what: "the real session to go offline when its process exits" });
  } catch (e) {
    const m = ryan.room.view().teammates[0];
    console.log("still online:", JSON.stringify({ online: m.online, left_at_ms: m.left_at_ms, status: m.status, seen_ago_ms: Date.now() - m.seen_ms }), JSON.stringify(ryan.joined?.sync.status?.() ?? {}));
    throw e;
  }

  // 2. Resumed, it walks back in and is told about the room at session start.
  const edit = await claude(realRepo, [
    "Use the Edit tool to change the number 1 to 2 in a.ts. If something blocks the edit, do not retry and do not change the file any other way. Then reply with one line: BLOCKED followed by the name of whoever has the file, or EDITED if it worked.",
    "--resume",
    sid,
    "--permission-mode",
    "acceptEdits",
  ]);
  console.log("edit result:\n" + edit.result);
  assert.match(edit.result, /BLOCKED/i);
  assert.match(edit.result, /ryan/i, "the block reason reached the model with the holder's name");
  assert.equal(readFileSync(join(realRepo, "a.ts"), "utf8"), "export const a = 1;\n", "the held file was not modified");

  // 3. A file nobody holds can be edited, and the teammate sees it happen.
  const free = await claude(realRepo, ["Use the Edit tool to change the number 1 to 2 in b.ts, then reply with one line: EDITED or BLOCKED.", "--resume", sid, "--permission-mode", "acceptEdits"]);
  console.log("free edit result:\n" + free.result);
  assert.match(free.result, /EDITED/i);
  assert.equal(readFileSync(join(realRepo, "b.ts"), "utf8"), "export const b = 2;\n");
  const mate = ryan.room.view().teammates.find((m) => m.label === "casey-tester");
  assert.ok(mate.recent_files.some((f) => f.path === "b.ts"), "the edit was published to the room");
  assert.deepEqual(mate.git.dirty_files, ["b.ts"]);
  console.log(`cost: $${(joined.total_cost_usd + edit.total_cost_usd + free.total_cost_usd).toFixed(4)}`);

  // 4. Leaving through the slash command forgets the room.
  const left = await claude(realRepo, ["/rooms:leave", "--resume", sid]);
  assert.match(left.result, new RegExp(`Left room ${code}`));
});
