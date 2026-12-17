---
"@renderyes/agent": minor
"@renderyes/server": minor
---

The agent's limits can now cap more than one thing at once. `limits.requests`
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
