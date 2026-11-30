import { createRequire as __roomsCreateRequire } from "node:module";
const require = __roomsCreateRequire(import.meta.url);

// src/hook.ts
import { appendFileSync, readFileSync as readFileSync3 } from "node:fs";

// src/config.ts
var OPTION_KEYS = ["ACTOR_NAME", "SHARE_PROMPTS", "LOCK_MODE", "LOCK_TTL_MINUTES", "ROOM_CODE_LENGTH", "RELAYS", "WAKE_WHEN_IDLE"];
function clean(v) {
  if (v == null) return "";
  const s = String(v).trim();
  if (!s || s.includes("${user_config.")) return "";
  return s;
}
function rawOptionsFromEnv(env = process.env) {
  const out = {};
  for (const key of OPTION_KEYS) {
    const v = clean(env[`CLAUDE_PLUGIN_OPTION_${key}`]);
    if (v) out[key] = v;
  }
  return out;
}

// src/ipc.ts
import { execFileSync } from "node:child_process";
import { chmodSync as chmodSync2, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync as readdirSync2, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { platform, tmpdir, userInfo } from "node:os";
import { join as join2 } from "node:path";

// src/paths.ts
import { chmodSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
var PLUGIN_NAME = "rooms";
function dataDir() {
  const env = process.env.CLAUDE_PLUGIN_DATA;
  if (env && env.trim()) return env;
  return join(homedir(), ".claude", "plugins", "data", `${PLUGIN_NAME}-fallback`);
}
function socketsDir() {
  return join(dataDir(), "sockets");
}
function candidateSocketsDirs() {
  const out = [socketsDir()];
  const base = join(homedir(), ".claude", "plugins", "data");
  try {
    for (const name of readdirSync(base)) {
      if (!/(^|[^a-z])rooms([^a-z]|$)/i.test(name)) continue;
      const dir = join(base, name, "sockets");
      if (!out.includes(dir)) out.push(dir);
    }
  } catch {
  }
  return out;
}
function sessionsDir() {
  return join(dataDir(), "sessions");
}
function isSafeId(id) {
  return typeof id === "string" && id.length > 0 && id.length <= 128 && /^[A-Za-z0-9_.-]+$/.test(id) && !id.startsWith(".");
}

// src/ipc.ts
var IS_WINDOWS = platform() === "win32";
var MAX_LINE_BYTES = 4 * 1024 * 1024;
function pidManifestPath(pid, dir = socketsDir()) {
  return join2(dir, `pid-${pid}.json`);
}
function sessionManifestPath(sessionId, dir = socketsDir()) {
  if (!isSafeId(sessionId)) throw new Error("invalid session id");
  return join2(dir, `session-${sessionId}.json`);
}
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}
function readManifest(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed.socket_path !== "string" || typeof parsed.server_pid !== "number") return null;
    return {
      socket_path: parsed.socket_path,
      server_pid: parsed.server_pid,
      parent_pid: typeof parsed.parent_pid === "number" ? parsed.parent_pid : 0,
      started_at_ms: typeof parsed.started_at_ms === "number" ? parsed.started_at_ms : 0,
      cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
      version: typeof parsed.version === "string" ? parsed.version : ""
    };
  } catch {
    return null;
  }
}
function liveManifest(path) {
  const m = readManifest(path);
  return m && isProcessAlive(m.server_pid) ? m : null;
}
function processTable() {
  const table = /* @__PURE__ */ new Map();
  if (IS_WINDOWS) return table;
  try {
    const out = execFileSync("ps", ["-A", "-o", "pid=,ppid="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1e3
    });
    for (const line of out.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (m) table.set(Number(m[1]), Number(m[2]));
    }
  } catch {
  }
  return table;
}
function ancestorPids(start = process.ppid, maxDepth = 12) {
  const out = [];
  if (Number.isInteger(start) && start > 1) out.push(start);
  const table = processTable();
  let cur = start;
  for (let i = 0; i < maxDepth; i += 1) {
    const parent = table.get(cur);
    if (!parent || parent <= 1 || out.includes(parent)) break;
    out.push(parent);
    cur = parent;
  }
  return out;
}
function claudePidFromEnv(env = process.env) {
  const pid = Number(env.CLAUDE_PID);
  return Number.isInteger(pid) && pid > 1 ? pid : null;
}
function discoverServer(opts = {}) {
  const dirs = candidateSocketsDirs();
  const claudePid = opts.claudePid ?? null;
  if (opts.sessionId && isSafeId(opts.sessionId)) {
    for (const dir of dirs) {
      const m = liveManifest(sessionManifestPath(opts.sessionId, dir));
      if (m && (claudePid === null || m.parent_pid === claudePid)) return { manifest: m, via: "session" };
    }
  }
  const tried = /* @__PURE__ */ new Set();
  const byPid = (pid) => {
    if (!Number.isInteger(pid) || pid <= 1 || tried.has(pid)) return null;
    tried.add(pid);
    for (const dir of dirs) {
      const m = liveManifest(pidManifestPath(pid, dir));
      if (m) return { manifest: m, via: "ancestor" };
    }
    return null;
  };
  if (claudePid !== null) {
    const hit = byPid(claudePid);
    if (hit || !opts.walkAncestors || isProcessAlive(claudePid)) return hit;
  }
  const direct = byPid(process.ppid);
  if (direct || !opts.walkAncestors) return direct;
  for (const pid of ancestorPids()) {
    const hit = byPid(pid);
    if (hit) return hit;
  }
  if (!opts.sessionId) {
    const live = listLiveServers();
    if (live.length === 1) return { manifest: live[0], via: "only-server" };
  }
  return null;
}
function listLiveServers() {
  const byPid = /* @__PURE__ */ new Map();
  for (const dir of candidateSocketsDirs()) {
    let entries;
    try {
      entries = readdirSync2(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const m = liveManifest(join2(dir, name));
      if (m) byPid.set(m.server_pid, m);
    }
  }
  return [...byPid.values()];
}
var IpcError = class extends Error {
};
function requestOnSocket(socketPath, method, params, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = createConnection(socketPath);
    let buf = "";
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new IpcError(`timeout after ${timeoutMs}ms: ${method}`)), timeoutMs);
    sock.setEncoding("utf8");
    sock.once("connect", () => {
      sock.write(JSON.stringify({ id: "1", method, params }) + "\n");
    });
    sock.on("data", (chunk) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx === -1) return;
      try {
        const msg = JSON.parse(buf.slice(0, idx));
        if (typeof msg.error === "string") finish(new IpcError(msg.error));
        else finish(null, msg.result);
      } catch {
        finish(new IpcError("malformed response"));
      }
    });
    sock.once("error", (e) => finish(e));
    sock.once("close", () => finish(new IpcError("connection closed before a response")));
  });
}
async function callServer(method, params, opts = {}) {
  const found = discoverServer(opts);
  if (!found) return null;
  try {
    return await requestOnSocket(found.manifest.socket_path, method, params, opts.timeoutMs ?? 2e3);
  } catch (e) {
    if (opts.throwOnError && e instanceof IpcError) throw e;
    return null;
  }
}

