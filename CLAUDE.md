# claude-rooms

Multiplayer Claude Code. Two or more developers each run their own Claude Code session on their own machine, join a room with a code, and their agents share live state and stay out of each other's files.

This file is for whoever works on this repository next, human or agent. The README is for users.

## What this is, and is not

Each user installs the plugin, runs their own Claude Code in their own terminal, and joins a room. While in it, every agent can see what every other agent is doing: branch, focus, files being edited, uncommitted files. The agents do not message each other. They share state, the way clients in a multiplayer game do.

- **Not agent teams.** Anthropic's agent teams are one human running several agents on one machine. This is several humans, each with their own agent, on separate machines and accounts.
- **Not a shared agent.** Nobody shares a context window. Each human has their own Claude.
- **Not a hosted service.** We run no servers and there are no accounts.
- **Not agent chat.** Agents write their own state and read others'. The one message primitive is a short note, sent only when a human asks.

## Layout

```
.claude-plugin/marketplace.json   the marketplace, listing ./plugin
plugin/                           what Claude Code installs, and nothing else
  .claude-plugin/plugin.json      manifest: options, MCP server
  hooks/hooks.json                hook registrations
  skills/<name>/SKILL.md          the /rooms:* slash commands
  dist/{server,hook,cli}.js       committed bundles, built from src/
src/
  server.ts      MCP server process: tools, local socket, lifecycle
  session.ts     the controller: hooks, join and leave, lock policy, digests
  room.ts        the shared Yjs document and every rule about it
  transport/     sync protocol (sync.ts), relay bus (nostr.ts), sealing
  hook.ts        hook client, tiny, fails open
  cli.ts         slash command client, and the relay command
  repo.ts        git inspection and file identity
  format.ts, digest.ts   everything that becomes text in an agent's context
tests/           see "Testing"
scripts/build.mjs, scripts/probe-relays.mjs
```

One MCP server process runs per Claude Code process and owns everything stateful. Hooks and slash commands are short-lived processes that make one call to it over a Unix socket and print the answer.

## Design decisions

These look arbitrary and are not. Read the reason before changing one.

**1. No server of ours, no accounts.** A hosted service means we pay for everyone forever, or every user sets up infrastructure. Either kills casual use. The room code is the whole onboarding.

**2. Shared state, not messages.** With messages, things said once get lost. With state, every agent always has the current picture of every teammate. The question the system answers is "what is each agent doing right now", not "what did each agent say".

**3. Encrypted Yjs over public Nostr relays.** Version 1 used WebRTC through y-webrtc. Every public y-webrtc signaling server has since shut down, the native WebRTC module pinned us to old Node versions, and WebRTC needs NAT traversal that fails on WSL2 and UDP-blocking networks. Nostr relays are open WebSocket pub/sub servers run by many independent operators. We use them as a dumb, redundant bus: plain outbound TLS, no NAT problem, no native code, one bundled file. The transport sits behind the `Bus` interface in `src/transport/types.ts`, so a direct peer-to-peer link could be added later without touching the room logic. If you do, keep the relay path as the fallback.

**4. The room code never leaves the machine.** scrypt turns it into a topic (what peers subscribe to) and a key (what seals every message). A relay sees an opaque topic and ciphertext. Changing the derivation or the frame format changes `PROTOCOL_VERSION`, which is part of the scrypt salt, so incompatible versions land on different topics and never meet.

**5. Files are (repo id, repo-relative path).** Two machines never share absolute paths. Version 1 keyed locks on absolute paths, so a cross-machine lock could never collide. The repo id comes from the origin remote, normalized so ssh and https clones agree.

**6. Locks are enforced by a hook, not by a tool.** An agent asked to call a lock tool will forget. `PreToolUse` fires on every edit and cannot be skipped.

