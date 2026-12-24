// What a host controls around a turn: stopping it, reading a message first,
// changing the mission outside a turn, the confirm question, the message length.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createAgent,
  createMemoryConversationStore,
  readAgentEvents,
  scriptedRunner,
} from "../dist/index.js";

const text = (delta) => ({ type: "text", delta });
const call = (id, name, input) => ({ type: "tool_call", id, name, input });
const HANG = { type: "hang" };

/**
 * Like scriptedRunner, but a HANG part waits until the model call is aborted.
 * `quiet` ends the stream without an error then, as the AI SDK's does.
 */
function hangingRunner(rounds, { quiet = false } = {}) {
  const calls = [];
  let next = 0;
  let hung;
  const reached = new Promise((resolve) => (hung = resolve));
  return {
    calls,
    reached,
    async *run(input) {
      calls.push(input);
      const round = rounds[next++];
      if (!round) throw new Error("no round left");
      for (const part of round) {
        if (part !== HANG) {
          yield part;
          continue;
        }
        hung();
        await new Promise((resolve, reject) =>
          input.signal.addEventListener(
            "abort",
            () => (quiet ? resolve() : reject(new Error("aborted"))),
            { once: true },
          ),
        );
        if (quiet) return;
      }
    },
  };
}

function setup({ model, rounds = [], ...options }) {
  const store = createMemoryConversationStore();
  const errors = [];
  const feed = [];
  const runner = model ?? scriptedRunner(rounds);
  const agent = createAgent({
    mode: "free",
    instructions: "Help.",
    model: runner,
    store,
    resolveSession: (request) => ({ user: request.headers.get("x-user") ?? "ana" }),
    conversationKey: (session) => session.user,
    onError: (error) => errors.push(error),
    onTurn: (record) => feed.push(record),
    ...options,
  });
  return { agent, store, errors, feed, model: runner };
}

