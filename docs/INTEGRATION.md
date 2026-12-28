# Integrating RenderYes into a host application

This is the practical guide for wiring RenderYes into a real frontend and
backend. It documents exactly what exists today — every function, route
contract, and config shape named below is real code in this workspace, not
aspirational API.

Three packages, three responsibilities:

- **`@renderyes/react`** — the frontend. Installed into the host's existing
  React app. Registers the host's own components, renders the floating
  launcher, calls the host's RenderYes service.
- **`@renderyes/server`** — the backend. A small Node service the host runs
  alongside their existing backend (or as a route group inside it). Holds the
  published catalogs and executes the compose pipeline. Model keys and API
  credentials live here, never in the browser.
- **`@renderyes/site-sdk`** — the catalog builder. Installed alongside
  `@renderyes/react` (only `defineProps`/`field` are re-exported from
  `@renderyes/react`; everything else here is a separate install). It assembles
  the host's registered components into a site and produces the
  `toSiteManifest(site)` payload that gets published to `/api/ui-catalog` in
  step 4.

Both `@renderyes/react` and `@renderyes/server` talk to each other over
one HTTP contract: `POST {serviceUrl}/api/compose`. Everything else (catalog
publishing, provider wiring) is host-side plumbing around
`@renderyes/server`'s exported functions, some of it built with
`@renderyes/site-sdk`.

## 0. Why two packages, not one

The frontend never sees a model key or an upstream API credential. If it did,
shipping the bundle would ship the credential. So identity injection,
provider calls, and catalog execution have to run somewhere the browser can't
reach — that's `@renderyes/server`. Public contracts enforce the boundary:
the model emits a `Plan` and never receives identity.

## 1. Install

```bash
npm install @renderyes/react
npm install @renderyes/site-sdk # alongside @renderyes/react, to build the UI catalog
npm install @renderyes/server   # in your backend project/workspace
```

These resolve from the public npm registry. Inside this monorepo the packages
resolve through the pnpm workspace as `workspace:*` instead. Local tarballs
remain an option only when you are developing the packages themselves; they
install differently under npm than under pnpm or Yarn — see `CONTRIBUTING.md`
in the repository for the recipes and the override table pnpm and Yarn
require.

## 2. Backend: run the RenderYes service

`createViewServer` builds the whole pipeline — capability catalog registry, UI
catalog registry, publish/compose. `createViewHttpHandler` puts it behind the
routes `@renderyes/react` expects, as one fetch-standard
`(Request) => Promise<Response>`. The server package requires Node.js 22+.
`toNodeHandler` adapts the handler to `node:http`, which also covers Node-based
frameworks such as Express, Fastify, and Koa. A Node-runtime framework that
accepts web `Request` and `Response` objects can mount the fetch handler
directly.

Write the handler, not the routes. Their paths are a fixed contract with the
client.

```ts
import { createViewServer, createViewHttpHandler } from "@renderyes/server";

const renderYesServer = createViewServer({
  // The only adapter allowed to inspect a session. Scopes exactly what a
  // capability runtime can see — never the whole session object.
  host: {
    isAuthenticated: (session) => Boolean(session.userId),
    hasPermission: (session, permission) => session.permissions.has(permission),
    getSessionValue: (session, key) => session[key],
  },
  // Resolve your own session from the real request (verified cookie, bearer
  // token, whatever your app already does). Never read by this package.
  resolveSession: (request) => verifyYourOwnSessionCookie(request),
  // Optional. These are server-side model configurations. apiKeyEnv is an
  // environment variable NAME, never the credential itself.
  planProviders: [{ id: "openai", apiKeyEnv: "OPENAI_API_KEY", model: "gpt-5-mini" }],
  // Optional, and strongly recommended: without it the registries are purely
  // in-memory, so a restart leaves every visitor's compose failing with "no
  // published catalog" until someone republishes by hand. See §2.2.
  catalogStore: createFileCatalogStore(new URL("./data", import.meta.url)),
  // Required to publish a GraphQL capability catalog — which is every host
  // onboarding from a GraphQL API, so read "optional" narrowly. GraphQL
  // establishes no provenance of its own: nothing in a response says which
  // system a row came from or how old it is, and this library will not invent
  // it. Publishing without this throws and names the field.
  graphql: { resolveProvenance: (context) => yourProvenanceFor(context) },
});

const handler = createViewHttpHandler(renderYesServer, {
  // Required. See below; there is no default.
  requireAdmin: (request) => yourOwnAdminCheck(request),
  // Omit entirely when the app and this handler are same-origin.
  cors: { allowedOrigins: ["https://app.example.com"] },
});
```

Then mount it. On `node:http`:

```ts
import { createServer } from "node:http";
import { toNodeHandler } from "@renderyes/server/node";

await renderYesServer.restorePublishedCatalogs(); // before listen(), see §2.2
createServer(toNodeHandler(handler)).listen(4200);
```

In a Node-runtime framework that accepts web requests, the handler can be
mounted directly.

### The routes it serves

Do not define these routes manually. Import `VIEW_HTTP_ROUTES` when an adapter
needs to identify the handler's complete visitor and admin route set.

**`requireAdmin` is required, and required to be a function.** Every possible
default is wrong: defaulting open ships a publish endpoint that lets an
anonymous caller replace your capability catalog; defaulting closed breaks the
review app with a 403 that looks like our bug. Making it a parameter means you
cannot reach a running server without having answered the question. A
development host with no admin concept can pass `() => true` — but it will be
written down, and greppable.

The admin set is not "the mutating routes". `GET /api/coverage` maps every data
type to the components that can render it, which describes your internal data
model; `/api/plan` and `/api/classify-operations` each spend model calls, so an
open route is also your bill.

### Reading a compose response: `ok` is about delivery

`ok` reports whether the view carries data. Three outcomes:

