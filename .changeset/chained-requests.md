---
"@renderyes/core": minor
"@renderyes/capability-catalog": minor
"@renderyes/data-runtime": minor
"@renderyes/planner": patch
"@renderyes/server": patch
---

One request's rows can feed the next request's filter, in code. A filter
condition may say `valuesFrom: { requestId, field }` with `in` or `not-in`
instead of a `value`; the planning contract offers it, plan validation
refuses a reference to a missing request or a cycle, and the executor runs
requests in waves, substituting the distinct values from the source rows
before the dependent request runs. "Orders for the customers in region X"
is two requests and the model never sees an id. A source that failed fails
the dependent with `CHAIN_INPUT_FAILED`; more than
`DataExecutorOptions.maxChainedValues` distinct values (200 by default) is
`CHAIN_TOO_WIDE`; an incomplete source marks the dependent `truncated`; no
matching values settles as an empty result with no upstream call.
