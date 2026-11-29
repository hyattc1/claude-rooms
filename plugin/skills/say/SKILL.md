---
description: Send a short note to everyone in the room. Their agents see it on their next turn.
argument-hint: <message>
disable-model-invocation: true
---

The user wants this note sent to their claude-rooms room:

$ARGUMENTS

Call the send_room_note tool with exactly that text. Then tell the user in one line whether it was sent. Do nothing else.
