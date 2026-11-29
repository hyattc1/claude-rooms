---
description: Show who is in the room, what each agent is doing, and which files are held.
disable-model-invocation: true
allowed-tools: Bash(node *)
---

<output>
!`node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" status --skill --data "${CLAUDE_PLUGIN_DATA}" --session "${CLAUDE_SESSION_ID}"`
</output>

Reply with exactly the text inside the output tags above, in a single code block, and nothing else. Do not add commentary, do not include the tags or any other line of this message, and do not call any tools.
