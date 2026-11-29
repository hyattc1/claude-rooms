// The hook entry point. Claude Code runs `node hook.js <Event>` with the
// event's JSON on stdin. This process stays tiny on purpose: it trims the
// input to what the server needs, makes one call over the local socket,
// prints whatever JSON the server answers with, and exits 0.
//
// It fails open, always. If the server is not there, is slow, or errors,
// the hook prints nothing and exits 0, and Claude Code carries on as if the
// plugin were not installed. Nothing here can block an edit by accident.

import { appendFileSync, readFileSync } from "node:fs";

import { rawOptionsFromEnv } from "./config.ts";
import { callServer, claudePidFromEnv, discoverServer } from "./ipc.ts";
import { REJOIN_MAX_AGE_MS, readMembership } from "./membership.ts";
import type { HookPayload } from "./session.ts";

/** How long a SessionStart hook waits for the server to appear. */
const SERVER_START_WAIT_MS = 6000;

const TIMEOUT_MS: Record<string, number> = {
  SessionStart: 8000,
  UserPromptSubmit: 2500,
  PreToolUse: 2500,
  PostToolUse: 2500,
  Stop: 4000,
  Notification: 1500,
  // Claude Code gives SessionEnd hooks about 1.5 seconds in total.
  SessionEnd: 1200,
};

function readStdin(): Record<string, unknown> {
  try {
    const raw = readFileSync(0, "utf8");
    const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

/** File paths a tool call touches. Edit and Write use file_path, NotebookEdit
 *  uses notebook_path. File contents are never forwarded. */
function filePaths(toolInput: unknown): string[] {
  if (typeof toolInput !== "object" || toolInput === null) return [];
  const t = toolInput as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ["file_path", "notebook_path", "path"]) {
    const v = t[key];
    if (typeof v === "string" && v && !out.includes(v)) out.push(v);
  }
  return out;
}

async function wake(input: Record<string, unknown>): Promise<void> {
  // Runs as an asyncRewake hook: it may sit here for hours. Exit code 2 with
  // text on stderr is what wakes the agent.
  const sessionId = str(input.session_id);
  const claudePid = claudePidFromEnv() ?? process.ppid;
  const res = await callServer<{ text: string | null }>("wait_wake", { session_id: sessionId, claude_pid: claudePid, timeout_ms: 3 * 60 * 60 * 1000 }, { sessionId, claudePid, timeoutMs: 3 * 60 * 60 * 1000 + 5000 });
  if (res?.text) {
    process.stderr.write(res.text + "\n");
    process.exitCode = 2;
  }
}

/** Set ROOMS_DEBUG_LOG to a file path to record what each hook received and
 *  answered. For diagnosing a setup, never on by default: the log names
 *  files and session ids. Prompts and file contents are left out. */
function debug(event: string, input: Record<string, unknown>, output: unknown, ms: number): void {
  const path = process.env.ROOMS_DEBUG_LOG;
  if (!path) return;
  try {
    const { prompt: _prompt, tool_input, tool_response: _response, ...rest } = input;
    appendFileSync(path, JSON.stringify({ at: new Date().toISOString(), event, ms, pid: process.pid, ppid: process.ppid, claude_pid: process.env.CLAUDE_PID ?? null, input: { ...rest, file_paths: filePaths(tool_input) }, output }) + "\n");
  } catch {
    // debugging must never break a hook
  }
}

async function main(): Promise<void> {
  const event = process.argv[2] ?? "";
  const input = readStdin();
  if (event === "Wake") return wake(input);
  const started = Date.now();

  const options = rawOptionsFromEnv();
  // A hook is started directly by its Claude Code process, which also names
  // itself in CLAUDE_PID. Either way we know exactly whose server to talk to.
  const claudePid = claudePidFromEnv() ?? process.ppid;
  const payload: HookPayload = {
    event,
    claude_pid: claudePid,
    session_id: str(input.session_id),
    cwd: str(input.cwd),
    permission_mode: str(input.permission_mode),
    source: str(input.source),
    reason: str(input.reason),
    tool_name: str(input.tool_name),
    notification_type: str(input.notification_type),
    options,
  };
  if (event === "PreToolUse" || event === "PostToolUse") payload.file_paths = filePaths(input.tool_input);
  // The prompt leaves this process only if the user turned sharing on.
  if (event === "UserPromptSubmit" && /^(true|1|yes|on)$/i.test(options.SHARE_PROMPTS ?? "")) {
    const prompt = str(input.prompt);
    if (prompt) payload.prompt = prompt.slice(0, 2000);
  }

  // Claude Code can fire SessionStart before it has finished starting the
  // plugin's MCP server. That only matters for a session that has a room to
  // walk back into, so only then is it worth waiting for the server.
  if (event === "SessionStart" && payload.session_id && !discoverServer({ sessionId: payload.session_id, claudePid })) {
    const saved = readMembership(payload.session_id);
    if (saved && Date.now() - saved.updated_at_ms <= REJOIN_MAX_AGE_MS) {
      const deadline = Date.now() + SERVER_START_WAIT_MS;
      while (Date.now() < deadline && !discoverServer({ sessionId: payload.session_id, claudePid })) await new Promise((r) => setTimeout(r, 120));
    }
  }

  const output = await callServer<Record<string, unknown> | null>("hook", payload, {
    sessionId: payload.session_id,
    claudePid,
    timeoutMs: TIMEOUT_MS[event] ?? 2000,
  });
  if (output && typeof output === "object") process.stdout.write(JSON.stringify(output) + "\n");
  debug(event, input, output, Date.now() - started);
}

main()
  .catch(() => {
    // fail open
  })
  .finally(() => {
    // Do not wait on stray handles.
    process.exit(process.exitCode ?? 0);
  });
