# @renderyes/agent

A conversation agent that uses your tools and shows RenderYes views. A visitor
asks in words; the agent answers, asks back when unsure, and shows those views
as cards in the thread.

It has two modes:

- **free**: the agent reasons over the tools it is given. For a dashboard or
  an assistant.
- **mission**: guided steps, enforced by code. For setup flows with a fixed set of steps.

What it holds to, in both modes:

- **Views never reach the model.** `show_view` tells the model which
  components and sources a view used, never the rows. Cards go to the visitor
  only.
- **The model sees what your tools return, and nothing else.** Which tools it
  has is your decision. For reading a signed-in person's data, return the
  `modelText` of the view server's `readForModel(...)`, which holds only
  approved, non-sensitive fields.
- **A tool's result reaches only the model.** The visitor sees the reply and
  the cards; an error's detail goes to `onError`.
- **Changes that matter wait for a press.** A tool with `confirm` runs only on
  the person's press, once, with the input the card showed. Use it for anything
  that creates, deletes, publishes, sends or charges; a typed request is enough
  only for a change the person can undo.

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
`{ result, cards?, failed? }`: `result` goes to the model, `cards` to the
visitor. `failed: true` says the tool ran but what it did failed (an email
already taken, say); its call is then recorded and restored as not ok.

The model is told, every turn, to change something only when the person asked
for that change, and to answer a question about a change instead of making it.

## Tools that need a press

```ts
const createAccount = {
  name: "create_account",
  description: "Create the person's account.",
  inputSchema: {
    type: "object",
    required: ["email"],
    properties: { email: { type: "string" } },
  },
  confirm: (input, session) => `Create an account for ${input.email}?`,
  run: (input, context) => createAccountFor(context.session, input),
};

createAgent({
  tools: [createAccount],
  confirmCard: ({ confirmationId, tool, question }) =>
    yourConfirmCard(confirmationId, question),
  // ...
});
```

A tool with `confirm` never runs when the model calls it. The person gets the
card `confirmCard` draws, from your own components, and the model is told it
waits. The card's button posts `{ conversationId, confirmationId, answer }` to
`POST /confirm`; `yes` marks the request answered, runs the tool
with the input the model asked with (nothing in the press can change it), then
the agent replies with the outcome. `confirm(input, session)` writes the card's
question and may return a promise, so it can look up a price or a date for the
person. The reply streams from the press, so the
page sees `TOOL_CALL_START` at once and `TOOL_CALL_END` when the tool is done.
On either answer `confirmCard` is called again with `closed: { answer }`, and
that card is sent with the same id, so the thread shows the answered card where
the question was, live and when restored. If anything fails
after the mark, a second press is refused rather than running the tool again. A request is answered once, is replaced when the model
asks the same tool again, and lapses after 15 minutes. In mission mode the
tool's step must still be current at the press.

Any tool may set `timeoutMs`, how long it may run; the default is the turn's
limit. A tool that runs out of time is not stopped, so the model is told it may
still complete and to check before running it again.

## Routes

All under `basePath` (default `/api/agent`). The visitor routes resolve the
session and serve only that session's own conversations; a session that does
not resolve gets 401.

