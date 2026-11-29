// Stands in for a second Claude Code process started from inside the first
// (for example `claude -p` run by the Bash tool). It runs one command as its
// own child, the way that nested Claude Code would run its hooks, and passes
// stdin and stdout through.
//
//   node nested.mjs <set-claude-pid: yes|no> <file> [args...]

import { spawn } from "node:child_process";

const [setPid, file, ...args] = process.argv.slice(2);
const env = { ...process.env };
// A real Claude Code names itself to its children. "no" covers a version
// that does not.
if (setPid === "yes") env.CLAUDE_PID = String(process.pid);
else delete env.CLAUDE_PID;

const child = spawn(process.execPath, [file, ...args], { env, stdio: ["pipe", "inherit", "inherit"] });
process.stdin.pipe(child.stdin);
child.on("exit", (code) => process.exit(code ?? 0));
