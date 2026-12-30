# @renderyes/server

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

- @renderyes/capability-catalog@0.8.0
  - @renderyes/core@0.8.0
  - @renderyes/data-runtime@0.8.0
  - @renderyes/planner@0.8.0
  - @renderyes/site-sdk@0.8.0

## 0.7.0

### Patch Changes

- c9c5d7d: zod is now 4.6.6, which fixes a high-severity advisory: a crafted input could exhaust memory while being parsed. `@renderyes/server` parses request bodies with zod, so a request could reach it. `@renderyes/react` stays on zod 3.25.76, which A2UI requires and which has no patched release.
- Updated dependencies [c9c5d7d]
  - @renderyes/capability-catalog@0.7.0
  - @renderyes/data-runtime@0.7.0
  - @renderyes/planner@0.7.0
  - @renderyes/site-sdk@0.7.0
  - @renderyes/core@0.7.0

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

### Patch Changes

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

- Updated dependencies [b9bf160]
  - @renderyes/capability-catalog@0.6.0
  - @renderyes/data-runtime@0.6.0
  - @renderyes/planner@0.6.0
  - @renderyes/site-sdk@0.6.0
  - @renderyes/core@0.6.0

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

### Patch Changes

- Updated dependencies [0285e20]
  - @renderyes/capability-catalog@0.5.0
  - @renderyes/data-runtime@0.5.0
  - @renderyes/planner@0.5.0
  - @renderyes/site-sdk@0.5.0
  - @renderyes/core@0.5.0

## 0.4.1

### Patch Changes

