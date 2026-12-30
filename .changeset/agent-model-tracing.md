---
"@renderyes/agent": minor
"@renderyes/server": minor
---

Trace the agent's model calls. `createAgent` takes `onModelCall`, once per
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
