# Architecture

This document describes the implemented system boundaries, core artifact, and
trust model. Product direction that is not implemented is out of scope here.

## Mental model

RenderYes is a pipeline with a single durable artifact in the middle:

```
visitor intent ──► [Planner: AI] ──► Plan ──► [Executor: deterministic] ──► rendered React view
                                       │
                                    (saved / reopened)
```

The **`Plan`** (`packages/core/src/plan.ts`, a union of `PlanV3_0` | `PlanV3_1`) is the boundary
between the probabilistic half (the planner) and the deterministic half (validation, data
resolution, rendering, persistence). Everything the AI produces is a `Plan`; everything that
touches real data or identity is plain code.

## The two catalogs (host-provided)

The host registers two separate registries. Keeping them separate lets the planner decide _what
data is needed_ before deciding _how to display it_.

### Capability catalog — what the site knows and can do

A versioned inventory of data types, typed read-only capabilities, semantic field descriptions,
sources, policies, and approved relationships, owned by `packages/capability-catalog`. GraphQL is
the preferred host-facing entry (see "Vendor & protocol stance" below); manual registration and
OpenAPI remain adapters that compile into the same internal contract.

Rules:

- The model may choose a capability `id` and fill **content params**.
- Identity/session keys are declared server-side and supplied later by the executor. They are
  removed from the planner manifest and cannot also appear in the input schema.
- Capability input and output are represented as portable JSON Schemas and validated
  deterministically.
- `execute()` remains in a separate runtime map and returns source-tagged, freshness-stamped data.
- GraphQL and OpenAPI discovery never grant capabilities automatically.
- GraphQL review receives host decisions for query eligibility, argument ownership, field scope,
  semantics, authorization declarations, operational limits, provenance, and freshness.
- A model-proposed structured GraphQL request is parsed and validated against the approved
  surface before deterministic server execution.

One registration produces two artifacts:

```text
trusted catalog + runtime handlers      planner-safe manifest
----------------------------------      ---------------------
loaders and server adapters             capability ids and purposes
session-key names                       content parameter schemas
authorization/cache/timeout policy      result types and safe limits
source URLs and join keys               semantic relationships
```

### UI catalog — how information may be shown

An inventory of component contracts, registered through
`@renderyes/site-sdk`. The matching React implementations are registered in the
browser through `@renderyes/react` under the same component ids:

```ts
defineComponent({
  id: "timeline",
  version: "1.0.0",
  description: "Chronological list of dated events",
  props: defineProps({ title: field.string() }),
  renderer: {
    component: "timeline",
    props: { items: { path: "/items" } },
  },
  dataSlots: {
    items: {
      accepts: [{ dataTypeId: "event", shapes: ["collection"] }],
    },
  },
});
```

The planner may only reference component `id`s that exist in this catalog. It cannot introduce new
component names, scripts, styles, or network calls. Data slots declare only what a component can
render — they do not declare or restrict query operations (filter, sort, aggregate, pagination, set
operations). Operation support and policy remain exclusively in the capability catalog and the
trusted executor. A slot corresponds to a registered, immutable renderer path (for example
`report: "/report"`); model-visible props cannot override that path.

## The `Plan`

A small, validated, versioned JSON document. It is inspectable, cacheable,
diffable, savable, owner-bookmarkable, and can be produced with or without AI.
`PlanV3_0` is the existing component-only plan;
`PlanV3_1` adds data-aware fields (`dataCatalog`, `dataRequests`, `dataCompositions`, `dataJoins`,
and `dataBindings` on nodes) while keeping `PlanV3_0`'s persisted wire contract valid.

```json
{
  "planId": "plan-01",
  "siteId": "bharat-times",
  "schemaVersion": "3.1",
  "sourcePrompt": "The latest politics coverage, and how many stories we've published",
  "catalog": { "id": "bharat-times", "version": "1.1.0", "fingerprint": "39c1b08e" },
  "dataCatalog": { "id": "bharat-times", "version": "1.1.0", "hash": "39c1b08e" },
  "dataRequests": [
    {
      "requestId": "politics",
      "capabilityId": "bharat-times.posts.list",
      "params": {},
      "query": {
        "filter": {
          "combine": "all",
          "conditions": [
            { "field": "categories.title", "operator": "eq", "value": "Politics" }
          ]
        },
        "sort": [{ "field": "publishedAt", "direction": "desc" }]
      }
    },
    {
      "requestId": "published-count",
      "capabilityId": "bharat-times.posts.count",
      "params": {}
    }
  ],
  "surfaces": [
    {
      "id": "main",
      "nodes": [
        {
          "nodeId": "politics-stories",
          "componentId": "BharatTimesStoryList",
          "props": { "heading": "Politics coverage" },
          "dataBindings": { "stories": { "requestId": "politics" } }
        },
        {
          "nodeId": "published-total",
          "componentId": "StarterMetricCard",
          "props": {},
          "dataBindings": { "metric": { "requestId": "published-count" } }
        }
      ]
    }
  ],
  "generation": {
    "providerId": "openai",
    "modelId": "gpt-4o",
    "createdAt": "2026-08-27T00:00:00Z",
    "repairCount": 0
  }
}
```

Notes:

