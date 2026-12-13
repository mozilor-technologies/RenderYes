# @renderyes/agent

A conversation agent that uses RenderYes views as its tools. A visitor asks in
words; the agent answers, asks back when unsure, and shows RenderYes views as
cards in the thread. Private for now: it is not published to npm.

It has two modes:

- **free**: the agent reasons over the tools it is given. For a dashboard or
  an assistant.
- **mission**: guided steps, enforced by code. For setup flows with a fixed set of steps.

What it holds to, in both modes:

- **The model never sees data values.** `show_view` hands the model which
  components and sources a view used, never the rows. Cards go to the visitor
  only.
- **What a tool returns reaches only the model.** The visitor sees the reply
  and the cards; a tool's error detail goes to `onError`.
- **The agent proposes; only the visitor's press runs an action.** The agent
  holds no action tools of its own.

## Setup

```ts
import { createAgent, showView } from "@renderyes/agent";
import { aiSdkRunner } from "@renderyes/agent/ai-sdk";
import { anthropic } from "@ai-sdk/anthropic";

const agent = createAgent({
  mode: "free",
  instructions: "You help the support team understand their tickets.",
  model: aiSdkRunner(anthropic("claude-sonnet-5-5")),
  resolveSession: (request) => readSession(request), // throw when signed out
  conversationKey: (session) => session.userId, // who owns a conversation
  tools: [showView({ viewServer, catalogId: "support" })],
});

// Any fetch-style server: (Request) => Promise<Response>
app.all("/api/agent/*", (request) => agent.handle(request));
```

The model layer is one small interface, `ModelRunner`. `aiSdkRunner` wraps any
Vercel AI SDK model (the `ai` package, an optional peer dependency); write your
own runner for anything else.

A tool is `{ name, description, inputSchema, run(input, context) }`. The input
is checked against `inputSchema` before `run` sees it. `run` returns
`{ result, cards? }`: `result` goes to the model, `cards` to the visitor.

## Routes

All under `basePath` (default `/api/agent`). The visitor routes resolve the
session and serve only that session's own conversations; a session that does
not resolve gets 401.

