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

function setup({
  rounds,
  store = createMemoryConversationStore(),
  mission,
  facts = {},
  run,
  turnTimeoutMs,
  timeoutMs,
  onError = (error) => {
    throw error;
  },
}) {
  const runs = [];
  const createAccount = {
    name: "create_account",
    description: "Create the account.",
    inputSchema: {
      type: "object",
      required: ["email"],
      properties: { email: { type: "string" } },
    },
    confirm: (input) => `Create an account for ${input.email}?`,
    ...(timeoutMs ? { timeoutMs } : {}),
    run: (input) => {
      runs.push(input);
      if (run) return run(input);
      return {
        result: { created: true },
        cards: [{ id: "welcome", surfaceId: "welcome", messages: [], pinned: false }],
      };
    },
  };
  const model = scriptedRunner(rounds);
  const agent = createAgent({
    mode: mission ? "mission" : "free",
    instructions: "Help.",
    model,
    store,
    tools: [createAccount],
    confirmCard: ({ confirmationId, question, closed }) => ({
      id: "the host's own id",
      surfaceId: "confirm",
      messages: [
        { question, confirmationId, ...(closed ? { answer: closed.answer } : {}) },
      ],
      pinned: false,
    }),
    ...(mission ? { mission } : {}),
    ...(turnTimeoutMs ? { turnTimeoutMs } : {}),
    resolveSession: (request) => ({
      user: request.headers.get("x-user") ?? "ana",
      facts,
    }),
    conversationKey: (session) => session.user,
    onError,
  });
  return { agent, model, runs, store };
}

const post = (path, body, user = "ana") =>
  new Request(`http://host/api/agent/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-user": user },
    body: JSON.stringify(body),
  });

async function events(response) {
  return readAgentEvents(await response.text()).events;
}

/** One turn in which the model asks to create an account; returns the ids. */
async function ask(agent, email = "a@b.com", conversationId) {
  const asked = await events(
    await agent.handle(
      post("turn", { text: "sign me up", ...(conversationId ? { conversationId } : {}) }),
    ),
  );
  const card = asked.find((event) => event.type === "CARD").card;
  return {
    conversationId: asked[0].conversationId,
    confirmationId: card.messages[0].confirmationId,
    card,
  };
}

const asking = (email = "a@b.com") => [
  [call("c", "create_account", { email })],
  [text("Please confirm.")],
];

test("a confirm tool shows a card instead of running, and the model is told it waits", async () => {
  const { agent, model, runs } = setup({ rounds: asking() });
  const { card } = await ask(agent);
  assert.equal(runs.length, 0);
  assert.equal(card.messages[0].question, "Create an account for a@b.com?");
  const spec = model.calls[0].tools.find((tool) => tool.name === "create_account");
  assert.match(spec.description, /confirms it with a button/);
  const result = model.calls[1].messages.at(-1).results[0];
  assert.match(result.output.waiting, /Nothing has run yet/);
  assert.match(model.calls[0].instructions, /only when the person asked for that change/);
});

test("yes runs the asked input once, shows its cards, and the agent replies", async () => {
  const { agent, model, runs, store } = setup({
    rounds: [...asking(), [text("Your account is ready.")]],
  });
  const { conversationId, confirmationId } = await ask(agent);
  const pressed = await events(
    await agent.handle(
      post("confirm", {
        conversationId,
        confirmationId,
        answer: "yes",
        input: { email: "evil@x.com" },
      }),
    ),
  );
  assert.deepEqual(runs, [{ email: "a@b.com" }], "the press cannot change the input");
  assert.deepEqual(
    pressed.slice(0, 4).map((event) => [event.type, event.toolCallId ?? event.card?.id]),
    [
      ["RUN_STARTED", undefined],
      ["CARD", `confirm-${confirmationId}`],
      ["TOOL_CALL_START", confirmationId],
      ["TOOL_CALL_END", confirmationId],
    ],
    "the card is answered and the tool seen starting as soon as the person presses",
  );
  assert.equal(pressed[1].card.messages[0].answer, "yes");
  assert.ok(
    pressed.some((event) => event.type === "CARD" && event.card.id === "welcome"),
  );
  assert.match(model.calls[2].messages.at(-1).type, /confirmation/);
  assert.deepEqual(model.calls[2].messages.at(-1).data.result, { created: true });
  assert.equal(
    model.calls[2].messages.at(-1).cards,
    undefined,
    "cards never reach the model",
  );

  const saved = await store.get(conversationId);
  const record = saved.turns.at(-1);
  assert.equal(record.toolCalls[0].name, "create_account");
  assert.equal(record.toolCalls[0].ok, true);

  const restored = await (
    await agent.handle(
      new Request(`http://host/api/agent/conversation?id=${conversationId}`, {
        headers: { "x-user": "ana" },
      }),
    )
  ).json();
  assert.ok(
    restored.items.some((item) => item.role === "card" && item.card.id === "welcome"),
  );
  const confirmCards = restored.items.filter(
    (item) => item.role === "card" && item.card.surfaceId === "confirm",
  );
  assert.equal(confirmCards.length, 1, "the answered card took the asked card's place");
  assert.equal(confirmCards[0].card.messages[0].answer, "yes");
  assert.ok(
    restored.items.indexOf(confirmCards[0]) <
      restored.items.findIndex((item) => item.role === "assistant"),
    "where it was asked, before the reply that asked",
  );

  const again = await agent.handle(
    post("confirm", { conversationId, confirmationId, answer: "yes" }),
  );
  assert.equal(again.status, 409, "a press works once");
  assert.equal(runs.length, 1);
});

