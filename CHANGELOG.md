# Changelog

## 2.0.0

A rewrite. Version 1 had stopped working in three independent ways: every public y-webrtc signaling server had shut down, so two peers could not find each other; the compiled code was gitignored, so a marketplace install contained nothing to run; and Claude Code now rejects plugin names that begin with `claude-`. Version 2 does not interoperate with version 1.

### Changed

- **Plugin id is `rooms`.** Commands are `/rooms:create`, `/rooms:join <code>`, `/rooms:status`, `/rooms:leave`, `/rooms:doctor`. Install with `/plugin install rooms@claude-rooms`.
- **Transport is end-to-end encrypted Yjs over public Nostr relays**, replacing WebRTC. No NAT traversal, no native module, no TURN, no WSL2 setup. Works anywhere outbound TLS works.
- **The room code no longer reaches any server.** A topic and an AES-256-GCM key are derived from it with scrypt. Version 1 sent the code to the signaling server in the clear and encrypted nothing beyond the transport.
- **Files are identified by repository and repo-relative path.** Version 1 used absolute paths, which never match between two machines, so its cross-machine locks could not collide.
- **A hold is released when the file is committed or reverted**, after 30 idle minutes (was 60, with no early release), or when the holder leaves.
- **Presence is derived from traffic.** A crashed peer can no longer stay "online", and a brief disconnect no longer costs a peer its holds.
- **Room membership follows the terminal.** `/clear` and compaction keep you in the room. Version 1 silently dropped you.
- **Requires Node 22 or newer.** Version 1 required Node 20 to 22, which excluded both current LTS lines.
- The installed plugin is three bundled files with no `node_modules`. Dependencies with known vulnerabilities: 12 before, 0 now.

### Added

- `lock_mode`: `enforce`, `ask` (you decide at a permission prompt), `warn`, or `off`.
- `/rooms:say`: a short note to every teammate's agent. `/rooms:take`: take over a held file.
- `check_files` tool, for checking specific files while planning.
- Digests: each prompt carries what changed in the room since the last one, and urgent news arrives mid-turn. Version 1 told the agent about the room once, at session start, and reminded it on every single edit.
- Uncommitted files are shared, so overlapping work is flagged before it conflicts. Changes made outside the edit tools (shell commands, your editor) are picked up from git.
- Lost-race detection: if two agents take the same file at once, the loser is told after its edit.
- `NotebookEdit` is covered. (`MultiEdit`, which version 1 hooked, no longer exists.)
- Two people with the same name get distinct labels.
- `wake_when_idle`: wake an idle agent for urgent room events, so it can tell you.
- A status line command, a bundled relay for self-hosting, and `ROOMS_DEBUG_LOG` for diagnosing hooks.
- More secret patterns: Stripe, GitLab, Google, npm, Hugging Face, SendGrid, bearer tokens, `NAME=value` assignments, and credentials in URLs of any scheme.

### Removed

- `turn_servers`, `signaling_servers`, the ICE probe, and WSL2 mode detection. None apply without WebRTC.

### Fixed

- Text from teammates was injected into the agent's context unvalidated, with newlines intact. It is now validated, clamped, flattened, and quoted.
- A malformed or undecryptable message could crash the server through an unhandled rejection.
- Shutdown could hang forever waiting on connected clients.
- A hook or slash command could reach another Claude Code window's server.
- Two users with the same name shared one record and passed through each other's locks.
- "Recent files" only ever held the last file. Every turn ended by overwriting the last action with a meaningless "turn_end".
- Plugin options never reached the MCP server or the slash commands, so `actor_name` and `room_code_length` were ignored.
- Background `git status` could take `index.lock` and break the user's own git commands.
- Session and registry files accumulated forever.

## 1.2.1 and earlier

See the git history.
