---
"@renderyes/server": patch
"@renderyes/agent": minor
---

A client that disconnects now ends its response. `toNodeHandler` never watched
for the connection closing, so a response stream that does not end on its own
(the agent's `/listen`, or any server-sent event feed) was read for the life of
the process: its keep-alive timer and its subscription stayed, one more for
every tab ever closed. The adapter now cancels the response body and aborts
`request.signal` when the client leaves before the response has finished, and
no longer logs a handler that stopped for that reason as a failure.

The agent also caps open `/listen` streams per conversation owner:
`limits.listeners`, 3 by default, `false` for no cap. A stream past the cap is
refused with 429, and `onLimit` reports it as `kind: "listeners"`. The
per-minute request limit counted a stream only once, when it opened.
