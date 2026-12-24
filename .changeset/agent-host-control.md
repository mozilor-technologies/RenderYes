---
"@renderyes/agent": minor
---

More for the host around a turn. `POST /stop` ends a running reply where it
is: the words already sent are kept, `RUN_FINISHED` carries `stopped: true`,
the record's outcome is `stopped`, and the conversation is free again; a tool
already running finishes and no new one starts. `beforeTurn` reads each
message before it is stored or reaches the model, and may rewrite it, turn it
into the host's own event, or answer the request itself. A tool's
`confirm(input, session)` gets the session and may be async, and
`maxMessageLength` replaces the fixed 2,000-character limit.

In mission mode, `agent.updateState` changes what was gathered outside a turn,
under the conversation's lock and checked like `update_state`, and
`agent.press` takes the person's press on a host card: it refuses a closed or
replaced card, applies the host's changes under the lock, keeps the card in
the thread, and replies only when given an event. Each done step's progress
says whether it was `asked` or filled from a `message`. With `idle`, the page
may post `POST /idle` when the person goes quiet: the first nudge asks the
open step again, the second puts it off unless the step has
`canPutOff: false`. The restored thread names the turn each item came from and
the tools each turn ran, and a tool can report `failed: true`.

Behaviour change: a finished mission no longer fixes what was gathered. The
person may still change it, except the `fields` of steps marked `final`, and
the mission stays complete if a later change undoes a step. Mark a step
`final` to keep the old guarantee for it.