const request = (path, body, user = "ana") =>
  new Request(`http://host/api/agent/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-user": user },
    body: JSON.stringify(body),
  });

const eventsOf = async (response) => readAgentEvents(await response.text()).events;
const types = (events) => events.map((event) => event.type);

test("Stop ends the reply where it is, keeps what was said, and frees the conversation", async () => {
  const model = hangingRunner([
    [text("Let me "), text("check"), HANG],
    [text("Hi again.")],
  ]);
  const { agent, store, feed } = setup({ model });
  const response = await agent.handle(request("turn", { text: "hello" }));
  await model.reached;
  const { id: conversationId } = await store.latest("ana");

  // Someone else cannot stop it.
  assert.equal(
    (await agent.handle(request("stop", { conversationId }, "bo"))).status,
    404,
  );
  const stopped = await agent.handle(request("stop", { conversationId }));
  assert.deepEqual(await stopped.json(), { ok: true, stopped: true });

  const events = await eventsOf(response);
  assert.deepEqual(types(events).slice(-2), ["TEXT_MESSAGE_END", "RUN_FINISHED"]);
  assert.equal(events.at(-1).stopped, true);
  const saved = await store.load(conversationId, "ana");
  assert.equal(saved.messages.at(-1).text, "Let me check");
  assert.equal(feed[0].outcome, "stopped");

  // The next message is not refused as busy.
  const next = await eventsOf(
    await agent.handle(request("turn", { conversationId, text: "again" })),
  );
  assert.equal(types(next).at(-1), "RUN_FINISHED");
  // Nothing running: nothing to stop.
  assert.deepEqual(
    await (await agent.handle(request("stop", { conversationId }))).json(),
    {
      ok: true,
      stopped: false,
    },
  );
});

test("Stop is a stop when the model's stream ends quietly on abort", async () => {
  const model = hangingRunner([[text("Let me "), HANG]], { quiet: true });
  const { agent, store, feed } = setup({ model });
  const response = await agent.handle(request("turn", { text: "hello" }));
  await model.reached;
  const { id } = await store.latest("ana");
  await agent.handle(request("stop", { conversationId: id }));
  const events = await eventsOf(response);
  assert.equal(events.at(-1).stopped, true);
  assert.equal(feed[0].outcome, "stopped");
  assert.equal((await store.load(id, "ana")).messages.at(-1).text, "Let me ");
});

test("a tool already running when Stop comes finishes; no new tool starts", async () => {
  let release;
  let started;
  const running = new Promise((resolve) => (started = resolve));
  const ran = [];
  const slow = {
    name: "save_banner",
    description: "Save the banner.",
    inputSchema: { type: "object" },
    run: async (_input, context) => {
      ran.push("save_banner");
      started();
      await new Promise((resolve) => (release = resolve));
      return { result: { saved: true, aborted: context.signal.aborted } };
    },
  };
  const other = {
    name: "publish",
    description: "Publish.",
    inputSchema: { type: "object" },
    run: () => {
      ran.push("publish");
      return { result: {} };
    },
  };
  const model = scriptedRunner([
    [call("c1", "save_banner", {}), call("c2", "publish", {})],
  ]);
  const { agent, store, feed } = setup({ model, tools: [slow, other] });
  const response = await agent.handle(request("turn", { text: "save and publish" }));
  await running;
  const { id } = await store.latest("ana");
  await agent.handle(request("stop", { conversationId: id }));
  release();

  const events = await eventsOf(response);
  assert.equal(events.at(-1).stopped, true);
  assert.deepEqual(ran, ["save_banner"]);
  const results = feed[0].toolCalls;
  assert.equal(results[0].ok, true);
  assert.equal(results[1].ok, false);
  // The running tool was not cut off, and the model was not called again.
  const saved = await store.load(id, "ana");
  assert.deepEqual(saved.messages.at(-1).results[0].output, {
    saved: true,
    aborted: false,
  });
  assert.equal(model.calls.length, 1);
});

test("beforeTurn can answer a message itself, so it is never stored or sent", async () => {
  const model = scriptedRunner([]);
  const { agent, store } = setup({
    model,
    beforeTurn: ({ text }) =>
      /^\d{6}$/.test(text)
        ? { response: new Response(JSON.stringify({ verified: true }), { status: 200 }) }
        : undefined,
  });
  const response = await agent.handle(request("turn", { text: "123456" }));
  assert.deepEqual(await response.json(), { verified: true });
  assert.equal(await store.latest("ana"), undefined);
  assert.equal(model.calls.length, 0);
});

test("beforeTurn never sees another person's conversation", async () => {
  const seen = [];
  const { agent, store } = setup({
    rounds: [[text("hi")]],
    beforeTurn: ({ conversationId }) => {
      seen.push(conversationId);
      return { response: new Response("taken") };
    },
  });
  await store.create("ana");
  const { id } = await store.latest("ana");
  const response = await agent.handle(
    request("turn", { conversationId: id, text: "123456" }, "bo"),
  );
  assert.equal(response.status, 404);
  assert.deepEqual(seen, []);
});

test("beforeTurn can turn a message into the host's own event", async () => {
  const seen = [];
  const model = scriptedRunner([[text("Your email is verified.")]]);
  const { agent, store } = setup({
    model,
    beforeTurn: ({ text, session }) => {
      seen.push(session.user);
      return /^\d{6}$/.test(text)
        ? { event: { type: "email_verified", data: { ok: true } } }
        : undefined;
    },
  });
  await eventsOf(await agent.handle(request("turn", { text: "123456" })));
  assert.deepEqual(seen, ["ana"]);
  const sent = JSON.stringify(model.calls[0].messages);
  assert.equal(sent.includes("123456"), false);
  assert.match(sent, /email_verified/);
  const saved = await store.latest("ana");
  assert.equal(JSON.stringify(saved.messages).includes("123456"), false);
});

test("beforeTurn can rewrite a message, and a rewrite is held to the same rules", async () => {
  const model = scriptedRunner([[text("ok")]]);
  const { agent, store, errors } = setup({
    model,
    maxMessageLength: 20,
    beforeTurn: ({ text }) =>
      text === "long"
        ? { text: "x".repeat(21) }
        : text === "bad"
          ? { event: { type: "confirmation" } }
          : { text: text.replace(/\d{6}/, "[code]") },
  });
  await eventsOf(await agent.handle(request("turn", { text: "my code 654321" })));
  const saved = await store.latest("ana");
  assert.equal(saved.messages[0].text, "my code [code]");
  assert.equal((await agent.handle(request("turn", { text: "long" }))).status, 400);
  // A reserved event would forge a confirmation; it is refused.
  assert.equal((await agent.handle(request("turn", { text: "bad" }))).status, 500);
  assert.match(String(errors.at(-1)), /not allowed/);
});

test("the longest message is the host's to set", async () => {
  const { agent } = setup({ rounds: [[text("ok")]], maxMessageLength: 10 });
  assert.equal(
    (await agent.handle(request("turn", { text: "x".repeat(11) }))).status,
    400,
  );
  assert.equal(
    (await agent.handle(request("turn", { text: "x".repeat(10) }))).status,
    200,
  );
  assert.throws(() => setup({ maxMessageLength: 0 }), /maxMessageLength/);
  // A long limit raises the body cap with it.
  const roomy = setup({ rounds: [[text("ok")]], maxMessageLength: 30_000 });
  assert.equal(
    (await roomy.agent.handle(request("turn", { text: "x".repeat(30_000) }))).status,
    200,
  );
});

test("a confirm question is built with the session, and may wait for a lookup", async () => {
  const tool = {
    name: "upgrade",
    description: "Upgrade the plan.",
    inputSchema: { type: "object" },
    confirm: async (_input, session) => {
      await Promise.resolve();
      return `Upgrade ${session.user}'s plan for $10 a month?`;
    },
    run: () => ({ result: { upgraded: true } }),
  };
  const model = scriptedRunner([
    [call("c1", "upgrade", {})],
    [text("Press yes.")],
    [text("Done.")],
  ]);
  const { agent } = setup({
    model,
    tools: [tool],
    confirmCard: ({ confirmationId, question, closed }) => ({
      id: "x",
      surfaceId: "confirm",
      messages: [{ confirmationId, question, answer: closed?.answer }],
      pinned: false,
    }),
  });
  const asked = await eventsOf(
    await agent.handle(request("turn", { text: "upgrade me" })),
  );
  const card = asked.find((event) => event.type === "CARD").card;
  assert.equal(card.messages[0].question, "Upgrade ana's plan for $10 a month?");

  const id = asked[0].conversationId;
  const pressed = await eventsOf(
    await agent.handle(
      request("confirm", {
        conversationId: id,
        confirmationId: card.messages[0].confirmationId,
        answer: "yes",
      }),
    ),
  );
  const answered = pressed.find((event) => event.type === "CARD").card;
  assert.equal(answered.messages[0].question, "Upgrade ana's plan for $10 a month?");
  assert.equal(answered.messages[0].answer, "yes");
});

