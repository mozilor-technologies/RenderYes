# @renderyes/agent

## 0.8.0

### Minor Changes

- 3c92d5f: Trace the agent's model calls. `createAgent` takes `onModelCall`, once per
  model call of a turn: the turn is the trace (`traceIdForTurn(turnId)`), the
  conversation its session, with the model, provider, round, tokens, time,
  outcome and the names of the tools the model asked for. No instructions,
  conversation, reply or tool input unless `captureModelPrompts: true`. An
  observer that throws is reported to `onError` and the turn goes on. Each model
  call now gets its `turnId` (`ModelRunInput.turnId`), and the AI SDK runner
  reports the provider on its `finish` part (`providerId`).

  `createOtlpModelObserver` exports these as Langfuse generations (operation
  `chat`, the session, and the input and output as structured JSON, cut to
  20,000 characters), takes `environment` and `tags`, and gains `annotate` (the
  host's own event in a trace) and `turn` (the agent's `onTurn` record as one
  span over the turn). `ModelCallEvent` gains `chat`, `sessionId`, `toolCalls`
  and `messages`. The observability module is also exported on its own, as
  `@renderyes/server/observability`, so the agent loads it without the server.

### Patch Changes

- Updated dependencies [3c92d5f]
  - @renderyes/server@0.8.0

## 0.7.0

### Minor Changes

- c9c5d7d: More for the host around a turn. `POST /stop` ends a running reply where it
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
  person may still change it, except the `fields` of steps marked `final`. Mark
  a step `final` to keep the old guarantee for it. As before, a change that
  undoes a step reopens it.

### Patch Changes

- Updated dependencies [c9c5d7d]
  - @renderyes/server@0.7.0

## 0.6.0

### Minor Changes

- 1e5f4ab: The agent's limits can now cap more than one thing at once. `limits.requests`
  takes a list of rules as well as a single one: every rule counts every turn, a
  turn is refused when any rule is over, and `onLimit` names the rule that
  refused. A rule whose `key` returns the same value for everyone is a cap on the
  whole agent. The new `limits.conversations` counts only the turns that start a
  new conversation; it is off until set. A single `requests` rule behaves and is
  counted exactly as before.

  `@renderyes/server/node` exports `remoteAddressOf(request)`: the address of the
  connection a request arrived on, for requests that came through
  `toNodeHandler`. The adapter used to drop it, so a host could count visitors
  only by a header, which a client can set unless a proxy overwrites it.

- b149098: A client that disconnects now ends its response. `toNodeHandler` never watched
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

### Patch Changes

- Updated dependencies [1e5f4ab]
- Updated dependencies [b149098]
  - @renderyes/server@0.6.0

## 0.5.0

### Minor Changes

- 602bc61: Adds `@renderyes/agent`: a conversation agent that uses the owner's tools and
  shows RenderYes views as cards in the thread. A mission mode works through
  guided steps and carries on as a free conversation once they are done. Tools
  marked `confirm` run only on the person's press; there are per-turn records, an
  analytics feed and owner routes, limits, sign-in hand-over, cross-origin
  support, and Postgres stores and a lock for production. It joins the release
  group, so it publishes at the same version as the other packages.

### Patch Changes

- Updated dependencies [0285e20]
  - @renderyes/server@0.5.0
