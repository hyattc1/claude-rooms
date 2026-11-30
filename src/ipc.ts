// Local IPC between the MCP server (which owns the room) and the short-lived
// hook and CLI processes. Newline-delimited JSON over a Unix domain socket,
// or a named pipe on Windows.
//
//   request:  {"id":"1","method":"hook","params":{...}}
//   response: {"id":"1","result":...}  or  {"id":"1","error":"message"}
//
// Discovery. One MCP server runs per Claude Code process. It writes two kinds
// of registry file under <data>/sockets:
//
//   pid-<claude pid>.json       written at startup, keyed on the server's parent
//   session-<session id>.json   written when a client first names its session
//
// A client finds its server through the Claude Code process it belongs to.
// Claude Code names that process in CLAUDE_PID for everything it starts, and
// a hook is always its direct child. The client asks for that process's
// registry file and nothing else: if it is missing, the server is not up
// yet, and no other server will do. That is what keeps two windows in one
// directory apart, and what keeps a Claude Code started from inside another
// (`claude -p` from the Bash tool) from reaching its parent's server. A
// session registry file speeds up later lookups but is only believed when it
// points at that same process. Someone running the CLI by hand, with no
// CLAUDE_PID, may walk up the process tree instead, and failing that may use
// the only live server if there is exactly one.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server as NetServer, type Socket } from "node:net";
import { platform, tmpdir, userInfo } from "node:os";
import { join } from "node:path";

import { candidateSocketsDirs, ensurePrivateDir, isSafeId, socketsDir } from "./paths.ts";

const IS_WINDOWS = platform() === "win32";
const MAX_LINE_BYTES = 4 * 1024 * 1024;
/** sun_path is 104 bytes on macOS and 108 on Linux, including the NUL. */
const MAX_SOCKET_PATH = 100;

export interface SocketManifest {
  socket_path: string;
  server_pid: number;
  parent_pid: number;
  started_at_ms: number;
  cwd: string;
  version: string;
}

function pidManifestPath(pid: number, dir = socketsDir()): string {
  return join(dir, `pid-${pid}.json`);
}

function sessionManifestPath(sessionId: string, dir = socketsDir()): string {
  if (!isSafeId(sessionId)) throw new Error("invalid session id");
  return join(dir, `session-${sessionId}.json`);
}

/** A directory under the shared temp dir that only this user can use.
 *  Another user could have created the expected name first, so the
 *  directory is checked, not assumed. */
function privateTempDir(): string {
  let uid = -1;
  try {
    uid = userInfo().uid;
  } catch {
    // no uid on this platform
  }
  const dir = join(tmpdir(), `rooms-${uid >= 0 ? uid : "user"}`);
  try {
    ensurePrivateDir(dir);
    const st = lstatSync(dir);
    const ours = st.isDirectory() && !st.isSymbolicLink() && (uid < 0 || st.uid === uid) && (IS_WINDOWS || (st.mode & 0o077) === 0);
    if (ours) return dir;
  } catch {
    // fall through to a fresh directory
  }
  return mkdtempSync(join(tmpdir(), "rooms-"));
}

function chooseSocketPath(): string {
  if (IS_WINDOWS) {
    return `\\\\.\\pipe\\rooms-${process.pid}-${randomBytes(6).toString("hex")}`;
  }
  const ideal = join(socketsDir(), `s-${process.pid}.sock`);
  if (Buffer.byteLength(ideal) <= MAX_SOCKET_PATH) return ideal;
  // The data dir is too deep for a socket path.
  return join(privateTempDir(), `s-${process.pid}.sock`);
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means the process exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readManifest(path: string): SocketManifest | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SocketManifest>;
    if (typeof parsed.socket_path !== "string" || typeof parsed.server_pid !== "number") return null;
    return {
      socket_path: parsed.socket_path,
      server_pid: parsed.server_pid,
      parent_pid: typeof parsed.parent_pid === "number" ? parsed.parent_pid : 0,
      started_at_ms: typeof parsed.started_at_ms === "number" ? parsed.started_at_ms : 0,
      cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
      version: typeof parsed.version === "string" ? parsed.version : "",
    };
  } catch {
    return null;
  }
}

