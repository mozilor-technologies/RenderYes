# @renderyes/agent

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
