---
"@renderyes/core": patch
"@renderyes/server": minor
---

A compose that produced no view says why as a code and a need. Every
`ok: false` result, the `RUN_ERROR` event and a `data-unavailable`
`RUN_FINISHED` carry `unanswered: { code, needs }`: one of
`NO_SOURCE_FOR_FIELD`, `FILTER_NOT_SUPPORTED`, `AGGREGATE_NOT_SUPPORTED`,
`RESULT_INCOMPLETE`, `CHAIN_TOO_WIDE`, `VALUE_UNKNOWN`,
`AUTHENTICATION_REQUIRED`, `PERMISSION_DENIED`, `ACTION_NOT_VIEW`,
`OUT_OF_SCOPE`, `UPSTREAM_UNAVAILABLE`, `PLANNER_UNAVAILABLE`,
`NEEDS_ANSWER`, with one sentence naming what would have to change. Read
from the validator's issues, the executor's codes and the classifier's own
reason, never from the prose. `explainUnanswered` is exported. The same
entry goes to the owner's log: `listUnanswered(catalogId?)` and admin
`GET /api/unanswered`, configured by `unansweredLog` (in memory, 500
entries, prompts kept only with `keepPrompts`, `onEntry` for a host's own
store).
