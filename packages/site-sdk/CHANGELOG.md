# @renderyes/site-sdk

## 0.8.0

### Patch Changes

- @renderyes/capability-catalog@0.8.0
  - @renderyes/core@0.8.0
  - @renderyes/data-runtime@0.8.0

## 0.7.0

### Patch Changes

- Updated dependencies [c9c5d7d]
  - @renderyes/capability-catalog@0.7.0
  - @renderyes/data-runtime@0.7.0
  - @renderyes/core@0.7.0

## 0.6.0

### Patch Changes

- Updated dependencies [b9bf160]
  - @renderyes/capability-catalog@0.6.0
  - @renderyes/data-runtime@0.6.0
  - @renderyes/core@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies [0285e20]
  - @renderyes/capability-catalog@0.5.0
  - @renderyes/data-runtime@0.5.0
  - @renderyes/core@0.5.0

## 0.4.1

### Patch Changes

- @renderyes/capability-catalog@0.4.1
  - @renderyes/core@0.4.1
  - @renderyes/data-runtime@0.4.1

## 0.4.0

### Patch Changes

- Updated dependencies [1daccca]
- Updated dependencies [3a394e1]
- Updated dependencies [3a394e1]
- Updated dependencies [46291e3]
  - @renderyes/data-runtime@0.4.0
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
- d881ac9: A rendered component can carry what a visitor does from it back to the host.
  A component declares `actions` (`defineView` / `defineHostComponent`), raises
  one from inside with `useViewAction(name, context)`, and the host receives it
  through `onAction` on `ViewProvider` or `ViewSurface` as
  `{ name, surfaceId, sourceComponentId, timestamp, context }`. The service takes
  no part: composition stays read-only, the planner never sets or calls an
  action, and an undeclared name is dropped with a console warning. Declared
  actions are carried on the component definition, published in the site
  manifest, and included in the registration fingerprint.
- 25589c0: Show the visitor what a view was built from, and ask only for what is missing.

  - Every composed view now carries `understood`: each argument or filter field with declared values that its requests use, the values in effect, and the visitor's words that matched none of them (`notFound`, e.g. "Texas" against a region list without it). It is derived in code from the validated plan and the catalog, travels in the `__renderyes` envelope and on `ComposeResult`, and `ViewWorkspace` renders it as an editable "Based on" row (`ViewUnderstood`).
  - New refine operation `setInput` changes one of those inputs with no model call. It refuses any input without declared values (identity and session keys included) and any value outside the declared list; `refineComposedView` now also validates params against the capability's full input schema.
  - A required argument with declared values that the visitor did not state is asked for: a `needs-clarification` result with the declared values as `options` and `input` naming the field and a held plan. Nothing is fetched until the visitor picks; `answerClarification` applies the pick as a `setInput`. System One leaves such an argument out of its draft instead of deferring, and the planner contract lets a model leave it out instead of guessing.

### Patch Changes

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
- Updated dependencies [d881ac9]
- Updated dependencies [d881ac9]
- Updated dependencies [d881ac9]
- Updated dependencies [d881ac9]
- Updated dependencies [394855b]
- Updated dependencies [25589c0]
  - @renderyes/capability-catalog@0.3.0
  - @renderyes/data-runtime@0.3.0
  - @renderyes/core@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies [aafe0bb]
  - @renderyes/core@0.2.0
  - @renderyes/data-runtime@0.2.0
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