- `capabilityId` names an approved capability; `params` are content only.
- `dataRequests` are reusable and independent of presentation nodes; `dataCompositions` and
  `dataJoins` combine them.
- `componentId` names a UI-catalog entry; a node's `dataBindings` map a named data slot to a
  request, composition, or join id (never a literal row).
- The validator checks parameter schemas, catalog drift, request references, and component/data
  compatibility before execution.
- No identity params appear anywhere in a `Plan`.

## Query semantics

`QuerySpec` (`packages/core/src/plan.ts`) is the model-selectable, transport-neutral query
language applied to one capability result. It is declarative data only — it cannot contain
executable code, identity, endpoint details, renderer paths, or a reference to another request.

- **Filter.** `FilterGroup`/`FilterCondition` form a tree: `combine: "all"` is AND, `"any"` is OR,
  `"none"` is NOT(any)/NOR. `FilterOperator` covers `eq`, `not-eq`, `gt`, `gte`, `lt`, `lte`,
  `between` (inclusive `[min, max]`), `contains`, `starts-with`, `ends-with`, `in`, `not-in`,
  `is-null`, `is-not-null`. Text operators (`eq`, `not-eq`, `in`, `not-in`, `contains`,
  `starts-with`, `ends-with`) apply Unicode NFKC normalization, trim surrounding whitespace, and
  compare case-insensitively — a provider emitting `"politics"` still matches a canonical
  `"Politics"`. Non-string values, join keys, and sort comparisons remain exact.
- **Sort.** `Sort[]` gives stable multi-field sorting (`field`, `direction`).
- **Aggregate.** `AggregateOp` is `count`, `sum`, `average`, `minimum`, `maximum`, with an optional
  `groupBy`. `field` is required for every op except `count`; `as` names the output column.
- **Projection, offset, limit.** `project`, `offset`, `limit` bound and shape the result.
- Semantic validation against the selected capability and its data type happens in the trusted
  data runtime, not the planner — the planner's JSON Schema only constrains shape.

**Set composition.** `DataComposition` combines two or more top-level `dataRequests` with a
`SetOperation` (`union`, `intersection`, `difference`). Rows are matched by the shared output data
type's catalog-declared match key, resolved by the executor at execution time — the match key is
never part of the wire contract. `inputs` reference only top-level requests (no nested
compositions). An optional post-merge `query` may sort, project, or limit; a filter is not
permitted there.

**Joins.** `DataJoin` enriches one dataset's rows with a related dataset's fields through an
owner-approved catalog relationship (`relationshipId`). Join keys are never in the wire contract —
only the relationship id; the trusted executor resolves the keys from the catalog. `left`/`right`
reference top-level requests; joined right-side fields are namespaced under `as`. Join support is
to-one only; to-many joins are not implemented.