function liveManifest(path: string): SocketManifest | null {
  const m = readManifest(path);
  return m && isProcessAlive(m.server_pid) ? m : null;
}

/** Delete registry files and sockets left behind by servers that are gone.
 *  Called by each server at startup so the directory never grows. */
export function sweepStaleManifests(): number {
  let removed = 0;
  let entries: string[];
  try {
    entries = readdirSync(socketsDir());
  } catch {
    return 0;
  }
  for (const name of entries) {
    const full = join(socketsDir(), name);
    if (name.endsWith(".json")) {
      const m = readManifest(full);
      if (!m || !isProcessAlive(m.server_pid)) {
        try {
          unlinkSync(full);
          removed += 1;
        } catch {
          // someone else removed it first
        }
      }
    } else if (name.endsWith(".sock")) {
      const pid = Number(/^s-(\d+)\.sock$/.exec(name)?.[1]);
      if (!isProcessAlive(pid)) {
        try {
          unlinkSync(full);
          removed += 1;
        } catch {
          // already gone
        }
      }
    }
  }
  return removed;
}

type Handler = (params: unknown) => unknown | Promise<unknown>;

export class IpcServer {
  private server: NetServer | null = null;
  private readonly socketPath = chooseSocketPath();
  private readonly handlers = new Map<string, Handler>();
  private readonly sessions = new Set<string>();
  private readonly clients = new Set<Socket>();
  private readonly version: string;

  constructor(opts: { version?: string } = {}) {
    this.version = opts.version ?? "";
  }

  get path(): string {
    return this.socketPath;
  }

  on<P = unknown, R = unknown>(method: string, handler: (params: P) => R | Promise<R>): void {
    this.handlers.set(method, handler as Handler);
  }

  async start(): Promise<void> {
    ensurePrivateDir(socketsDir());
    sweepStaleManifests();
    if (!IS_WINDOWS) {
      try {
        unlinkSync(this.socketPath);
      } catch {
        // no stale socket
      }
    }
    await new Promise<void>((resolve, reject) => {
      const server = createServer((sock) => this.handleClient(sock));
      server.once("error", reject);
      server.listen(this.socketPath, () => {
        server.off("error", reject);
        // A late error (for example the socket file being removed) must not
        // take the whole MCP server down.
        server.on("error", () => {});
        resolve();
      });
      this.server = server;
    });
    if (!IS_WINDOWS) {
      try {
        chmodSync(this.socketPath, 0o600);
      } catch {
        // best effort
      }
    }
    this.writeManifest(pidManifestPath(process.ppid));
  }

  private manifest(): SocketManifest {
    return {
      socket_path: this.socketPath,
      server_pid: process.pid,
      parent_pid: process.ppid,
      started_at_ms: Date.now(),
      cwd: process.cwd(),
      version: this.version,
    };
  }

  private writeManifest(path: string): void {
    try {
      writeFileSync(path, JSON.stringify(this.manifest(), null, 2), { encoding: "utf8", mode: 0o600 });
    } catch {
      // Discovery by ancestry still works without the by-session file.
    }
  }