| envelope                                         | meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ok: true`                                       | every bound slot delivered                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `ok: true, partial: true`                        | some delivered, some did not — `requests[]` says which, each with its own `error`                                                                                                                                                                                                                                                                                                                                                                                       |
| `ok: false, kind: "data-unavailable"`            | nothing delivered; `messages` still travels, because the per-slot errors are what the visitor should see                                                                                                                                                                                                                                                                                                                                                                |
| `unanswered: { code, needs }` on any `ok: false` | why, as a code (`NO_SOURCE_FOR_FIELD`, `FILTER_NOT_SUPPORTED`, `AGGREGATE_NOT_SUPPORTED`, `RESULT_INCOMPLETE`, `CHAIN_TOO_WIDE`, `VALUE_UNKNOWN`, `AUTHENTICATION_REQUIRED`, `PERMISSION_DENIED`, `ACTION_NOT_VIEW`, `OUT_OF_SCOPE`, `UPSTREAM_UNAVAILABLE`, `PLANNER_UNAVAILABLE`, `NEEDS_ANSWER`) and one sentence naming what would change it; also on `RUN_ERROR` and a `data-unavailable` `RUN_FINISHED`. The same entry goes to the owner's log, `listUnanswered` |

A partial view stays successful. Three panels that answered and one that could
not are more useful than refusing the whole screen, and flattening it into a failure
would lose the difference between that and a blank page. GraphQL returns `data`
and `errors` together for the same reason.

Checking `ok` tells you whether _anything_ arrived. It does not tell you
everything did — that is what `partial` and `requests[]` are for:

- **Using `@renderyes/react`:** `useViewCompose` returns `errorKind`,
  `issues`, and `failedRequests`, the last mapping a request id to the reason it
  failed. Surface those and a partial view explains itself.
- **Calling `/api/compose` directly:** branch on `ok`, then on `partial`, then
  read `requests[]` for the specifics.

Slot state is `"pending" | "ready" | "empty" | "error"` — `pending` because a
streamed compose emits the surface before its requests settle, so every slot
starts there and a host component sees it on the first frame of every run.

### What the handler decides for you

- **401 vs 400.** Throw `UnauthenticatedError` from `resolveSession` and the
  caller gets a 401. Other request and domain validation failures use their
  mapped 4xx status.
- **CORS is off unless you pass `cors`,** and it takes an allowlist with no
  wildcard. Reflecting the request's own `Origin` is worse than a wildcard when
  combined with `Allow-Credentials: true`: it lets any site a visitor has open
  call your server as that visitor and read the replies.
- **`content-type: application/json` is required on POST.** This is a CSRF
  control: a cross-origin `<form>` cannot send that header without a preflight,
  which CORS then gates.
- **A 4 MB body cap** (`maxBodyBytes`), checked before the body is buffered and
  after `requireAdmin` — so a refused caller cannot make the process allocate.
- **Error bodies carry `error.message`, never a stack.** The message is
  forwarded because for an `unsupported` compose it is the only explanation of
  why the approved data cannot answer the question.

`planProviders` is required for planning, and `providerId` is optional: when
omitted, the server uses the first configured provider. An entry may be a model
(`{id, apiKeyEnv, model}`) or a script you supply (`{id, plans}`), which is how
to exercise the pipeline without a model — the plans are the host's, and
`GET /api/providers` reports the entry as `model: "scripted"` so it can never be
mistaken for one.

With nothing configured, compose throws `PlanProviderNotConfiguredError`,
carrying a `wiring` report — published catalogs, capability count, components,
unrenderable capabilities, which providers hold credentials — also available on
its own as `describePlanningWiring(catalogId)` and `GET /api/planning-wiring`.
Construction permits incomplete planning wiring. Compose then refuses with a
report of what is missing, so a host can start while setup is in progress.

The browser must never supply a credential. `createProvider` is an advanced
escape hatch for a host that needs its own per-tenant provider routing; ordinary
integrations should not need it. The built-in OpenAI and Gemini adapters ask for
structured output on every call. If a provider rejects the schema they retry
once in plain JSON mode and do **not** remember the rejection, so one bad
response cannot flip every later compose in the process into unconstrained
planning. The cost is one extra HTTP call per attempt against a provider that
genuinely cannot take the schema; `ComposeMetrics` records which mode each plan
actually ran under.

`request` is passed straight to your `resolveSession`. When you use the handler
that is the fetch `Request` — so read headers with
`request.headers.get("authorization")`, not `request.headers.authorization`.
This package still never inspects a credential itself; it only passes the
request through to you.

### 2.1 System One: the fast path, with or without a language model

A `SystemOneProviderConfig` entry puts a small typed-decision model in front of
planning. It classifies the prompt against your catalog's capability ids and
purpose lines in about 200 ms; a confident single-capability prompt is then
planned from the catalog by rules, with no language model call. Everything else
goes to an optional `fallback` language model, or is refused with a reason.

```ts
planProviders: [
  {
    id: "system-one",
    url: "http://127.0.0.1:8000/v1/systemone", // your laya-serve endpoint
    model: "renderyes",                         // the fine-tune it serves
    // Optional. Without it the fast path is the whole planner: confident
    // prompts are answered, everything else is refused with a reason.
    fallback: { id: "openai", apiKeyEnv: "OPENAI_API_KEY", model: "gpt-5-mini" },
    // threshold: 0.85,        // 0.75 with no fallback, 0.85 with one
    // refusalThreshold: 0.98, // skip the fallback on a confident "none"
    // clarificationThreshold: 0.5, // no fallback only: ask between here and threshold"
    // timeoutMs: 3000,        // a timeout is low confidence, never an error
    // apiKeyEnv: "SYSTEM_ONE_TOKEN", // the NAME of a bearer token variable, for a hosted endpoint
    // shadow: true,           // measure first: the fallback answers, the decision is logged
    // keepWarmMs: 20_000,     // ping the model server so the first visitor after a lull is not a timeout
    // hostRules: { override, draft }, // your own corrections, recorded on every classify event
  },
],
```

What the decision endpoint receives is exactly the prompt, the advertised
capability ids with their purpose lines, and the model name. It never sees the
system prompt, a component, a field, a row, or an identity parameter. What it
returns is a choice and two confidences; it cannot name a value. Every value in
a fast-path plan comes from your catalog:

| the draft needs             | it is read from                                                                                                                                    |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| the component and slot      | the surface's single-slot component whose slot accepts the capability's output; a slot naming the data type wins over one accepting any collection |
| a filter value ("politics") | an `enum` the data-type schema declares on a field in `supports.sourceFilterFields` (else `filterFields`), including `items.enum` on a list field  |
| an argument value ("easy")  | an `enum` the capability's input schema declares                                                                                                   |
| a row count ("five")        | a `limit`-like integer argument, and `query.limit`, capped at the capability's ceiling                                                             |
| the sort                    | the first date-typed field in `supports.sortFields`, newest first unless the prompt says oldest                                                    |
| the heading                 | the visitor's own words                                                                                                                            |

So the fast path is as good as the catalog: **declare the values a visitor can
name** (section titles, difficulty levels, statuses) as enums on those fields
and arguments. A value the catalog does not declare is never guessed — the
prompt is deferred to the fallback or refused.

A declared list is read up to **200 values**
(`SYSTEM_ONE_MAX_DECLARED_VALUES`): the UN's member states, a country's
states, your categories. A visitor's words are matched against it by plain
code — whole words, in order, whatever the case, and the value goes into the
plan in your spelling — so the list costs no tokens and is sent to no model.
Where one declared value holds another, the longer one is what was named:
"West Virginia" filters by West Virginia, not by Virginia as well.
Two kinds of list are not read at all, not even in part, and give the fast
path no words for that field: a prompt naming one of its values is answered
without the filter, and "Germany and France" is refused as two asks.

- **A list longer than 200 values.** Narrow the enum to the values a visitor
  names, or plan that capability yourself with `hostRules.draft` (below).
- **A list of more than 32 codes** — most of its values a single run of at
  most three letters or digits, as ISO language (`it`, `as`, `is`), currency
  (`ALL`, `TOP`) and state (`IN`, `OR`, `ME`) codes are. Codes are ordinary
  words, and "show it as a table" is not a request for Italian. Declare
  names. A list of 32 values or fewer is read whatever it holds, as it always
  was, so a short list of codes carries exactly that risk.

An unread list is named once in the server log, the first time its capability
is planned — `[planner:<id>] <capability>: filter field "regions" declares
5000 values, more than the 200 System One reads; …` — because the failure is
otherwise quiet: a view with no filter looks like an answer.

(None of this is the limit on what a language model is shown: the planning
contract lists a scalar field's values as `allowedValues` only up to 32, and
that is unchanged.)

Prompts that never take the fast path, whatever the classifier says: repairs
and free-text clarification answers (they continue a conversation the language
model started), and any prompt that reads as an instruction override, an action
("vote", "subscribe", "delete"), someone else's records, the visitor's own
private data ("my saved articles"), live or external data ("weather tomorrow"),
or an identifier ("order #482"). With a `fallback`, a revision and a compound
prompt go to the language model too, which reads both better than rules do.

| the draft needs          | it is read from                                                                                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| a search term ("find …") | the visitor's own words, with the asking trimmed off, into a **required** string argument named `q`, `query`, `search`, `term(s)`, `keyword(s)` or `text` with no declared values          |
| the presentation         | "as a table" / "as a chart" in the prompt picks, among the components that accept the data, one whose id or description says table, grid, list, rows / chart, graph, bar, line, donut, pie |

**With no language model, four more things are answered by rules.** They came
from running two sites with no model key at all, and they are what a visitor
does after the first view:

- **A typed refinement adds a panel.** "and the top tags" typed under a view is
  decided like a fresh prompt and its panel is appended to the view on screen,
  with ids renumbered past the plan's own. The view is bounded by the surface's
  `maxComponents` (four when it declares none); the oldest panel is dropped
  first, and its request with it. A plan that binds a composition or a join is
  not one the rules can add to, and such a revision is refused with a reason.
- **"As a table" re-renders the last panel.** A revision that names only a
  presentation makes no decision call: the last panel's request is kept and the
  panel is rendered by another component the surface offers for the same data
  (a chart to a breakdown table, a table back to a chart). The surface must
  offer such a component; when it does not, the refusal says so.
- **A compound prompt is split.** "python questions and the top tags" is split
  at its conjunction (and the commas of a list joined by one) into two or three
  parts of at least two words, each decided on its own. When every part is
  confident and draftable, the view is one panel per part; when any part is
  not, the whole prompt is refused as compound, never half-answered.
- **A capability with no value asks.** When the decision names a capability
  whose required argument the prompt does not supply ("top answerers" with no
  tag named), the visitor gets the same two-to-four-chip question as the
  uncertain band, built from the other capabilities, rather than a refusal.

Each is recorded on the `classify` event: `stage: "revision"`, reason
`presentation`, reason `compound-by-parts` with `parts`, path `clarify` with
reason `no-draft`.

**Keep the model server warm** with `keepWarmMs`. A small model server cools
between visitors, and a cold decision exceeds `timeoutMs` and reads as low
confidence; on a 2-vCPU box the first decision after a pause measured seven
seconds. The provider pings the endpoint with a two-word prompt on that
interval, skipping a tick while a real decision is in flight, and the timer
never keeps the process alive.

**Host rules** are where you correct the decision model on your own vocabulary
without touching this package. Every site that ran the fast path for a while
found two or three confusions — a trend word read as a list, a search
capability soaking up short prompts that name a tag — and the fix belongs
beside your catalog:

```ts
hostRules: {
  // Send a prompt where you know it goes. Called once per decision, before
  // the thresholds; return undefined to leave the decision alone. The id must
  // be advertised, and a guard (an action, an identifier) still wins.
  override: ({ prompt, decision, capabilityIds }) =>
    decision.capabilityId === "pulse.questions.search" && prompt.split(/\s+/).length <= 5
      ? { capabilityId: "pulse.questions.list", reason: "tag-list-not-search" }
      : undefined,
  // Plan a capability yourself when the catalog's rules cannot derive a value
  // (a tag from a word the catalog does not declare). Same validation as any
  // draft; return undefined to use the catalog rules.
  draft: ({ prompt, capabilityId, surfaceId }) => undefined,
  // Decline what your site knows is out of scope, in your own words. The
  // generic guards know weather, prices and the like; only you know that
  // "salary" has no answer here. Final, fallback or not.
  refuse: ({ prompt }) =>
    /\b(salary|salaries|jobs?)\b/i.test(prompt)
      ? { reason: "jobs-and-pay", message: "This dashboard has no salary or job data." }
      : undefined,
},
```

An override lands on the `classify` event as reason `host-override` with your
`reason` under `hostRule`, beside the model's own pick, so a rule that fires too
often is visible in the same place a threshold is; a refusal lands as reason
`host-refusal` the same way.

One more rule the draft applies on its own: a capability that takes the
visitor's words as a required search argument is exempt from the compound
guard, because a pasted title ("Updated and Deployed, but…") is one search
however many conjunctions it holds.

**Measure before trusting.** `shadow: true` (requires `fallback`) sends every
prompt to the language model and records the decision beside it: `onModelCall`
receives a `classify` event under the same trace id as the `plan` event, with
the choice, confidences, the path the rules would have taken, and whether the
language model agreed. Watch the agreement rate at your threshold, then drop
`shadow`.

**No language model at all** is a supported configuration: omit `fallback`.
`GET /api/providers` reports the entry as `system-one:<model>` (or
`system-one:<model>+<fallback model>`), never as a language model.

**The uncertain band asks instead of refusing** in that configuration. A
decision with confidence at or above `clarificationThreshold` (default 0.5)
and below `threshold` comes back as a clarification — `kind:
"needs-clarification"` with a fixed question and two to four `candidates`,
each `{ capabilityId, label }` — rather than as an `unsupported` refusal. The
candidates are read from your catalog, never generated: the classifier's pick
first, then capabilities whose purpose line or declared enum values share a
word with the prompt (or that the endpoint's own probabilities rank above
0.1), labelled with the first clause of their purpose line. `@renderyes/react`
renders them as chips under the question with a "None of these — show me the
full site" link, and a pick composes the same prompt again with `capabilityId`
set; that compose builds the view from the catalog with **no model call** and
asks nothing further. Below `clarificationThreshold` the prompt is refused as
before; set `clarificationThreshold` to `threshold` or above to turn the
question off. With a `fallback` the band goes to the language model and this
never fires. Both halves land on the `classify` event: path `clarify` with
`candidateIds` when chips are shown, reason `chosen` with
`chosenCapabilityId` when one is picked — count the two to learn whether the
band is earning its place.

The model server is yours to run and keep warm; a cold call exceeds
`timeoutMs` and is treated as low confidence. Every fast-path draft goes
through the same schema and catalog validation a model draft does, and reports
zero model calls in `ComposeMetrics`.

#### Self-hosting the model

The model server is a container you run next to your host:
[`deploy/system-one/`](https://github.com/mozilor-technologies/RenderYes/tree/main/deploy/system-one)
holds a `Dockerfile` for `laya-serve` on CPU, a `docker-compose.yml` that runs
it beside a host service with a memory limit and a health check, and a README
with the request shape, measured memory and latency, the thresholds to set, and
the licences. The checkpoint is not in the image: you mount it at
`/models/renderyes`, and the container is healthy only once it answers a real
classification request. Point `url` at
`http://system-one:8000/v1/systemone` (the compose service name) with
`model: "renderyes"`, and set `apiKeyEnv` if you turned on `LAYA_API_KEY`.
Fine-tuning the checkpoint on your own prompts is optional and covered by
[`deploy/system-one/TRAINING.md`](https://github.com/mozilor-technologies/RenderYes/blob/main/deploy/system-one/TRAINING.md);
run `shadow: true` first to find out whether you need it.

### 2.2 Surviving a restart

The registries are in-memory and have to be: a published capability holds a live
executor closure, and those are not serializable. What _is_ persistable is the
publish input, and replaying it at boot calls the same function with the same
argument. There is no separate restoration implementation.

Set `catalogStore` and the package does the write-through. `createFileCatalogStore`
(from `@renderyes/server/node`) stores one JSON file per catalog, which an
operator can list, diff, and delete by hand.

Then call `restorePublishedCatalogs()` **once at boot, before you start
serving**. A store's `list` is async, so restoration cannot happen inside the
synchronous `createViewServer` factory. If restoration is omitted, the "no
published catalog" error says so explicitly while a store is configured
and no restore has run.

```ts
const restored = await renderYesServer.restorePublishedCatalogs();
for (const failure of restored.failures) {
  console.error(
    `Could not restore ${failure.kind} catalog "${failure.id}": ${failure.reason}`,
  );
}
```

A record that no longer validates is reported, not thrown: one stale catalog
should not stop the process from starting and serving the others.

### 2.3 Pasted prompts and the visitor's website address

Visitors paste: a developer's note, a forwarded email. Two settings are for a
site whose visitors do. Both follow the decision in
[`PRODUCT.md`](https://github.com/mozilor-technologies/RenderYes/blob/main/docs/PRODUCT.md#pasted-text-prompt-length-and-values-read-from-a-prompt-2026-11-09):
pasted text is untrusted input, a longer limit is the site's choice, and
identifiers are read by code, never by the model.

**A longer prompt.** `maxPromptLength` raises (or lowers) the 2,000-character
ceiling. The check runs before any provider is called. What a raise costs is in
§6.

**The visitor's website address.** With `promptExtraction`, the server reads the
one website the prompt names and returns it, validated, as `extracted` on a
successful compose or reopen:

```ts
const renderYes = createViewServer({
  host,
  resolveSession,
  maxPromptLength: 6000,
  // Skip your own domain: "I read on cookieyes.com that…" is not their site.
  promptExtraction: { websiteAddress: { ignoreHosts: ["cookieyes.com"] } },
});
```

"Store is candlecraft.example on Shopify" yields
`{ websiteAddress: "https://candlecraft.example" }`. The reader is
`extractWebsiteAddress` from `@renderyes/core` (re-exported by
`@renderyes/server`), and what it keeps is deliberately narrow:

- the origin only, never a path, query or fragment, which can carry a token or
  text written to steer a model;
- `http:` and `https:` only, so `javascript:`, `data:` and every other scheme
  yield nothing;
- nothing from a token with an `@` in it, so an email address or a URL with
  credentials yields nothing;
- no IP literal, `localhost`, `.local` or single-label host;
- nothing at all when the prompt names two different sites (one host with and
  without `www.` counts as one).

Validated is not verified. The address is the visitor's claim, checked for form
only. It says nothing about who owns the site, so pre-fill a field the visitor
can see and correct; never act on that site without them confirming.

The value never enters the plan, a component's props, the planner's contract,
`onComposeMetrics` or `onModelCall`. A model that writes an address into its
plan does not set it. It is re-read from the prompt on every compose and reopen
and never stored. A reopened saved view reads the prompt it was saved with, which
for a revised view is the revision's ("only the EU laws"), so a site named only
in the first prompt is not there after a reopen.

In the browser, `useViewCompose().extracted` holds it, re-checked on arrival. A
component the host registers can read it for its own handover link:

```tsx
import { useViewCompose } from "@renderyes/react";

function InstallGuide({ guide }: { guide?: { platform: string } }) {
  const { extracted } = useViewCompose();
  const setup = new URL("/setup", location.origin);
  if (guide) setup.searchParams.set("platform", guide.platform);
  if (extracted.websiteAddress) setup.searchParams.set("site", extracted.websiteAddress);
  return <a href={setup.toString()}>Continue to setup</a>;
}
```

Carry it on its own. A query string ends up in logs, history and `Referer`
headers, so never put the address there beside anything personal (an email, a
name, an account id). If the handover needs those too, send them in a `POST`
body or keep them server-side.

## 3. Approve catalogs (one-time, per host, per catalog change)

The review UI — `npx @renderyes/catalog-review`, or `apps/catalog-review` in
this repository — is the tool a host runs locally to turn their OpenAPI or
GraphQL schema into an approved capability catalog, then publish it to
`POST /api/catalog`. This step is required before `/api/compose` has anything
to execute — publishing is what turns an approved catalog into an executable
runtime + a planner-safe manifest.

For an OpenAPI-bound catalog, the publish payload accepts:

```ts
{
  catalog: CapabilityCatalog,       // from the review UI's "Download catalog"
  bindings: Record<string, Binding>, // from the review UI's "Download server bindings"
  baseUrl?: string,                  // where the approved operations actually live
  credentialId?: string,             // an id YOU declared in upstreamCredentials
}
```

`credentialId` is an opaque key the host declares up front when constructing
the server:

```ts
createViewServer({
  upstreamCredentials: { "support-api": "SUPPORT_API_TOKEN" },
  allowedUpstreamOrigins: ["https://api.internal.example"],
  // ...
});
```

The publish call may only reference `"support-api"`. It cannot name an
environment variable, so it cannot reach any other secret in the process.
Unrecognised ids are rejected. The token is read from
`process.env` per request, so rotating it takes effect without republishing.

`allowedUpstreamOrigins` bounds where a capability may live. Comparison uses
the parsed scheme, host, and port together; string prefixes are not used.

**It fails closed.** An absent or empty list rejects every destination, so a
host must name its origins even when the only capability server is its own
process (`["http://127.0.0.1:4173"]`). This is required configuration, not an
optional hardening step: a catalog names _where_ a capability lives, so
without the list whoever can publish also chooses where this process makes
authenticated outbound requests.

The gate covers three places a destination can be named, not just `baseUrl`:

| Named in                | Why it needs checking                                                                                     |
| ----------------------- | --------------------------------------------------------------------------------------------------------- |
| `baseUrl`               | the obvious one                                                                                           |
| a binding's `serverUrl` | `serverUrl ?? baseUrl` — it replaces the base outright                                                    |
| a binding's `path`      | `new URL(path, base)` discards `base` when `path` is absolute or protocol-relative, so those are rejected |

A GraphQL `endpoint` is re-checked again at execution time, immediately before
credentials are attached. Narrowing the list immediately revokes matching
requests from an already-published catalog.

`resolveHeaders` receives `endpoint` and `destinationOrigin` so a host can
vary credentials by destination. Use it: "allowed to call" and "trusted with
the visitor's own credential" are different questions, and only the host can
answer the second. Forwarding a caller's token to every destination a catalog
can name hands the publisher a say in where that token goes.

### Authenticate the publish routes

Publication decides where this process sends credentials, so the routes that
accept it need a deployment credential of their own. That is what
`requireAdmin` is (§2) — the handler will not compile without it, and the one
check covers every admin route.

This is not a user role. Even where `hasPermission` is real, "may use the
product" and "may redirect the server's outbound requests" are different
authorities. Compare a shared secret with `timingSafeEqual`, length-checked
first (it throws on a length mismatch), and treat an unset secret as a decision
you have not made — refuse, or accept only from loopback, but do it knowingly.

> The payload names a credential by `credentialId`; it never accepts an
> environment variable name. Resolving one by name would let anyone who could
> reach the route have any secret in the process sent as a bearer token to a URL
> they also chose.

For a GraphQL-bound catalog, the payload shape is different: `bindingKind`
must be set explicitly. The binding map contains keyed GraphQL operations.

```ts
{
  bindingKind: "graphql",
  catalog: CapabilityCatalog,
  bindings: Record<string, GraphQlOperationBinding>,
  endpoint: string,                  // the GraphQL endpoint; validated as an http(s) URL
  schema: string | object,           // SDL text, or an introspection JSON result
}
```

GraphQL publication also requires the host to have configured `graphql` (with
`resolveProvenance`, and optionally `resolveHeaders`/`fetchImpl`) on
`createViewServer` — without it, `publishReviewedCatalog` rejects a
`bindingKind: "graphql"` payload outright.

The UI catalog is published the same way, from `toSiteManifest(site)` — see
step 4.

## 4. Frontend: write components in a folder and mount the provider

One file per component, each declaring its own contract next to the component
it describes. [`AUTHORING_VIEWS.md`](AUTHORING_VIEWS.md) is the full contract —
hand that to whoever is writing the components. The short version:

```tsx
// src/renderyes/views/report-card.view.tsx
import { defineView, type ViewProps } from "@renderyes/react";

export const spec = defineView({
  id: "ReportCard",
  description: "Shows one agent report with its status and total count.",
  dataSlots: {
    report: { accepts: [{ dataTypeId: "AgentReport", shapes: ["entity"] }] },
  },
});

export default function ReportCard({ report, state, sources }: ViewProps<typeof spec>) {
  // …
}
```

The folder is registered in one call. Nothing lists the components, so adding
one is adding a file:

```tsx
// src/renderyes/views/index.ts
import { ingestViews } from "@renderyes/react";

export const components = ingestViews(import.meta.glob("./*.view.tsx", { eager: true }));
```

```tsx
import { ViewProvider, ViewLauncher } from "@renderyes/react";
import { components } from "./renderyes/views";

function App() {
  return (
    <ViewProvider
      config={{
        serviceUrl: "https://your-renderyes-service.example.com",
        catalogId: "bharat-times", // must match what you published in step 3
        components,
      }}
    >
      {/* the rest of your existing app, unchanged */}
      <ViewLauncher label="Ask" />
    </ViewProvider>
  );
}
```

`ingestViews` takes the record produced by a bundler's glob; it performs no
filesystem globbing because the syntax is bundler-specific. `defineHostComponent` is the
lower-level call it's built on, for a component that can't be one file with one
default export — a component built by a factory, or one whose contract is
computed at startup.

**Actions.** A view can carry what a visitor does from it — a confirm, an
approval, a "check again" — back to the host. Declare the names on the spec,
raise one from inside the component with `useViewAction`, and receive it on
the provider (or on a `ViewSurface`, when a host keeps several on screen):

```tsx
export const spec = defineView({
  id: "SetupPreview",
  description: "The setup as understood, with a confirm button.",
  dataSlots: { draft: { accepts: [{ shape: "record" }] } },
  actions: { confirm: { description: "The visitor confirms this exact draft." } },
});

export default function SetupPreview({ draft }: ViewProps<typeof spec, { draft: Draft }>) {
  const act = useViewAction();
  return <button onClick={() => act("confirm", { draftId: draft.id })}>Confirm</button>;
}

<ViewProvider config={{ ..., onAction: (action) => host.press(action) }}>
```

The host receives `{ name, surfaceId, sourceComponentId, timestamp, context }`:
which surface, which plan node, and whatever the component attached. Declared
this way, what the action does is the host page's to decide and to run. The
planner never sets or calls an action, and a name the component raises without
declaring is dropped with a console warning. The declared actions are published
with the UI catalog, so the catalog says what each component can do and a
change to them changes the registration fingerprint.

**Actions the service runs.** A press can also run a write the host registered
in the capability catalog, with the same gates a read has. Register the action
beside the reads — in code, because the write is the host's own function:

```ts
import { compileActions, defineAction } from "@renderyes/capability-catalog/server";

const actions = compileActions([
  defineAction({
    id: "setup.confirm",
    version: "1.0.0",
    purpose: "Confirm this setup, so the emailed link applies it.",
    inputSchema: z.strictObject({ draftId: z.string() }),
    outputSchema: z.strictObject({ status: z.literal("confirmed") }),
    requiredSessionKeys: ["visitorId"],
    sourceIds: ["drafts"],
    policy: { authentication: "session", confirm: true },
    execute: async ({ draftId }, { identity }) => {
      await drafts.confirm(draftId, identity.visitorId as string);
      return { ok: true, data: { status: "confirmed" } };
    },
  }),
]);

// The descriptors travel in the published catalog, hashed like a read's;
// the runtimes stay in the server's config.
await renderYesServer.publishReviewedCatalog({
  catalog: { ...compiled.catalog, actions: actions.descriptors },
  bindings,
});
const renderYesServer = createViewServer({
  ...,
  actionRuntimes: actions.runtimes,
  host: { ..., auditAction: (event) => auditLog.write(event) },
});
```

Then say which press runs it, on the component:

```ts
actions: { confirm: { description: "The visitor confirms this exact draft.", runs: "setup.confirm" } },
```

**Or bind it from the API description, with no code.** A host whose API is
described in OpenAPI names the state-changing operation in the same review
that imports the reads, decides which fields a visitor may send, who may press
it and whether it confirms, and the binding becomes the runtime:

```ts
import {
  createOpenApiCatalogInventory,
  compileApprovedOpenApiCatalog,
  listOpenApiActionCandidates,
  draftOpenApiActionSelections,
} from "@renderyes/capability-catalog/openapi";

// Optional: let the effect classifier draft the list of writes to review.
const drafts = draftOpenApiActionSelections({
  candidates: listOpenApiActionCandidates(document),
  classifications, // from classifyOperationEffects, or POST /api/classify-operations
});

const inventory = createOpenApiCatalogInventory({
  document,
  catalog,
  source,
  operations,
  actions: [
    { operationId: "bookRoom", actionId: "rooms.book", requiredSessionKeys: ["guestId"] },
  ],
});
const compiled = compileApprovedOpenApiCatalog(document, inventory, {
  ...decisions,
  actions: [
    {
      actionId: "rooms.book",
      approvedVisitorParameters: ["roomId", "body.nights"],
      approvedOutputFields: ["bookingId"],
      policy: { authentication: "session", confirm: true },
    },
  ],
});
await renderYesServer.publishReviewedCatalog({
  catalog: compiled.catalog,
  bindings: Object.fromEntries(compiled.bindings),
  actionBindings: Object.fromEntries(compiled.actionBindings),
  baseUrl,
  credentialId,
});
```

A bound action calls the operation once, never retried, with the reads'
base URL, credential and origin allowlist; only the approved parameters go
up, and the response is validated against the approved fields on the way
back. A runtime in `actionRuntimes` for the same id outranks the binding.
`POST`, `PUT`, `PATCH` and `DELETE` can be bound; a `204` answers with the
empty object. Naming an action changes the review hash, so an old decisions
file does not bind to a review that gained a write.

The press now goes to `POST /api/actions` before the host's `onAction` sees
it, and `act()` resolves to what the service answered:

```tsx
const outcome = await act("confirm", { draftId: draft.id });
if (outcome.status === "confirm") {
  // Show outcome.confirmation.purpose and a yes button, then:
  await act(
    "confirm",
    { draftId: draft.id },
    { confirmation: outcome.confirmation.token },
  );
}
```

What the service checks, in order, before the host's `execute` runs: the
published UI catalog wires this component and name to this action
(`ACTION_NOT_DECLARED` otherwise); the session resolves and, for
`authentication: "session"`, is signed in; every `requiredPermissions` entry
holds; every `requiredSessionKeys` value resolves from the session — the input
can never name one; the input matches the declared schema; the host's
`allowExecution` does not veto — and a veto may answer
`{ allowed: false, code: "STEP_NOT_REACHED", reason }` instead of `false`, in
which case the visitor is told that code and reason rather than "rate
limited". A `confirm: true` policy answers the first
press with `status: "confirmation-required"` and a single-use token bound to
this visitor (`resolveViewOwner` is required) and this exact input, valid for
ten minutes; only the second press, carrying it, runs. Every run, refusal and
failure is reported to `host.auditAction` with the validated input and the
resolved identity, and awaited — a host with no `auditAction` gets
`CONFIGURATION_ERROR` instead of an unaudited write. The browser receives one
visitor-safe sentence per failure code; the host's own error text goes only to
the audit line.

The planner is not involved at any point. The manifest a model reads carries
no actions and a plan cannot name one, so no prompt — typed or injected — can
trigger a write.

That's the entire frontend integration. `ViewLauncher` renders a
floating button inside a Shadow DOM boundary (`IsolatedView`) so host CSS
can't break it and its styles can't leak onto the host page; clicking it
POSTs `{ catalogId, prompt }` to `${serviceUrl}/api/compose` and renders
whatever components come back through `ViewSurface`.

To publish the matching UI catalog, assemble a site from the same components and
export its manifest, using `defineSite`/`defineSurface`/`toSiteManifest` from
`@renderyes/site-sdk` directly (install it alongside `@renderyes/react` — it
is not re-exported beyond `defineProps`/`field`).

This runs as a build script, which has no bundler to glob with, so it reads the
same folder from the filesystem. Run it under a loader that handles TSX, e.g.
`tsx scripts/emit-ui-catalog.ts`:

```ts
import { ingestViewDirectory } from "@renderyes/react/ingest-fs";
import { defineSite, defineSurface, toSiteManifest } from "@renderyes/site-sdk";

const components = await ingestViewDirectory(
  new URL("../src/renderyes/views/", import.meta.url),
);

const site = defineSite({
  id: "bharat-times",
  name: "The Bharat Times",
  version: "1.0.0",
  catalogId: "https://your-host.example.com/renderyes/catalog.json",
  components: components.map((registered) => registered.definition),
  surfaces: [
    defineSurface({
      id: "main",
      description: "Main surface.",
      componentIds: components.map((registered) => registered.definition.id),
      maxComponents: 6,
    }),
  ],
});

// POST { manifest: toSiteManifest(site) } to /api/ui-catalog once, whenever
// the component set changes.
```

Both sides enumerate the same folder, so the published catalog cannot claim a
component the app can't render, or omit one it can. Getting that wrong is
unpleasant to debug: the symptom is a planner that appears to ignore a
component, when the component was never in the catalog it was choosing from.

After publishing, `GET /api/coverage?catalogId=<id>` reports every data type in
the capability catalog and which components can render it. Anything with
`unrenderable: true` is a capability the planner can select and then have nothing
to draw with — that report is the fastest way to find the next component worth
writing.

### Letting a model read the user's own data

By default a model only plans: it never sees a row. To let one explain a
result in words ("which of my cookies are uncategorised?"), mark the
capability **model-readable** in the catalog and flag the fields that must never
reach a model:

```ts
// In the reviewed catalog, before publishing:
capability.policy.modelReadable = { maximumRows: 50, maximumCharacters: 12_000 };
dataType.fields.visitorIp = { label: "Visitor IP", semanticType: "text", sensitive: true };
```

An OpenAPI review sets both without code. In the review app, each operation has
a **Let the AI read this data** switch, off until the reviewer turns it on, and
a **Sensitive** checkbox on every approved field. Fields whose name or format
looks personal or secret (an email, a phone number, an IP address, a token) are
ticked to begin with. The same decision in the decisions file:

```json
{
  "capabilityId": "cookies.list",
  "approvedVisitorParameters": [],
  "approvedOutputFields": ["name", "category", "duration", "visitorIp"],
  "sensitiveFields": ["visitorIp"],
  "policy": { "authentication": "session", "modelReadable": { "maximumRows": 50 } }
}
```

`sensitiveFields` must name approved output fields. The inventory marks each
field it would suggest with `suggestSensitive`, and compiling a model-readable
operation that leaves one unmarked adds a warning to `issues`; it does not block,
because the pattern is a guess and the decision is the reviewer's. A data type
shared by several operations treats a field as sensitive if any of them says so.

Then, server-side — an agent, or your own explain step — read a request's rows
for the signed-in visitor and hand them to your model:

```ts
const read = await renderYesServer.readForModel({
  catalogId: "consent",
  capabilityId: "cookies.list",
  query: { filter: { combine: "all", conditions: [{ field: "category", operator: "eq", value: "uncategorised" }] } },
  request, // the visitor's request: the session is resolved from it, as in a compose
});
if (read.ok) {
  const answer = await yourModel(`${read.modelText}\n\nQuestion: ${question}`);
  const { grounded, unsupported } = checkGroundedNumbers(answer, read.rows);
}
```

What the model receives is decided by code:

- Only the data type's **declared** fields, never one marked `sensitive`. The
  rows are rebuilt from that list, so a key your API returns that the catalog
  never declared does not ride along.
- Only the signed-in visitor's own rows: identity is injected from the session
  exactly as in a compose, and a `params` key naming a session key is refused
  (`IDENTITY_IN_PARAMS`). The executor's usual gates apply — authentication,
  permissions, the host veto, params and query validation.
- A query held to that same list. Naming a field is a way to read it ("count
  the rows whose email is x" answers one or zero), so a filter, sort, grouping,
  aggregate or projection may name only a declared, non-sensitive field:
  a `sensitive` one is refused with `SENSITIVE_FIELD_IN_QUERY`, even if it is
  listed as filterable, and anything else with `UNDECLARED_FIELD_IN_QUERY`. A
  sort or projection may also name a column the same query computes. A
  grouped or aggregated query is handed to the model as its group keys and one
  column per aggregate, computed by code: ask for
  `{ groupBy: ["category"], aggregates: [{ op: "count", as: "cookies" }] }` and
  the model gets the counts instead of working them out.
- At most `maximumRows` rows (default 20) and `maximumCharacters` characters
  (default 8,000); `truncated` says when the caps or the source cut it short.
- As `modelText`: one quoted block, preceded by a line telling the model it is
  data, not instructions. Text inside a record cannot close the block.

A capability without `modelReadable` answers `NOT_MODEL_READABLE`, and so does
an unknown id. `listModelReadable(catalogId)` lists what may be read, with the
fields and caps, for describing it to a model as a tool. `checkGroundedNumbers`
is a heuristic: it flags any number in the explanation that no row value
accounts for, including figures the model derived. It cannot tell a right
number from a wrong one that is also in the rows — "which lasts longest?" can
be answered with a real but smaller value — so answer superlatives and totals
with a query (`sort` plus `limit: 1`, or an aggregate) and let the model only
phrase the result.

`readForModel` is not gated by `allowCompose`: that hook bounds what a compose
spends on model calls, and a read makes none. It has no visitor route; your own
code decides when to call it, so rate-limit the endpoint you call it from.
`host.allowExecution` still applies to the read.

Turning a capability model-readable sends that visitor's rows to your model
provider. Check its retention and training terms and say so in your privacy
policy: that is the reason it is off by default (`docs/PRODUCT.md`,
2026-12-14).

## 5. Verify end to end

`packages/server/test/server.test.mjs`, in the source repository, is a runnable
from-scratch example:
publish a capability catalog against a real local HTTP server, publish a UI
catalog, call `composeAgainstPublishedCatalogs`, assert the resulting A2UI
messages contain the real executed data. Use it as a template for a host's
own integration test — swap the fixture catalog/component for the host's
real one.

```bash
pnpm --filter @renderyes/server test   # from a checkout of this repository
```

## 6. Cost and accuracy controls

Two things reduce per-prompt cost without the host configuring anything, and one
the host opts into.

**Automatic: surface-scoped capabilities.** A capability no component on the
surface can accept could never be bound, so it is dropped from the contract
before the model sees it. This is derived from your registrations by
`scopeManifestToSurface` (site-sdk), reusing the same acceptance matcher that
validates plans afterwards — it can never exclude something validation would
have accepted. On a synthetic catalog of 40 approved operations against a
2-component surface, this narrows the advertised set to 6, the prompt by ~84%,
and the enforced JSON Schema from ~159 KB to ~25 KB. The schema shrinking is the
more important half: a large `oneOf` is where smaller, cheaper models fail.

Pass `scopeCapabilitiesToSurface: false` to `createPlanContract` to advertise
everything — useful only to check whether a "no plan found" result is a scoping
problem, and `getCoverageReport` is usually the better answer to that question.

**Automatic: compiled contract reuse.** `composeDataPlan` caches the built
contract and its compiled Ajv validator per (manifest, site, surface), keyed on
object identity. Nothing to configure — but note the consequence: a host that
rebuilds its planner manifest object on every request gets no reuse. Hold one
registered object per published catalog, which is what `publishReviewedCatalog`
already does.

**Opt in: the plan cache.** Supply `planCache` to `createViewServer` to
skip the model call when the same prompt arrives again for the same surface:

```js
import { createViewServer, createMemoryPlanCache } from "@renderyes/server";

const renderYes = createViewServer({
  host,
  resolveSession,
  planCache: createMemoryPlanCache({ maxEntries: 500, ttlMs: 15 * 60 * 1000 }),
});
```

It caches a **plan**, not a response. A plan names a capability, its params, and
a component; every row is still fetched on the request, so a hit can never serve
stale data. And because the planner never sees identity, a plan is
visitor-independent — which is what makes the hit rate worth having, since two
visitors asking the same question legitimately share one plan. A hit still gets
a fresh `planId`, so saved views are never conflated.

Plan caching is off unless you supply it because cached plans can be shared
across visitors. The compose response reports
`cached: true | false` so you can instrument the hit rate. Pass your own object
implementing `PlanCache` (`get`/`set`) to back it with Redis or similar.

**Opt in: a longer prompt ceiling, at a cost.** `maxPromptLength` (default
2,000 characters) is the most direct cost lever a visitor has, which is why only
the site can move it. Every character of the prompt is sent to the language
model on every planning attempt, and a compose makes up to three (one, plus up
to two repairs). Measured on the CookieYes demo with gpt-4o, a 56-character
prompt cost 3,383 input tokens and a 270-character pasted note 3,432: about
4.4 characters per token on top of a ~3,400-token contract. So:

| Ceiling         | Prompt tokens, worst case | Per attempt, vs. that contract | Worst case per compose (3 attempts) |
| --------------- | ------------------------: | -----------------------------: | ----------------------------------: |
| 2,000 (default) |                      ~450 |                           +13% |                       ~11,600 input |
| 6,000           |                    ~1,400 |                           +40% |                       ~14,300 input |
| 20,000          |                    ~4,500 |                          +130% |                       ~23,800 input |

A smaller contract makes the paste a larger share. Pair a raise with
`allowCompose`, which bounds how many composes a visitor can run at all.

System One reads less than that, at any ceiling. The shipped checkpoint has a
512-token input window shared by the prompt and the catalog's purpose lines. On
the CookieYes demo, a neutral paste with the question at the end was answered on
the fast path at 945 characters. From about 1,800 characters on, the classifier
no longer saw the question and answered `none`, with the same confidence at
1,805, 5,245 and 17,285 characters. That is under the 2,000 default, so a
forwarded email can reach it with no configuration change. It is the safe
failure: with a fallback the prompt goes to the language model, which reads all
of it, and without one it is refused. A model-only site whose visitors paste
should expect long pastes to be refused unless the ask comes first. Guards read
the whole prompt, whatever its length: an instruction or an action verb anywhere
in a paste routes it away from the fast path.

A prompt over the ceiling is a `400` with `kind: "prompt-too-long"` (on the
stream, a `RUN_ERROR` of that kind), and `useViewCompose` tells the visitor to
keep the part they want answered, with the site's limit. Every other refusal
before planning says the opposite, that it is not about their question.

**Prompt shape examples.** The system prompt includes worked examples of the
required output shape by default. Their ids are placeholders, not catalog ids.
Pass `includeShapeExamples: false` to `createPlanContract` to omit
them, for example in a controlled evaluation. Their effect on first-attempt
validity has not been established.

## 7. Keeping a view: save, reopen, refine, revise

Everything so far produces a view and forgets it. These four capabilities let a
visitor keep one, adjust it, and come back to it.

### Saved views

Two config options, both required together:

```ts
createViewServer({
  // Process-local and lost on restart. A host whose visitors expect to come
  // back to a view needs a durable implementation of the same interface.
  viewStore: createMemoryViewStore(),
  // Derives the opaque key a view is filed under. No default is provided on
  // purpose: guessing an identity here would be guessing who may read a saved
  // view, and a wrong guess (a shared constant for anonymous visitors, say)
  // makes every saved view world-readable.
  resolveViewOwner: (session) => session.userId,
  // ...
});
```

| Method                                                     | Purpose                                                                                                                                                 |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `saveComposedView({ catalogId, planId, label?, request })` | Persists an already-composed plan. Takes a `planId` from a prior compose, never a plan body — a caller cannot store a plan this server never validated. |
| `reopenSavedView({ viewId, request })`                     | Re-executes the saved plan and returns fresh A2UI messages.                                                                                             |
| `listSavedViews({ request })`                              | This owner's views, newest first. Carries no plan bodies.                                                                                               |
| `deleteSavedView({ viewId, request })`                     | `{ ok: false }` when the view is not this owner's.                                                                                                      |

**A view id is not an authorization.** Every read is filtered by owner key. An
owner mismatch returns "absent" to avoid disclosing that the id exists.

**Reopening replays the saved plan.** Rendered output is not stored, so a
reopened view shows current data. Two consequences worth knowing:
no fetched customer data sits in your view store, and a catalog that changed
since saving can make a stored plan unreplayable. `listSavedViews` reports
`stale: true` so the UI can explain the condition.

### Refinement — direct manipulation without a model call

`@renderyes/react` drives this for you. `useViewCompose()` keeps the
`planId` and exposes the lifecycle:

```tsx
const { submit, refine, planId, reset } = useViewCompose();

submit(); // compose a fresh view
submit({ revise: true }); // the prompt is a change to the current view
refine([
  { kind: "setSort", requestId: "r1", sort: [{ field: "amount", direction: "desc" }] },
]);
```

The UI opts into revision by passing `previousPlanId`. The hook cannot infer
the visitor's intent: after "show my
accounts", a visitor typing "show my holdings" usually means a new question,
while "only the ones over 500" means a change to what they are looking at.
Your UI knows which control they used.

`useViewCompose()` is safe to call from **your own registered components**, not
just from whatever renders the surface. The session lives in `ViewProvider`,
so a table that wants to sort by a column header reaches the same session the
visible surface came from:

```tsx
function TransactionTable({ rows }: { rows?: Row[] }) {
  const { refine } = useViewCompose();
  return (
    <table>
      <thead>
        <tr>
          <th
            onClick={() =>
              refine([
                {
                  kind: "setSort",
                  requestId: "r1",
                  sort: [{ field: "amount", direction: "desc" }],
                },
              ])
            }
          >
            Amount
          </th>
        </tr>
      </thead>
      {/* ... */}
    </table>
  );
}
```

A rejected refinement leaves the current view on screen and reports the
failure — the catalog refusing a sort field is a reason to say the sort did
not apply, not to take someone's table away.

Every successful `composeAgainstPublishedCatalogs`, `refineComposedView`, and
`reopenSavedView` returns the `planId` of the view it produced. That id is what
every follow-up takes, so a client keeps the one from its last successful
response and passes it back:

```ts
const composed = await composeAgainstPublishedCatalogs({ catalogId, prompt, request });
// composed.planId — hold this; refine, save, and revise all need it.
```

```ts
refineComposedView({
  catalogId,
  planId,
  operations: [
    {
      kind: "setSort",
      requestId: "r1",
      sort: [{ field: "createdAt", direction: "desc" }],
    },
  ],
  request,
});
```

Supported: `setSort`, `setFilter`, `clearFilter`, `setLimit`, `removeNode`,
`reorderNodes`, `setInput`.

`setInput { requestId, input: "param" | "filter", name, values }` sets one entry
of the view's `understood` summary (on the compose result, and in the data
model's `__renderyes` envelope) to a complete list of its declared values. The
server refuses any input the catalog declares no values for (identity and
session keys among them) and any value outside the declared list, then
validates the request's params against the capability's full input schema.

Sorting a table or moving a card is an ordinary interface action. Routing it
through the model would add a full composition and could return a different
arrangement. These actions are applied as plan edits instead.

The operation set is closed, and the refined plan is re-validated against the
approved catalog before executing, so a refinement can never introduce a
capability, component, or field the catalog did not already approve. Each
refinement returns a new `planId`, so it can be refined again or saved.

`ViewWorkspace` ships one refinement affordance of its own: on a multi-panel
view, each panel grows a grip — drag it, or focus it and press an arrow key —
that rearranges the panels. The move applies on screen immediately; a single
`reorderNodes` refinement then persists it in the background (rapid moves
coalesce into one write), so the arrangement survives a save and reopen. The
write re-executes the plan's data, so panels may refresh moments after a drop.
Like every plan-addressed call, this requires `resolveViewOwner` on the
server. A host that has not configured one should still mount
`<ViewWorkspace rearrange={false} />` to hide the unavailable control. These
calls fail with `kind: "visitor-identity-required"`, so a client
can tell "this site composes statelessly" from "that request failed".
`savedViews` and `rearrange` remain explicit feature switches so an unavailable
control does not have to fail once before disappearing. A revision resets the
arrangement because nodeIds are model-chosen labels with no
stability across re-plans. Building your own UI instead? The same behaviour is
`reorderPanels(nodeIds)` on `useViewCompose()`.

The second affordance is a × on each panel of a multi-panel view, which drops
that panel through one `removeNode` refinement. It exists because a visitor
who refines a view a few times ends up with a panel they no longer want, and
"remove the chart" typed into the prompt is an action verb the planner
rightly refuses. It is never offered on a single-panel view — the server
refuses to empty a view, since resetting is a different action than refining
— and `removePanels={false}` hides it under the same `resolveViewOwner` rule
as `rearrange`. In your own UI it is `refine([{ kind: "removeNode", nodeId }])`.

### Revision — a follow-up that changes the current view

Pass `previousPlanId` to compose and the prompt is interpreted in the context
of what is already on screen ("only the open ones"):

```ts
composeAgainstPublishedCatalogs({ catalogId, prompt, previousPlanId, request });
```

**Revisions bypass `planCache`.** The cache is keyed on prompt
text, but a revision's meaning depends on the plan it revises — the same words
against two different views are two different results, and serving one for the
other would hand a visitor someone else's layout.

Undo is left to the host: every compose and refinement returns a new `planId`
and the previous messages remain in hand. The client owns navigation history.

### Clarification

A compose can come back with a question. It happens when the approved
capabilities could answer the prompt in two or more materially different ways
and picking wrong would show the visitor something they did not ask for:

```ts
const { clarification, answerClarification, errorKind } = useViewCompose();

if (clarification) {
  // clarification.question, and clarification.options when the answer set is closed
}
```

`errorKind` is `"needs-clarification"` and `error` carries the question as
text, so a host that renders neither field still shows something true. **Do not
render it as an error.** A question means the catalog _can_ answer — reporting
it as a failure trains people to rephrase a prompt that was fine.

`answerClarification(answer)` sends the original prompt together with the
question and the answer, because the answer alone is not a request. It also
sets `answersClarification` on the compose, which removes the question branch
from the planner's contract for that call, making a second question impossible.

A question can also carry `candidates` — approved capabilities, each
`{ capabilityId, label }` — when a System One planner with no language model
was unsure which capability the prompt meant (section 2.1). The shipped parts
render those as chips; a host building its own surface answers with
`chooseCandidate(capabilityId)` instead of `answerClarification`, which sends
the original prompt with `capabilityId` beside it rather than a sentence, so
the server plans that capability with no model call. `options` carries the
same labels for a surface that renders strings only; answering one of those
as text goes through `answerClarification` and, with no language model
configured, is refused — the id is the model-free path. Pass `onExit` or
`fullSiteHref` to `ViewPage` to say where the chips' "show me the full site"
link goes; by default it is the page the visitor is on, which under the
launcher's dialog is the full site already.

A question can instead carry `input` — one required argument the visitor did
not state, with its declared values as `input.options` and the plan the server
is holding as `input.planId`. Nothing is fetched until it is answered.
`answerClarification(value)` with one of the options sends a `setInput`
refinement of that plan (`POST /api/refine`), so no model is called. The server
holds the plan only when it has a `resolveViewOwner`; without one the question
arrives without `input` and is answered as text.

Server-side the same thing is `{ kind: "needs-clarification", question,
options, candidates, input }` on the compose result, and `RUN_ERROR` with those
fields when streaming. Answering by capability is `capabilityId` on the
compose request (`POST /api/compose` body, or
`composeAgainstPublishedCatalogs({ capabilityId })`); the server rejects an id
the published catalog does not hold before anything is planned, and treats a
pick as the answer to the question, so no second question is possible. It
rides `RUN_ERROR` because `parseComposeEvent` drops frames whose type it does
not recognise: a third terminal event type would be invisible to every
existing client, which would then wait for a terminal event that never
arrived.

`ComposeMetrics.outcome` counts it separately from both success and failure. A
system that asks a question every time would otherwise look like one that never
fails.

## 8. Observability and limits

```ts
createViewServer({
  onComposeMetrics: (metrics) => log.write(JSON.stringify(metrics) + "\n"),
  // ...
});
```

Called once per compose, on success and failure alike. Reports `planMs` and
`dataMs` **separately** — model generation versus upstream fetching — plus
`inputTokens`, `outputTokens`, `modelCalls`, `capabilityCount`, `cached`,
`outcome`, `promptLength`, and `totalMs`.

The split identifies whether compose latency comes from model generation or
from the host's upstream API.

`modelCalls` is 2 when a provider rejected the structured schema and the call
retried in plain JSON mode — a real cost that is otherwise invisible.

**No prompt text and no fetched rows are included**, only shapes and durations,
so this can be piped to ordinary telemetry without routing visitor content or
customer data into it. A sink that throws is caught and logged; broken
telemetry cannot fail a working compose.

### Model-call tracing (Langfuse, or anything else)

`onComposeMetrics` answers "how long did that compose take". It does not show
you the individual model calls inside it, which is where the time actually
goes — a compose is one to three full-contract calls depending on how many
repair attempts the planner needed.

`onModelCall` fires once per model call:

```ts
createViewServer({
  onModelCall: (event) => log.write(JSON.stringify(event) + "\n"),
  // ...
});
```

Every call is covered — each planner repair attempt, the plan-only route, a
System One decision (`operation: "classify"`, with its `classification` block
and, in shadow mode, whether the language model agreed), and
any provider you supply yourself through `createProvider`. Instrumentation
sits at the single point all of those pass through, not inside the built-in
adapters, so a provider you wrote is traced exactly like the ones we ship.
Each event carries `traceId` (shared across a compose, so a repair loop reads
as one trace), `attempt`, `providerId`, `modelId`, `durationMs`, token counts,
and `httpCalls` — 2 when a structured-schema rejection forced a plain-JSON
retry inside one logical call.

**Sending traces to Langfuse.** There is no Langfuse SDK in this package, and
no OpenTelemetry dependency either. `createOtlpModelObserver` emits
OpenTelemetry GenAI-convention spans over OTLP/HTTP with JSON encoding, which
Langfuse ingests natively:

```ts
import { createViewServer, createOtlpModelObserver } from "@renderyes/server";

const tracing = createOtlpModelObserver({
  endpoint: "https://cloud.langfuse.com/api/public/otel/v1/traces",
  headers: {
    authorization:
      "Basic " +
      Buffer.from(
        `${process.env.LANGFUSE_PUBLIC_KEY}:${process.env.LANGFUSE_SECRET_KEY}`,
      ).toString("base64"),
    "x-langfuse-ingestion-version": "4",
  },
});

createViewServer({ onModelCall: tracing.observe /* ... */ });

// Spans are batched; flush before the process exits.
process.on("beforeExit", () => void tracing.flush());
```

Use `us.`, `jp.`, or `hipaa.cloud.langfuse.com` for other regions, or your own
origin when self-hosting.

**Nothing here is Langfuse-specific.** The spans follow the OpenTelemetry
GenAI semantic conventions (`gen_ai.system`, `gen_ai.request.model`,
`gen_ai.usage.input_tokens`, …), so pointing `endpoint` at an OpenTelemetry
Collector routes the same bytes to Datadog, Honeycomb, Grafana, or several at
once, with no change to this package or your code. Two non-standard
attributes are added — `renderyes.attempt` and `renderyes.http_calls` —
because the conventions have no field for them and they are what explain this
system's latency and cost.

Export is fire-and-forget: a tracing backend that is down, slow, or
misconfigured cannot fail a compose or delay a visitor, and an observer that
throws is caught and logged.

**The agent's turns, too.** `@renderyes/agent` takes the same observer as its
`onModelCall`: each model call of a conversation turn is a `chat` span, a turn
is one trace (`traceIdForTurn`), and the conversation is Langfuse's session.
`tracing.turn(record)` from the agent's `onTurn` adds the turn's outcome and
steps, and `tracing.annotate(...)` adds your own events to a turn's trace. The
agent's `captureModelPrompts` works like the server's below. See the agent's
README, "Tracing".

**Prompts are withheld by default.** `ModelCallEvent` carries no prompt or
completion text unless you set `captureModelPrompts: true`. Turning on
tracing must not quietly start shipping content to a third party: the user
prompt is the visitor's own words, and the system prompt contains your entire
catalog — capability descriptions, field names, component inventory. If you
have told anyone that data stays in your infrastructure, that flag is the
decision point. Enabling tracing does not enable content capture.

Six limits, all overridable:

| Limit                                       | Default    | Why                                                                                                                                                                                                                                                          |
| ------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ModelProviderConfig.timeoutMs`             | 60s        | Per model call. A stalled provider otherwise holds the request open indefinitely while tokens are still spent.                                                                                                                                               |
| `SystemOneProviderConfig.timeoutMs`         | 3s         | Per decision call. A warm decision takes about 200 ms; past this the model server is cold or absent, and the prompt takes the fallback or is refused.                                                                                                        |
| `ViewServerConfig.composeDeadlineMs`        | 45s        | Wall clock across the _whole_ request — planning and execution. This is the ceiling that actually bounds a compose; it is reported back on the envelope and on `RUN_STARTED`, allowing the client to derive its timeout. Refine and reopen draw from it too. |
| `ViewServerConfig.planDeadlineMs`           | 40s        | Wall clock across the planning phase, every repair attempt included. Clamped to sit inside `composeDeadlineMs`: the two cannot sum past the request.                                                                                                         |
| `ViewServerConfig.maxPromptLength`          | 2000 chars | A visitor-facing route forwards prompts to a model that bills by token. Rejected before the provider is called, so an oversized prompt costs nothing. Raise it for pasted text at the cost in §6; the default is exported as `MAX_PROMPT_LENGTH`.            |
| `DataExecutorOptions.maxConcurrentRequests` | 6          | Without a cap, a twelve-capability plan opens twelve simultaneous connections to your own API. The visitor waits for the slowest either way.                                                                                                                 |

## Current scope

- **Actions / mutations.** Composition is read-only. A write runs only as a
  registered action from a visitor's press on a component wired to it — §4
  "Actions the service runs" — with server-side authorization, validation,
  confirmation where the policy asks, and an audit line for every outcome.
  An action is the host's own code, or a binding to an OpenAPI operation
  decided in the same review as the reads. On both paths the host's
  `openapi.resolveHeaders` can scope each upstream call to the visitor's
  session. GraphQL mutations and a review-app
  step for approving actions are not built.
- **Model-readable data.** A model may read a `modelReadable` capability's
  declared, non-sensitive fields for the signed-in visitor, capped
  (§4 "Letting a model read the user's own data"). The OpenAPI review sets
  `modelReadable` and `sensitiveFields` from the decisions file, with a switch
  and a checkbox in the review app, and suggests `sensitive` for fields that
  look personal. The runtime does not make the explanation's model call itself,
  and the GraphQL review has no such switch yet: set both on the compiled
  catalog there.
- **Multi-tenant catalog namespaces.** `createCapabilityCatalogStore` and
  `createSiteCatalogStore` are in-memory because a published capability holds a
  live executor closure. Durability is
  handled — configure `catalogStore` and call `restorePublishedCatalogs()` at
  boot, §2.2. History, rollback, and deletion are built in; a host that needs
  tenant-specific catalog namespaces must enforce that policy around the store.
- **Distributed persistence.** `createFileCatalogStore` and
  `createFileViewStore` provide durable single-process storage. For several
  replicas, `createPostgresCatalogStore`, `createPostgresViewStore` and
  `createPostgresPlanCache` take any client with `query(text, params)` — a
  `pg` `Pool` — and create their tables on first use (`ensurePostgresSchema`
  at boot to fail early). A host with another database implements
  `CatalogStore`, `ViewStore` and `PlanCache`, whose `get`/`set` may be
  asynchronous.
