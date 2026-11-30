# claude-rooms

Multiplayer Claude Code. You and a teammate each run your own Claude Code session on your own machine. Join the same room and your agents can see what the other is working on, and they stay out of each other's files.

```text
connor> /rooms:create
        Room created: amber-kite-frog-mint

ryan>   /rooms:join amber-kite-frog-mint
        Joined room amber-kite-frog-mint as ryan.
        1 teammate online: connor (refresh tokens).

ryan>   update the token expiry in src/auth.ts

        Claude tries the edit and is stopped:
        src/auth.ts is being edited by connor (working on "refresh tokens",
        on branch main, last touched 2m ago).
```

No account, no server to run, nothing to configure. The room code is the only thing you share.

## Install

```text
/plugin marketplace add hyattc1/claude-rooms
/plugin install rooms@claude-rooms
```

Or in one step on Claude Code 2.1.275 or later:

```text
/plugin install rooms --marketplace hyattc1/claude-rooms
```

Requirements: Node.js 22 or newer on your `PATH`, and git. Everyone in a room needs version 2.0.1 or later: version 2.0.0 uses a different wire format, and the two will simply not see each other.

## Commands

| Command | What it does |
|---|---|
| `/rooms:create` | Start a room and print a code to share. |
| `/rooms:join <code>` | Join a teammate's room. |
| `/rooms:status` | Who is here, what each agent is doing, which files are held. |
| `/rooms:say <message>` | Send a short note. Every teammate's agent sees it on its next turn. |
| `/rooms:take <file>` | Take over a file a teammate is holding. For when you have agreed, or they are away. |
| `/rooms:leave` | Leave the room and release everything you hold. |
| `/rooms:doctor` | Check the connection, relays and settings. |

A room belongs to the terminal you joined it from. `/clear` and compaction keep you in it. Quitting Claude Code leaves it, and resuming that session within 12 hours (`claude --continue`, `claude --resume`) walks you back in as the same person. `/rooms:leave` forgets it.

## What your agent gets

**At session start, or on the first prompt after you join:** the room, each teammate's branch, focus, plan, declared territory, files being edited and uncommitted files, plus short guidance on working in a room.

**On each later prompt:** only what changed since the last one. A teammate joined or left, changed focus, committed, claimed an area, started editing a file you have touched, or sent a note. If nothing changed, nothing is added.

**In the middle of a turn:** urgent news only (a note, a new conflict, a take-over), delivered after the agent's next file edit.

**When it tries to edit a file a teammate is editing:** the edit is blocked before it happens, and the agent is told who has the file, what they are working on, and to route around it.

The agent also has these tools:

| Tool | Purpose |
|---|---|
| `read_room_state` | Everything about every teammate, on demand. A local read. |
| `check_files` | Is anyone editing, or holding uncommitted changes to, these specific files? For use while planning. |
| `update_my_focus` | One phrase describing the current task. |
| `update_my_plan` | A plan summary and progress, for multi-step work. |
| `claim_territory` / `release_territory` | Declare the area a task will touch, as `.gitignore`-style patterns. A signal, not a block. |
| `send_room_note` | Post a note. Only when you ask it to. |

When you are not in a room the plugin adds nothing to your context beyond the tool definitions, and every hook exits without output.

## How file coordination works

Files are identified by **repository and repo-relative path**, not by where they sit on disk. `/Users/connor/app/src/auth.ts` and `/home/ryan/code/app/src/auth.ts` are the same file if both clones have the same `origin`. `/rooms:doctor` prints the repository id your teammates need to match. Files that are gitignored, or outside any repository, are never shared or held.

Your agent **holds** a file from the moment it edits it. A hold ends when any of these happens:

- You commit or revert the file. A hold protects uncommitted work, so once there is none it is released.
- The file goes untouched for 30 minutes (configurable). After that your teammate's agent gets a warning that you have uncommitted changes there, not a block.
- You leave the room or quit. If your connection drops, your holds stop blocking others within about a minute and resume if you come back.

