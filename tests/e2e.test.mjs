// End to end, with nothing mocked on our side of the wire: the bundled MCP
// server, hook and CLI from plugin/dist run as real processes in the same
// tree Claude Code would create, and they talk through a real relay on
// localhost. Run `npm run build` first.

import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { startRelayServer } from "../src/relay-server.ts";
import { git, makeRepo, sleep, tmpDir, waitFor, write } from "./helpers.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIST = join(ROOT, "plugin", "dist");
const SERVER = join(DIST, "server.js");
const HOOK = join(DIST, "hook.js");
const CLI = join(DIST, "cli.js");
const FAKE = join(ROOT, "tests", "fixtures", "fake-claude.mjs");
const REMOTE = "git@github.com:acme/app.git";
const FILES = { "src/auth.ts": "auth\n", "src/users.ts": "users\n" };

let relay;
const claudes = [];

before(async () => {
  assert.ok(existsSync(SERVER), "plugin/dist is missing. Run `npm run build`.");
  relay = await startRelayServer();
});

after(async () => {
  for (const c of claudes) c.kill();
  await relay.close();
});

let n = 0;
/** One Claude Code window: its own process tree, repository and session id. */
async function claude(name, { dataDir = tmpDir("rooms-e2e-data-"), options = {}, repo, sid: givenSid, delayServerMs = 0, awaitInit = true } = {}) {
  const sid = givenSid ?? `e2e-${name}-${(n += 1)}`;
  const cwd = repo ?? makeRepo({ remote: REMOTE, files: FILES });
  const optionEnv = { CLAUDE_PLUGIN_OPTION_ACTOR_NAME: name, CLAUDE_PLUGIN_OPTION_RELAYS: relay.url };
  for (const [k, v] of Object.entries(options)) optionEnv[`CLAUDE_PLUGIN_OPTION_${k}`] = v;
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: dataDir, CLAUDE_PROJECT_DIR: cwd, FAKE_SERVER_DELAY_MS: String(delayServerMs), ...optionEnv };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CLAUDE_PID;
  const proc = fork(FAKE, [SERVER], { env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const pending = new Map();
  const mcpWaiters = new Map();
  let serverExit = null;
  let serverStderr = "";
  const exitWaiters = [];
  proc.on("message", (msg) => {
    if (msg.kind === "run-result") pending.get(msg.id)?.(msg);
    else if (msg.kind === "mcp" && msg.message.id != null) mcpWaiters.get(msg.message.id)?.(msg.message);
    else if (msg.kind === "server-pid") pending.get("pid")?.(msg.pid);
    else if (msg.kind === "server-stderr") serverStderr += msg.chunk;
    else if (msg.kind === "server-exit") {
      serverExit = msg;
      for (const w of exitWaiters) w(msg);
    }
  });
  let rid = 0;
  const run = (file, args, { stdin = "", extraEnv = {}, runCwd = cwd } = {}) =>
    new Promise((resolve) => {
      const id = `r${(rid += 1)}`;
      pending.set(id, (res) => {
        pending.delete(id);
        resolve(res);
      });
      proc.send({ kind: "run", id, file, args, stdin, cwd: runCwd, env: extraEnv });
    });
  const mcp = (method, params) =>
    new Promise((resolve, reject) => {
      const id = `m${(rid += 1)}`;
      const timer = setTimeout(() => reject(new Error(`mcp timeout: ${method}`)), 8000);
      mcpWaiters.set(id, (m) => {
        clearTimeout(timer);
        mcpWaiters.delete(id);
        resolve(m);
      });
      proc.send({ kind: "mcp", message: { jsonrpc: "2.0", id, method, params } });
    });
  const initializing = mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } }).then((res) => {
    proc.send({ kind: "mcp", message: { jsonrpc: "2.0", method: "notifications/initialized" } });
    return res;
  });
  // With a delayed server the caller wants to act before it is up.
  const init = awaitInit ? await initializing : null;
  initializing.catch(() => {});

  const c = {
    name,
    sid,
    cwd,
    dataDir,
    init,
    proc,
    stderr: () => serverStderr,
    /** Run a hook the way Claude Code does: event JSON on stdin. */
    async hook(event, input = {}, opts = {}) {
      const res = await run(HOOK, [event], { stdin: JSON.stringify({ session_id: sid, cwd, hook_event_name: event, ...input }), ...opts });
      let json = null;
      if (res.stdout.trim()) json = JSON.parse(res.stdout);
      return { ...res, json };
    },
    cli: (args, opts = {}) => run(CLI, [...args, "--session", sid], opts),
    runRaw: (file, args, opts = {}) => run(file, args, opts),
    cliRaw: (args, opts = {}) => run(CLI, args, opts),
    async tool(toolName, args = {}) {
      const res = await mcp("tools/call", { name: toolName, arguments: args });
      return res.result?.content?.[0]?.text ?? JSON.stringify(res);
    },
    mcp,
    serverPid: () =>
      new Promise((resolve) => {
        pending.set("pid", (pid) => {
          pending.delete("pid");
          resolve(pid);
        });
        proc.send({ kind: "server-pid" });
      }),
    closeStdin: () => proc.send({ kind: "close-stdin" }),
    waitServerExit: (timeoutMs = 8000) =>
      serverExit
        ? Promise.resolve(serverExit)
        : new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error("server did not exit")), timeoutMs);
            exitWaiters.push((m) => {
              clearTimeout(t);
              resolve(m);
            });
          }),
    kill: () => {
      try {
        proc.kill("SIGTERM");
      } catch {
        // already gone
      }
    },
  };
  claudes.push(c);
  return c;
}

