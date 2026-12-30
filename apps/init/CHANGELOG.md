# @renderyes/init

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

### Patch Changes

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

## 0.3.0

No changes in this release.

## 0.2.0

No changes in this release.

## 0.1.1

### Patch Changes

- First release published through npm trusted publishing. Every tarball now
  carries provenance linking it to the commit and workflow run that built it;
  0.1.0 was published by hand and cannot. No functional change to any package —
  the catalog-review serve script's comments were rewritten, nothing else under
  `packages/` or `apps/` moved.
