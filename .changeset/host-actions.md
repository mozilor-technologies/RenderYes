---
"@renderyes/react": minor
"@renderyes/site-sdk": minor
"@renderyes/core": minor
---

A rendered component can carry what a visitor does from it back to the host.
A component declares `actions` (`defineView` / `defineHostComponent`), raises
one from inside with `useViewAction(name, context)`, and the host receives it
through `onAction` on `ViewProvider` or `ViewSurface` as
`{ name, surfaceId, sourceComponentId, timestamp, context }`. The service takes
no part: composition stays read-only, the planner never sets or calls an
action, and an undeclared name is dropped with a console warning. Declared
actions are carried on the component definition, published in the site
manifest, and included in the registration fingerprint.