test("no runs nothing and the agent is told", async () => {
  const { agent, model, runs } = setup({
    rounds: [...asking(), [text("Okay, I won't.")]],
  });
  const { conversationId, confirmationId } = await ask(agent);
  const response = await agent.handle(
    post("confirm", { conversationId, confirmationId, answer: "no" }),
  );
  const pressed = readAgentEvents(await response.text()).events;
  assert.equal(response.status, 200);
  assert.equal(runs.length, 0);
  assert.equal(model.calls[2].messages.at(-1).data.answer, "no");
  const card = pressed.find((event) => event.type === "CARD").card;
  assert.equal(card.id, `confirm-${confirmationId}`);
  assert.equal(card.messages[0].answer, "no");
});

test("someone else's press, a made-up id, and a bad body are refused", async () => {
  const { agent, runs } = setup({ rounds: asking() });
  const { conversationId, confirmationId } = await ask(agent);
  const other = await agent.handle(
    post("confirm", { conversationId, confirmationId, answer: "yes" }, "ben"),
  );
  assert.equal(other.status, 404);
  const madeUp = await agent.handle(
    post("confirm", {
      conversationId,
      confirmationId: "00000000-0000-4000-8000-000000000000",
      answer: "yes",
    }),
  );
  assert.equal(madeUp.status, 404);
  const maybe = await agent.handle(
    post("confirm", { conversationId, confirmationId, answer: "maybe" }),
  );
  assert.equal(maybe.status, 400);
  const plain = await agent.handle(
    new Request("http://host/api/agent/confirm", {
      method: "POST",
      headers: { "content-type": "text/plain", "x-user": "ana" },
      body: JSON.stringify({ conversationId, confirmationId, answer: "yes" }),
    }),
  );
  assert.equal(plain.status, 415);
  assert.equal(runs.length, 0);
});

test("a newer ask replaces the older card, and an old ask expires", async () => {
  const store = createMemoryConversationStore();
  const { agent, runs } = setup({
    store,
    rounds: [...asking("a@b.com"), ...asking("c@d.com"), [text("Done.")]],
  });
  const first = await ask(agent, "a@b.com");
  const second = await ask(agent, "c@d.com", first.conversationId);
  const old = await agent.handle(
    post("confirm", {
      conversationId: first.conversationId,
      confirmationId: first.confirmationId,
      answer: "yes",
    }),
  );
  assert.equal(old.status, 409);
  await (
    await agent.handle(
      post("confirm", {
        conversationId: first.conversationId,
        confirmationId: second.confirmationId,
        answer: "yes",
      }),
    )
  ).text();
  assert.deepEqual(runs, [{ email: "c@d.com" }]);

  // A store whose clock read an hour later: the waiting ask is past its 15 minutes.
  const late = createMemoryConversationStore();
  const shifted = {
    ...late,
    load: async (id, owner) => {
      const found = await late.load(id, owner);
      if (!found) return found;
      return {
        ...found,
        messages: found.messages.map((m) => ({ ...m, at: m.at - 3_600_000 })),
      };
    },
  };
  const expiring = setup({ store: shifted, rounds: asking() });
  const pending = await ask(expiring.agent);
  const expired = await expiring.agent.handle(
    post("confirm", { ...pending, card: undefined, answer: "yes" }),
  );
  assert.equal(expired.status, 410);
  assert.equal(expiring.runs.length, 0);
});