test("a confirm question that never comes back does not hold the turn", async () => {
  const tool = {
    name: "upgrade",
    description: "Upgrade the plan.",
    inputSchema: { type: "object" },
    confirm: () => new Promise(() => {}),
    run: () => ({ result: {} }),
  };
  const { agent } = setup({
    rounds: [[call("c1", "upgrade", {})]],
    tools: [tool],
    turnTimeoutMs: 50,
    confirmCard: ({ confirmationId, question }) => ({
      id: "x",
      surfaceId: "confirm",
      messages: [{ confirmationId, question }],
      pinned: false,
    }),
  });
  const events = await eventsOf(await agent.handle(request("turn", { text: "upgrade" })));
  assert.equal(events.at(-1).type, "RUN_ERROR");
  assert.equal(events.at(-1).kind, "timeout");
});

// Mission mode: changing state outside a turn, and how each step was filled.

const mission = {
  state: {
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        team: { type: "string", minLength: 2 },
        plan: { enum: ["free", "team"] },
        theme: { enum: ["light", "dark"] },
      },
    },
    initial: {},
  },
  steps: [
    { id: "team", label: "Team", done: ({ state }) => Boolean(state.team) },
    { id: "plan", label: "Plan", done: ({ state }) => Boolean(state.plan) },
    { id: "theme", label: "Theme", done: ({ state }) => Boolean(state.theme) },
  ],
  startsActive: true,
  readFirst: (said) => {
    const team = /team (\w+)/.exec(said)?.[1];
    return team ? { team } : undefined;
  },
  pinned: (state) => ({
    id: "preview",
    surfaceId: "preview",
    messages: [state],
    pinned: false,
  }),
};

const restore = async (agent, id) =>
  (
    await agent.handle(
      new Request(`http://host/api/agent/conversation?id=${id}`, {
        headers: { "x-user": "ana" },
      }),
    )
  ).json();