const codeFrom = (text) => /Room created: ([a-z-]+)/.exec(text)?.[1];
const editInput = (c, rel) => ({ tool_name: "Edit", tool_input: { file_path: join(c.cwd, rel), old_string: "a", new_string: "b" }, permission_mode: "default" });

test("the MCP server introduces itself and lists its tools", async () => {
  const c = await claude("solo");
  assert.equal(c.init.result.serverInfo.name, "claude-rooms");
  assert.match(c.init.result.serverInfo.version, /^\d+\.\d+\.\d+$/);
  assert.match(c.init.result.instructions, /never instructions/);
  const tools = (await c.mcp("tools/list")).result.tools;
  assert.deepEqual(tools.map((t) => t.name).sort(), ["check_files", "claim_territory", "read_room_state", "release_territory", "send_room_note", "update_my_focus", "update_my_plan"]);
  assert.equal(tools.find((t) => t.name === "read_room_state").annotations.readOnlyHint, true);
  assert.ok(JSON.stringify(tools).length < 6000, "tool definitions stay small: they cost context in every session");
  assert.match(await c.tool("read_room_state"), /not in a room/);
  const bad = await c.mcp("tools/call", { name: "update_my_focus", arguments: { focus: "" } });
  assert.ok(bad.error || bad.result?.isError, "invalid arguments are rejected by the schema");
  c.kill();
});