| Route                           | What it does                                                                                                                                                                                                                               |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /turn`                    | `{ text, conversationId?, page? }` as JSON. Streams the turn as server-sent events. Starts a conversation when `conversationId` is absent. A second turn while one runs gets 409.                                                          |
| `POST /confirm`                 | `{ conversationId, confirmationId, answer: "yes" \| "no" }` as JSON, from a confirm card. Streams the agent's reply. 404 unknown, 409 answered or replaced, 410 lapsed.                                                                    |
| `POST /stop`                    | `{ conversationId }` as JSON. Stops the running reply: `{ stopped: true }`, or `false` when nothing was running.                                                                                                                           |
| `POST /idle`                    | `{ conversationId }` as JSON, mission mode with `idle` only. The page's word that the person went quiet; see Mission mode.                                                                                                                 |
| `GET /conversation?id=`         | The visible thread (messages and cards, never tool calls, each with the `turnId` it came from), per turn the tools it ran by name and whether each worked (`turns`), whether a turn is running, and in mission mode where the steps stand. |
| `GET /listen?id=`               | Server-sent events for turns started elsewhere: another tab, or `wake`.                                                                                                                                                                    |
| `GET /admin/conversations`      | Owner only, with `requireAdmin`. Paged list; filter by `since`, `until`, `outcome`.                                                                                                                                                        |
| `GET /admin/conversations/{id}` | Owner only. The whole conversation with every turn record.                                                                                                                                                                                 |

Text is 1 to 2,000 characters (`maxMessageLength` to change it); `page` (where
the visitor is, in your words) up to 500. `POST /turn`, `POST /confirm` and
`POST /stop` must be `application/json`, so another site's form cannot post as
the visitor.

**Stop.** A stop ends the model's reply where it is: the words already sent are
kept as the reply, the turn ends with `RUN_FINISHED` and `stopped: true`, its
record's outcome is `stopped`, and the conversation is free for the next
message. A tool already running finishes, since it may be changing something;
no new tool starts. A stop reaches turns running in the same process, so with
several processes send a conversation's requests to one; a stop that cannot
reach its turn gets 409.

**Reading a message first.** `beforeTurn({ text, page?, conversationId?,
session, request })` sees each message before it is stored or reaches the
model, for something the model must not see, such as a one-time code. Return
nothing to carry on, `{ text }` to carry on with other text, `{ event: { type,
data? } }` to run the turn on your own event instead (as `wake` does), or `{
response }` to answer the request yourself. With `event` or `response` the
message is never stored. A `conversationId` it sees is already checked to be
the person's own, and no reply is running in it: a message sent while one runs
is refused before the hook sees it, so a code it spends always gets its turn.
The hook runs holding the conversation's lock, so `press`, `updateState`,
`wake` and `handOver` answer `busy` from inside it. A hook that signs the person
in should return `{ response }`, and your route calls `handOver` and then `wake`
once `agent.handle` has returned: `{ event }` would run the turn as the old
owner.

## The stream

Each event is `event: TYPE` then `data: JSON`, the same frame as the compose
stream. `readAgentEvents(buffer)` parses it.

| Event                                      | Fields (besides `runId`, `timestamp`)                                               |
| ------------------------------------------ | ----------------------------------------------------------------------------------- |
| `RUN_STARTED`                              | `conversationId`, `turnId`                                                          |
| `TEXT_MESSAGE_START` / `_CONTENT` / `_END` | `messageId`, and `delta` on content                                                 |
| `TOOL_CALL_START` / `_END`                 | `toolCallId`, `toolName`, and `ok`, `durationMs` on end. Never the input or result. |
| `CARD`                                     | `card: { id, surfaceId, messages, pinned, replaces? }`                              |
| `MISSION_PROGRESS`                         | `progress: { active, steps: [{ id, label, status, filled? }], current?, complete }` |
| `RUN_ERROR`                                | `kind`: `model`, `timeout`, `limit` or `failed`; `reason` to show                   |
| `RUN_FINISHED`                             | `stopped: true` when the person stopped the reply                                   |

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
        canPutOff: false, // later steps depend on it
      },
      {
        id: "card",
        label: "Add a card",
        fields: ["cardAdded"],
        final: true, // once done, only your own code may change it
        done: ({ state }) => state.cardAdded === true,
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
  on freely in the same conversation: the step tools and `put_off` close, and
  the model gets `afterwards` and the gathered state in place of the steps.
  The person may still change what they chose (a layout, a colour), through
  `update_state` and `ask`. `MISSION_PROGRESS` reports `complete: true`, so the
  page can put the step rail away. A change that undoes a step (a field
  cleared, a fact that turns off) reopens that step and the mission with it:
  its instructions and tools come back, and what was gathered is kept. A
  finished mission is never marked stuck.
- **Final steps.** A step lists the state `fields` it gathers; with
  `final: true`, once it is done those fields can no longer be changed by the
  model or by what the person types, during the mission or after. Your own
  code (`updateState`, `press`) still can, for when your system says one
  changed elsewhere. A step done by facts (an email verified, a banner live)
  is fixed already, since nothing said in the chat changes your facts.
- `askCard({ field, expect, options })` draws a yes/no or choice question as
  buttons. A button sends its answer as the person's next message, which code
  reads before the model does; an email question gets no card. A yes/no
  question shows Yes and No unless the model names its own two labels, the yes
  one first. When the next message comes, `askCard` is called again with
  `closed: { answer }` (the option it was read as, if any), and that card takes
  the question's place, live and when restored.
- `readFirst(text, state)` reads a message before the model does.
- A done step's `filled` says how: `asked` when the person was asked for it
  (a turn ended on it, or `ask` was called for it), `message` when something
  they said filled it before it came up. "Step 2 of 7" can count only the
  steps asked or still ahead.
- `agent.updateState({ conversationId, session, changes })` changes what was
  gathered outside a turn, for a press on your own card that must not go
  through the model. It takes the conversation's lock (`busy` while a turn
  runs), checks the change against the schema and `check` as `update_state`
  does (`invalid`, with `problems`), saves it, and sends open `/listen` tabs
  the pinned card and `MISSION_PROGRESS`. A question `ask` left waiting on a
  field it sets counts as answered. The next turn sees it. It may change a
  final step's fields.
- `agent.press({ conversationId, session, cardId, changes?, cards?, closes?,
event? })` is the person's press on a card of yours. Under the
  conversation's lock (`busy` while a turn runs) it refuses a card that a
  press closed, that another card `replaces`, or that was never in the thread
  (`stale`). `changes` is the fields to change, or a function of the current
  state that returns `{ changes }` or `{ refuse: { code, message, status? } }`;
  it runs under the lock, so your rules read the state a turn cannot change
  underneath them. The change is checked like `updateState`. `cards` go into
  the thread (a card with an id already there takes its place) and to open
  tabs; `closes` lists the cards this press answers. With `event` the agent
  then replies to it, and `reply` holds that reply as server-sent events for
  your route to return; if the reply fails the press stays saved. Without
  `event` nothing more runs, for a card that takes several presses in place.
  Steps guide the conversation; a press moves the state, and the agent, not
  the press, decides what to say next.
- **Idle.** With `idle: true` the page may post `POST /idle` when the person
  has gone quiet after a reply. The server checks it: a step must be open, no
  turn running, and at most two nudges on one step come between two things
  the person does. The first runs a short turn that asks the open step again;
  the second puts the step off and moves on, unless the step has `canPutOff: false`, and
  then nothing happens. The page chooses how long to wait. To refuse it (a
  closed case, say), handle the path before passing the request to
  `agent.handle`.
- `agent.missionAllows({ session, actionId, conversationId? })` says whether
  a step-gated action may run, from the conversation the press came from when
  you pass it, else the owner's latest. Pass it to the server's
  `allowExecution` hook.
- `agent.wake({ conversationId, owner, session, event })` runs a turn for
  something that happened elsewhere; open tabs see it on `/listen`. The event
  types `confirmation`, `confirmation_result`, `idle` and `card_pressed` are
  the agent's own and are refused.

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
  listeners: 3, // open /listen streams per conversation owner; or false
  onLimit: (event) => watch(event),
}
```

