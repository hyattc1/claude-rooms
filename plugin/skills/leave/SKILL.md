---
description: Leave the current claude-rooms room and release the files you hold.
disable-model-invocation: true
allowed-tools: Bash(node *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" leave --skill --data "${CLAUDE_PLUGIN_DATA}" --session "${CLAUDE_SESSION_ID}"`

Show the user the output above exactly as it is, inside a code block, and stop. Do not add commentary and do not call any tools.
