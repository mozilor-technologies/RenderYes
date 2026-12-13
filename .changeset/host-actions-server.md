---
"@renderyes/capability-catalog": minor
"@renderyes/data-runtime": minor
"@renderyes/server": minor
"@renderyes/react": minor
"@renderyes/core": minor
"@renderyes/site-sdk": minor
---

A visitor's press can run a write the host registered beside its reads. The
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
