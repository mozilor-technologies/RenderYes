---
"@renderyes/data-runtime": minor
"@renderyes/server": minor
---

`ViewServerConfig.openapi.resolveHeaders` resolves upstream headers per request
for OpenAPI catalogs, from the verified session, the capability or action id,
the executor's resolved identity and the destination. Its answer is merged over
the published `credentialId` headers, so a visitor-scoped token replaces the
shared key; absent, nothing changes. The OpenAPI runtime's `headers` resolver
now receives that context (`OpenApiHeaderContext`) instead of identity alone.
