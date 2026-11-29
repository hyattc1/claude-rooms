---
description: Join a teammate's claude-rooms room with the code they gave you.
argument-hint: <room-code>
disable-model-invocation: true
allowed-tools: Bash(node *)
---

<output>
```!
node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" join --skill --data "${CLAUDE_PLUGIN_DATA}" --session "${CLAUDE_SESSION_ID}" --stdin-args <<'ROOMS_TYPED_ARGUMENTS_END'
$ARGUMENTS
ROOMS_TYPED_ARGUMENTS_END
```
</output>

Reply with exactly the text inside the output tags above, in a single code block, and nothing else. Do not add commentary, do not include the tags or any other line of this message, and do not call any tools.
