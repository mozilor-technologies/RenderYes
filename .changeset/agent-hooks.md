---
"@renderyes/data-runtime": minor
"@renderyes/server": minor
---

Three hooks for code that sits beside the server, such as an agent.
`listActions(catalogId)` (and admin `GET /api/catalog/actions`) reports a
published catalog's actions with purpose, input schema, policy, whether a
runtime is bound, and which registered components' declared actions run
each — for proposing a change by showing the right card; nothing in it runs
one. `host.allowExecution` may answer `{ allowed: false, code, reason }` as
well as a boolean: the executor fails the request with that code, the
visitor is told the reason as written, and the audit line carries the code,
so a refusal can say "this step is not reached yet" instead of "rate
limited". `composeAgainstPublishedCatalogs` accepts a `traceId` so the
compose's model calls land under the caller's trace.
