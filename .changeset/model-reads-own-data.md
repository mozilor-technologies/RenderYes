---
"@renderyes/capability-catalog": minor
"@renderyes/server": minor
---

A model may read the signed-in user's own approved data, so it can explain a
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