- @renderyes/capability-catalog@0.4.1
  - @renderyes/core@0.4.1
  - @renderyes/data-runtime@0.4.1
  - @renderyes/planner@0.4.1
  - @renderyes/site-sdk@0.4.1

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
- 46291e3: A compose that produced no view says why as a code and a need. Every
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
- a8ffcce: Postgres stores and startup checks. `createPostgresCatalogStore`,
  `createPostgresViewStore` and `createPostgresPlanCache` back the three stores
  with Postgres through any client with `query(text, params)` — a `pg` `Pool` —
  with no driver added; tables are created on first use, or at boot with
  `ensurePostgresSchema`. `PlanCache.get` and `set` may now be asynchronous.
  `requireSettings(names)` reads named environment variables or throws a
  `MissingSettingsError` naming every missing one; `assertStartupSettings(config)`
  and `checkStartupSettings` do the same for every variable a server
  configuration names (each upstream credential, each provider's key, and the
  configuration's own `requireSettings` list). The `init` service template calls
  it before the server exists.
- 55aa912: System One offers a card instead of a refusal when a prompt's change word
  matches an action a surface component is registered to run. "Sign me up" on a
  surface with a component whose declared action `runs` a catalog action
  described as a sign-up now plans that component alone, with no data request,
  and the visitor's press goes through the action gate as any press does,
  confirmation included. The match is read from the component's own words (the
  action's name, description and `runs` id), never from the prompt alone; a
  change word no component is registered for is refused as before, and so is
  one on a component that also needs data. Recorded as reason `action-card`.
  `actionWordIn` and `findActionCard` are exported beside `guardPrompt`.

### Patch Changes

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
- Updated dependencies [1daccca]
- Updated dependencies [3a394e1]
- Updated dependencies [3a394e1]
- Updated dependencies [46291e3]
  - @renderyes/data-runtime@0.4.0
  - @renderyes/core@0.4.0
  - @renderyes/capability-catalog@0.4.0
  - @renderyes/planner@0.4.0
  - @renderyes/site-sdk@0.4.0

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
- 394855b: Pasted prompts: a configurable length ceiling and the visitor's website address, read by code.

  - **Server:** `ViewServerConfig.maxPromptLength` raises or lowers the prompt ceiling (default
    `MAX_PROMPT_LENGTH`, 2000 characters). It is checked at construction and enforced before any
    provider is called, on the batch and streamed routes alike. An over-limit prompt throws
    `PromptTooLongError`: a `400` with `kind: "prompt-too-long"`, or a `RUN_ERROR` of that kind.
  - **Server:** `ViewServerConfig.promptExtraction: { websiteAddress: true | { ignoreHosts } }`
    returns the one website a prompt names as `extracted.websiteAddress` on a successful compose
    or reopen, and on `RUN_FINISHED`. Off by default. It is never in the plan, props, the planner
    contract, `onComposeMetrics` or `onModelCall`.
  - **Core:** `extractWebsiteAddress` and `normalizeWebsiteAddress`: deterministic, origin only,
    `http(s)` only, no credentials, email addresses, IP literals or `localhost`, and nothing when
    two sites are named. `RUN_FINISHED` gains an optional `extracted`.
  - **React:** `useViewCompose().extracted` holds the value for a host's handover link, re-checked
    on arrival. A fresh compose or reopen replaces it, a revision naming no site keeps it, and
    `reset` clears it. A new `errorKind`, `"prompt-too-long"`, tells the visitor to shorten a paste
    instead of saying the failure is not about their question.

  See "Pasted text, prompt length, and values read from a prompt" in `docs/PRODUCT.md` and
  `docs/INTEGRATION.md` §2.3.

- 25589c0: Show the visitor what a view was built from, and ask only for what is missing.

  - Every composed view now carries `understood`: each argument or filter field with declared values that its requests use, the values in effect, and the visitor's words that matched none of them (`notFound`, e.g. "Texas" against a region list without it). It is derived in code from the validated plan and the catalog, travels in the `__renderyes` envelope and on `ComposeResult`, and `ViewWorkspace` renders it as an editable "Based on" row (`ViewUnderstood`).
  - New refine operation `setInput` changes one of those inputs with no model call. It refuses any input without declared values (identity and session keys included) and any value outside the declared list; `refineComposedView` now also validates params against the capability's full input schema.
  - A required argument with declared values that the visitor did not state is asked for: a `needs-clarification` result with the declared values as `options` and `input` naming the field and a held plan. Nothing is fetched until the visitor picks; `answerClarification` applies the pick as a `setInput`. System One leaves such an argument out of its draft instead of deferring, and the planner contract lets a model leave it out instead of guessing.

### Patch Changes

- 1f24415: System One reads a declared value list of up to 200 values
  (`SYSTEM_ONE_MAX_DECLARED_VALUES`, exported), where it read at most 32. A
  field, a list field's `items` or an argument whose `enum` held 33 or more
  values gave the fast path no words at all: on a catalog declaring 43 regions,
  "visitors in Germany" was answered with every row and "Germany and
  California" was refused as a compound prompt. Both now filter by the declared
  values.

  Two kinds of list are still not read, in whole or in part, and behave as a
  field with no declared values does: a list longer than 200 values, and a list
  of more than 32 codes (most of its values a single run of at most three
  letters or digits, as ISO language, currency and state codes are), because
  "show it as a table" is not a request for Italian. A list of 32 values or
  fewer is read whatever it holds, as before. An unread list is named once in a
  `console.warn`, the first time its capability is planned.

  A value matched only inside a longer value of the same field is no longer
  matched: "West Virginia" names West Virginia, not Virginia too, at any list
  length. Before, it filtered by both and counted as two values, which switched
  the compound guard off for "West Virginia and …". Two declared spellings of
  one value ("Quebec", "QUEBEC") count as one value to that guard.

  Nothing a model is shown changes. The decision endpoint still receives ids and
  purpose lines only, and the language-model contract still lists a scalar
  field's `allowedValues` only up to 32.

- Updated dependencies [d881ac9]
- Updated dependencies [d881ac9]
- Updated dependencies [d881ac9]
- Updated dependencies [d881ac9]
- Updated dependencies [394855b]
- Updated dependencies [25589c0]
  - @renderyes/capability-catalog@0.3.0
  - @renderyes/data-runtime@0.3.0
  - @renderyes/core@0.3.0
  - @renderyes/site-sdk@0.3.0
  - @renderyes/planner@0.3.0

## 0.2.0

### Minor Changes

- aafe0bb: System One's uncertain band asks instead of refusing when no language model
  is configured. A decision between the new `clarificationThreshold` (0.5) and
  `threshold` returns a `needs-clarification` result carrying two to four
  `candidates` — approved capabilities read from the catalog, the model's pick
  first — and the `classify` event records them as `candidateIds`. Composing
  the same prompt again with `capabilityId` set plans that capability from the
  catalog with no model call (`routeChosenCapability`, reason `chosen` on the
  `classify` event); the server rejects an id the catalog does not hold.

  `@renderyes/react` renders candidates as keyboard-reachable chips under the
  question with a "None of these — show me the full site" way out, adds
  `chooseCandidate(capabilityId)` to `useViewCompose`, and `fullSiteHref` to
  `ViewPage`. `@renderyes/planner` carries `chosenCapabilityId` on the planning
  context and `candidates` on its clarification result; `@renderyes/core` adds
  `ClarificationCandidate` and the `candidates` field on `RUN_ERROR` and a
  fell-back `RUN_FINISHED`.

- e653d9a: System One answers what a visitor does after the first view, with no language
  model configured. A typed refinement is decided like a fresh prompt and its
  panel added to the view on screen (`mergeIntoPlan`), bounded by the surface's
  `maxComponents`; a revision naming only a presentation ("as a table") re-renders
  the last panel in another accepting component with no decision call
  (`representLastPanel`); a compound prompt is split at its conjunction and each
  part decided on its own (`splitCompound`), one panel per part or refused whole;
  a capability whose required argument the prompt does not supply asks with the
  other capabilities instead of refusing. The catalog draft now fills a required
  free-text search argument (`q`, `query`, `search`, …) with the visitor's words
  and honours "as a table" / "as a chart" when choosing among accepting
  components. `SystemOneProviderConfig` gains `keepWarmMs` (ping the model server
  on a timer, never while a decision is in flight) and `hostRules` (`override` to
  send a prompt where the host says, `draft` to plan a capability the host would
  rather plan itself), both recorded on the `classify` event (`hostRule`,
  `stage`, `parts`).

  `@renderyes/planner` carries `previousPlan` on the planning context during a
  revision, and `composeDataPlan` takes `visitorPrompt` so a provider that does
  not read prose sees the visitor's own words rather than the revision framing.

- 2a1700d: Adds a System One plan provider to `@renderyes/server`: `SystemOneProviderConfig`
  puts a typed-decision model in front of planning, so a confident
  single-capability prompt is planned from the catalog by rules in a few hundred
  milliseconds with no language model call. Everything else goes to an optional
  `fallback` language model or is refused with a reason. `shadow: true` records
  the decision beside the language model's plan as a `classify` model-call event.

  `@renderyes/planner` now hands every provider request a `planning` context — the
  visitor's prompt, the stage (initial, revision, repair, clarification answer),
  the planner-safe manifest and the site — beside the rendered prompts. Existing
  providers can ignore it.

### Patch Changes

- Updated dependencies [aafe0bb]
- Updated dependencies [e653d9a]
- Updated dependencies [2a1700d]
  - @renderyes/planner@0.2.0
  - @renderyes/core@0.2.0
  - @renderyes/data-runtime@0.2.0
  - @renderyes/site-sdk@0.2.0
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
  - @renderyes/data-runtime@0.1.1
  - @renderyes/planner@0.1.1
  - @renderyes/site-sdk@0.1.1
