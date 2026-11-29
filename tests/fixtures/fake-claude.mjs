// Stands in for one Claude Code process. It starts the plugin's MCP server
// as its child, exactly as Claude Code does, and on request runs hook and
// CLI commands as its children too. That reproduces the process tree the
// plugin relies on to find the right server.
//
// Control messages arrive over the Node IPC channel:
//   { id, kind: "mcp", message }            forward a JSON-RPC message to the server
//   { id, kind: "run", file, args, stdin, cwd, env }   run a child, reply with its result
//   { kind: "server-pid" }

import { spawn } from "node:child_process";

const [serverPath] = process.argv.slice(2);
const server = spawn(process.execPath, [serverPath], { stdio: ["pipe", "pipe", "pipe"], env: process.env });

let buf = "";
server.stdout.setEncoding("utf8");
server.stdout.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    try {
      process.send({ kind: "mcp", message: JSON.parse(line) });
    } catch {
      process.send({ kind: "server-stdout-garbage", line });
    }
  }
});
let stderr = "";
server.stderr.setEncoding("utf8");
server.stderr.on("data", (chunk) => {
  stderr += chunk;
  process.send({ kind: "server-stderr", chunk });
});
server.on("exit", (code, signal) => {
  try {
    process.send({ kind: "server-exit", code, signal, stderr });
  } catch {
    // parent already gone
  }
});

process.on("message", (msg) => {
  if (msg.kind === "mcp") {
    server.stdin.write(JSON.stringify(msg.message) + "\n");
  } else if (msg.kind === "server-pid") {
    process.send({ kind: "server-pid", pid: server.pid });
  } else if (msg.kind === "close-stdin") {
    server.stdin.end();
  } else if (msg.kind === "run") {
    const started = Date.now();
    const child = spawn(process.execPath, [msg.file, ...(msg.args ?? [])], {
      cwd: msg.cwd,
      env: { ...process.env, ...(msg.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("exit", (code) => process.send({ kind: "run-result", id: msg.id, code, stdout: out, stderr: err, ms: Date.now() - started }));
    child.stdin.end(msg.stdin ?? "");
  }
});

process.on("disconnect", () => {
  server.kill("SIGTERM");
  process.exit(0);
});
