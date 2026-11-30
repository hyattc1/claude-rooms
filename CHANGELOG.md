# Changelog

## 2.0.2

Fixes from a second review, which re-ran the first review's reproductions against 2.0.1 and read the new code.

### Fixed

- **Two halves of a room that formed apart never merged** (a 2.0.1 regression). If one member's laptop slept while others joined, neither side had a record of the other, and 2.0.1 only answered members it had a record of. Members without a record are answered again, at most once every five seconds.
- **A repository whose address contains characters such as `%20`** produced lock keys that the reading side then discarded, so holds blocked edits but were shown to nobody. Ids are cleaned once, where they are computed, and both sides agree. File names that cleaning would change (doubled spaces) are handled the same way.
- **The same session resumed in a second terminal** made the first terminal invisible for good. It now notices and carries on under a new identity. A resumed session is also still recognized if the clock was set back since its last run.
- **A hold taken at the start of a turn could be released by the previous turn's cleanup** if that ran late, while the edit was still waiting for approval.
- A hold cleared while its owner was unreachable was put back even if the file had been committed in the meantime.
- A hold whose second edit was rejected stayed pending, so a later commit by hand did not release it.
- Declining an edit in `ask` mode hid a real collision on the same file for ten minutes.
- Two live people with the same name swapped labels whenever one dropped for a moment.
- With two sessions in one directory, a file the other window changed was reported as one "you have touched".
- A rejoin within a second and a half of leaving waited that long for the room.
- Running the CLI by hand from a shell that outlived its Claude Code session was refused.
- A relay that accepted connections but silently swallowed every message was reconnected forever and never replaced. One of the default relays started doing exactly that, and has been removed from the list.

### Changed

- **Territory patterns follow `.gitignore` more closely.** A leading slash anchors to the repository root, a pattern that matches a directory covers its contents, `tests*/` matches directories at any depth, and `**` crosses directories only as a whole path segment.
- Branch names are shown in quotes, like other text from teammates.
- An unchanged hold is rewritten at most once a minute, which roughly halves how fast a busy room's document grows.
- When one member is sending a newcomer a large answer, the others wait for it to land before deciding whether theirs is still needed.

## 2.0.1

Fixes from an independent review of 2.0.0 and from more testing against the real Claude Code binary and the public relays. The wire format changed, so everyone in a room needs 2.0.1.

### Security

- **A teammate could freeze every other member's server with one territory pattern.** Patterns were compiled to regular expressions, and a short hostile one backtracked exponentially. Matching is now a single pass with no regular expression, and patterns are reduced to a small safe character set.
- **A lock's key reached the agent's context unvalidated**, newlines included, under any teammate's name. Keys that do not survive cleaning unchanged are now ignored.
- **Branch and repository names were shown outside quotes** and could carry a sentence, including into the message that blocks an edit. They are now restricted to ref characters.
- **A relay could replay an old goodbye** to make a live peer look gone, letting a teammate walk over its holds. Frames now carry a run id and a sequence number inside the seal.
- **A relay could make a genuine message be discarded** by sending junk with the same event id first. Repeats are now recognized only after a message has decrypted.
- **Invented sender names made every member broadcast the whole document.** Only peers with a record in the room are answered, bookkeeping per sender is bounded, and when several members could answer a newcomer, the rest stand down once one has.
- **A room code pasted into `/rooms:join` was interpolated into a shell command**, so one carrying `$(...)` would have run. What the user types now reaches the CLI through a quoted here-document and is never interpreted.
- The room code no longer appears in the agent's context, in status bar text, or in `/rooms:doctor` output, so it does not end up in transcripts and bug reports. `/rooms:status` still shows it.
- Text from relays is cleaned before `/rooms:doctor` prints it. The Unicode tag block is stripped from teammate text. The socket fallback directory's ownership is checked.

### Fixed

- **A Claude Code started from inside another** (`claude -p` from the Bash tool) reached the outer session's server, was given its room context, and took it out of the room when it ended. A caller now talks only to the server of its own Claude Code process.
- **A hold taken while `git status` was running could be released by that stale result**, letting a teammate edit the same file. A snapshot can now only release holds older than itself.
- **Edits in a linked worktree lost their hold** at the next refresh, because the main checkout was clean. Holds are judged against the working tree they were taken in.
- **`/rooms:take` evaporated** at the taker's next refresh, leaving the file held by nobody. A taken file is kept until the taker has changed it.
- **A slow or failed `git status` wiped the shared git state** and stopped holds being released on commit. The last good state is kept.
- **Two sessions in the same directory** saw each other's edits as outside changes, raised false conflict alerts, and could block each other. They are recognized as sharing a working tree.
- **A burst of messages tore down every relay connection**, so a room over about 119 KB could never sync a newcomer. Dead connections are detected by elapsed time, and large syncs are paced.
- A newcomer treated holds as abandoned until it had heard from each holder directly, up to 20 seconds. Peers announce themselves to newcomers at once, and holders are assumed present for the first 45 seconds.
- Holds cleared while a peer was unreachable (a sleeping laptop) are put back when it returns.
- An edit the user approved in `ask` mode was reported as a collision.
- A hold taken for an edit that was then interrupted is released at the next prompt.
- People who left hours ago showed as "left just now" to each newcomer and took the plain name, so the live `connor` appeared as `connor-4`.
- A relay that refused a few events was dropped for good. It is now retried after ten minutes.
- On a case-insensitive filesystem, `src/Auth.ts` and `src/auth.ts` were different files.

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