The request limit is on by default (20 messages a minute per conversation
owner) and refuses with 429 and `Retry-After`. The spend cap is off until set;
it is checked before every model call and is shared by the whole agent.
`cost` defaults to input plus output tokens.

Each conversation owner may hold three `/listen` streams open at once; a fourth
is refused with 429 until one closes. A stream is counted once by the request
limit when it opens, so without this they could add up over time. The count is
per process. A stream's place is given back when the stream is cancelled, which
on Node needs `toNodeHandler` from `@renderyes/server` 0.6.0 or later:
before that it never told a handler that the client had gone, so a closed
tab kept its stream, timer and subscription until the process ended.

`requests` also takes a list of rules. Every rule counts every turn, and a turn
is refused when any rule is over; `onLimit` says which by its `name`:

```ts
import { remoteAddressOf } from "@renderyes/server/node";

limits: {
  requests: [
    // one address, whoever it says it is
    { name: "address", perWindow: 20, key: (session, request) => remoteAddressOf(request) },
    // everyone together
    { name: "all", perWindow: 2_000, windowMs: 3_600_000, key: () => "all" },
  ],
  // turns that start a new conversation, and only those
  conversations: { perWindow: 5, windowMs: 3_600_000, key: (session, request) => remoteAddressOf(request) },
}
```

