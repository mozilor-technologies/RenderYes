# Changelog

All twelve public `@renderyes/*` packages release together at one version.
[Changesets](https://github.com/changesets/changesets) generates per-package
changelogs from the changeset files committed with each pull request.

## 0.8.0

The agent's model calls can now be traced. `createAgent` takes `onModelCall`,
called once per model call of a turn: the turn is the trace and the
conversation its session, with the model, provider, tokens, time, outcome and
the tools the model asked for. `createOtlpModelObserver` sends them to Langfuse
or any OTLP backend through the server's exporter, so the agent's turns and the
server's calls appear together. No instructions, conversation, reply or tool
input leave unless `captureModelPrompts: true`, as on the server. The
observability module is also exported on its own, as
`@renderyes/server/observability`. See each package's changelog for details.

## 0.7.0

The agent gives its host more control around a turn. `POST /stop` ends a
running reply and keeps what was said. `beforeTurn` reads each message before
the model does, so a one-time code never reaches it. In mission mode,
`agent.updateState` and `agent.press` change the gathered state outside a
turn, under the conversation's lock, and an opt-in `POST /idle` asks the open
step again, then puts it off. A step marked `final` keeps its fields fixed
once done; other gathered data can still change after the mission finishes,
which no longer fixes everything. The restored thread names each item's turn
and the tools each turn ran. zod is now 4.6.6 in `capability-catalog`,
`data-runtime`, `generate` and `server`, for a high-severity advisory: crafted
input could exhaust memory while being parsed. See each package's changelog
for details.

## 0.6.0

The agent's limits can hold several rules at once, including a cap on the
whole agent, and `limits.conversations` counts new conversations. A client that
disconnects now ends its response: `toNodeHandler` used to keep reading a
`/listen` or other event stream for the life of the process, one more for every
closed tab. The agent also caps open `/listen` streams per owner
(`limits.listeners`, 3 by default). `@renderyes/server/node` exports
`remoteAddressOf(request)`. The OpenAPI review can decide what a model may
read, with a switch per operation and sensitive fields, so an owner no longer
edits the compiled catalog by hand. See each package's changelog for details.

## 0.5.0

Adds `@renderyes/agent`, a twelfth package: a conversation agent that calls the
owner's tools and shows RenderYes views as cards, with a guided mission mode,
tools that run only on the person's press, per-turn records, limits, and
Postgres stores. A model may now read the signed-in user's own approved data:
an owner marks a capability `modelReadable` and flags fields `sensitive`, and
`readForModel` returns only approved, non-sensitive rows, quoted as untrusted
data; the runtime itself makes no model call. `@renderyes/react` keeps a view's
identity when it is revised in place. See each package's changelog for details.

## 0.4.1

Fixes 0.4.0, which installed two copies of `@a2ui/web_core` for any fresh
consumer: `@a2ui/react` 0.17.1 and `@a2ui/markdown-it` 0.2.6, published after
0.4.0 was tested, moved to `web_core` 0.18 while `@renderyes/react` allows 0.17.
`@renderyes/react` now pins `@a2ui/react` 0.17.0 and `@a2ui/markdown-it` 0.2.5,
and the install smoke test fails when RenderYes and the renderer load different
copies. Use 0.4.1 rather than 0.4.0.

## 0.4.0

For code that sits beside the server, such as an agent: `listActions`, a
host veto that carries its own code and reason, a caller's `traceId` on
compose, and `ViewThread` in `@renderyes/react` for a thread of cards fed
from outside, one composed view per turn, revised in place. A compose that
produced no view now says why as a fixed code and a need, with an owner's log
of unanswered questions. Runtimes follow pages up to the row limit and say
when a result is incomplete, and one request's rows can narrow the next
request's filter in code. `@renderyes/server` gains Postgres-backed stores and
a startup check that stops at boot on a missing setting. System One offers a
registered action's card instead of refusing a matching change word.
`@renderyes/react` moves to A2UI 0.17. See each package's changelog for
details.

## 0.3.0

Actions: a visitor's press on a rendered component can reach the host and run
a write the host registered beside its reads. `@renderyes/react` and
`@renderyes/site-sdk` carry declared component actions to the host through
`onAction`; `@renderyes/capability-catalog` gains `defineAction` and the
catalog's `actions`; `@renderyes/server` runs them through one gate (session,
validation, identity from the session only, host veto, single-use
confirmation, audit) at `POST /api/actions`. An action can also be bound to an
OpenAPI `POST`/`PUT`/`PATCH`/`DELETE` in the same review as the reads, with
no host code, and `openapi.resolveHeaders` lets the host carry the visitor's
session to the upstream per request. System One reads declared value lists of
up to 200 values, a site can raise the prompt ceiling and read the visitor's
website address by code, and a view says what it was built from and asks only
for what is missing. See each package's changelog for details.

## 0.2.0

System One: a small classifier that decides what a visitor asked for with no
language model. `@renderyes/server` gains a System One plan provider; its
uncertain band asks the visitor to choose instead of refusing; and it answers
follow-ups (a panel added to the view, "as a table", compound prompts, host
rules) without a model. The planning context carries `previousPlan`, and
`@renderyes/react` puts a × on each panel of a multi-panel view. A self-host
container recipe and an optional fine-tuning guide ship alongside. See each
package's changelog for details.

## 0.1.1

First release published through npm trusted publishing, so every tarball
carries provenance. No functional change to any package.

## 0.1.0

Initial public release.