  /** Record that `sessionId` belongs to this server so later clients can find
   *  it directly. */
  bindSession(sessionId: string): void {
    if (!isSafeId(sessionId)) return;
    const path = sessionManifestPath(sessionId);
    if (this.sessions.has(sessionId) && existsSync(path)) return;
    this.sessions.add(sessionId);
    this.writeManifest(path);
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    // Destroy clients first. server.close() only calls back once every
    // connection has ended, so the other order can hang forever.
    for (const sock of this.clients) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    if (server) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 500);
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    this.removeOwnedManifest(pidManifestPath(process.ppid));
    for (const sid of this.sessions) {
      try {
        this.removeOwnedManifest(sessionManifestPath(sid));
      } catch {
        // invalid id, nothing to remove
      }
    }
    if (!IS_WINDOWS) {
      try {
        unlinkSync(this.socketPath);
      } catch {
        // already gone
      }
    }
  }

  /** Only delete a registry file that still points at us. Another server may
   *  have taken over the same key. */
  private removeOwnedManifest(path: string): void {
    const m = readManifest(path);
    if (m && m.server_pid !== process.pid) return;
    try {
      unlinkSync(path);
    } catch {
      // already gone
    }
  }

  private handleClient(sock: Socket): void {
    this.clients.add(sock);
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      buf += chunk;
      if (buf.length > MAX_LINE_BYTES) {
        sock.destroy();
        return;
      }
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) void this.dispatch(sock, line);
      }
    });
    const drop = (): void => {
      this.clients.delete(sock);
    };
    sock.on("close", drop);
    sock.on("error", drop);
  }

  private async dispatch(sock: Socket, line: string): Promise<void> {
    let msg: { id?: unknown; method?: unknown; params?: unknown };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const id = typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : null;
    const reply = (body: Record<string, unknown>): void => {
      if (id === null || sock.destroyed) return;
      try {
        sock.write(JSON.stringify({ id, ...body }) + "\n");
      } catch {
        // client went away
      }
    };
    if (typeof msg.method !== "string") {
      reply({ error: "missing method" });
      return;
    }
    const handler = this.handlers.get(msg.method);
    if (!handler) {
      reply({ error: `unknown method: ${msg.method}` });
      return;
    }
    try {
      reply({ result: (await handler(msg.params)) ?? null });
    } catch (e) {
      reply({ error: e instanceof Error ? e.message : String(e) });
    }
  }
}

// ---------- client ----------

/** pid -> parent pid for every process, from one `ps` call. Empty on Windows
 *  or when ps is unavailable. */
function processTable(): Map<number, number> {
  const table = new Map<number, number>();
  if (IS_WINDOWS) return table;
  try {
    const out = execFileSync("ps", ["-A", "-o", "pid=,ppid="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1000,
    });
    for (const line of out.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (m) table.set(Number(m[1]), Number(m[2]));
    }
  } catch {
    // fall through with an empty table
  }
  return table;
}

