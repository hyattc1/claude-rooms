---
description: Join a teammate's claude-rooms room with the code they gave you.
argument-hint: <room-code>
disable-model-invocation: true
allowed-tools: Bash(node *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" join "$ARGUMENTS" --skill --data "${CLAUDE_PLUGIN_DATA}" --session "${CLAUDE_SESSION_ID}"`

Show the user the output above exactly as it is, inside a code block, and stop. Do not add commentary and do not call any tools.
