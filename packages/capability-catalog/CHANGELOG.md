# @renderyes/capability-catalog

## 0.8.0

No changes in this release.

## 0.7.0

### Patch Changes

- c9c5d7d: zod is now 4.6.6, which fixes a high-severity advisory: a crafted input could exhaust memory while being parsed. `@renderyes/server` parses request bodies with zod, so a request could reach it. `@renderyes/react` stays on zod 3.25.76, which A2UI requires and which has no patched release.

## 0.6.0

### Minor Changes

- b9bf160: The OpenAPI review can decide what a model may read, so an owner no longer
  edits the compiled catalog by hand. A decision may carry `sensitiveFields`
  (approved output fields a model must never be sent) and
  `policy.modelReadable`, which the importer used to drop; both are optional, so
  an existing decisions file compiles to the same catalog as before. The
  inventory marks fields whose name or format looks personal or secret with
  `suggestSensitive` (`looksSensitiveField` is exported), and compiling a
  model-readable operation that leaves one unmarked adds a warning. In the review
  app each operation has a "Let the AI read this data" switch, off by default,
  and a "Sensitive" checkbox per approved field, ticked to begin with for the
  suggested ones.

## 0.5.0

### Minor Changes

- 0285e20: A model may read the signed-in user's own approved data, so it can explain a
  result rather than only lay it out. An owner marks a capability
  `policy.modelReadable` (with optional `maximumRows` / `maximumCharacters`) and
  flags fields that must never reach a model with `sensitive: true`; both are
  optional with no default, so an existing catalog hashes as before, and neither
  reaches the planner manifest. `readForModel` runs one request for the visitor's
  session through the executor's usual gates and returns its rows rebuilt from the
  declared, non-sensitive fields only, capped, with a ready-to-send `modelText`
  that quotes them as untrusted data; a param naming a session key is refused, and
  so is a query naming any field outside that same list (sensitive or undeclared). A grouped or aggregated query is handed
  over as its group keys and code-computed aggregate columns.
  `listModelReadable` lists what may be read, and `checkGroundedNumbers` reports
  numbers in an explanation that no row value accounts for. The runtime makes no
  model call of its own. `docs/PRODUCT.md` records the decision and amends the
  private-data non-goal; `AGENTS.md` states the narrowed rule.

## 0.4.1

No changes in this release.

## 0.4.0

### Minor Changes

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

## 0.2.0

No changes in this release.

## 0.1.1

### Patch Changes

- First release published through npm trusted publishing. Every tarball now
  carries provenance linking it to the commit and workflow run that built it;
  0.1.0 was published by hand and cannot. No functional change to any package —
  the catalog-review serve script's comments were rewritten, nothing else under
  `packages/` or `apps/` moved.