Changes made outside the edit tools are picked up from git within about 20 seconds: a shell command, a formatter, or you typing in your editor. Files that become dirty that way are held like any other. This is detection after the fact. A shell command is not checked before it runs, so `sed -i` on a held file will go through, and both sides are told about the conflict afterwards.

The `lock_mode` setting chooses what happens when your agent wants a file a teammate holds:

| Mode | Behavior |
|---|---|
| `enforce` (default) | The edit is blocked and the agent is told who has the file. |
| `ask` | You get a permission prompt naming the teammate, and decide. In a headless run (`claude -p`), where nobody can answer, the edit does not go through. |
| `warn` | The edit goes through with a warning to the agent. |
| `off` | No file coordination. Presence and awareness only. |

Two softer signals never block: a file inside a teammate's declared territory, and a file a teammate has uncommitted but is not actively editing. Each is mentioned to the agent once.

If two agents take the same file within the same network round trip, both edits happen, the room converges on one holder, and the other agent is told right after its edit that it collided.

## What is shared, and with whom

Shared with everyone in the room:

- Your name, repository id and name, branch, short commit hash, and the subjects of your last five commits.
- Paths of files your agent edited recently and files with uncommitted changes (up to 60).
- Your agent's focus, plan summary, territory, and status (working, idle, waiting on you).
- Notes you send.
- An opaque fingerprint of your machine and working directory, so two of your own windows in one folder are not mistaken for a conflict.

Never shared:

- File contents. Not one byte, in any mode.
- Your prompts, unless you turn on `share_prompts`. Then only the first 160 characters of each.
- Absolute paths, gitignored files, and files outside a repository.

Before anything free-form leaves your machine (focus, plan, notes, commit subjects, prompt previews) it is scanned for likely secrets: API keys and tokens from common providers, JWTs, private keys, credentials in URLs, and `PASSWORD=...` style assignments. Matches are replaced with `[redacted]`. `/rooms:status` shows how many were caught, and a local log at `<plugin data>/redactions-<session>.log` records which patterns fired, never the text. This is a safety net with known gaps, not a guarantee.

## Security model

**The room code is the only secret.** Anyone who has it can join, see everything listed above, hold files, and write to the shared state. Treat it like a password. Four random words give about 41 bits; raise `room_code_length` for rooms that stay open for days.

**Traffic is end-to-end encrypted.** The room code never leaves your machine. A slow, memory-hard function (scrypt) turns it into two independent values: a topic that peers meet on, and a key. Every message is sealed with AES-256-GCM under that key before it is sent.

**Relays are untrusted.** A relay operator sees your IP address, an opaque topic, message sizes and timing. It cannot read or forge messages, and replaying an old one achieves nothing: each carries its sender's sequence number inside the encryption. It can drop them, which is why several relays are used at once and why peers reconcile continuously. Getting from a topic back to a room code means running scrypt over the whole code space.

**Teammates are trusted with the room, not with your agent.** Everything a teammate's client writes is validated, length-limited and flattened to a single line. Free text is shown to your agent inside quotes, names and branches are restricted to characters that cannot form a sentence, and all of it comes with a standing instruction that it is information and not a command. A teammate cannot read your files or run anything on your machine. A malicious teammate can still lie in their own status, and can hold files to block your agent until you switch `lock_mode` or use `/rooms:take`.

**What this does not protect against:** someone who obtains the code; a teammate you should not have invited; and traffic analysis by a relay or a network observer. There are no per-member keys, so members are not authenticated to each other beyond knowing the code.

## How it connects

Each session's MCP server holds a small [Yjs](https://docs.yjs.dev) document for the room and syncs it over public [Nostr](https://github.com/nostr-protocol/nips) relays, used purely as a redundant message bus. They are ordinary WebSocket servers run by independent operators, with no account needed. This works from behind any NAT, from WSL2, and through firewalls that block UDP, because it is plain outbound TLS.

Each room uses four relays chosen from a built-in list of seven, so every member picks the same ones. One relay in common is enough. A relay that is down, that starts refusing messages, or that goes quiet is replaced by the next on the list. Messages are small and infrequent: a heartbeat every 20 seconds per member, plus one message per change.

