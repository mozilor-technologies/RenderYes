# API guide

Use this page for public API behavior and defaults. The exported TypeScript
types are the exact contract for return shapes, configuration fields, and named
exports; each package's `package.json` defines its public entry points.

## React runtime

### `ViewProvider` config

| Field              | Default            | Notes                                                                                                                                                                                                                                                          |
| ------------------ | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serviceUrl`       | —                  | Base URL immediately before the RenderYes `/api/*` paths. Use `""` for a direct same-origin mount; include a framework prefix only when the adapter strips it.                                                                                                 |
| `catalogId`        | —                  | The published capability catalog id.                                                                                                                                                                                                                           |
| `components`       | —                  | Components registered with `defineHostComponent`.                                                                                                                                                                                                              |
| `renderMode`       | `"isolated"`       | `"host"` renders in the host DOM and uses the host's CSS.                                                                                                                                                                                                      |
| `styles`           | —                  | CSS injected into the isolation boundary.                                                                                                                                                                                                                      |
| `uiCatalogId`      | `"<catalogId>:ui"` | Treat this as a storage key. Existing plans and saved views retain the id used when they were composed.                                                                                                                                                        |
| `stream`           | `true`             | Set to `false` when a proxy buffers streaming responses.                                                                                                                                                                                                       |
| `composeTimeoutMs` | 45 seconds         | Browser-side abort deadline for `/api/compose`. Keep the server deadline at or below it.                                                                                                                                                                       |
| `savedViewParam`   | `"iv"`             | Query parameter containing an owner-scoped saved-view id. Set to `false` to manage URLs yourself.                                                                                                                                                              |
| `getAuthHeaders`   | —                  | Returns the visitor's request headers and may refresh credentials asynchronously. Cookies are sent with `credentials: "include"`.                                                                                                                              |
| `onAction`         | —                  | Receives every action a rendered component raises (`useViewAction`), with `surfaceId`, `sourceComponentId` and the component's `context`. For a declared action that `runs` a catalog action, the service's answer is on `outcome` by the time this is called. |

### `ViewWorkspace` props

`ViewPage` and `ViewWorkspace` are two names for the same component.

| Prop           | Default         | Notes                                                                                                                             |
| -------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `suggestions`  | —               | Host-written example prompts.                                                                                                     |
| `placeholder`  | —               | Prompt input placeholder.                                                                                                         |
| `onExit`       | —               | Host navigation action shown above the prompt.                                                                                    |
| `exitLabel`    | `"Back"`        | Label for `onExit`.                                                                                                               |
| `savedViews`   | `true`          | Set to `false` when the server has no `viewStore`, or when the host supplies its own saved-view controls.                         |
| `rearrange`    | `true`          | Set to `false` when the server has no `resolveViewOwner`, or when the host supplies its own panel controls.                       |
| `removePanels` | `true`          | A × on each panel of a multi-panel view, dropping it through one `removeNode` refinement. Same server requirement as `rearrange`. |
| `children`     | packaged layout | Replaces the packaged arrangement with individually exported React parts while retaining the page container and render boundary.  |

`ViewLauncher` takes `label` (default `"Ask"`) and `onOpen`. When `onOpen` is
set, it renders only the launcher button and leaves the panel or page to the
host.

### `ViewThread`, a thread of cards

For a conversation that shows one composed view per turn — an agent's — the
package renders a list of cards fed from outside; it fetches nothing.

- A card is `{ id, surfaceId, messages, pinned?, replaces? }`: `messages` is
  what compose emitted, one card is one surface. `pinned` keeps it above the
  turns; `replaces` names the card it revises.
- `<ViewThread cards={cards} onAction={report => …} renderCard? />` inside a
  `ViewProvider`. A card re-sent with a known id, or one whose `replaces`
  names an id a slot ever held, updates that slot in place — C replacing B,
  which replaced A, lands in A's slot — and the slot keeps its React key, so
  a revised view's panels keep their state. An unknown reference is added at
  the end.
- `useViewThread(cards)` returns `{ entries, pinned }` for a host's own
  layout; `placeCard`, `threadEntries` and `applyThreadEvent(cards, event)`
  (folds a stream: `CARD` places its card, every other event is ignored) are
  the same rules as functions. `applyThreadEvent` keeps one card per slot, the
  newest, and writes the slot's history on it as `slotIds` (every id the slot
  has held, the first one first), so the slot keeps its key and its state
  across revisions; keep the cards it returns as they are, and do not copy
  `slotIds` from a stream.
- A later message set for a view on screen — a revised card, a refinement — is
  applied after React has rendered and before the browser paints, never during
  the render.
- `onAction` reports after a press went where it always goes — the service
  for an action the component `runs`, confirmation included, or the host
  page — as `{ cardId, surfaceId, componentId, actionName, status, code?,
reason?, context, action }` with `status` one of `done`,
  `confirmation-required`, `refused` or, for a host-handled action, `raised`.

### Compose state and failures

The exported `ComposeState` type is the exact `useViewCompose()` return shape,
and `ComposeFailureKind` is the exact set of values for `errorKind`.

`ok: true` means the compose request completed; it does not mean every data
request succeeded. A partial response keeps the panels that resolved and puts
failed slots in `state: "error"`. Read `failedRequests` to report those failures
without discarding the rest of the view.

`clarification` is separate from `error`. It means the planner needs a choice
before composing. Call `answerClarification(answer)` with the visitor's answer,
or, when it carries `candidates` (approved capabilities, from a System One
planner with no language model), `chooseCandidate(capabilityId)`, which
composes the same prompt with that capability fixed and no model call. When it
carries `input` (one required value the visitor did not state), answer with one
of `input.options`: `answerClarification` applies it to the plan the service is
holding, with no model call and nothing fetched before it.

`understood` lists what the view on screen was narrowed by (each argument or
filter field with declared values, the values in effect, and the visitor's
words that matched none of them as `notFound`). `editInput(entry, values)`
changes one entry with no model call. `ViewWorkspace` renders both through
`ViewUnderstood`.

`issues` contains validator paths and schema messages for host logging. Do not
render it to visitors.

`extracted` holds values the service read out of the visitor's prompt by
deterministic code, never by a model, when the server's `promptExtraction` is
on: today `websiteAddress`, the one website the prompt names, as an origin. It
follows the view on screen (a fresh compose or reopen replaces it, a revision
that names no site keeps it, `reset` clears it) and is `{}` otherwise. The
batch result and `RUN_FINISHED` carry the same object; the hook re-checks each
value on arrival. See `INTEGRATION.md` §2.3.

A prompt over the server's `maxPromptLength` fails with `errorKind`
`"prompt-too-long"` and copy telling the visitor to shorten it; the server
throws `PromptTooLongError` (`kind: "prompt-too-long"`, a `400` on the batch
route).

## HTTP service

`createViewHttpHandler` owns the fixed paths exported as `VIEW_HTTP_ROUTES`.
Visitor routes are called by `@renderyes/react`; admin routes are gated by
`requireAdmin`.

`ViewServerConfig` defines the server construction fields. In particular:

- `host` and `resolveSession` are required.
- `planProviders` is required for planning. An entry is a language model, a
  scripted provider for deterministic integration tests, or a System One
  provider — a typed-decision model that plans confident single-capability
  prompts from the catalog without a language model (`SystemOneProviderConfig`,
  see `INTEGRATION.md` §2.1).
- `allowedUpstreamOrigins` fails closed when omitted or empty.
- `openapi.resolveHeaders` resolves upstream headers per request from the
  verified session, for OpenAPI reads and bound actions alike; merged over the
  published `credentialId` headers. Absent, the shared credential is used.
- `viewStore` enables saving; `resolveViewOwner` authorizes every plan-addressed
  action, including refine, revise, save, and reopen, and binds a confirmation
  token to the visitor for a catalog action whose policy says `confirm`.
- `actionRuntimes` holds the code behind the catalog's declared `actions`
  (`defineAction` / `compileActions`), matched by id; `actionConfirmations`
  replaces the per-process confirmation store for multi-replica hosts.
  `host.auditAction` must be wired for any action to run. `POST /api/actions`
  is the visitor route; `runAction` is the method behind it. An OpenAPI
  publish may carry `actionBindings` from `compileApprovedOpenApiCatalog`, and
  each becomes the runtime for the action it names. `listActions(catalogId)`
  (admin `GET /api/catalog/actions?catalogId=`) reports each action with its
  purpose, input schema, policy, whether a runtime is bound, and the registered
  components whose declared action `runs` it, for code that proposes a change
  by showing the right card. `host.allowExecution` may answer
  `{ allowed: false, code, reason }`: the request fails with that code, the
  visitor is told the reason as written, and the audit line carries the code.
  `composeAgainstPublishedCatalogs` takes a `traceId` to record its model calls
  under the caller's trace.
- `listModelReadable(catalogId)` and `readForModel({ catalogId, capabilityId,
  params?, query?, request })` let server-side code show a model the signed-in
  visitor's rows of a capability whose `policy.modelReadable` is set: only the
  data type's declared fields minus any with `sensitive: true`, capped by
  `maximumRows` / `maximumCharacters` (defaults `DEFAULT_MODEL_READ_ROWS`,
  `DEFAULT_MODEL_READ_CHARACTERS`), with a ready-to-send `modelText`. Refusals
  carry a `code`: `NOT_MODEL_READABLE`, `IDENTITY_IN_PARAMS`,
  `SENSITIVE_FIELD_IN_QUERY`, `UNDECLARED_FIELD_IN_QUERY` (a query may name
  only the declared, non-sensitive fields, plus a column it computes itself in
  a sort or projection), or the executor's. A grouped or aggregated query
  returns its group keys and computed aggregate columns. Not gated by
  `allowCompose`; `host.allowExecution` applies.
  `checkGroundedNumbers(text, rows)` reports numbers in an explanation that no
  row value accounts for. Server methods only; no visitor route.
- Every `ok: false` compose carries `unanswered: { code, needs }`, a code from a
  fixed list and what would have to change, read from the failure's parts
  rather than its prose. `unansweredLog` configures the owner's log of such
  questions (`listUnanswered(catalogId?)`, admin `GET /api/unanswered`):
  in-memory, prompts kept only with `keepPrompts`, `onEntry` for a host's own
  store.
- `createPostgresCatalogStore`, `createPostgresViewStore` and
  `createPostgresPlanCache` back the three stores with Postgres through any
  `query(text, params)` client; `ensurePostgresSchema` creates the tables.
  `requireSettings(names)` reads named environment variables or throws a
  `MissingSettingsError` naming every missing one; `assertStartupSettings(config)`
  does the same for every variable a server configuration names.
- `catalogStore` persists published catalogs. Call
  `restorePublishedCatalogs()` once before accepting requests.
- `allowCompose`, `planDeadlineMs`, `composeDeadlineMs`, `maxPromptLength` and
  the contract budget fields are the main public-deployment cost controls.
  `maxPromptLength` defaults to `MAX_PROMPT_LENGTH` (2000 characters); a longer
  prompt is rejected before any provider is called.
- `promptExtraction` turns on values read out of the prompt by code
  (`{ websiteAddress: true }` or `{ websiteAddress: { ignoreHosts } }`),
  returned as `extracted` on a successful compose or reopen. Off by default.

### `createViewHttpHandler` options

| Field          | Default                  | Notes                                                                                                        |
| -------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `requireAdmin` | —                        | Required authorization check for every admin route.                                                          |
| `maxBodyBytes` | `DEFAULT_MAX_BODY_BYTES` | Maximum request body size.                                                                                   |
| `cors`         | off                      | Exact allowed origins for credentialed cross-origin requests. Wildcards are not supported.                   |
| `onError`      | —                        | Observes dispatch and streaming exceptions after known transport, auth, and rate-limit failures are handled. |

The handler applies these transport rules:

- Throw `UnauthenticatedError` from `resolveSession` to return 401. Other
  request or domain validation failures return their mapped 4xx status.
- POST requests require `content-type: application/json` and are size-limited
  while streaming.
- CORS is disabled unless `cors` is supplied. Preflight requests are checked
  against the exact-origin allowlist.
- Trailing slashes are normalized.
- Error bodies never include a stack. `onError` receives the original dispatch
  or streaming failure, and an exception in the observer cannot alter the
  response.

## Package exports

Each package's `exports` map defines its public entry points, and its generated
declarations define the named exports. Files under a package's `dist/` directory
are not separate public entry points.