/** Our ancestors, nearest first, starting with our parent. Costs one `ps`. */
export function ancestorPids(start = process.ppid, maxDepth = 12): number[] {
  const out: number[] = [];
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

/** The pid of the Claude Code process this process belongs to, when Claude
 *  Code says so. It sets CLAUDE_PID for the processes it starts (hooks, the
 *  Bash tool), and a Claude Code started from inside another one sets its
 *  own. So this names the nearest Claude, which an ancestry walk cannot do:
 *  walking finds the nearest one that has a server registered, and a session
 *  whose server is still starting would land on its parent's. */
export function claudePidFromEnv(env: NodeJS.ProcessEnv = process.env): number | null {
  const pid = Number(env.CLAUDE_PID);
  return Number.isInteger(pid) && pid > 1 ? pid : null;
}

export interface DiscoveryOpts {
  sessionId?: string | null;
  /** The Claude Code process the caller belongs to, if known. When given,
   *  only that process's server is acceptable. */
  claudePid?: number | null;
  /** Allow walking up the process tree. For the CLI run by hand, where
   *  nothing names the Claude process. Never for hooks. */
  walkAncestors?: boolean;
}

export interface Discovery {
  manifest: SocketManifest;
  via: "session" | "ancestor" | "only-server";
}

export function discoverServer(opts: DiscoveryOpts = {}): Discovery | null {
  const dirs = candidateSocketsDirs();
  const claudePid = opts.claudePid ?? null;
  if (opts.sessionId && isSafeId(opts.sessionId)) {
    for (const dir of dirs) {
      const m = liveManifest(sessionManifestPath(opts.sessionId, dir));
      // A session id is not proof on its own: it must be registered with the
      // server of the caller's own Claude process, when that is known.
      if (m && (claudePid === null || m.parent_pid === claudePid)) return { manifest: m, via: "session" };
    }
  }
  const tried = new Set<number>();
  const byPid = (pid: number): Discovery | null => {
    if (!Number.isInteger(pid) || pid <= 1 || tried.has(pid)) return null;
    tried.add(pid);
    for (const dir of dirs) {
      const m = liveManifest(pidManifestPath(pid, dir));
      if (m) return { manifest: m, via: "ancestor" };
    }
    return null;
  };
  if (claudePid !== null) {
    // We know exactly whose server we want. If it is not registered, it is
    // not up yet, and any other server would be the wrong one. The one
    // exception is a stale value: a shell that outlived the Claude Code
    // which started it still carries that pid. Then it names nothing.
    const hit = byPid(claudePid);
    if (hit || !opts.walkAncestors || isProcessAlive(claudePid)) return hit;
  }
  const direct = byPid(process.ppid);
  if (direct || !opts.walkAncestors) return direct;
  for (const pid of ancestorPids()) {
    const hit = byPid(pid);
    if (hit) return hit;
  }
  // Last resort, only for a person running the CLI by hand with no session
  // to name. Guessing for anyone else could hand one window's events to
  // another window's server.
  if (!opts.sessionId) {
    const live = listLiveServers();
    if (live.length === 1) return { manifest: live[0], via: "only-server" };
  }
  return null;
}

/** Every live server, deduplicated by pid. Used by the last-resort discovery
 *  path and by the doctor. */
export function listLiveServers(): SocketManifest[] {
  const byPid = new Map<number, SocketManifest>();
  for (const dir of candidateSocketsDirs()) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const m = liveManifest(join(dir, name));
      if (m) byPid.set(m.server_pid, m);
    }
  }
  return [...byPid.values()];
}

export class IpcError extends Error {}

/** One request, one response, then close. Rejects on connect failure, timeout,
 *  or a handler error. */
export function requestOnSocket<R = unknown>(
  socketPath: string,
  method: string,
  params: unknown,
  timeoutMs: number
): Promise<R> {
  return new Promise<R>((resolve, reject) => {
    const sock = createConnection(socketPath);
    let buf = "";
    let settled = false;
    const finish = (err: Error | null, value?: R): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(value as R);
    };
    const timer = setTimeout(() => finish(new IpcError(`timeout after ${timeoutMs}ms: ${method}`)), timeoutMs);
    sock.setEncoding("utf8");
    sock.once("connect", () => {
      sock.write(JSON.stringify({ id: "1", method, params }) + "\n");
    });
    sock.on("data", (chunk: string) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx === -1) return;
      try {
        const msg = JSON.parse(buf.slice(0, idx)) as { result?: R; error?: string };
        if (typeof msg.error === "string") finish(new IpcError(msg.error));
        else finish(null, msg.result as R);
      } catch {
        finish(new IpcError("malformed response"));
      }
    });
    sock.once("error", (e) => finish(e));
    sock.once("close", () => finish(new IpcError("connection closed before a response")));
  });
}

/** Discover the server and make one call. Returns null when no server can be
 *  reached, so hooks can fail open. Handler errors also come back as null
 *  unless `throwOnError` is set. */
export async function callServer<R = unknown>(
  method: string,
  params: unknown,
  opts: DiscoveryOpts & { timeoutMs?: number; throwOnError?: boolean } = {}
): Promise<R | null> {
  const found = discoverServer(opts);
  if (!found) return null;
  try {
    return await requestOnSocket<R>(found.manifest.socket_path, method, params, opts.timeoutMs ?? 2000);
  } catch (e) {
    if (opts.throwOnError && e instanceof IpcError) throw e;
    return null;
  }
}