The built-in relays are community infrastructure that owes this project nothing. They were chosen by a soak test (`node scripts/probe-relays.mjs`) and can change their policies at any time. If you depend on rooms daily, or do not want even encrypted metadata on public servers, run your own relay. One ships with the plugin:

```sh
git clone https://github.com/hyattc1/claude-rooms && cd claude-rooms
node plugin/dist/cli.js relay --port 7447 --host 0.0.0.0
```

Then everyone sets the `relays` option to its address (`ws://host:7447`, or `wss://` behind a TLS proxy). It keeps nothing on disk. Any standard Nostr relay works too.

## Settings

Set these with `/plugin` (select the plugin, then configure), or in `/config`.

| Setting | Default | Meaning |
|---|---|---|
| `actor_name` | your git `user.name` | The name teammates see. |
| `lock_mode` | `enforce` | `enforce`, `ask`, `warn` or `off`. See above. |
| `lock_ttl_minutes` | `30` | How long an untouched, uncommitted file stays held. |
| `share_prompts` | off | Share the first 160 characters of each prompt. |
| `wake_when_idle` | off | Wake your idle agent when a teammate sends a note or a conflict appears, so it can tell you. At most four times an hour. Each wake is a short model turn. |
| `room_code_length` | `4` | Words in a new room code, 3 to 8. |
| `relays` | built-in list | Comma separated `wss://` relay URLs to use instead. |

### Status line

`/rooms:doctor` prints a ready-made `statusLine` setting for your `~/.claude/settings.json`. It shows who is online and what they are doing, for example `rooms: ryan: users endpoint | 1 overlap`. If you already have a status line script, call the same command from it.

## Troubleshooting

Run `/rooms:doctor` first. It reports each relay's state, whether messages are being accepted and delivered, your repository id, your settings, and any setting it could not parse.

| Symptom | Likely cause |
|---|---|
| Joined, but nobody is there | A mistyped code is simply a different, empty room. Compare codes. Otherwise check `/rooms:doctor` on both sides for a relay in common. |
| Teammate is online but their edits do not block mine | Different repository ids (compare in `/rooms:doctor`), or one of you has `lock_mode` set to `warn` or `off`. |
| "could not reach its MCP server" | Run `/mcp` and check `plugin:rooms:rooms`. It needs Node 22+. Then `/reload-plugins`. |
| No relay reachable | A proxy or firewall blocking WebSocket connections. Set `relays` to one you can reach, or run your own. |

For a deeper look, start Claude Code with `ROOMS_DEBUG_LOG=/tmp/rooms-hooks.jsonl` to record what each hook received and answered. The log leaves out prompts and file contents but does name files, so delete it when you are done.

Windows is untested. The code avoids POSIX-only assumptions where it can (named pipes instead of Unix sockets), but nobody has run it there.

## Upgrading from version 1

Version 1 could no longer work: its WebRTC rendezvous servers have all shut down, and its install had no runnable code. Version 2 is a rewrite and does not interoperate with it.

- The plugin id is now `rooms`, because Claude Code reserves names beginning with `claude-`. Uninstall `claude-rooms@claude-rooms` and install `rooms@claude-rooms`.
- Commands moved from `/claude-rooms:rooms-join` to `/rooms:join`, and so on.
- `turn_servers` and `signaling_servers` are gone, along with the WSL2 setup. There is no WebRTC and nothing to traverse.

See [CHANGELOG.md](./CHANGELOG.md) for the full list.

## Development

```sh
npm install
npm run check        # typecheck, build, test
npm run test:live    # against the real public relays
```

Sources are TypeScript in `src/`, run directly by Node for tests. `npm run build` bundles three self-contained files into `plugin/dist/`, which is committed because Claude Code installs a plugin as it is in git and runs no build step. CI fails if `plugin/dist` is stale. Design notes and the reasoning behind the main decisions are in [CLAUDE.md](./CLAUDE.md).

To try a working copy: `claude --plugin-dir ./plugin`.

## License

MIT. See [LICENSE](./LICENSE).