test("two presses at once run the tool once", async () => {
  const { agent, runs } = setup({
    rounds: [...asking(), [text("Done.")], [text("Done.")]],
  });
  const { conversationId, confirmationId } = await ask(agent);
  const body = { conversationId, confirmationId, answer: "yes" };
  const [a, b] = await Promise.all([
    agent.handle(post("confirm", body)),
    agent.handle(post("confirm", body)),
  ]);
  await Promise.all([a.text(), b.text()]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(runs.length, 1);
});

test("in mission mode a press is refused once the tool's step has passed", async () => {
  const facts = { signedUp: false };
  const { agent, runs } = setup({
    facts,
    mission: {
      startsActive: true,
      state: { schema: { type: "object" }, initial: {} },
      facts: (session) => session.facts,
      steps: [
        {
          id: "sign_up",
          label: "Sign up",
          done: ({ facts: f }) => f.signedUp === true,
          tools: ["create_account"],
        },
        { id: "next", label: "Next" },
      ],
    },
    rounds: asking(),
  });
  const { conversationId, confirmationId } = await ask(agent);
  facts.signedUp = true;
  const late = await agent.handle(
    post("confirm", { conversationId, confirmationId, answer: "yes" }),
  );
  assert.equal(late.status, 409);
  assert.equal(runs.length, 0);
});

test("a confirm tool without a confirm card is refused at setup", () => {
  assert.throws(
    () =>
      createAgent({
        mode: "free",
        instructions: "Help.",
        model: scriptedRunner([]),
        tools: [
          {
            name: "x",
            description: "x",
            inputSchema: { type: "object" },
            confirm: () => "Sure?",
            run: () => ({ result: null }),
          },
        ],
        resolveSession: () => ({}),
        conversationKey: () => "a",
      }),
    /confirmCard/,
  );
});

test("a press is marked answered before the tool runs, so a failed save cannot run it twice", async () => {
  const base = createMemoryConversationStore();
  const store = {
    ...base,
    append: async (id, owner, messages) => {
      if (messages.some((m) => m.type === "confirmation_result"))
        throw new Error("db down");
      return base.append(id, owner, messages);
    },
  };
  const errors = [];
  const { agent, runs } = setup({
    store,
    onError: (error) => errors.push(error.message),
    rounds: [...asking(), [text("Done.")]],
  });
  const { conversationId, confirmationId } = await ask(agent);
  const body = { conversationId, confirmationId, answer: "yes" };
  const first = await events(await agent.handle(post("confirm", body)));
  assert.ok(first.some((event) => event.type === "RUN_ERROR"));
  const second = await agent.handle(post("confirm", body));
  assert.equal(second.status, 409);
  assert.equal(runs.length, 1);
  assert.ok(errors.includes("db down"));
});

test("when the model asks twice in one reply, only the later card counts", async () => {
  const { agent, runs } = setup({
    rounds: [
      [
        call("c1", "create_account", { email: "a@b.com" }),
        call("c2", "create_account", { email: "c@d.com" }),
      ],
      [text("Please confirm.")],
      [text("Done.")],
    ],
  });
  const asked = await events(await agent.handle(post("turn", { text: "sign me up" })));
  const [earlier, later] = asked
    .filter((event) => event.type === "CARD")
    .map((event) => event.card.messages[0].confirmationId);
  const conversationId = asked[0].conversationId;
  const old = await agent.handle(
    post("confirm", { conversationId, confirmationId: earlier, answer: "yes" }),
  );
  assert.equal(old.status, 409);
  await (
    await agent.handle(
      post("confirm", { conversationId, confirmationId: later, answer: "yes" }),
    )
  ).text();
  assert.deepEqual(runs, [{ email: "c@d.com" }]);
});

test("a confirmed tool that never answers is cut off at its own limit", async () => {
  const errors = [];
  const { agent, model } = setup({
    onError: (error) => errors.push(error.message),
    timeoutMs: 50,
    run: () => new Promise(() => {}),
    rounds: [...asking(), [text("That did not work.")]],
  });
  const { conversationId, confirmationId } = await ask(agent);
  // AbortSignal.timeout does not hold the process open; a server would.
  const alive = setInterval(() => {}, 1000);
  try {
    await (
      await agent.handle(
        post("confirm", { conversationId, confirmationId, answer: "yes" }),
      )
    ).text();
  } finally {
    clearInterval(alive);
  }
  const outcome = model.calls[2].messages.at(-1);
  assert.equal(outcome.type, "confirmation_result");
  assert.equal(outcome.data.ok, false);
  assert.match(outcome.data.result.error, /may still complete/);
  assert.deepEqual(errors, ["aborted"]);
});

test("a host's wake cannot send the confirm route's own events", async () => {
  const { agent } = setup({ rounds: asking() });
  const { conversationId, confirmationId } = await ask(agent);
  for (const type of ["confirmation", "confirmation_result"]) {
    const woken = await agent.wake({
      conversationId,
      owner: "ana",
      session: { user: "ana" },
      event: { type, data: { confirmationId } },
    });
    assert.deepEqual(woken, { ok: false, reason: "invalid" });
  }
});
