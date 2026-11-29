// The hook entry point. Claude Code runs `node hook.js <Event>` with the
// event's JSON on stdin. This process stays tiny on purpose: it trims the
// input to what the server needs, makes one call over the local socket,
// prints whatever JSON the server answers with, and exits 0.
//
// It fails open, always. If the server is not there, is slow, or errors,
// the hook prints nothing and exits 0, and Claude Code carries on as if the
// plugin were not installed. Nothing here can block an edit by accident.

import { readFileSync } from "node:fs";

import { rawOptionsFromEnv } from "./config.ts";
import { callServer } from "./ipc.ts";
import type { HookPayload } from "./session.ts";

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
  const res = await callServer<{ text: string | null }>("wait_wake", { session_id: sessionId, timeout_ms: 3 * 60 * 60 * 1000 }, { sessionId, timeoutMs: 3 * 60 * 60 * 1000 + 5000 });
  if (res?.text) {
    process.stderr.write(res.text + "\n");
    process.exitCode = 2;
  }
}

async function main(): Promise<void> {
  const event = process.argv[2] ?? "";
  const input = readStdin();
  if (event === "Wake") return wake(input);

  const options = rawOptionsFromEnv();
  const payload: HookPayload = {
    event,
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

  const output = await callServer<Record<string, unknown> | null>("hook", payload, {
    sessionId: payload.session_id,
    timeoutMs: TIMEOUT_MS[event] ?? 2000,
  });
  if (output && typeof output === "object") process.stdout.write(JSON.stringify(output) + "\n");
}

main()
  .catch(() => {
    // fail open
  })
  .finally(() => {
    // Do not wait on stray handles.
    process.exit(process.exitCode ?? 0);
  });