**Entity/value resolution.** A capability's `inputSchema` may declare resolution params handled
entirely by the trusted runtime, never by the planner. A host's `orders.list`, for example, can
declare `placedByReference` (a natural-language staff name, including a possessive like
`"Dara's"`, resolved against a server-only staff directory using the same NFKC/trim/case-fold
normalization, fail-closed to no rows if unresolved or ambiguous) and `placedByScope: "me"`
(resolved from the trusted session's staff id, matched exactly, never fuzzily). The model passes only a term or the
`"me"` scope; it never sees the directory or the resolved canonical value. Generic filter-value
references (a filter value that resolves from another request's result) and catalog-owned
aliases/synonyms are not yet implemented.

## Catalog registration

Two onboarding sources produce the same canonical capability catalog: host-authored
TypeScript/Zod registrations, and GraphQL/OpenAPI import. Every capability input schema must be an
object that rejects additional properties; a session key cannot also be a content parameter.

**Manual registration:**

```ts
const Product = z.strictObject({
  id: z.string(),
  name: z.string(),
  image: z.string().url(),
  price: z.number(),
  stock: z.number().int(),
});

const bundle = createManualCatalog({
  id: "posters",
  version: "1.0.0",
  description: "Approved Posters capabilities.",
  dataTypes: [
    defineDataType({
      id: "product",
      version: "1.0",
      description: "A sellable poster product.",
      schema: Product,
      matchKey: "id",
      fields: {
        id: { label: "Product ID", semanticType: "identifier" },
        name: { label: "Product", semanticType: "text" },
        image: { label: "Image", semanticType: "image-url" },
        price: { label: "Price", semanticType: "money", currency: "USD" },
        stock: { label: "Stock", semanticType: "quantity", unit: "item" },
      },
    }),
  ],
  sources: [{ id: "catalog", label: "Product catalog" }],
  capabilities: [
    defineCapability({
      id: "products.search",
      version: "1.0",
      purpose: "Find sellable products using inventory filters.",
      kind: "query",
      inputSchema: z.strictObject({
        stockMin: z.number().int().optional(),
        stockMax: z.number().int().optional(),
      }),
      outputSchema: z.array(Product),
      output: { dataTypeId: "product", shape: "collection" },
      requiredSessionKeys: ["viewerId"],
      sourceIds: ["catalog"],
      supports: {
        filterFields: ["stock"],
        sortFields: ["stock", "price"],
        setOperations: ["union", "intersection", "difference"],
      },
      policy: {
        authentication: "session",
        requiredPermissions: ["catalog.products.read"],
        maximumRows: 100,
      },
      execute: async (input, context) => hostProducts.search(input, context),
    }),
  ],
});
```

`bundle.catalog` is serializable, `bundle.plannerManifest` is safe to send to a planner, and
`bundle.runtimes` contains the trusted server functions.

**OpenAPI import** accepts OpenAPI 3.x behind an explicit allow-list. Each selected operation also
declares the query/path parameters and response fields approved for generated views:

```ts
const draft = importOpenApiCatalogInventory({
  document: openApiDocument,
  catalog: {
    id: "posters-api",
    version: "1.0.0",
    description: "Approved Posters API capabilities.",
  },
  source: { id: "poster-api", label: "Poster API" },
  operations: [
    {
      operationId: "listProducts",
      capabilityId: "products.search",
      dataTypeId: "product",
      resultShape: "collection",
      contentParameters: ["stockMin", "stockMax"],
      exposeFields: ["id", "name", "image", "price", "stock"],
      requiredSessionKeys: ["viewerId"],
      policy: { authentication: "session", maximumRows: 100 },
    },
  ],
});
```

The importer imports read-only GET operations, resolves local OpenAPI references, derives JSON
Schemas, and suggests field semantics; header and cookie parameters are never planner-controlled.
The draft retains server-side operation bindings for the executor; it does not itself make network
calls.

For assisted onboarding, a host first selects operation metadata (not fields or parameters) to
review with `createOpenApiCatalogInventory`, then approves candidate inputs/fields, then compiles
with `compileApprovedOpenApiCatalog`. `apps/catalog-review` (`@renderyes/catalog-review`) is the
local developer tool for this. Schema review runs in the browser. When connected
to a RenderYes host, the packaged server proxies an allowlisted set of admin
routes for publishing and optional model-assisted suggestions.

```bash
pnpm review:dev
pnpm review:build
```

Compilation rejects a changed source document (the approval file is bound to a fingerprint of the
reviewed document), unknown/duplicate selections, an empty output surface, and any attempt to
select headers or cookies.

## GraphQL

GraphQL is additive to the manual/OpenAPI capability-catalog contract; it does not change existing
catalog, runtime-result, or planner-manifest exports.

```text
SDL or introspection JSON
        │
        ▼
deterministic discovery (no approval)
        │
        ▼
host review and explicit allowlists/policy
        │
        ├── canonical CapabilityCatalog
        ├── PlannerManifest
        └── server-only GraphQL bindings
```

The host supplies all security and operating decisions during review: eligible root `Query`
fields; visitor-controlled versus trusted-identity arguments; approved and always-required output
leaf fields; semantic field types and custom-scalar JSON Schemas; authentication and required
permissions; maximum rows, timeout, cache TTL, selection depth, selected fields, and freshness age;
approved source metadata and host-resolved provenance. Schema discovery grants nothing by itself.
Mutations and subscriptions are excluded.

The planner may propose only structured data requirements:

```json
{
  "capabilityId": "products.search",
  "params": { "minStock": 1, "maxStock": 9 },
  "selection": ["id", "name", "image", "price", "stock"]
}
```

`selection` is optional; omission requests the complete approved field envelope. Required fields
are added deterministically. Identity arguments never appear in planner parameters or the planner
manifest.

`compileGraphQlOperation` checks the schema fingerprint, validates the capability and approved leaf
selection, enforces depth and selected-field limits, maps trusted identity keys to GraphQL
variables, and creates and validates a GraphQL document. `executeApprovedGraphQlRequest` then
performs catalog preflight, delegates the approved document to a host transport, degrades a
partial GraphQL response per field, requires host-resolved provenance, enforces the freshness
limit, and validates the output envelope before rendering. A field error on a non-required
approved field drops that field and names it in `provenance.degradedFields`; a request-level
error, a wrapper error, a required field, or a nulled result still fails the whole request. The host transport owns endpoint URLs, credentials, headers,
cookies, tenant routing, network policy, authorization enforcement, timeout enforcement, and
auditing — none of it enters the planner manifest.

Supported: SDL and introspection JSON; read-only root object/list queries; scalars, custom-scalar
mappings, enums, input objects, lists, and nullability; nested object/interface fields without
required nested arguments; structured approved field selections; schema drift detection.
Deferred: unions requiring inline fragments; implementation-only interface fields, which need the
same fragments — these are named in each query's
exclusion ledger with the concrete type that declares them, and reached by registering that type
as its own capability; mutations and subscriptions; arbitrary model-generated GraphQL text;
federation and multi-service composition.

A host with a dedicated, already-visitor-safe GraphQL Query API can also approve that schema
fingerprint as a whole with `compileCuratedGraphQlCatalog` (packages/capability-catalog/src/graphql.ts),
deriving one capability per supported root `Query` field under shared limits. Detailed field-level
review remains available for broad or
internal schemas.

## Runtime stages

### 1. Capture intent

A single natural-language goal produces an initial view. Suggested chips submit
their text as that goal. A semantic revision sends a follow-up together with a
summary of the current plan; autonomous or agentic loops are not implemented.

The goal may be pasted text: a forwarded note or email. It is untrusted input
like any prompt, bounded by `maxPromptLength` (2,000 characters unless the host
raises it) before any provider is called. With `promptExtraction` on, the
server also reads the one website address the prompt names, with deterministic
code (`extractWebsiteAddress`, `@renderyes/core`), and returns it as `extracted`
beside the view, never inside the `Plan`. The model never proposes the value and
no model output is taken as it. See "Pasted text, prompt length, and values read
from a prompt" in [`PRODUCT.md`](https://github.com/mozilor-technologies/RenderYes/blob/main/docs/PRODUCT.md#pasted-text-prompt-length-and-values-read-from-a-prompt-2026-11-09).

### 2. Plan (AI, constrained)

Given the intent, selected surface, and two catalogs, a model produces a `Plan`.
The built-in providers request structured output and can retry in validated JSON
mode when a provider rejects the response schema. In every mode, the result must
pass the generated schema and semantic validation before execution.

The server can reuse validated plans through an opt-in `planCache`, keyed by
normalized prompt, provider, surface, capability-catalog hash, and UI-catalog
fingerprint. Capability retrieval by embedding similarity is not implemented.

The language-model planner is the _only generative_ stage in the render path: nothing else
writes a `Plan` from free text. Everything below it is deterministic. One optional stage sits
_in front_ of it — a classifier, not a generator — described next.

### 2a. System One: the pre-planner classifier (optional)

**Decision.** A host may configure a `SystemOneProviderConfig` instead of, or in front of, a
language model (`createSystemOnePlanProvider`, `packages/server/src/system-one.ts`). System
One is a small typed-decision model fine-tuned for this product. Given the visitor's prompt and
the catalog's capability ids with their purpose lines, it answers two questions — which approved
capability answers the prompt (a choice over the ids plus `none`), and whether the approved
catalog can answer at all (a probability) — each with a calibrated confidence, in about 200 ms.
It emits a decision only. It cannot name a field, a value, a component, or a parameter, and it
never receives the system prompt, a component contract, a row, or an identity parameter: the
request body is exactly `{ state: { request: prompt }, questions, model }`, where `questions`
is built from the planner-safe manifest's `id → purpose` pairs.

**What follows the decision is ordinary code.** Routing is a pure function of the decision,
the thresholds and a fixed set of prompt guards. A trusted decision produces the same
`{status, dataRequests, nodes}` draft the language model would have written, read from the
catalogs: the component is the surface's single-slot component whose slot accepts the
capability's output (a slot naming the data type beats one accepting any collection); a filter
value is an enum the data-type schema declares on a plannable filter field
(`supports.sourceFilterFields`, else `filterFields`); an argument is an enum the input schema
declares, or a limit argument from a count in the prompt; the sort is the first date-typed
`sortFields` entry, newest first unless the prompt says oldest; props come from the component's
props schema. A value the catalog does not declare is never guessed — the draft is not built and
the prompt is deferred. A declared list is read up to 200 values
(`SYSTEM_ONE_MAX_DECLARED_VALUES`), on a field, a list field's `items` or an argument alike: up to
32 values whatever they are, and beyond that when the list is one of names rather than codes
(most of its values are not a single run of at most three letters or digits). That is a bound on
plain code's matching work and on how many ordinary words can be values, not on what a model is
shown: no declared value reaches the classifier at any length, and the 32 values the
language-model contract shows as a scalar field's `allowedValues` (`declaredFieldEnumValues`,
stage 2) is a separate limit that this stage neither raises nor depends on. The draft then passes
through exactly the validation every model draft
passes (stage 3). System One cannot bypass it, and a draft that fails is not repaired by System
One: the repair attempt goes to the fallback, or is refused.

**Threshold rules**, in order:

| condition                                                                                                                                                                                                   | path                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| stage is a repair or a clarification answer                                                                                                                                                                 | fallback, else refuse                                                                                                                                                                                                                                                                                                            |
| stage is a revision                                                                                                                                                                                         | fallback; with no fallback, decided like a fresh prompt and the panel added to the view on screen, bounded by the surface's `maxComponents` (four when undeclared), oldest dropped first                                                                                                                                         |
| the prompt names only a presentation ("as a table") on a revision with no fallback                                                                                                                          | the last panel re-rendered by another accepting component of that kind, no decision asked                                                                                                                                                                                                                                        |
| a guard fires: instruction override, action verb, other person's records, visitor's own private data, external or live data, an identifier                                                                  | fallback, else refuse                                                                                                                                                                                                                                                                                                            |
| the action-verb guard fires and the verb matches an action a surface component is registered to run (`actions[name].runs`, read from the action's name, description and id; the component has no data slot) | fast path with that component alone as a card, no data request, reason `action-card`, fallback or not; the press goes through the action gate, which confirms when the policy says so                                                                                                                                            |
| the compound guard fires                                                                                                                                                                                    | fallback; with no fallback, the prompt is split at its conjunction into two or three parts of at least two words, each decided on its own: one panel per part when every part is confident and draftable, else refused whole                                                                                                     |
| the host's `hostRules.override` names an advertised capability                                                                                                                                              | fast path with that capability, reason `host-override`, unless a guard fires; the rule's reason is recorded as `hostRule`                                                                                                                                                                                                        |
| the decision could not be made: timeout, non-200, unreadable or unadvertised choice                                                                                                                         | treated as low confidence: fallback, else refuse                                                                                                                                                                                                                                                                                 |
| choice is `none`, confidence ≥ `refusalThreshold` (0.98) and in-scope < 0.5                                                                                                                                 | refuse without a model                                                                                                                                                                                                                                                                                                           |
| choice is `none` otherwise                                                                                                                                                                                  | fallback, else refuse                                                                                                                                                                                                                                                                                                            |
| confidence ≥ `threshold`                                                                                                                                                                                    | fast path: build the draft (`hostRules.draft` first, then the catalog rules); a required argument with declared values the prompt does not name is left out, and the planner asks for it (see "What was understood"); with no fallback, any other value the catalog cannot supply becomes a question with the other capabilities |
| no fallback, and confidence ≥ `clarificationThreshold` (0.5)                                                                                                                                                | ask: a question with two to four candidate capabilities                                                                                                                                                                                                                                                                          |
| otherwise                                                                                                                                                                                                   | fallback, else refuse                                                                                                                                                                                                                                                                                                            |

`threshold` defaults to 0.75 with no fallback (measured on a 1,004-prompt newsroom test set:
62% of prompts taken at 98.4% precision) and 0.85 with one, where deferring is cheap. The
compound guard is catalog-aware: a conjunction joining two declared values of one field
("politics and business") is one request with an any-group, not a compound prompt. Two values
means two things the visitor named: a value matched only inside a longer value of the same field
("Virginia" in "West Virginia") is not matched, and two spellings of one value count once.

A refusal from this stage is the planner's existing `unsupported` result with a written reason,
so the client's full-site link and refusal handling are unchanged.

Two more values the draft reads from the prompt rather than the catalog, both the visitor's own
text passed through as a heading is: a **required free-text search argument** (`q`, `query`,
`search`, `term(s)`, `keyword(s)`, `text`; string, no declared values) takes the prompt with the
asking stripped off both ends, and a **presentation cue** ("as a table", "as a chart") picks,
among the components that accept the data, one whose id or description names that kind. Neither
invents a catalog value; a prompt that names nothing to search for is a missing value, and a
kind the surface has no component for is refused. `keepWarmMs` pings the model server on a
timer, skipping a tick while a decision is in flight, because a cold decision is a timeout.

**The uncertain band asks, still without a model.** In model-only mode the band between
`clarificationThreshold` and `threshold` holds many prompts the classifier nearly got right
("show puzzle" at 0.6 against `puzzles.list`), and refusing them wastes the visitor's intent.
Such a decision becomes the planner's existing `needs-clarification` result — a fixed question
and two to four `candidates`, each `{capabilityId, label}` — built by `systemOneCandidates` from
the decision and the catalog alone: the model's pick first, then advertised capabilities with a
reason to be offered (a per-choice probability of at least 0.1 when the endpoint reports the
distribution, which `laya-serve` does, or a word the prompt shares with the capability's purpose
line or one of its declared values), ranked by probability, then shared words, then catalog
order, padded to two in catalog order and capped at four. Labels are the first clause of each
purpose line, bounded to 60 characters. Nothing is generated; `none` is never offered; a catalog
advertising a single capability cannot offer a choice and refuses as before. The planner checks
every candidate against the contract's advertised ids and drops the rest. Picking a chip composes
the original prompt again with `capabilityId` set: the server rejects an id the catalog does not
hold before planning, passes it as `planning.chosenCapabilityId` with the question branch removed,
and the provider plans that capability from the catalog by `routeChosenCapability` — no decision
call, no language model, the same guards and the same validation, recorded on the `classify`
event as reason `chosen`. The question itself is recorded as path `clarify` with `candidateIds`,
so a host can count how often chips are shown and which are picked. With a fallback the band
goes to the language model as before and no question is asked.

**Shadow mode.** With `shadow: true` and a fallback, every prompt goes to the language model
and the decision is only recorded: `onModelCall` receives a `classify` event beside the `plan`
event, under the same trace id, carrying the choice, the confidences, the path the rules would
have taken, and whether the language model's draft agreed (its draft names the chosen
capability, or both refused). This is how a host measures the fast path on real traffic before
trusting it.

**Failure modes, stated.** A qualifier the catalog does not declare as a value is not applied:
"politics news" against a catalog whose `sections` field has no declared values is answered as
the unqualified list. The remedy is in the catalog — declare the values — not in this module.
A prompt that asks for two things without a conjunction is answered by the model's "main"
capability only. Both are visible in the `classify` event and bounded by the threshold; a host
that cannot accept either keeps the language model in front (`shadow: true`, or no System One).
A declared list the rules do not read fails the first way. A list longer than 200 values is not
read, in whole or in part: its field gives the rules no words, so "visitors in Germany" against a
5,000-value `regions` list is answered as the unqualified list, "Germany and France" is two asks
to the compound guard, and a required argument with such a list has no value and no draft. So
does a list of more than 32 codes — ISO language, currency or state codes — because codes are
ordinary words ("show it as a table" is not Italian); a list of 32 or fewer codes is still read,
as it always was, with exactly that risk.
The model server's cold start is the host's to manage: a cold call exceeds `timeoutMs` and is
treated as low confidence.

**Trust assumption moved.** Before this stage, every plan came from a language model reading
the full contract. With System One active, a confident single-capability plan is written by
rules from the catalog, with no language model in the loop. The catalogs and the validator are
unchanged; what the rules can express is strictly narrower than what the model can, and
everything they cannot express is deferred or refused.

### 3. Validate & enforce policy

1. Validate the `Plan` against its versioned schema.
2. Confirm every component and capability id exists in the current catalogs.
3. Validate content parameters against the selected capability input schemas.
4. Validate each node's props and named data-slot compatibility.
5. Check UI and capability catalog hashes for drift.
6. Apply mandatory-content and exclusion policies.
7. Reject unknown ids and invalid props. `composeDataPlan` can make up to two
   additional model attempts with validation feedback (`maxRetries`, default 2).

### What was understood, and asking for what is missing

Two visitor-facing contracts sit between validation and execution. Both are derived in code from
the validated plan and the planner-safe manifest; neither reads the prompt or calls a model.

**The summary.** `describeUnderstoodInputs(manifest, plan)` (`@renderyes/data-runtime`) lists, per
data request, each input with a declared closed set of string values that the request uses: a
capability argument whose schema states an `enum` (directly or on `items`), or a field in
`supports.filterFields` whose data-type schema does, named in the filter with `eq`, `in` or
`contains`. Each entry (`UnderstoodInput`, `@renderyes/core`) carries the values in effect in the
catalog's spelling, every declared option, and `notFound`: values the request carries that match
none of the declared ones, compared the way text filters compare (NFKC, trimmed, case-insensitive).
The list rides in the data model's `__renderyes` envelope as `understood` on every path (compose,
stream, refine, revise, reopen) and on `ComposeResult.understood`. `ViewWorkspace` renders it
through `ViewUnderstood`. The declared lists here are read uncapped up to 200 values; the planner
contract still shows a model at most 32, because it pays tokens for each one.

