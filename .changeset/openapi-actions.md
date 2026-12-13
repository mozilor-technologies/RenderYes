---
"@renderyes/capability-catalog": minor
"@renderyes/data-runtime": minor
"@renderyes/server": minor
"@renderyes/site-sdk": patch
---

An action can be bound to an OpenAPI operation in the same review that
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
