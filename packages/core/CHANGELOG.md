# @renderyes/core

## 0.8.0

No changes in this release.

## 0.7.0

No changes in this release.

## 0.6.0

No changes in this release.

## 0.5.0

No changes in this release.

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

### Patch Changes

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
- d881ac9: A rendered component can carry what a visitor does from it back to the host.
  A component declares `actions` (`defineView` / `defineHostComponent`), raises
  one from inside with `useViewAction(name, context)`, and the host receives it
  through `onAction` on `ViewProvider` or `ViewSurface` as
  `{ name, surfaceId, sourceComponentId, timestamp, context }`. The service takes
  no part: composition stays read-only, the planner never sets or calls an
  action, and an undeclared name is dropped with a console warning. Declared
  actions are carried on the component definition, published in the site
  manifest, and included in the registration fingerprint.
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

## 0.1.1

### Patch Changes

- First release published through npm trusted publishing. Every tarball now
  carries provenance linking it to the commit and workflow run that built it;
  0.1.0 was published by hand and cannot. No functional change to any package —
  the catalog-review serve script's comments were rewritten, nothing else under
  `packages/` or `apps/` moved.
