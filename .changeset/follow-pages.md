---
"@renderyes/capability-catalog": minor
"@renderyes/data-runtime": minor
---

Runtimes follow pages up to the row limit, and say when a result is not the
whole answer. The OpenAPI review takes a `paging` declaration (offset, page
number or cursor; the rows' envelope path and a "has more" flag), the
inventory hints at parameters and response fields that look like paging, and
the decisions file may declare or replace it; the runtime then walks pages
until the plan's `limit`, else the capability's row ceiling, is in hand, or
the call cap is reached. A GraphQL connection is walked the same way through
`after` and `endCursor`. Both report `moreAvailable` when the dataset goes
on and `truncated` when the walk stopped short of the ask. The executor passes
`maximumRows` and `maximumPages` on the execution context;
`DataExecutorOptions.maxPagesPerRequest` bounds the calls (ten by default).
