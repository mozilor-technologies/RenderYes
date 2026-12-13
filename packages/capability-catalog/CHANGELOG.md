# @renderyes/capability-catalog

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
