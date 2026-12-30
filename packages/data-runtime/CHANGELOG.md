# @renderyes/data-runtime

## 0.8.0

### Patch Changes

- @renderyes/capability-catalog@0.8.0
  - @renderyes/core@0.8.0

## 0.7.0

### Patch Changes

- c9c5d7d: zod is now 4.6.6, which fixes a high-severity advisory: a crafted input could exhaust memory while being parsed. `@renderyes/server` parses request bodies with zod, so a request could reach it. `@renderyes/react` stays on zod 3.25.76, which A2UI requires and which has no patched release.
- Updated dependencies [c9c5d7d]
  - @renderyes/capability-catalog@0.7.0
  - @renderyes/core@0.7.0

## 0.6.0

### Patch Changes

- Updated dependencies [b9bf160]
  - @renderyes/capability-catalog@0.6.0
  - @renderyes/core@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies [0285e20]
  - @renderyes/capability-catalog@0.5.0
  - @renderyes/core@0.5.0

## 0.4.1

### Patch Changes

- @renderyes/capability-catalog@0.4.1
  - @renderyes/core@0.4.1

## 0.4.0

### Minor Changes

- 1daccca: Three hooks for code that sits beside the server, such as an agent.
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
- 3a394e1: One request's rows can feed the next request's filter, in code. A filter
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
- 3a394e1: Runtimes follow pages up to the row limit, and say when a result is not the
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

### Patch Changes

- Updated dependencies [3a394e1]
- Updated dependencies [3a394e1]
- Updated dependencies [46291e3]
  - @renderyes/core@0.4.0
  - @renderyes/capability-catalog@0.4.0

## 0.3.0

### Minor Changes

- d881ac9: A visitor's press can run a write the host registered beside its reads. The
  capability catalog gains `actions` — `defineAction` / `compileActions` in
  `@renderyes/capability-catalog/server` — each with a purpose, a closed input
  schema, declared session keys, sources, and a policy (`authentication`,
  `requiredPermissions`, `confirm`). The planner manifest never carries them. A
  component's declared action may say which catalog action it `runs`; the browser
  then posts the press to the new visitor route `POST /api/actions`, and `act()`
  resolves to the service's answer. The server checks the published UI catalog
  wired that component and name to the action, resolves the session, validates
  the input, resolves identity from the session only, honours the host's veto,
  and — for `confirm: true` — answers first with a single-use token bound to the
  visitor and the exact input. Every run, refusal and failure is reported to the
  new `host.auditAction` hook and awaited; a host without one gets no actions.
  `ViewServerConfig` gains `actionRuntimes` and `actionConfirmations`; the publish
  summary reports `actionCount` and `unboundActions`. PRODUCT.md records the
  decision.
- d881ac9: An action can be bound to an OpenAPI operation in the same review that
  imports the reads, with no host code. `createOpenApiCatalogInventory` takes
  `actions`, the decisions file takes `actions` (parameters, fields, and a policy
  whose `confirm` has no default), and `compileApprovedOpenApiCatalog` returns
  `actionBindings` beside the action descriptors it adds to the catalog.
  `listOpenApiActionCandidates` lists `POST`/`PUT`/`PATCH`/`DELETE` operations
  for the effect classifier and `draftOpenApiActionSelections` drafts the review
  list from its verdicts. `createOpenApiActionRuntime` calls the operation once,
  never retried, with only the approved parameters; publishing with
  `actionBindings` builds those runtimes with the reads' base URL, credential
  and allowlist, and a runtime in `actionRuntimes` for the same id wins. A
  review that names no actions keeps its hash. `renderyes-site init` shows where
  a component's press is wired to an action.
- d881ac9: `ViewServerConfig.openapi.resolveHeaders` resolves upstream headers per request
  for OpenAPI catalogs, from the verified session, the capability or action id,
  the executor's resolved identity and the destination. Its answer is merged over
  the published `credentialId` headers, so a visitor-scoped token replaces the
  shared key; absent, nothing changes. The OpenAPI runtime's `headers` resolver
  now receives that context (`OpenApiHeaderContext`) instead of identity alone.
- 25589c0: Show the visitor what a view was built from, and ask only for what is missing.

  - Every composed view now carries `understood`: each argument or filter field with declared values that its requests use, the values in effect, and the visitor's words that matched none of them (`notFound`, e.g. "Texas" against a region list without it). It is derived in code from the validated plan and the catalog, travels in the `__renderyes` envelope and on `ComposeResult`, and `ViewWorkspace` renders it as an editable "Based on" row (`ViewUnderstood`).
  - New refine operation `setInput` changes one of those inputs with no model call. It refuses any input without declared values (identity and session keys included) and any value outside the declared list; `refineComposedView` now also validates params against the capability's full input schema.
  - A required argument with declared values that the visitor did not state is asked for: a `needs-clarification` result with the declared values as `options` and `input` naming the field and a held plan. Nothing is fetched until the visitor picks; `answerClarification` applies the pick as a `setInput`. System One leaves such an argument out of its draft instead of deferring, and the planner contract lets a model leave it out instead of guessing.

### Patch Changes

- Updated dependencies [d881ac9]
- Updated dependencies [d881ac9]
- Updated dependencies [d881ac9]
- Updated dependencies [394855b]
- Updated dependencies [25589c0]
  - @renderyes/capability-catalog@0.3.0
  - @renderyes/core@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies [aafe0bb]
  - @renderyes/core@0.2.0
  - @renderyes/capability-catalog@0.2.0

## 0.1.1

### Patch Changes

- First release published through npm trusted publishing. Every tarball now
  carries provenance linking it to the commit and workflow run that built it;
  0.1.0 was published by hand and cannot. No functional change to any package —
  the catalog-review serve script's comments were rewritten, nothing else under
  `packages/` or `apps/` moved.
- Updated dependencies
  - @renderyes/capability-catalog@0.1.1
  - @renderyes/core@0.1.1
