// The command line behind the slash commands:
//
//   node cli.js <create|join|leave|status|take|say|doctor> [args] [--session <id>]
//   node cli.js statusline          reads Claude Code's status JSON on stdin
//   node cli.js relay [--port N] [--host H]   run a private relay
//
// Room commands are forwarded to the MCP server of the Claude Code session
// this was launched from. The server does the work and returns text.

import { readFileSync } from "node:fs";

import { callServer, claudePidFromEnv, discoverServer, listLiveServers, IpcError } from "./ipc.ts";
import { dataDir } from "./paths.ts";
import type { CliResponse } from "./session.ts";
import { VERSION } from "./version.ts";

const ROOM_COMMANDS = new Set(["create", "join", "leave", "status", "take", "say", "doctor", "statusline"]);

/** Set when a slash command runs us. A skill's inline command that exits
 *  non-zero aborts the whole skill and hides our message, so in that mode
 *  every outcome is reported as text with exit code 0. */
let fromSkill = false;

function out(text: string, code = 0): never {
  if (text) process.stdout.write(text.endsWith("\n") ? text : text + "\n");
  process.exit(fromSkill ? 0 : code);
}

function parseArgs(argv: string[]): { command: string; args: string[]; flags: Map<string, string> } {
  const flags = new Map<string, string>();
  const args: string[] = [];
  let command = "";
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--skill") {
      flags.set("skill", "1");
    } else if (a === "--stdin-args") {
      flags.set("stdin-args", "1");
    } else if (a === "--session" || a === "--port" || a === "--host" || a === "--data") {
      flags.set(a.slice(2), argv[i + 1] ?? "");
      i += 1;
    } else if (!command) {
      command = a;
    } else {
      args.push(a);
    }
  }
  return { command, args, flags };
}

function usage(): string {
  return [
    `claude-rooms ${VERSION}`,
    "",
    "Inside Claude Code, use the slash commands:",
    "  /rooms:create          start a room and get a code to share",
    "  /rooms:join <code>     join a teammate's room",
    "  /rooms:status          who is here and what they are doing",
    "  /rooms:say <text>      send a note to everyone's agent",
    "  /rooms:take <file>     take over a file a teammate is holding",
    "  /rooms:leave           leave the room",
    "  /rooms:doctor          check the connection and settings",
    "",
    "Standalone:",
    "  node cli.js relay [--port 7447] [--host 127.0.0.1]   run a private relay",
  ].join("\n");
}

/** What to tell the user when no server answers. */
function unreachable(sessionId: string | undefined): string {
  const live = listLiveServers();
  const lines = ["claude-rooms could not reach its MCP server for this Claude Code session."];
  if (!process.env.CLAUDECODE && !sessionId) {
    lines.push("This command is meant to be run through the /rooms: slash commands inside Claude Code.");
  } else if (live.length === 0) {
    lines.push("No claude-rooms server is running. In Claude Code, run /mcp and check that plugin:rooms:rooms is connected, then /reload-plugins or restart.");
    lines.push("The server needs Node 22 or newer on your PATH.");
  } else {
    lines.push(`${live.length} claude-rooms servers are running, but none belongs to this session. Restarting this Claude Code window fixes it.`);
  }
  lines.push(`Data directory: ${dataDir()}`);
  return lines.join("\n");
}

async function runRelay(flags: Map<string, string>): Promise<void> {
  const { startRelayServer } = await import("./relay-server.ts");
  const port = Number(flags.get("port") ?? process.env.PORT ?? 7447);
  const host = flags.get("host") ?? "127.0.0.1";
  const relay = await startRelayServer({ port, host });
  process.stdout.write(
    [
      `claude-rooms relay listening on ${host}:${relay.port}`,
      "It forwards encrypted room messages between connected clients and stores nothing.",
      host === "127.0.0.1" || host === "localhost"
        ? "Bound to this machine only. Use --host 0.0.0.0 to accept teammates, and put TLS in front of it for anything beyond a trusted network."
        : "Teammates set the plugin's relays option to this server's ws:// or wss:// URL.",
      "",
    ].join("\n")
  );
  const stop = (): void => {
    void relay.close().then(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

async function main(): Promise<void> {
  const { command, args, flags } = parseArgs(process.argv.slice(2));
  fromSkill = flags.has("skill");
  // A slash command hands over what the user typed on stdin, through a
  // quoted here-document, so the shell never interprets any of it. Typed
  // text on a command line would be: a room code pasted from a chat could
  // carry `$(...)`.
  if (flags.has("stdin-args")) {
    let typed = "";
    try {
      typed = readFileSync(0, "utf8");
    } catch {
      // no stdin
    }
    const line = typed.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (line) args.push(line.slice(0, 2000));
  }
  // A slash command passes the plugin's data directory explicitly, because
  // its inline command does not inherit CLAUDE_PLUGIN_DATA.
  const data = flags.get("data");
  if (data && !data.includes("${")) process.env.CLAUDE_PLUGIN_DATA = data;
  if (!command || command === "help" || command === "--help" || command === "-h") out(usage());
  if (command === "version" || command === "--version") out(VERSION);
  if (command === "relay") return runRelay(flags);
  if (!ROOM_COMMANDS.has(command)) out(`Unknown command: ${command}\n\n${usage()}`, 2);

  let sessionId = flags.get("session") || process.env.CLAUDE_CODE_SESSION_ID || undefined;
  // An unsubstituted placeholder means the skill ran somewhere that does not
  // fill it in. Fall back to discovery by process ancestry.
  if (sessionId && sessionId.includes("${")) sessionId = undefined;
  let cwd = process.cwd();
  // Claude Code names itself to the commands it runs. By hand there is no
  // such name, and walking up the process tree is the next best thing.
  const claudePid = claudePidFromEnv();
  const find = { claudePid, walkAncestors: true } as const;

  if (command === "statusline") {
    // Claude Code pipes session details to a status line command on stdin.
    try {
      const info = JSON.parse(readFileSync(0, "utf8")) as { session_id?: string; cwd?: string; workspace?: { current_dir?: string } };
      if (typeof info.session_id === "string") sessionId = info.session_id;
      cwd = info.workspace?.current_dir ?? info.cwd ?? cwd;
    } catch {
      // run by hand, no stdin
    }
    const res = await callServer<CliResponse>("cli", { command, session_id: sessionId, cwd, claude_pid: claudePid ?? undefined }, { sessionId, ...find, timeoutMs: 800 });
    out(res?.text ?? "");
  }

  const timeoutMs = command === "doctor" ? 15000 : command === "create" || command === "join" ? 12000 : 5000;
  let res: CliResponse | null;
  try {
    res = await callServer<CliResponse>("cli", { command, args, session_id: sessionId, cwd, claude_pid: claudePid ?? undefined }, { sessionId, ...find, timeoutMs, throwOnError: true });
  } catch (e) {
    out(`claude-rooms: ${e instanceof IpcError ? e.message : String(e)}`, 1);
  }
  if (!res) out(unreachable(sessionId), 1);
  let textOut = res.text;
  if (command === "doctor") {
    const found = discoverServer({ sessionId, ...find });
    if (found) {
      const how = found.via === "session" ? "session id" : found.via === "ancestor" ? (claudePid ? "its Claude Code process id" : "process ancestry") : "being the only one running";
      textOut += `\n\nReached the server (pid ${found.manifest.server_pid}) by ${how}.`;
    }
  }
  out(textOut, res.code);
}

main().catch((e) => out(`claude-rooms: ${e instanceof Error ? e.message : String(e)}`, 1));
