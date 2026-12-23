---
"@renderyes/agent": minor
---

More for the host around a turn. `POST /stop` ends a running reply where it
is: the words already sent are kept, `RUN_FINISHED` carries `stopped: true`,
the record's outcome is `stopped`, and the conversation is free again; a tool
already running finishes and no new one starts. `beforeTurn` reads each
message before it is stored or reaches the model, and may rewrite it, turn it
into the host's own event, or answer the request itself. In mission mode,
`agent.updateState` changes what was gathered outside a turn, under the
conversation's lock and checked like `update_state`, and each done step's
progress says whether it was `asked` or filled from a `message`. A tool's
`confirm(input, session)` gets the session and may be async, and
`maxMessageLength` replaces the fixed 2,000-character limit.