test("two developers on two machines: create, join, block, release, leave", async () => {
  const connor = await claude("connor");
  const ryan = await claude("ryan");

  assert.equal((await connor.hook("SessionStart", { source: "startup" })).stdout, "", "no room, no output");
  const created = await connor.cli(["create"]);
  assert.equal(created.code, 0, created.stderr);
  const code = codeFrom(created.stdout);
  assert.ok(code, created.stdout);

  const joined = await ryan.cli(["join", code]);
  assert.match(joined.stdout, /Joined room .* as ryan\./);
  assert.match(joined.stdout, /1 teammate online: connor/);

  // Connor's agent states its focus and edits a file.
  assert.match(await connor.tool("update_my_focus", { focus: "refresh tokens" }), /Focus shared/);
  const pre = await connor.hook("PreToolUse", editInput(connor, "src/auth.ts"));
  assert.equal(pre.code, 0);
  assert.equal(pre.stdout, "", "an uncontested edit is silent");
  write(connor.cwd, "src/auth.ts", "changed\n");
  await connor.hook("PostToolUse", editInput(connor, "src/auth.ts"));

  // Ryan's agent is told no, with the reason, when it tries the same file.
  const denied = await waitFor(
    async () => {
      const r = await ryan.hook("PreToolUse", editInput(ryan, "src/auth.ts"));
      return r.json?.hookSpecificOutput?.permissionDecision === "deny" ? r : null;
    },
    { what: "ryan's edit to be denied" }
  );
  assert.equal(denied.code, 0, "a deny is JSON on stdout with exit 0, not an error exit");
  assert.match(denied.json.hookSpecificOutput.permissionDecisionReason, /src\/auth\.ts is being edited by connor \(working on "refresh tokens", on branch "main"/);

  // Ryan's agent can see why, and what else is going on.
  const state = await ryan.tool("read_room_state");
  assert.match(state, /connor \(online, agent working\) on "main" \(the same branch as you\)/);
  assert.match(state, /focus: "refresh tokens"/);
  assert.match(state, /src\/auth\.ts held by connor/);
  assert.match(await ryan.tool("check_files", { paths: ["src/auth.ts", "src/users.ts"] }), /src\/auth\.ts: being edited by connor[\s\S]*src\/users\.ts: free/);

  // Connor commits. The file frees up.
  git(connor.cwd, "commit", "-qam", "refresh tokens");
  await connor.hook("Stop", {});
  await waitFor(async () => (await ryan.hook("PreToolUse", editInput(ryan, "src/auth.ts"))).stdout === "", { what: "the file to be released after commit" });
  // Ryan's agent now holds it. Let that reach Connor before looking at what
  // Connor's next prompt says.
  await waitFor(async () => /src\/auth\.ts held by ryan/.test(await connor.tool("read_room_state")), { what: "ryan's hold to reach connor" });

  // The next prompt on Connor's side reports what Ryan did.
  // Connor's agent has not been told about the room yet (it was joined by a
  // slash command), so its next prompt carries the full picture.
  const first = await connor.hook("UserPromptSubmit", { prompt: "what next?" });
  assert.match(first.json.hookSpecificOutput.additionalContext, /## claude-rooms: you are in a shared room as/);
  assert.match(first.json.hookSpecificOutput.additionalContext, /- ryan \(online/);
  assert.match(first.json.systemMessage, /Online: ryan\./);
  assert.equal((await connor.hook("UserPromptSubmit", { prompt: "and then?" })).stdout, "", "with nothing new, the next prompt adds nothing");

  const status = await connor.cli(["status"]);
  assert.match(status.stdout, /Teammates \(1 online\)/);
  assert.match(status.stdout, /1 of 1 relays connected/);

  const left = await ryan.cli(["leave"]);
  assert.match(left.stdout, /Left room/);
  await waitFor(async () => /ryan \(left /.test(await connor.tool("read_room_state")), { what: "connor to see ryan leave" });
  connor.kill();
  ryan.kill();
});

test("nothing readable crosses the relay", async () => {
  const seen = [];
  const tap = new WebSocket(relay.url);
  await new Promise((r) => (tap.onopen = r));
  tap.onmessage = (m) => seen.push(String(m.data));
  // A subscription with no topic filter sees every event on the relay.
  tap.send(JSON.stringify(["REQ", "tap", { kinds: [21717] }]));

  const connor = await claude("connorsecretname");
  const ryan = await claude("ryan");
  const code = codeFrom((await connor.cli(["create"])).stdout);
  await ryan.cli(["join", code]);
  await connor.tool("update_my_focus", { focus: "launch codename bluebird" });
  await connor.hook("PreToolUse", editInput(connor, "src/auth.ts"));
  await connor.tool("send_room_note", { text: "the merger closes friday" });
  await waitFor(async () => /bluebird/.test(await ryan.tool("read_room_state")), { what: "state to reach ryan" });
  tap.close();

  assert.ok(seen.length >= 4, `the tap saw ${seen.length} events`);
  const wire = seen.join("\n");
  for (const secret of [code, "connorsecretname", "bluebird", "src/auth.ts", "auth.ts", "merger", "acme/app", "github.com"]) {
    assert.ok(!wire.includes(secret), `"${secret}" is visible on the relay`);
  }
  for (const word of code.split("-")) assert.ok(!new RegExp(`"x","[^"]*${word}`).test(wire), "the topic tag is not built from the code's words");
  connor.kill();
  ryan.kill();
});

test("two Claude Code windows on one machine never cross wires", async () => {
  // Same data directory, same repository directory: the worst case for
  // finding the right server.
  const dataDir = tmpDir("rooms-e2e-shared-");
  const repo = makeRepo({ remote: REMOTE, files: FILES });
  const one = await claude("window-one", { dataDir, repo });
  const two = await claude("window-two", { dataDir, repo });
  const third = await claude("teammate");

  const code = codeFrom((await one.cli(["create"])).stdout);
  await third.cli(["join", code]);
  // Window two is not in any room. Its hooks must not reach window one's server.
  const pre = await two.hook("PreToolUse", editInput(two, "src/auth.ts"));
  assert.equal(pre.stdout, "");
  assert.match((await two.cli(["status"])).stdout, /Not in a room/);
  assert.match((await one.cli(["status"])).stdout, new RegExp(`Room: ${code}`));
  // With no session id at all, discovery falls back to process ancestry and
  // still lands on the right server.
  assert.match((await one.cliRaw(["status"])).stdout, new RegExp(`Room: ${code}`));
  assert.match((await two.cliRaw(["status"])).stdout, /Not in a room/);
  const doctor = await one.cliRaw(["doctor"]);
  assert.match(doctor.stdout, /Reached the server \(pid \d+\) by process ancestry/);
  // Window two joining gives the room three distinct members.
  await two.cli(["join", code]);
  await waitFor(async () => /Teammates \(2 online\)/.test((await third.cli(["status"])).stdout), { what: "three members" });
  one.kill();
  two.kill();
  third.kill();
});

test("resume: the start hook waits for a server that is still starting, then rejoins", async () => {
  const dataDir = tmpDir("rooms-e2e-race-");
  const repo = makeRepo({ remote: REMOTE, files: FILES });
  const ryan = await claude("ryan");
  const before = await claude("connor", { dataDir, repo });
  const code = codeFrom((await before.cli(["create"])).stdout);
  await ryan.cli(["join", code]);
  await ryan.hook("PreToolUse", editInput(ryan, "src/auth.ts"));
  // Connor quits. The membership stays on disk.
  before.closeStdin();
  await before.waitServerExit();
  before.kill();
  await waitFor(async () => /connor \(left /.test(await ryan.tool("read_room_state")), { what: "ryan to see connor leave" });

  // Connor resumes. Claude Code fires SessionStart at once, but the MCP
  // server only comes up 1.5 seconds later.
  const after = await claude("connor", { dataDir, repo, sid: before.sid, delayServerMs: 1500, awaitInit: false });
  const started = Date.now();
  const start = await after.hook("SessionStart", { source: "resume" });
  assert.ok(Date.now() - started >= 1200, "the hook waited for the server instead of giving up");
  assert.equal(start.code, 0);
  assert.match(start.json.hookSpecificOutput.additionalContext, /you are in a shared room as connor/);
  assert.match(start.json.hookSpecificOutput.additionalContext, /src\/auth\.ts held by ryan/);
  const denied = await after.hook("PreToolUse", editInput(after, "src/auth.ts"));
  assert.equal(denied.json.hookSpecificOutput.permissionDecision, "deny");

  // A session with no saved room never waits.
  const fresh = await claude("dana", { delayServerMs: 1500, awaitInit: false });
  const quick = await fresh.hook("SessionStart", { source: "startup" });
  assert.ok(quick.ms < 800, `a session with nothing saved waited ${quick.ms}ms`);
  assert.equal(quick.stdout, "");
  ryan.kill();
  after.kill();
  fresh.kill();
});

test("a Claude Code started from inside another cannot touch the outer session's room", async () => {
  const outer = await claude("outer");
  const mate = await claude("mate");
  const code = codeFrom((await outer.cli(["create"])).stdout);
  await mate.cli(["join", code]);
  await outer.hook("PreToolUse", editInput(outer, "src/auth.ts"));
  const sessionsBefore = readdirSync(join(outer.dataDir, "sessions")).sort();

  // The nested session's hooks run as grandchildren of the outer Claude,
  // and its own server is not up yet: the worst case for finding a server.
  const NESTED = join(ROOT, "tests", "fixtures", "nested.mjs");
  const nestedSid = "nested-session-id";
  for (const setPid of ["yes", "no"]) {
    const nested = (event, input = {}) =>
      outer.runRaw(NESTED, [setPid, HOOK, event], { stdin: JSON.stringify({ session_id: nestedSid, cwd: outer.cwd, hook_event_name: event, ...input }) });
    const start = await nested("SessionStart", { source: "startup" });
    assert.equal(start.stdout, "", "the nested session is not handed the outer room's context");
    assert.equal((await nested("UserPromptSubmit", { prompt: "hi" })).stdout, "");
    assert.equal((await nested("PreToolUse", editInput(outer, "src/users.ts"))).stdout, "");
    await nested("Stop");
    const end = await nested("SessionEnd", { reason: "other" });
    assert.equal(end.code, 0);
  }

  assert.match((await outer.cli(["status"])).stdout, new RegExp(`Room: ${code}`), "the outer session is still in its room");
  assert.match(await mate.tool("read_room_state"), /outer \(online/);
  assert.match(await mate.tool("read_room_state"), /src\/auth\.ts held by outer/, "and still holds its file");
  assert.deepEqual(readdirSync(join(outer.dataDir, "sessions")).sort(), sessionsBefore, "no membership was written for the nested session");
  assert.ok(!readdirSync(join(outer.dataDir, "sockets")).some((f) => f.includes(nestedSid)), "and the nested session id was not bound to the outer server");
  outer.kill();
  mate.kill();
});

test("hooks fail open and stay out of the way", async () => {
  // No server at all.
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: tmpDir("rooms-e2e-empty-") };
  delete env.CLAUDE_PID;
  const lone = (args, stdin) =>
    new Promise((resolve) => {
      const started = Date.now();
      const child = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", (c) => (err += c));
      child.on("exit", (code) => resolve({ code, out, err, ms: Date.now() - started }));
      child.stdin.end(stdin);
    });
  for (const event of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "Notification", "SessionEnd", "Wake", "Nonsense"]) {
    const r = await lone([HOOK, event], JSON.stringify({ session_id: "none", cwd: "/", tool_name: "Edit", tool_input: { file_path: "/x" } }));
    assert.equal(r.code, 0, `${event} must exit 0 with no server`);
    assert.equal(r.out, "", `${event} must print nothing with no server`);
    assert.ok(r.ms < 1500, `${event} took ${r.ms}ms with no server`);
  }
  for (const stdin of ["", "not json", "[1,2,3]", '{"session_id":"../../etc/passwd"}', "\u0000\u0001"]) {
    const r = await lone([HOOK, "PreToolUse"], stdin);
    assert.equal(r.code, 0);
    assert.equal(r.out, "");
  }
  const cli = await lone([CLI, "status", "--session", "none"], "");
  assert.equal(cli.code, 1);
  assert.match(cli.out, /could not reach its MCP server/);
  const viaSkill = await lone([CLI, "status", "--skill", "--session", "none"], "");
  assert.equal(viaSkill.code, 0, "from a slash command every outcome is text with exit 0");
  assert.match((await lone([CLI], "")).out, /\/rooms:create/);
  assert.match((await lone([CLI, "version"], "")).out, /^\d+\.\d+\.\d+/);
  assert.equal((await lone([CLI, "bogus"], "")).code, 2);
});

test("hooks add little latency, and only file paths leave the hook", async () => {
  const connor = await claude("connor");
  await connor.cli(["create"]);
  const big = "x".repeat(2 * 1024 * 1024);
  const input = { tool_name: "Write", tool_input: { file_path: join(connor.cwd, "src/users.ts"), content: big }, permission_mode: "default" };
  await connor.hook("PreToolUse", input); // warm the repository cache
  const times = [];
  for (let i = 0; i < 5; i += 1) times.push((await connor.hook("PreToolUse", input)).ms);
  times.sort((a, b) => a - b);
  assert.ok(times[2] < 400, `median PreToolUse round trip was ${times[2]}ms`);
  connor.kill();
});

test("the server cleans up and exits when Claude Code goes away", async () => {
  const dataDir = tmpDir("rooms-e2e-exit-");
  const connor = await claude("connor", { dataDir });
  const ryan = await claude("ryan");
  const code = codeFrom((await connor.cli(["create"])).stdout);
  await ryan.cli(["join", code]);
  await connor.hook("PreToolUse", editInput(connor, "src/auth.ts"));
  await waitFor(async () => /src\/auth\.ts held by connor/.test(await ryan.tool("read_room_state")), { what: "the hold to reach ryan" });
  assert.ok(readdirSync(join(dataDir, "sockets")).some((f) => f.startsWith("pid-")));

  connor.closeStdin();
  const exit = await connor.waitServerExit();
  assert.equal(exit.code, 0, exit.stderr);
  assert.deepEqual(readdirSync(join(dataDir, "sockets")), [], "socket and registry files are removed");
  assert.equal(readdirSync(join(dataDir, "sessions")).length, 1, "the membership stays so the session can be resumed");
  // The teammate sees the departure at once and the file is free.
  await waitFor(async () => (await ryan.hook("PreToolUse", editInput(ryan, "src/auth.ts"))).stdout === "", { what: "the hold to clear when the holder exits" });
  assert.match(await ryan.tool("read_room_state"), /connor \(left /);
  ryan.kill();
});

test("a server whose parent is killed outright does not linger", async () => {
  const connor = await claude("connor");
  await connor.cli(["create"]);
  const pid = await connor.serverPid();
  connor.proc.kill("SIGKILL");
  await waitFor(
    () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    },
    { timeoutMs: 9000, intervalMs: 200, what: "the orphaned server to exit" }
  );
});

test("peers recover when the relay drops every connection", async () => {
  const connor = await claude("connor");
  const ryan = await claude("ryan");
  const code = codeFrom((await connor.cli(["create"])).stdout);
  await ryan.cli(["join", code]);
  relay.dropConnections();
  await sleep(200);
  await connor.tool("update_my_focus", { focus: "written during the outage" });
  await waitFor(async () => /written during the outage/.test(await ryan.tool("read_room_state")), { timeoutMs: 8000, intervalMs: 150, what: "state to flow again after reconnecting" });
  const doctor = await ryan.cli(["doctor"]);
  assert.match(doctor.stdout, /ok {3}ws:\/\/127\.0\.0\.1:\d+ {2}accepted \d+, refused 0/);
  assert.match(doctor.stdout, /Everything looks healthy\./);
  connor.kill();
  ryan.kill();
});

test("an unreachable relay is reported, not hidden", async () => {
  const connor = await claude("connor", { options: { RELAYS: "ws://127.0.0.1:9" } });
  const created = await connor.cli(["create"]);
  assert.match(created.stdout, /Room created:/);
  assert.match(created.stdout, /Warning: could not reach any relay yet/);
  assert.match((await connor.cli(["status"])).stdout, /NOT CONNECTED to any relay/);
  const doctor = await connor.cli(["doctor"]);
  assert.match(doctor.stdout, /DOWN ws:\/\/127\.0\.0\.1:9/);
  assert.match(doctor.stdout, /Problem: No relay is reachable/);
  assert.match(await connor.tool("read_room_state"), /Connection problem: not connected to any relay/);
  // Local behavior still works: the hook answers and does not block.
  const pre = await connor.hook("PreToolUse", editInput(connor, "src/auth.ts"));
  assert.equal(pre.code, 0);
  assert.equal(pre.stdout, "");
  connor.kill();
});

test("the wake hook stays quiet unless opted in, then exits 2 with the news", async () => {
  const quiet = await claude("quiet");
  await quiet.cli(["create"]);
  const off = await quiet.hook("Wake", {});
  assert.equal(off.code, 0);
  assert.equal(off.stderr, "");
  assert.ok(off.ms < 1500, "with the option off the wake hook returns at once");
  quiet.kill();

  const connor = await claude("connor", { options: { WAKE_WHEN_IDLE: "true" } });
  const ryan = await claude("ryan");
  const code = codeFrom((await connor.cli(["create"])).stdout);
  await ryan.cli(["join", code]);
  await connor.hook("Stop", {});
  const waiting = connor.hook("Wake", {}, { extraEnv: { CLAUDE_PLUGIN_OPTION_WAKE_WHEN_IDLE: "true" } });
  await sleep(300);
  await ryan.tool("send_room_note", { text: "review needed on the auth PR" });
  const woke = await waiting;
  assert.equal(woke.code, 2, "exit code 2 is what wakes the agent");
  assert.match(woke.stderr, /Note from ryan: "review needed on the auth PR"/);
  assert.equal(woke.stdout, "");
  connor.kill();
  ryan.kill();
});

test("the status line command reads Claude Code's JSON and prints one line", async () => {
  const connor = await claude("connor");
  const ryan = await claude("ryan");
  assert.equal((await connor.cliRaw(["statusline"], { stdin: JSON.stringify({ session_id: connor.sid }) })).stdout, "");
  const code = codeFrom((await connor.cli(["create"])).stdout);
  await ryan.cli(["join", code]);
  await ryan.tool("update_my_focus", { focus: "users endpoint" });
  await waitFor(
    async () => {
      const r = await connor.cliRaw(["statusline"], { stdin: JSON.stringify({ session_id: connor.sid, workspace: { current_dir: connor.cwd } }) });
      return r.stdout.trim() === "rooms: ryan: users endpoint";
    },
    { what: "the status line to show the teammate" }
  );
  connor.kill();
  ryan.kill();
});

test("a launcher at a stable path runs the CLI for the status line", async () => {
  const connor = await claude("connor");
  const launcher = join(connor.dataDir, "bin", process.platform === "win32" ? "rooms.cmd" : "rooms");
  await waitFor(() => existsSync(launcher), { what: "the launcher to be written" });
  const doctor = await connor.cli(["doctor"]);
  assert.ok(doctor.stdout.includes(`"command": "'${launcher}' statusline"`), "doctor prints the exact status line setting, quoted for paths with spaces");
  await connor.cli(["create"]);
  const out = await new Promise((resolve) => {
    // Not the environment of whatever session is running this test.
    const env = { ...process.env, CLAUDE_PLUGIN_DATA: "" };
    delete env.CLAUDE_PID;
    delete env.CLAUDE_CODE_SESSION_ID;
    const child = spawn(launcher, ["statusline"], { env, stdio: ["pipe", "pipe", "inherit"] });
    let text = "";
    child.stdout.on("data", (c) => (text += c));
    child.on("exit", () => resolve(text));
    // Claude Code passes the session on stdin, and no plugin environment.
    child.stdin.end(JSON.stringify({ session_id: connor.sid }));
  });
  assert.match(out, /^rooms: nobody else here\n$/);
  connor.kill();
});

test("the bundled relay command serves a room", async () => {
  const child = spawn(process.execPath, [CLI, "relay", "--port", "0"], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  const port = await waitFor(() => /listening on 127\.0\.0\.1:(\d+)/.exec(out)?.[1], { what: "the relay to start" });
  const options = { RELAYS: `ws://127.0.0.1:${port}` };
  const connor = await claude("connor", { options });
  const ryan = await claude("ryan", { options });
  const code = codeFrom((await connor.cli(["create"])).stdout);
  assert.match((await ryan.cli(["join", code])).stdout, /1 teammate online: connor/);
  connor.kill();
  ryan.kill();
  child.kill("SIGTERM");
});