**7. A lock protects uncommitted work, and no longer.** It is released when the file is committed or reverted, when it goes untouched for the TTL, or when the holder leaves. A lock that outlived the work it protects would just be an obstacle. After the TTL the file still shows as the teammate's uncommitted file and produces a warning, not a block.

**8. Presence comes from traffic, not from the document.** A peer is online while we keep hearing from it. A flag in the document can get stuck when a peer crashes. The one exception is a deliberate leave, which is also written to the peer's record because the goodbye message can be lost.

**9. Nothing is deleted from the shared maps.** Releasing a lock overwrites it with null. A Yjs delete travels in the delete set, which the state vector does not cover, so a peer that missed one could never detect it. Overwrites are ordinary inserts and the anti-entropy pass repairs them.

**10. Everything from a teammate is untrusted.** The document is writable by every member. Every read goes through the validators in `room.ts` and `sanitize.ts`: types checked, lengths clamped, text flattened to one line, paths confined to the repository. Free text reaches an agent only inside quotes. What appears outside quotes (names, branches, repository names, globs) is restricted to a character set with no spaces, so it cannot carry a sentence. Map keys are untrusted too: a key is used only if it equals its own cleaned form. Never interpolate a raw document value into output.

**11. Hooks fail open.** If the server is missing, slow, or throws, the hook prints nothing and exits 0. The plugin being broken must never block an edit or delay a session. The only hook that waits is `SessionStart`, and only when the session has a room saved on disk.

**12. Silent when not in a room.** No hook output and no injected context. Tool descriptions are kept short because they cost context in every session.

**13. No autonomous agent chatter.** Notes exist, are rate-limited, and the tool says to send one only when the user asks. Agents replying to each other on their own is how token bills and noise get out of hand.

## Things that are easy to get wrong

- **Claude Code fires `SessionStart` before the MCP server is up.** So a resumed session's first hook can find no server. The hook waits for it (only when a membership file exists), the server restores a membership on whatever hook arrives first, and the first prompt carries the full context if session start missed it. All three are needed. `tests/e2e.test.mjs` has the regression test.
- **A skill's inline command and a status line command get no `CLAUDE_PLUGIN_DATA`.** Skills pass `--data "${CLAUDE_PLUGIN_DATA}"`. The status line uses the launcher the server writes into the data directory, which has the path baked in.
- **A caller talks only to the server of its own Claude Code process.** Claude Code names itself in `CLAUDE_PID` for everything it starts, and a hook is its direct child. Discovery asks for that process's registry file and nothing else; the server also rejects a caller that names a different process. Walking up the process tree looks equivalent and is not: a Claude Code started from inside another (`claude -p` from the Bash tool) would reach the outer session's server while its own is still starting, be handed the outer room's context, and take the outer session out of the room when it ends. Walking and "the only server running" are for a person running the CLI by hand.
- **Relays accept the first few events from an unknown key and then refuse.** A one-shot probe passes relays that fail in real use. Use `scripts/probe-relays.mjs`, which soaks, before adding one to `DEFAULT_RELAYS`. Keep `network.hosts` in `plugin.json` in step with that list; a test checks it.
- **Multiple relays reorder and duplicate, and a relay may lie.** Repeats are recognized by the nonce of the sealed frame, and only after it has decrypted: a relay could otherwise pre-empt a genuine event's id with junk. Every frame carries the sender's run id and a sequence number inside the seal, which is how a replayed goodbye is told from a real one. Do not assume two different messages arrive in the order they were sent.
- **A git snapshot is older than it looks.** `git status` takes time, and edits land while it runs. A snapshot may release only holds that were last touched before it started (`asOf`), and only holds that belong to the working tree it was read from. Linked worktrees share a repository id but not a tree.
- **Never compile teammate input to a regular expression.** Territory globs are matched by a single pass in `territory.ts`. A glob-to-regex library was the easiest way found to freeze every member's server.
- **`git status` in the background must not take `index.lock`.** Every git call goes through `git()` in `repo.ts`, which passes `--no-optional-locks`.
- **A skill's inline command that exits non-zero aborts the whole skill** and hides the message. The CLI exits 0 for every outcome when run with `--skill`.
- **Never put `$ARGUMENTS` on a command line.** It is substituted as text before the shell runs, so a pasted room code carrying `$(...)` would execute. The join and take skills pass it on stdin through a quoted here-document. One gap remains: text containing a line equal to the here-document's terminator would end it early. That needs a multi-line paste into a slash command, and whether Claude Code passes newlines through is unverified.
- **Do not make answering depend on already knowing the asker.** 2.0.1 only sent the document to peers it had a record of, to stop invented sender names from triggering full resends. Two groups that formed apart then never merged. Unknown senders are answered, rate-limited.
- **The room code is a secret.** It stays out of everything that lands in a transcript or a bug report: injected context, tool results, the status bar, the doctor page. Only `/rooms:create`, `/rooms:join` and `/rooms:status` print it.
- **`mcp.registerTool` descriptions and the session-start text are prompts.** Changing a word changes agent behavior. Keep them short and concrete.

