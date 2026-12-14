---
"@renderyes/server": minor
"@renderyes/init": patch
---

Postgres stores and startup checks. `createPostgresCatalogStore`,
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