"Not found" is detected, not reported by the model. A planner that keeps "Texas" in a `regions`
filter produces a condition that matches nothing; the summary names it. Where the catalog declares
values the contract does not show (a list field's `items`, or more than 32), the contract names
those fields and asks the model to keep every value the visitor gave for them. A value the model
drops entirely is not recoverable here. That is the remaining trust assumption on the language-model
path; System One cannot name a value outside the catalog at all.

A field the filter also excludes (`not-eq`, `not-in`, under `none`) is left out rather than
misstated. A field mentioned in a shape an edit cannot rewrite (combined with other fields under
`any`, or named twice) is listed with `editable: false`.

**Editing.** `RefineOperation` gains `setInput {requestId, input: "param" | "filter", name,
values}`, applied by `applyInputEdit`. It is refused unless `name` is one of the summary's inputs
for that capability (so never a session or identity key, which the planner manifest does not hold,
and never an argument or field without declared values) and every value is declared, in the
catalog's own spelling. A filter is rewritten in the operator the plan used; values that were not
found stay in the condition (they still match nothing, and stay visible); clearing every declared
value removes the condition. `refineComposedView` now validates the params of every request a `setInput` changed (every request,
for a held plan) against the capability's complete input schema (`validateCapabilityParams`), as
well as every query, then executes. No model call. Like every refinement it re-executes the whole
view, not only the edited request.

**Asking for one missing input.** When clarification is allowed, the planner contract drops from
`required` each required argument that has declared values and no default (read by the same
`enumeratedInputs` the missing-input check uses, so nothing it lets a model omit is unaskable), and tells the model to
leave it out rather than guess. System One's draft leaves such an argument out when the prompt
names none of its values. `composeDataPlan` then checks the validated draft: exactly one missing
argument of that kind, and nothing else missing, becomes `needs-clarification` with a fixed question (`Which <label>?`), the
declared values as `options`, and `input: {requestId, capabilityId, kind: "param", name, label,
options}` plus the held `pendingPlan`. Two or more missing, or one with no declared values, go to repair as before; a plan with a
missing required value is never executed. When answering a
question (`allowClarification: false`) the schema keeps `required`, so a missing value is repaired,
never asked twice.

The server holds the pending plan in its owner-scoped recent-plan map, marked pending, and adds
`input.planId` to the result and to the streamed `RUN_ERROR` (or a fell-back revision's
`RUN_FINISHED`). Nothing is executed. The answer is a `setInput` refinement of that plan; any other
operation, a save, or a revision of a pending plan is refused. `useViewCompose().answerClarification`
sends it when the question carries `input`. A host with no `resolveViewOwner` cannot hold a plan for
anyone: the question and its options are returned without `input`, and an answer is composed as text
as before.

A value a model supplied for a required argument is kept even when the prompt never named it.
Treating that as missing was tried and dropped: it turned ordinary inferences into questions for
every existing host.

### 4. Resolve data (deterministic)

For each reusable data request, the executor calls the named capability runtime with validated
content params and a separate context containing **identity injected from the session**.
Independent requests run in parallel, per-request failures are isolated, and results carry
provenance and freshness. The model is never in this loop.

### 5. Render (deterministic)

Map the resolved blocks to UI-catalog components. Starter components provide
client-side interactions such as table filtering and sorting. `ViewWorkspace`
provides save, reopen, pin, and panel reordering, and `ViewUnderstood` the
editable summary above. Hosts can call deterministic refinement for sort, filter,
limit, remove, reorder and set-input operations; the package
does not ship controls for every refinement. A model is invoked again only for
a semantic revision the visitor submits.

### 5a. Act (deterministic, visitor-initiated)

A component may declare that one of its presses `runs` an action the host
registered in the capability catalog. The press goes to `/api/actions` as
itself — name, component, surface, node, context — never as text. The server
checks the published UI catalog wired that pair, resolves the session, validates
the input, resolves declared identity, and either runs the host's code or
answers with a single-use confirmation token the next press must carry. Every
outcome is audited. No stage above this one can reach it: the planner manifest
carries no actions and a plan cannot name one.

### 6. Persist

Save the `Plan`, prompt, owner key, catalog fingerprints, and metadata. Do not
persist fetched business data or generated code. Reopening validates the stored
plan against the current catalogs and fetches current data.

Implemented end to end. `ViewStore`, `SavedView`, and the
save/reopen/list/delete methods on `@renderyes/server` hold the plan,
owner-scoped; `useViewCompose` in `@renderyes/react` exposes `save`,
`listSaved`, `reopen`, and `deleteSaved`; and a saved view has a URL — `save()`
writes its id into a query parameter and a load carrying that parameter reopens
it. Reopening re-executes the plan's data requests, so a bookmark restores the
question and retrieves current answers.

Catalog drift is not migrated during reopen. The server attempts the replay. A
compatible replay returns `stale` and `staleReason`; an
incompatible plan returns an `invalid` result. Automatic migration is not
attempted.

Saved-view URLs are owner-scoped. A URL pasted to another visitor does not grant
access to the saved view.

## Isolation & rendering boundary

In `"isolated"` render mode, the composed view's CSS is isolated from host-page
CSS through a Web Component + Shadow DOM boundary (`IsolatedView` in
`@renderyes/react`). It is not a JavaScript sandbox: registered components are
trusted host code and execute in the page's JavaScript realm. If RenderYes is
unavailable, the host's existing site remains available.

## Failure & fallback

Current failure behavior is explicit:

- A planner may return `unsupported`, request clarification, or fail validation
  after its repair attempts. A failed revision keeps the previous validated
  view; a failed initial compose has no automatic grounded-link fallback.
- With System One configured and no fallback, every prompt the rules do not
  take — a guard, a revision, an unreachable model server, confidence below
  the clarification bar — is an `unsupported` result with a reason the visitor
  can act on. Confidence in the band just under the fast-path bar is a
  `needs-clarification` result with capability candidates instead; picking one
  plans without a model, and the chips carry a "show me the full site" way
  out. With a fallback, those prompts cost one language-model compose, exactly
  as without System One.
- A required argument the visitor did not state, with declared values, is a
  `needs-clarification` result for exactly that argument. Nothing is fetched
  until the visitor picks one of the values; the pick is applied in code.
- A value the visitor named that the catalog does not list stays in the
  request, matches nothing, and is shown as not found in the summary.
- Streaming emits pending slots before data settles. Data-request failures are
  isolated per slot, and successful slots remain renderable in a partial view.
- A drifted saved view is attempted against current catalogs. Compatible plans
  return with a stale reason; incompatible plans return `invalid`.
- The host site remains mounted, but navigation back to it is controlled by the
  host through `onExit` or its own layout. The runtime does not redirect on a
  total failure.

## Security and trust boundaries

The trust-boundary table and the enforced boundaries are in
[`BUILD_A_HOST.md`](https://github.com/mozilor-technologies/RenderYes/blob/main/docs/BUILD_A_HOST.md#security-and-trust-boundaries),
which ships in `@renderyes/server`, so a host can read them from an installed
tarball. What follows is the transport-level detail behind them.

### OpenAPI transport adapter: retry, cancellation, and credential refresh

`createOpenApiRuntime` (`packages/data-runtime/src/openapi-adapter.ts`) turns one compiled
`OpenApiOperationBinding` into a `CapabilityRuntime` — the sole authority on what an operation,
parameter, or output field is approved remains the capability-catalog package; this adapter only
executes what that package already compiled.

- **Timeout and cancellation are not reimplemented.** The trusted executor already derives a
  combined `AbortSignal` from the capability's policy timeout and any caller signal before calling
  `runtime.execute`. The adapter passes that same signal straight into `fetch`.
- **Approved-params-only forwarding.** The adapter builds the request URL exclusively from
  `binding.contentParameters` — a name that appears as a `{placeholder}` in the path is substituted
  there, otherwise it becomes a query parameter. Any other key present on the input is silently
  dropped, not just filtered by the earlier schema check.
- **Bounded retry with error normalization.** GET operations retry up to `maxAttempts` (default 3)
  attempts with exponential backoff plus jitter, retrying only network failures, HTTP 429, and 5xx;
  a 4xx never retries. A host-approved POST is never automatically retried (`maxAttempts` is forced
  to 1), because retrying it after a network failure could repeat an upstream operation whose
  outcome is uncertain, even if the operation is semantically read-only. Failures normalize to
  stable codes (`UPSTREAM_UNAVAILABLE`, `UPSTREAM_RATE_LIMITED`, `UPSTREAM_ERROR`,
  `UPSTREAM_INVALID_RESPONSE`, `CONFIGURATION_ERROR`) with a generic message. If the abort signal
  fires mid-retry, the adapter immediately re-throws the signal's reason; cancellation is not a
  retryable transient failure.
- **Response validation.** The adapter returns the parsed JSON
  body as-is. The compiled `outputSchema` has `additionalProperties: false`, and
  `validateCapabilityResult` already rejects a result carrying any field the owner didn't approve
  (`INVALID_RUNTIME_RESULT`). Filtering inside the adapter would hide the invalid response.
- **Credentials are server-only, and resolved fresh on every attempt.** `headers` is a
  caller-supplied `() => Record<string,string>` resolved once per retry attempt, not once up front,
  so a short-lived token minted or refreshed between attempts is used on the retried request.
  Resolution happens inside the loop, right
  after the per-attempt abort check, so a slow or hanging resolver is subject to the same
  cancellation path as the network call itself.
- **Filter/sort run against real fetched rows, unless the source can take them.** The query engine
  (see [Query semantics](https://github.com/mozilor-technologies/RenderYes/blob/main/docs/ARCHITECTURE.md#query-semantics) in `docs/ARCHITECTURE.md`) applies after the runtime call; a condition the upstream's own
  filter argument can carry is compiled into it instead, so the database narrows and nothing is
  left to a page. An owner may declare `supports.filterFields`/`sortFields` explicitly on the
  operation selection; when they do not, compilation defaults them to the approved leaf fields —
  the owner's decision about what may be seen at all was already made when they approved the
  output, and filtering reveals nothing beyond it. Paths that cross a nested list are offered to
  filter but not to sort, where ordering rows by a field with several values per row names no
  ordering.
- **A field that cannot reach the source is not offered to the planner.** Where the filter argument
  covers some advertised fields and not others, compilation publishes the reachable subset as
  `supports.sourceFilterFields` and warns naming the rest. The planner's filter vocabulary is that
  subset, because two field names give it nothing to choose by — a relation's title and a stored
  projection of the same relation read identically and answer differently. `filterFields` stays the
  runtime's permission list, so refinement the host triggers itself is unaffected.
- **Paging is followed, within a call cap.** An OpenAPI binding whose review declared `paging`
  (offset, page number or cursor, with the rows' envelope path and a "has more" flag) and a Relay
  connection with `endCursor` are walked page by page until the plan's `limit`, else the
  capability's row ceiling, is in hand, or `maxPagesPerRequest` calls (ten) have been made. A
  dataset that goes on is `provenance.moreAvailable`; a walk that stopped short of the ask is
  `provenance.truncated` as well. A list envelope that says "more" without a cursor, and an
  OpenAPI binding with no declaration, still answer with one page, reported the same way.
- **One request's rows can narrow the next.** A filter condition may take `valuesFrom` another
  top-level request (`in` / `not-in` on a field its output exposes). The executor runs requests in
  waves, substitutes the source's distinct values before the dependent runs, pushes the filter
  where the runtime can and narrows in memory where it cannot. "Orders for the customers in region
  X" is two requests, and the plan carries no id. A failed source fails the dependent
  (`CHAIN_INPUT_FAILED`), more than `maxChainedValues` (200) distinct values is refused
  (`CHAIN_TOO_WIDE`), an incomplete source marks the dependent `truncated`, and no matching value
  settles as an empty result without a call.

## Cost model

The publisher pays, so cost is an architectural constraint:

- No model call occurs until a compose or semantic revision is submitted.
- A clean compose uses one planning attempt. Validation repair allows up to two
  additional attempts, and a provider's structured-schema fallback can add an
  HTTP call within an attempt.
- With System One in front, a confident single-capability prompt costs one
  classifier call (about 200 ms, no tokens, reported as zero model calls) and no
  language-model call at all. In shadow mode it costs both.
- Deterministic refinement and component-local sorting/filtering use no model.
- Surface scoping and compiled-contract reuse are automatic. `planCache` is
  opt-in and caches plans, never fetched data.
- `allowCompose` is the admission hook for host-defined quotas. Compose metrics
  report timing, model-call counts, and token usage; pricing and task-completion
  measurement remain the host's responsibility.

## Vendor & protocol stance

Keep model-provider, data-source, and renderer adapters behind stable interfaces. Manual
registration, OpenAPI import, and native GraphQL onboarding all compile into the same canonical
catalog. **GraphQL is the preferred host-facing data boundary** because its typed graph can express
arguments, return types, field selection, and relationships through one inspectable schema. Hosts
without GraphQL can onboard through OpenAPI import without changing their business backend;
OpenAPI remains a fully supported fallback path, not a deprecated one. The differentiated core remains the `Plan` lifecycle, host approval, the two-catalog contract,
grounding, and low-friction integration.

## Where discovery fits

Automatic crawling / sitemap ingestion / `/.well-known` manifests are a _later_ onboarding
convenience for reducing host effort — **not** the foundation. The host registers its catalogs
directly (React-first). Discovery earns its place only after composition quality is proven and
only as assisted drafting of catalog entries for owner review. Extracted content remains untrusted
until validated and bound to stable source identifiers.