// src/membership.ts
import { readFileSync as readFileSync2, readdirSync as readdirSync3, statSync, unlinkSync as unlinkSync2, writeFileSync as writeFileSync2 } from "node:fs";
import { join as join3 } from "node:path";
var REJOIN_MAX_AGE_MS = 12 * 60 * 60 * 1e3;
var FILE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1e3;
function fileFor(sessionId) {
  return isSafeId(sessionId) ? join3(sessionsDir(), `${sessionId}.json`) : null;
}
function readMembership(sessionId) {
  const p = fileFor(sessionId);
  if (!p) return null;
  try {
    const m = JSON.parse(readFileSync2(p, "utf8"));
    if (typeof m.room_code !== "string" || typeof m.name !== "string" || typeof m.peer_id !== "string") return null;
    return {
      room_code: m.room_code,
      name: m.name,
      peer_id: m.peer_id,
      joined_at_ms: typeof m.joined_at_ms === "number" ? m.joined_at_ms : 0,
      updated_at_ms: typeof m.updated_at_ms === "number" ? m.updated_at_ms : 0,
      ...typeof m.epoch === "number" && Number.isFinite(m.epoch) ? { epoch: m.epoch } : {}
    };
  } catch {
    return null;
  }
}

// src/hook.ts
var SERVER_START_WAIT_MS = 6e3;
var TIMEOUT_MS = {
  SessionStart: 8e3,
  UserPromptSubmit: 2500,
  PreToolUse: 2500,
  PostToolUse: 2500,
  Stop: 4e3,
  Notification: 1500,
  // Claude Code gives SessionEnd hooks about 1.5 seconds in total.
  SessionEnd: 1200
};
function readStdin() {
  try {
    const raw = readFileSync3(0, "utf8");
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}
function str(v) {
  return typeof v === "string" && v ? v : void 0;
}
function filePaths(toolInput) {
  if (typeof toolInput !== "object" || toolInput === null) return [];
  const t = toolInput;
  const out = [];
  for (const key of ["file_path", "notebook_path", "path"]) {
    const v = t[key];
    if (typeof v === "string" && v && !out.includes(v)) out.push(v);
  }
  return out;
}
async function wake(input) {
  const sessionId = str(input.session_id);
  const claudePid = claudePidFromEnv() ?? process.ppid;
  const res = await callServer("wait_wake", { session_id: sessionId, claude_pid: claudePid, timeout_ms: 3 * 60 * 60 * 1e3 }, { sessionId, claudePid, timeoutMs: 3 * 60 * 60 * 1e3 + 5e3 });
  if (res?.text) {
    process.stderr.write(res.text + "\n");
    process.exitCode = 2;
  }
}
function debug(event, input, output, ms) {
  const path = process.env.ROOMS_DEBUG_LOG;
  if (!path) return;
  try {
    const { prompt: _prompt, tool_input, tool_response: _response, ...rest } = input;
    appendFileSync(path, JSON.stringify({ at: (/* @__PURE__ */ new Date()).toISOString(), event, ms, pid: process.pid, ppid: process.ppid, claude_pid: process.env.CLAUDE_PID ?? null, input: { ...rest, file_paths: filePaths(tool_input) }, output }) + "\n");
  } catch {
  }
}
async function main() {
  const event = process.argv[2] ?? "";
  const input = readStdin();
  if (event === "Wake") return wake(input);
  const started = Date.now();
  const options = rawOptionsFromEnv();
  const claudePid = claudePidFromEnv() ?? process.ppid;
  const payload = {
    event,
    claude_pid: claudePid,
    session_id: str(input.session_id),
    cwd: str(input.cwd),
    permission_mode: str(input.permission_mode),
    source: str(input.source),
    reason: str(input.reason),
    tool_name: str(input.tool_name),
    notification_type: str(input.notification_type),
    options
  };
  if (event === "PreToolUse" || event === "PostToolUse") payload.file_paths = filePaths(input.tool_input);
  if (event === "UserPromptSubmit" && /^(true|1|yes|on)$/i.test(options.SHARE_PROMPTS ?? "")) {
    const prompt = str(input.prompt);
    if (prompt) payload.prompt = prompt.slice(0, 2e3);
  }
  if (event === "SessionStart" && payload.session_id && !discoverServer({ sessionId: payload.session_id, claudePid })) {
    const saved = readMembership(payload.session_id);
    if (saved && Date.now() - saved.updated_at_ms <= REJOIN_MAX_AGE_MS) {
      const deadline = Date.now() + SERVER_START_WAIT_MS;
      while (Date.now() < deadline && !discoverServer({ sessionId: payload.session_id, claudePid })) await new Promise((r) => setTimeout(r, 120));
    }
  }
  const output = await callServer("hook", payload, {
    sessionId: payload.session_id,
    claudePid,
    timeoutMs: TIMEOUT_MS[event] ?? 2e3
  });
  if (output && typeof output === "object") process.stdout.write(JSON.stringify(output) + "\n");
  debug(event, input, output, Date.now() - started);
}
main().catch(() => {
}).finally(() => {
  process.exit(process.exitCode ?? 0);
});
