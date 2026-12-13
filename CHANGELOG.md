# Changelog

All eleven public `@renderyes/*` packages release together at one version.
[Changesets](https://github.com/changesets/changesets) generates per-package
changelogs from the changeset files committed with each pull request.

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