| Route                           | What it does                                                                                                                                                                      |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /turn`                    | `{ text, conversationId?, page? }` as JSON. Streams the turn as server-sent events. Starts a conversation when `conversationId` is absent. A second turn while one runs gets 409. |
| `GET /conversation?id=`         | The visible thread (messages and cards, never tool calls), whether a turn is running, and in mission mode where the steps stand.                                                  |
| `GET /listen?id=`               | Server-sent events for turns started elsewhere: another tab, or `wake`.                                                                                                           |
| `GET /admin/conversations`      | Owner only, with `requireAdmin`. Paged list; filter by `since`, `until`, `outcome`.                                                                                               |
| `GET /admin/conversations/{id}` | Owner only. The whole conversation with every turn record.                                                                                                                        |

Text is 1 to 2,000 characters; `page` (where the visitor is, in your words) up
to 500. `POST /turn` must be `application/json`, so another site's form cannot
post as the visitor.

## The stream

Each event is `event: TYPE` then `data: JSON`, the same frame as the compose
stream. `readAgentEvents(buffer)` parses it.

| Event                                      | Fields (besides `runId`, `timestamp`)                                               |
| ------------------------------------------ | ----------------------------------------------------------------------------------- |
| `RUN_STARTED`                              | `conversationId`, `turnId`                                                          |
| `TEXT_MESSAGE_START` / `_CONTENT` / `_END` | `messageId`, and `delta` on content                                                 |
| `TOOL_CALL_START` / `_END`                 | `toolCallId`, `toolName`, and `ok`, `durationMs` on end. Never the input or result. |
| `CARD`                                     | `card: { id, surfaceId, messages, pinned, replaces? }`                              |
| `MISSION_PROGRESS`                         | `progress: { active, steps: [{ id, label, status }], current?, complete }`          |
| `RUN_ERROR`                                | `kind`: `model`, `timeout`, `limit` or `failed`; `reason` to show                   |
| `RUN_FINISHED`                             |                                                                                     |

A card is one surface. `messages` is compose's output, as RenderYes renders
it. `replaces` names the card a revised view takes the place of. A pinned card
stays in place and updates (a live preview, say) instead of joining the thread.

## show_view

```ts
showView({ viewServer, catalogId, uiCatalogId?, surfaceId?, name?, description? })
```

Calls `composeAgainstPublishedCatalogs` with the visitor's own request, so the
data is fetched under their session. On success the visitor gets a card and the
model gets `{ shown, viewId, components, sources, partial?, failedSources? }`.
To change a view, the model passes its `viewId` as `revise`; the new card
carries `replaces`. When compose needs clarification, the model gets the
question and options to ask; other refusals come back with their reason.

## Mission mode

```ts
createAgent({
  mode: "mission",
  mission: {
    state: { schema, initial: {}, check: (state) => problems },
    steps: [
      {
        id: "team",
        label: "Your team name",
        done: ({ state }) => Boolean(state.team),
      },
      {
        id: "verify",
        label: "Verify your email",
        needs: ["team"],
        done: ({ facts }) => facts.emailVerified, // from your code, not the model
        tools: ["send_code"], // open only while this step is current
        actions: ["apply_settings"], // refused by missionAllows until reached
      },
    ],
    facts: (session, state) => loadFacts(session),
    pinned: (state) => previewCard(state),
    afterwards: "Now help them use their workspace.",
  },
  // ...
});
```

- **State** is what the agent has gathered. The model changes it only through
  the built-in `update_state`, checked against `schema` and `check`; a refused
  change goes back to the model with the reasons.
- **Facts** are what your code knows (an email verified, a payment received).
  The model cannot change them, so a step whose `done` reads facts cannot be
  talked past.
- **Steps** open in order of `needs`; `recipe(state)` picks which apply. The
  current step's `tools` are offered only while it is current, and its
  `instructions` are added to the model's.
- Built-in tools: `start_mission`, `update_state`, `ask` (marks a question so
  the next message is read for a yes/no, an email, or a choice, by code) and
  `put_off`.
- **Before and after.** Until the model calls `start_mission` (or with
  `startsActive`), the agent talks freely. Once every step is done it carries
  on freely in the same conversation: what was gathered is fixed, the built-in
  tools and step tools close, and the model gets `afterwards` and the gathered
  state in place of the steps. `MISSION_PROGRESS` reports `complete: true`, so
  the page can put the step rail away. A finished mission is never marked
  stuck.
- `readFirst(text, state)` reads a message before the model does.
- `agent.missionAllows({ session, actionId })` says whether a step-gated
  action may run. Pass it to the server's `allowExecution` hook.
- `agent.wake({ conversationId, owner, session, event })` runs a turn for
  something that happened elsewhere; open tabs see it on `/listen`.

## Sign-in

```ts
await agent.handOver({ from: visitorSession, to: accountSession });
```

Moves a visitor's conversations to their account, so the thread and the
mission carry on after sign-up. Call it from your sign-in code; it is not a
route. Refused (`busy`) while one of the visitor's turns is running.

## Limits

```ts
limits: {
  requests: { perWindow: 20, windowMs: 60_000, key: (session, request) => id }, // or false
  spend: { perDay: 2_000_000, cost: ({ inputTokens, outputTokens, modelId }) => n },
  onLimit: (event) => watch(event),
}
```

The request limit is on by default (20 messages a minute per conversation
owner) and refuses with 429 and `Retry-After`. The spend cap is off until set;
it is checked before every model call and is shared by the whole agent.
`cost` defaults to input plus output tokens.

## Records

Every turn is recorded: trigger, outcome, steps before and after, model calls
with tokens, tool calls with inputs and outputs, and the error for the owner.

- `onTurn(record)` is the analytics feed, once per turn. It carries no content
  and nothing that identifies the person unless `turnTelemetryContent: true`.
- `requireAdmin(request)` turns the admin routes on; `onAdminAccess(access)` is
  called before each read, and a read is refused if it throws.
- `store.deleteBefore(time)` is retention.

## Production

The defaults keep everything in one process's memory. For more:

```ts
import {
  AGENT_POSTGRES_TABLES, // run from your migrations; safe to run twice
  createPostgresConversationStore,
  createPostgresLimitStore,
  createPostgresTurnLock,
} from "@renderyes/agent";

const query = (text, params) => pool.query(text, params); // node-postgres

createAgent({
  store: createPostgresConversationStore({ query }),
  limits: { store: createPostgresLimitStore({ query }) },
  lock: createPostgresTurnLock({ query }), // one turn per conversation, across processes
  channel: yourEventChannel, // see below
  cors: { allowedOrigins: ["https://app.example"] }, // only for another origin
  // ...
});
```

No database driver is bundled: any `query(text, params) => { rows }` works.

`channel` carries a turn's events to `/listen` tabs on other processes. It is
`{ publish(conversationId, event), subscribe(conversationId, onEvent) }`; the
default works within one process. Back it with Redis pub/sub or similar when
you run more than one.

`cors` takes exact origins only, as RenderYes's server does. Leave it out when
the page and the agent share an origin.

## Defaults

| Setting                     | Default                                                                    |
| --------------------------- | -------------------------------------------------------------------------- |
| `maxRounds`                 | 6 model calls a turn                                                       |
| `historyTurns`              | 20 earlier turns; tool results older than two turns are replaced by a note |
| `turnTimeoutMs`             | 60 seconds                                                                 |
| `basePath`                  | `/api/agent`                                                               |
| `limits.requests`           | 20 a minute per owner                                                      |
| `stuckAfterTurns` (mission) | 4 turns without progress, then the model is told to offer help             |
| `afterwards` (mission)      | "Help the person with whatever they ask next."                             |

The shipped `.d.ts` files document each field in context.