`conversations` is off until set and has no default number. It counts a turn
only when that turn starts a new conversation, so carrying on an existing one is
never held back by it. It takes one rule or a list, like `requests`.

Before a site goes public, set `spend`, and count signed-out visitors by
something they cannot change. Until sign-in the conversation owner is a cookie
the visitor holds, so a fresh cookie starts a fresh count, for `requests` and
for `conversations` alike. `remoteAddressOf(request)` is the address of the
connection itself, for a request that came through `toNodeHandler`. Behind a
proxy or load balancer that address is the proxy's: count by the header your
proxy sets instead, and only when the connection comes from that proxy. A
`key` that returns the same value for everyone makes the rule a cap on the
whole agent.

## Records

Every turn is recorded: trigger, outcome, steps before and after, model calls
with tokens, tool calls with inputs and outputs, and the error for the owner.

- `onTurn(record)` is the analytics feed, once per turn. It carries no content
  and nothing that identifies the person unless `turnTelemetryContent: true`.
- `requireAdmin(request)` turns the admin routes on; `onAdminAccess(access)` is
  called before each read, and a read is refused if it throws.
- `store.deleteBefore(time)` is retention.

## Tracing

`onModelCall(event)` fires once per model call, so you can read what each
round of a turn cost and how long it took. A turn is one trace: every event
of a turn carries the same `traceId` (`traceIdForTurn(turnId)`), and
`sessionId` is the conversation. Each event has the model, provider, round
(`attempt`), tokens, time, outcome and the names of the tools the model asked
for.

To send it to Langfuse, or any OpenTelemetry collector, use the exporter from
`@renderyes/server`:

```ts
import { createOtlpModelObserver } from "@renderyes/server";

const tracing = createOtlpModelObserver({
  endpoint: "https://cloud.langfuse.com/api/public/otel/v1/traces",
  headers: {
    authorization: "Basic " + Buffer.from(`${publicKey}:${secretKey}`).toString("base64"),
    "x-langfuse-ingestion-version": "4",
  },
  environment: "production",
});

createAgent({
  // ...
  onModelCall: tracing.observe,
  onTurn: (record) => tracing.turn(record), // the turn's outcome and steps, in the same trace
});
```

- **No words by default.** The instructions, the conversation as the model saw
  it, the reply and the tools' inputs are added only with
  `captureModelPrompts: true`. They hold the person's own words and your
  instructions; turning tracing on never turns that on.
- **Your own events in the same trace.** Every model call gets its `turnId`
  (`ModelRunInput.turnId`), so a runner that wraps the model, a guard that
  answers some messages itself say, can add to the turn's trace:
  `tracing.annotate({ traceId: traceIdForTurn(turnId), name: "guardrail hit" })`.
- **Safe to leave on.** An observer that throws is reported to `onError`; the
  turn goes on. The exporter is fire-and-forget: a backend that is down or slow
  never delays a reply.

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
| `maxMessageLength`          | 2,000 characters                                                           |
| `basePath`                  | `/api/agent`                                                               |
| `limits.requests`           | 20 a minute per owner                                                      |
| `stuckAfterTurns` (mission) | 4 turns without progress, then the model is told to offer help             |
| `afterwards` (mission)      | "Help the person with whatever they ask next."                             |

The shipped `.d.ts` files document each field in context.