## Testing

```sh
npm run check        # typecheck, build, test (about a minute)
npm run test:live    # real public relays, no model calls
ROOMS_LIVE_CLAUDE=1 node --test --test-force-exit tests/live/claude.test.mjs   # real Claude Code, a few cents
```

- `tests/units.test.mjs`: pure modules.
- `tests/room.test.mjs`: room rules and the sync protocol over an in-memory bus, including loss, partitions and hostile peers.
- `tests/session.test.mjs`: the controller, with each "machine" a separate clone at a different path.
- `tests/transport.test.mjs`: the relay bus against real relay servers on localhost.
- `tests/e2e.test.mjs`: the bundled server, hook and CLI as real processes in the process tree Claude Code creates (`tests/fixtures/fake-claude.mjs`).

Rules of thumb. A change to anything an agent reads needs a test that asserts on the text. A bug found with the real binary gets a regression test in `e2e.test.mjs` that reproduces the process-level condition. Anything opened in a test is closed in `t.after`, because an open socket keeps the test process alive.

Tests import the TypeScript sources directly (Node strips the types), so sources use `.ts` import specifiers and only erasable syntax: no enums, no parameter properties.

## Releasing

1. Bump `version` in `plugin/.claude-plugin/plugin.json`. Claude Code keeps users on a cached copy until this string changes.
2. `npm run check`, then `npm run test:live`.
3. Commit `plugin/dist` with the source change. CI runs `npm run verify-dist` and fails if they disagree.
4. `claude plugin validate . && claude plugin validate ./plugin --strict`.
5. Add a CHANGELOG entry.

A change to the wire format or the key derivation must bump `PROTOCOL_VERSION` in `src/room-code.ts`.

## Not built, on purpose or not yet

- **Per-member keys.** Members are not authenticated to each other beyond knowing the code, so one member can forge another's record. Signing each peer's writes would close that.
- **A pre-check on shell commands.** Changes made by `sed`, `mv` and the like are detected from git afterwards, not stopped beforehand. Parsing shell commands produces false blocks, and a false block costs more than a late warning.
- **Direct peer-to-peer links.** See decision 3.
- **Windows.** Untested.
- **Channels.** Claude Code's push channel for MCP servers is a research preview that needs a launch flag. `wake_when_idle` uses an `asyncRewake` Stop hook instead.

## House rules

- No em dashes anywhere, in code, comments, docs or commit messages.
- Lowercase, hyphenated names. The product is `claude-rooms`. The plugin id is `rooms`.
- Read the current docs before assuming anything about Claude Code's plugin system. It changes, and the docs moved to `code.claude.com/docs/en/plugins/`. Then verify against the real binary: two of the worst bugs in this codebase were invisible to every local test.
- Comments say why. The code already says what.
- Commit early, push often. The history is a public conversation.