test("progress says whether each done step was asked for or came from a message", async () => {
  const { agent, store } = setup({
    mode: "mission",
    mission,
    rounds: [
      [text("Which plan?")],
      [call("c1", "update_state", { changes: { plan: "free" } })],
      [text("Light or dark?")],
    ],
  });
  // The team comes from the first message before the team step is ever asked.
  await eventsOf(await agent.handle(request("turn", { text: "hi, team acme" })));
  const { id } = await store.latest("ana");
  await eventsOf(
    await agent.handle(request("turn", { conversationId: id, text: "free" })),
  );
  const { mission: view } = await restore(agent, id);
  assert.deepEqual(
    view.progress.steps.map(({ id: step, status, filled }) => [step, status, filled]),
    [
      ["team", "done", "message"],
      ["plan", "done", "asked"],
      ["theme", "open", undefined],
    ],
  );
});

test("updateState changes the mission outside a turn, checked and seen by open tabs", async () => {
  const { agent, store } = setup({
    mode: "mission",
    mission,
    model: hangingRunner([[text("Which plan?")], [text("ok")], [HANG]]),
  });
  await eventsOf(await agent.handle(request("turn", { text: "team acme" })));
  const { id } = await store.latest("ana");
  const listen = await agent.handle(
    new Request(`http://host/api/agent/listen?id=${id}`, {
      headers: { "x-user": "ana" },
    }),
  );
  const reader = listen.body.getReader();
  await reader.read(); // ": listening"

  const session = { user: "ana" };
  const done = await agent.updateState({
    conversationId: id,
    session,
    changes: { plan: "team" },
  });
  assert.equal(done.ok, true);
  assert.equal(done.progress.current, "theme");
  assert.equal((await store.load(id, "ana")).mission.state.plan, "team");
  let heard = "";
  while (!heard.includes("MISSION_PROGRESS")) {
    heard += new TextDecoder().decode((await reader.read()).value);
  }
  assert.match(heard, /event: CARD/);
  await reader.cancel();

  // Checked like update_state, and only through the owner.
  const bad = await agent.updateState({
    conversationId: id,
    session,
    changes: { plan: "gold" },
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, "invalid");
  assert.ok(bad.problems.length > 0);
  assert.equal(
    (
      await agent.updateState({
        conversationId: id,
        session: { user: "bo" },
        changes: {},
      })
    ).reason,
    "not-found",
  );
});

test("updateState waits its turn, and the host may still change a finished mission, which then reopens", async () => {
  const model = hangingRunner([[HANG]]);
  const final = {
    ...mission,
    steps: mission.steps.map((step) =>
      step.id === "plan" ? { ...step, fields: ["plan"], final: true } : step,
    ),
  };
  const { agent, store } = setup({ mode: "mission", mission: final, model });
  const session = { user: "ana" };
  const response = await agent.handle(request("turn", { text: "hello" }));
  await model.reached;
  const { id } = await store.latest("ana");
  assert.equal(
    (await agent.updateState({ conversationId: id, session, changes: { team: "acme" } }))
      .reason,
    "busy",
  );
  await agent.handle(request("stop", { conversationId: id }));
  await response.text();

  const all = { team: "acme", plan: "free", theme: "dark" };
  assert.equal(
    (await agent.updateState({ conversationId: id, session, changes: all })).ok,
    true,
  );
  // The host's own code may change a final step's field, and clearing a field
  // reopens its step.
  const later = await agent.updateState({
    conversationId: id,
    session,
    changes: { plan: "team", theme: null },
  });
  assert.equal(later.ok, true);
  assert.equal(later.progress.complete, false);
  assert.equal(later.progress.current, "theme");
  assert.equal((await store.load(id, "ana")).mission.state.plan, "team");
  // Free mode has no mission to change.
  const free = setup({});
  assert.equal(
    (await free.agent.updateState({ conversationId: id, session, changes: {} })).reason,
    "invalid",
  );
});

test("updateState answers a question waiting on the field it sets", async () => {
  const { agent, store } = setup({
    mode: "mission",
    mission,
    rounds: [
      [call("c1", "ask", { field: "plan", expect: "choice", options: ["free", "team"] })],
      [text("Which plan?")],
      [text("ok")],
    ],
  });
  await eventsOf(await agent.handle(request("turn", { text: "team acme" })));
  const { id } = await store.latest("ana");
  assert.equal((await store.load(id, "ana")).mission.waiting.field, "plan");
  const session = { user: "ana" };
  assert.equal(
    (await agent.updateState({ conversationId: id, session, changes: { plan: "team" } }))
      .ok,
    true,
  );
  // "free" is not read as the answer to the question the press already answered.
  await eventsOf(
    await agent.handle(request("turn", { conversationId: id, text: "free" })),
  );
  assert.equal((await store.load(id, "ana")).mission.state.plan, "team");
});

// A press on a card of the host's own, and how it lands in the thread.

const reviewCard = (answer) => ({
  id: "review",
  surfaceId: "review",
  messages: answer ? [{ answer }] : [],
  pinned: false,
});
const showReview = {
  name: "show_review",
  description: "Show the review card.",
  inputSchema: { type: "object" },
  run: () => ({ result: { shown: true }, cards: [reviewCard()] }),
};

async function withReviewCard(rounds = [], options = {}) {
  const env = setup({
    mode: "mission",
    mission,
    tools: [showReview],
    rounds: [[call("c1", "show_review", {})], [text("Here it is.")], ...rounds],
    ...options,
  });
  await eventsOf(await env.agent.handle(request("turn", { text: "team acme" })));
  const { id } = await env.store.latest("ana");
  return { ...env, id, session: { user: "ana" } };
}

test("a press saves under the lock, keeps its card in the thread, and replies only when asked", async () => {
  const { agent, store, id, session, model } = await withReviewCard([
    [text("Saved, thanks.")],
  ]);
  const callsBefore = model.calls.length;

  // A row's Save: no reply, the card is redrawn in place, nothing else runs.
  const seen = [];
  const saved = await agent.press({
    conversationId: id,
    session,
    cardId: "review",
    changes: (state) => {
      seen.push(state.team);
      return { changes: { plan: "team" } };
    },
    cards: [reviewCard("plan saved")],
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.reply, undefined);
  assert.deepEqual(seen, ["acme"], "the rules read the state under the lock");
  assert.equal((await store.load(id, "ana")).mission.state.plan, "team");
  const restored = await restore(agent, id);
  const cards = restored.items.filter((item) => item.role === "card");
  assert.equal(cards.length, 1, "the revised card takes the first one's place");
  assert.deepEqual(cards[0].card.messages, [{ answer: "plan saved" }]);
  assert.equal(model.calls.length, callsBefore, "a press without an event runs no model");

  // The host's rules can refuse, with its own code and words.
  const refused = await agent.press({
    conversationId: id,
    session,
    cardId: "review",
    changes: () => ({
      refuse: { code: "laws", message: "US laws need a Box.", status: 422 },
    }),
  });
  assert.deepEqual(refused, {
    ok: false,
    reason: "refused",
    code: "laws",
    message: "US laws need a Box.",
    status: 422,
  });

  // "Looks good": no field changes, the card closes, and the agent replies.
  const looksGood = await agent.press({
    conversationId: id,
    session,
    cardId: "review",
    closes: ["review"],
    cards: [reviewCard("Looks good")],
    event: { type: "review_accepted" },
  });
  assert.equal(looksGood.ok, true);
  const events = await eventsOf(looksGood.reply);
  assert.equal(types(events).at(-1), "RUN_FINISHED");
  assert.ok(events.some((event) => event.type === "CARD" && event.card.pinned));

  // A closed card, and one never shown, are stale.
  for (const cardId of ["review", "nowhere"]) {
    assert.equal(
      (await agent.press({ conversationId: id, session, cardId })).reason,
      "stale",
    );
  }
  // Another person's session cannot press here, and a reserved event is refused.
  assert.equal(
    (await agent.press({ conversationId: id, session: { user: "bo" }, cardId: "review" }))
      .reason,
    "not-found",
  );
  assert.equal(
    (
      await agent.press({
        conversationId: id,
        session,
        cardId: "review",
        event: { type: "idle" },
      })
    ).reason,
    "invalid",
  );
});

test("a press waits for a running turn, and a reply that fails leaves the press saved", async () => {
  const model = hangingRunner([
    [call("c1", "show_review", {})],
    [text("Here it is.")],
    [HANG],
  ]);
  const env = setup({ mode: "mission", mission, tools: [showReview], model });
  await eventsOf(await env.agent.handle(request("turn", { text: "hello" })));
  const { id } = await env.store.latest("ana");
  const session = { user: "ana" };
  const running = env.agent.handle(request("turn", { conversationId: id, text: "more" }));
  await model.reached;
  assert.equal(
    (await env.agent.press({ conversationId: id, session, cardId: "review" })).reason,
    "busy",
  );
  await env.agent.handle(request("stop", { conversationId: id }));
  await (await running).text();

  // The model has no rounds left, so the reply fails: the press is still saved.
  const pressed = await env.agent.press({
    conversationId: id,
    session,
    cardId: "review",
    changes: { plan: "free" },
    event: { type: "plan_chosen" },
  });
  assert.equal(pressed.ok, true);
  const events = await eventsOf(pressed.reply);
  assert.equal(types(events).at(-1), "RUN_ERROR");
  assert.equal((await env.store.load(id, "ana")).mission.state.plan, "free");
});

test("the restored thread says which turn each item came from, and which tools it ran", async () => {
  const failing = {
    name: "create_account",
    description: "Create the account.",
    inputSchema: { type: "object" },
    run: () => ({ result: { error: "Email taken." }, failed: true }),
  };
  const { agent, store } = setup({
    tools: [failing],
    rounds: [[call("c1", "create_account", {})], [text("That email is taken.")]],
  });
  await eventsOf(await agent.handle(request("turn", { text: "sign me up" })));
  const { id } = await store.latest("ana");
  const restored = await restore(agent, id);
  const turnId = restored.turns[0].turnId;
  assert.ok(restored.items.every((item) => item.turnId === turnId));
  assert.deepEqual(restored.turns[0].tools, [{ name: "create_account", ok: false }]);
});

// Idle nudges: the page says the person went quiet; the server decides.

const idle = (conversationId, user = "ana") => request("idle", { conversationId }, user);

test("idle asks the open step again, then puts it off, then waits for the person", async () => {
  const { agent, store, model } = setup({
    mode: "mission",
    mission: { ...mission, idle: true },
    rounds: [
      [text("Which plan?")],
      [text("Still there? Which plan would you like?")],
      [text("Let's leave that for later. Light or dark?")],
      [text("Sure.")],
      [text("Which theme?")],
    ],
  });
  await eventsOf(await agent.handle(request("turn", { text: "team acme" })));
  const { id } = await store.latest("ana");

  const first = await eventsOf(await agent.handle(idle(id)));
  assert.equal(types(first).at(-1), "RUN_FINISHED");
  assert.match(model.calls[1].instructions, /quiet since your last reply.*"Plan"/);

  const second = await eventsOf(await agent.handle(idle(id)));
  assert.match(model.calls[2].instructions, /"Plan".*left for later/);
  const progress = second.filter((e) => e.type === "MISSION_PROGRESS").at(-1).progress;
  assert.equal(progress.steps.find((step) => step.id === "plan").status, "put-off");
  assert.equal(progress.current, "theme");

  // A third nudge in the same quiet spell does nothing, and costs no model call.
  assert.deepEqual(await (await agent.handle(idle(id))).json(), {
    ok: true,
    nudged: false,
  });
  assert.equal(model.calls.length, 3);

  // Once the person writes, nudges start over.
  await eventsOf(await agent.handle(request("turn", { conversationId: id, text: "ok" })));
  await eventsOf(await agent.handle(idle(id)));
  assert.equal(model.calls.length, 5);
});

test("idle is opt-in, owned, refused while a turn runs, and never puts off a step that says no", async () => {
  const off = setup({ mode: "mission", mission, rounds: [[text("hi")]] });
  await eventsOf(await off.agent.handle(request("turn", { text: "hi" })));
  const { id: offId } = await off.store.latest("ana");
  assert.equal((await off.agent.handle(idle(offId))).status, 404);

  const model = hangingRunner([[text("Which plan?")], [text("Plan?")], [HANG]]);
  const kept = {
    ...mission,
    idle: true,
    steps: mission.steps.map((step) =>
      step.id === "plan" ? { ...step, canPutOff: false } : step,
    ),
  };
  const { agent, store } = setup({ mode: "mission", mission: kept, model });
  await eventsOf(await agent.handle(request("turn", { text: "team acme" })));
  const { id } = await store.latest("ana");
  assert.equal((await agent.handle(idle(id, "bo"))).status, 404);
  await eventsOf(await agent.handle(idle(id)));
  assert.deepEqual(await (await agent.handle(idle(id))).json(), {
    ok: true,
    nudged: false,
  });
  assert.deepEqual((await store.load(id, "ana")).mission.putOff, []);

  const running = agent.handle(request("turn", { conversationId: id, text: "hm" }));
  await model.reached;
  assert.equal((await agent.handle(idle(id))).status, 409);
  await agent.handle(request("stop", { conversationId: id }));
  await (await running).text();
});

test("nudges count for one step: a step the host moved on to is asked before it is put off", async () => {
  const { agent, store, model } = setup({
    mode: "mission",
    mission: { ...mission, idle: true },
    rounds: [[text("Which plan?")], [text("Plan?")], [text("Light or dark?")]],
  });
  await eventsOf(await agent.handle(request("turn", { text: "team acme" })));
  const { id } = await store.latest("ana");
  await eventsOf(await agent.handle(idle(id)));
  assert.equal(
    (
      await agent.updateState({
        conversationId: id,
        session: { user: "ana" },
        changes: { plan: "team" },
      })
    ).ok,
    true,
  );

  await eventsOf(await agent.handle(idle(id)));
  assert.match(model.calls[2].instructions, /quiet since your last reply.*"Theme"/);
  assert.deepEqual((await store.load(id, "ana")).mission.putOff, []);
});

test("a reader that also finds a final field still records the rest", async () => {
  const { agent, store } = setup({
    mode: "mission",
    mission: {
      ...mission,
      steps: mission.steps.map((step) =>
        step.id === "team" ? { ...step, fields: ["team"], final: true } : step,
      ),
      readFirst: (said) => ({
        ...(/team (\w+)/.exec(said) ? { team: /team (\w+)/.exec(said)[1] } : {}),
        ...(/plan (\w+)/.exec(said) ? { plan: /plan (\w+)/.exec(said)[1] } : {}),
      }),
    },
    rounds: [[text("Which plan?")], [text("Done.")]],
  });
  await eventsOf(await agent.handle(request("turn", { text: "team acme" })));
  const { id } = await store.latest("ana");
  await eventsOf(
    await agent.handle(
      request("turn", { conversationId: id, text: "team bolt, plan team" }),
    ),
  );
  assert.deepEqual((await store.load(id, "ana")).mission.state, {
    team: "acme",
    plan: "team",
  });
});

test("beforeTurn does not run for a message sent while a reply is running", async () => {
  const seen = [];
  const model = hangingRunner([[HANG]]);
  const { agent, store } = setup({
    model,
    beforeTurn: ({ text }) => void seen.push(text),
  });
  await store.create("ana");
  const { id } = await store.latest("ana");
  const running = agent.handle(request("turn", { conversationId: id, text: "first" }));
  await model.reached;
  const busy = await agent.handle(
    request("turn", { conversationId: id, text: "123456" }),
  );
  assert.equal(busy.status, 409);
  assert.deepEqual(seen, ["first"]);
  await agent.handle(request("stop", { conversationId: id }));
  await (await running).text();

  // And a hook that answers itself frees the conversation for the next message.
  const { agent: other, store: otherStore } = setup({
    rounds: [[text("hi")]],
    beforeTurn: ({ text }) =>
      text === "code" ? { response: new Response("ok") } : undefined,
  });
  await otherStore.create("ana");
  const { id: otherId } = await otherStore.latest("ana");
  await other.handle(request("turn", { conversationId: otherId, text: "code" }));
  const next = await other.handle(
    request("turn", { conversationId: otherId, text: "hello" }),
  );
  assert.equal(next.status, 200);
  await next.text();
});

test("a press without a reply marks the step it moves to as asked", async () => {
  const { agent, id, session } = await withReviewCard();
  const press = (changes) =>
    agent.press({ conversationId: id, session, cardId: "review", changes });
  assert.equal((await press({ plan: "team" })).progress.current, "theme");
  const { progress } = await press({ theme: "dark" });
  assert.equal(progress.steps.find((step) => step.id === "theme").filled, "asked");
});
