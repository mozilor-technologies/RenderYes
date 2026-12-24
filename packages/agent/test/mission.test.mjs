import assert from "node:assert/strict";
import test from "node:test";
import {
  computeProgress,
  createAgent,
  createMemoryConversationStore,
  readAgentEvents,
  readAnswer,
  scriptedRunner,
} from "../dist/index.js";

const text = (delta) => ({ type: "text", delta });
const call = (id, name, input) => ({ type: "tool_call", id, name, input });

const steps = [
  {
    id: "name_team",
    label: "Your team name",
    done: ({ state }) => Boolean(state.team),
  },
  {
    id: "choose_plan",
    label: "Your plan",
    done: ({ state }) => Boolean(state.plan),
  },
  {
    id: "verify_email",
    label: "Verify your email",
    needs: ["name_team"],
    done: ({ facts }) => facts.emailVerified === true,
    tools: ["send_code"],
    instructions: "Ask for their email and send the code.",
  },
  { id: "invite_members", label: "Invite your team", needs: ["verify_email"] },
  {
    id: "apply_settings",
    label: "Confirm your settings",
    needs: ["verify_email"],
    actions: ["apply_settings"],
    done: ({ facts }) => facts.applied === true,
  },
];

const missionConfig = (extra = {}) => ({
  state: {
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        team: { type: "string", pattern: "^[a-z0-9-]{2,30}$" },
        plan: { enum: ["free", "team", "business"] },
        email: { type: "string" },
        agreed: { type: "boolean" },
      },
    },
    initial: {},
    check: (state) => (state.team === "admin" ? ["That team name is taken."] : []),
  },
  steps,
  recipe: (state) =>
    steps
      .map((step) => step.id)
      .filter((id) => id !== "invite_members" || state.plan === "team"),
  facts: (session) => session.facts,
  pinned: (state) => ({
    id: "preview",
    surfaceId: "preview",
    messages: [{ state }],
    pinned: false,
  }),
  ...extra,
});

const sendCode = {
  name: "send_code",
  description: "Send the code.",
  inputSchema: { type: "object" },
  run: () => ({ result: { sent: true } }),
};
const help = {
  name: "help",
  description: "Search help.",
  inputSchema: { type: "object" },
  run: () => ({ result: { articles: [] } }),
};

function setup({ rounds, mission = {}, ...options }) {
  const facts = { emailVerified: false, applied: false };
  const store = createMemoryConversationStore();
  const feed = [];
  const model = scriptedRunner(rounds);
  const agent = createAgent({
    mode: "mission",
    instructions: "You set up workspaces.",
    model,
    store,
    tools: [sendCode, help],
    mission: missionConfig(mission),
    resolveSession: (request) => ({
      user: request.headers.get("x-user") ?? "ana",
      facts,
    }),
    conversationKey: (session) => session.user,
    onTurn: (record) => feed.push(record),
    onError: (error) => {
      throw error;
    },
    ...options,
  });
  return { agent, store, model, facts, feed };
}

const post = (body, user = "ana") =>
  new Request("http://host/api/agent/turn", {
    method: "POST",
    headers: { "content-type": "application/json", "x-user": user },
    body: JSON.stringify(body),
  });

async function turn(agent, body) {
  const response = await agent.handle(post(body));
  return readAgentEvents(await response.text()).events;
}

const toolNames = (modelCall) => modelCall.tools.map((tool) => tool.name).sort();

test("progress follows needs, recipes, done-checks and put-off steps", () => {
  const prepared = {
    config: missionConfig(),
    byId: new Map(steps.map((step) => [step.id, step])),
    gatedTools: new Set(),
    gatedActions: new Map(),
  };
  const record = (state, putOff = []) => ({ active: true, state, putOff, quietTurns: 0 });
  const status = (progress) =>
    Object.fromEntries(progress.steps.map((s) => [s.id, s.status]));

  const start = computeProgress(prepared, record({}), {});
  assert.deepEqual(status(start), {
    name_team: "open",
    choose_plan: "open",
    verify_email: "locked",
    apply_settings: "locked",
  });
  assert.equal(start.current, "name_team");

  const teamPlan = computeProgress(prepared, record({ team: "acme", plan: "team" }), {
    emailVerified: true,
  });
  assert.equal(status(teamPlan).invite_members, "open", "the recipe adds a step");
  assert.equal(teamPlan.current, "invite_members");

  const putOff = computeProgress(prepared, record({ team: "acme" }, ["choose_plan"]), {});
  assert.equal(status(putOff).choose_plan, "put-off");
  assert.equal(putOff.current, "verify_email");

  const done = computeProgress(prepared, record({ team: "acme", plan: "free" }), {
    emailVerified: true,
    applied: true,
  });
  assert.equal(done.complete, true);
});

test("answers to a waiting question are read by code", () => {
  assert.equal(readAnswer({ field: "agreed", expect: "yes_no" }, "Yes please"), true);
  assert.equal(readAnswer({ field: "agreed", expect: "yes_no" }, "nope"), false);
  assert.equal(
    readAnswer({ field: "agreed", expect: "yes_no" }, "what does that mean?"),
    undefined,
  );
  assert.equal(
    readAnswer({ field: "email", expect: "email" }, "it's ana@acme.test thanks"),
    "ana@acme.test",
  );
  const choice = {
    field: "plan",
    expect: "choice",
    options: ["team", "business"],
  };
  assert.equal(readAnswer(choice, "We want the team plan"), "team");
  assert.equal(readAnswer(choice, "team or business, not sure"), undefined);
});

test("before the mission starts the model only gets start_mission, then the steps open", async () => {
  const { agent, model } = setup({
    rounds: [
      [text("Hi! What brings you here?")],
      [call("s", "start_mission", {})],
      [text("Great, what's your team called?")],
    ],
  });
  const first = await turn(agent, { text: "hello" });
  assert.deepEqual(toolNames(model.calls[0]), ["help", "start_mission"]);
  assert.match(model.calls[0].instructions, /not started/);
  const progress = first.find((event) => event.type === "MISSION_PROGRESS").progress;
  assert.equal(progress.active, false);

  const second = await turn(agent, {
    text: "I want to set up a workspace",
    conversationId: first[0].conversationId,
  });
  assert.deepEqual(toolNames(model.calls[2]), ["ask", "help", "put_off", "update_state"]);
  assert.match(model.calls[2].instructions, /Current step: Your team name/);
  const last = second
    .filter((event) => event.type === "MISSION_PROGRESS")
    .at(-1).progress;
  assert.equal(last.active, true);
  assert.equal(last.current, "name_team");
});

test("state changes are checked: the schema and the host's rules can refuse", async () => {
  const { agent, model, store } = setup({
    mission: { startsActive: true },
    rounds: [
      [
        call("a", "update_state", { changes: { team: "Not A Name!" } }),
        call("b", "update_state", { changes: { team: "admin" } }),
        call("c", "update_state", { changes: { team: "acme" } }),
      ],
      [text("Saved.")],
    ],
  });
  const events = await turn(agent, { text: "we're acme" });
  const results = model.calls[1].messages.at(-1).results;
  assert.equal(results[0].ok, false);
  assert.match(results[0].output.problems[0], /team/);
  assert.deepEqual(results[1].output.problems, ["That team name is taken."]);
  assert.equal(results[2].ok, true);

  const saved = await store.get(events[0].conversationId);
  assert.deepEqual(saved.mission.state, { team: "acme" });
  const pinned = events.filter((event) => event.type === "CARD" && event.card.pinned);
  assert.equal(pinned.length, 1, "the pinned card is redrawn once the state changed");
  assert.equal(JSON.stringify(model.calls[1].messages).includes("preview"), false);
});

test("a typed answer to a waiting question fills the state before the model runs", async () => {
  const { agent, model, store } = setup({
    mission: { startsActive: true },
    rounds: [
      [
        call("q", "ask", {
          field: "plan",
          expect: "choice",
          options: ["free", "team", "business"],
        }),
      ],
      [text("Which plan do you want?")],
      [text("Thanks!")],
    ],
  });
  const first = await turn(agent, { text: "hi" });
  const id = first[0].conversationId;
  await turn(agent, { text: "Business", conversationId: id });
  assert.match(model.calls[2].instructions, /read as plan = "business"/);
  assert.deepEqual((await store.get(id)).mission.state, { plan: "business" });
  assert.equal((await store.get(id)).mission.waiting, undefined);
});

test("askCard turns a question into answer buttons, and a pressed answer is read like typing", async () => {
  const askCard = ({ field, options, closed }) => ({
    id: `ask-${field}`,
    surfaceId: "ask",
    messages: [{ options, ...(closed ? { closed: true, answer: closed.answer } : {}) }],
    pinned: false,
  });
  const { agent, store } = setup({
    mission: { startsActive: true, askCard },
    rounds: [
      [call("q", "ask", { field: "plan", expect: "choice", options: ["free", "team"] })],
      [text("Which plan?")],
      [call("y", "ask", { field: "agreed", expect: "yes_no" })],
      [text("Agree?")],
      [call("e", "ask", { field: "email", expect: "email" })],
      [text("Your email?")],
    ],
  });
  const cardsOf = (events) =>
    events
      .filter((event) => event.type === "CARD" && event.card.surfaceId === "ask")
      .map((event) => event.card);
  const first = await turn(agent, { text: "hi" });
  const id = first[0].conversationId;
  assert.deepEqual(cardsOf(first)[0].messages[0].options, ["free", "team"]);

  const second = await turn(agent, { text: "team", conversationId: id });
  assert.equal((await store.get(id)).mission.state.plan, "team", "the pressed answer");
  const [answered, next] = cardsOf(second);
  assert.equal(answered.id, cardsOf(first)[0].id, "drawn again in the question's place");
  assert.deepEqual(answered.messages[0], {
    options: ["free", "team"],
    closed: true,
    answer: "team",
  });
  assert.deepEqual(next.messages[0].options, ["Yes", "No"]);

  const third = await turn(agent, { text: "Yes", conversationId: id });
  assert.equal((await store.get(id)).mission.state.agreed, true);
  assert.deepEqual(
    cardsOf(third).map((card) => card.messages[0].answer),
    ["Yes"],
    "the yes/no card answered; an email is typed, so no new buttons",
  );

  const restored = await (
    await agent.handle(
      new Request(`http://host/api/agent/conversation?id=${id}`, {
        headers: { "x-user": "ana" },
      }),
    )
  ).json();
  const asked = restored.items.filter((item) => item.card?.surfaceId === "ask");
  assert.deepEqual(
    asked.map((item) => item.card.messages[0].answer),
    ["team", "Yes"],
    "each question once, answered, where it was asked",
  );
});

test("a yes/no question may name its own two answers, and they are read", async () => {
  const askCard = ({ field, options }) => ({
    id: `ask-${field}`,
    surfaceId: "ask",
    messages: [{ options }],
    pinned: false,
  });
  const { agent, model, store } = setup({
    mission: { startsActive: true, askCard },
    rounds: [
      [
        call("bad", "ask", {
          field: "agreed",
          expect: "yes_no",
          options: ["Yes", "No", "Maybe"],
        }),
        call("y", "ask", {
          field: "agreed",
          expect: "yes_no",
          options: ["I agree", "Not yet"],
        }),
      ],
      [text("Do you agree?")],
      [text("Thanks.")],
    ],
  });
  const first = await turn(agent, { text: "hi" });
  const id = first[0].conversationId;
  const [refused] = model.calls[1].messages.at(-1).results;
  assert.match(refused.output.error, /two answers/);
  const card = first.find(
    (event) => event.type === "CARD" && event.card.surfaceId === "ask",
  );
  assert.deepEqual(card.card.messages[0].options, ["I agree", "Not yet"]);

  await turn(agent, { text: "I agree", conversationId: id });
  assert.equal((await store.get(id)).mission.state.agreed, true);
  assert.equal(
    readAnswer(
      { field: "agreed", expect: "yes_no", options: ["I agree", "Not yet"] },
      "not yet",
    ),
    false,
  );
});

test("readFirst understands a message before the model, and bad readings are dropped", async () => {
  const { agent, store } = setup({
    mission: {
      startsActive: true,
      readFirst: (text) =>
        text.includes("team ")
          ? { team: text.match(/team (\S+)/)[1] }
          : { team: "Not A Name!" },
    },
    rounds: [[text("Got it.")], [text("Hmm.")]],
  });
  const first = await turn(agent, { text: "it's team acme" });
  const id = first[0].conversationId;
  assert.equal((await store.get(id)).mission.state.team, "acme");
  await turn(agent, { text: "something else", conversationId: id });
  assert.equal((await store.get(id)).mission.state.team, "acme");
});

test("a step's tools are open only while it is current, and calling a closed one is refused", async () => {
  const { agent, model, facts } = setup({
    mission: { startsActive: true },
    rounds: [
      [call("x", "send_code", {})],
      [text("I can't send it yet.")],
      [
        call("w", "update_state", {
          changes: { team: "acme", plan: "free" },
        }),
      ],
      [text("Now your email.")],
      [call("y", "send_code", {})],
      [text("Sent.")],
    ],
  });
  const first = await turn(agent, { text: "send me the code" });
  assert.equal(toolNames(model.calls[0]).includes("send_code"), false);
  assert.match(
    model.calls[1].messages.at(-1).results[0].output.error,
    /not available at this step/,
  );

  const id = first[0].conversationId;
  await turn(agent, { text: "acme, free plan", conversationId: id });
  assert.equal(
    toolNames(model.calls[3]).includes("send_code"),
    true,
    "open once verify_email is current",
  );
  await turn(agent, { text: "go", conversationId: id });
  assert.equal(model.calls[5].messages.at(-1).results[0].ok, true);
  facts.emailVerified = true;
});

test("put_off skips a step and the next one becomes current", async () => {
  const { agent, store } = setup({
    mission: { startsActive: true },
    rounds: [
      [
        call("p", "put_off", { step: "choose_plan" }),
        call("w", "update_state", { changes: { team: "acme" } }),
      ],
      [text("Sure.")],
    ],
  });
  const events = await turn(agent, { text: "skip the plan question" });
  const progress = events
    .filter((event) => event.type === "MISSION_PROGRESS")
    .at(-1).progress;
  assert.equal(progress.steps.find((s) => s.id === "choose_plan").status, "put-off");
  assert.equal(progress.current, "verify_email");
  assert.deepEqual((await store.get(events[0].conversationId)).mission.putOff, [
    "choose_plan",
  ]);
});

test("the guard refuses an action until its step is reached", async () => {
  const { agent, facts } = setup({
    mission: { startsActive: true },
    rounds: [[call("w", "update_state", { changes: { team: "acme" } })], [text("ok")]],
  });
  const session = { user: "ana", facts };
  assert.equal(
    await agent.missionAllows({ session, actionId: "apply_settings" }),
    false,
    "no conversation yet",
  );
  await turn(agent, { text: "acme" });
  assert.equal(
    await agent.missionAllows({ session, actionId: "apply_settings" }),
    false,
    "email not verified",
  );
  facts.emailVerified = true;
  assert.equal(await agent.missionAllows({ session, actionId: "apply_settings" }), true);
  assert.equal(
    await agent.missionAllows({ session, actionId: "something_else" }),
    true,
    "not gated",
  );
  assert.equal(
    await agent.missionAllows({
      session: { user: "ben", facts },
      actionId: "apply_settings",
    }),
    false,
  );
});

test("the guard can read the conversation the press came from, not only the latest", async () => {
  const { agent, facts } = setup({
    rounds: [
      [call("s", "start_mission", {})],
      [text("Let's start.")],
      [text("Hello again.")],
    ],
  });
  facts.emailVerified = true;
  const session = { user: "ana", facts };
  const started = await turn(agent, { text: "set up my workspace" });
  const other = await turn(agent, { text: "just a question" });
  const allows = (conversationId) =>
    agent.missionAllows({ session, actionId: "apply_settings", conversationId });
  assert.equal(await allows(undefined), false, "the latest has not started its steps");
  assert.equal(await allows(started[0].conversationId), true);
  assert.equal(await allows(other[0].conversationId), false);
  assert.equal(
    await agent.missionAllows({
      session: { user: "ben", facts },
      actionId: "apply_settings",
      conversationId: started[0].conversationId,
    }),
    false,
    "someone else's conversation",
  );
});

test("wake runs a turn from an outside event, and listen delivers it to an open tab", async () => {
  const { agent, facts, feed, model } = setup({
    mission: { startsActive: true },
    rounds: [[text("What's your email?")], [text("Your email is verified!")]],
  });
  const first = await turn(agent, { text: "hi" });
  const id = first[0].conversationId;

  const listening = await agent.handle(
    new Request(`http://host/api/agent/listen?id=${id}`, {
      headers: { "x-user": "ana" },
    }),
  );
  assert.equal(listening.status, 200);
  const reader = listening.body.getReader();
  await reader.read(); // the opening comment

  facts.emailVerified = true;
  const woke = await agent.wake({
    conversationId: id,
    owner: "ana",
    session: { user: "ana", facts },
    event: { type: "email_verified" },
  });
  assert.equal(woke.ok, true);

  let buffer = "";
  const decoder = new TextDecoder();
  while (!buffer.includes("RUN_FINISHED")) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value);
  }
  await reader.cancel();
  const types = readAgentEvents(buffer).events.map((event) => event.type);
  assert.ok(types.includes("TEXT_MESSAGE_CONTENT"));
  assert.equal(types.at(-1), "RUN_FINISHED");

  const seen = model.calls[1].messages.at(-1);
  assert.deepEqual([seen.role, seen.type], ["event", "email_verified"]);
  assert.equal(feed.at(-1).trigger, "wake");

  assert.equal(
    (
      await agent.wake({
        conversationId: id,
        owner: "ben",
        session: {},
        event: { type: "x" },
      })
    ).reason,
    "not-found",
  );
  assert.equal(
    (
      await agent.wake({
        conversationId: id,
        owner: "ana",
        session: {},
        event: { type: "bad type!" },
      })
    ).reason,
    "invalid",
  );
  const theirs = await agent.handle(
    new Request(`http://host/api/agent/listen?id=${id}`, {
      headers: { "x-user": "ben" },
    }),
  );
  assert.equal(theirs.status, 404);
});

test("records carry the steps before and after, and the stuck flag after quiet turns", async () => {
  const quiet = Array.from({ length: 6 }, () => [text("What's your team called?")]);
  const { agent, feed, model } = setup({
    mission: { startsActive: true, stuckAfterTurns: 2 },
    rounds: [
      [call("w", "update_state", { changes: { team: "acme" } })],
      [text("Thanks.")],
      ...quiet,
    ],
  });
  const first = await turn(agent, { text: "acme" });
  assert.equal(feed[0].stepBefore, "name_team");
  assert.equal(feed[0].stepAfter, "choose_plan");
  assert.equal(feed[0].trigger, "visitor");

  const id = first[0].conversationId;
  for (let i = 0; i < 3; i++) await turn(agent, { text: "hmm", conversationId: id });
  assert.equal(feed[1].stuck, undefined);
  assert.equal(feed[3].stuck, true);
  assert.match(model.calls.at(-1).instructions, /not moved for several turns/);
});

test("once every step is done the conversation carries on, only final steps stay fixed, and an undone step reopens", async () => {
  const { agent, model, facts, feed, store } = setup({
    mission: {
      startsActive: true,
      stuckAfterTurns: 2,
      afterwards: "You now help them read their dashboard.",
      steps: steps.map((step) =>
        step.id === "name_team" ? { ...step, fields: ["team"], final: true } : step,
      ),
    },
    rounds: [
      [
        call("w", "update_state", {
          changes: { team: "acme", plan: "free" },
        }),
      ],
      [text("Thanks, now verify your email.")],
      [call("u", "update_state", { changes: { team: "other-team" } })],
      [text("That's already set up.")],
      ...Array.from({ length: 3 }, () => [text("Here is your dashboard.")]),
      [call("x", "update_state", { changes: { team: "x-team" } })],
      [text("Let's verify your new email.")],
    ],
  });
  const first = await turn(agent, { text: "acme, free plan" });
  const id = first[0].conversationId;
  facts.emailVerified = true;
  facts.applied = true;

  const second = await turn(agent, { text: "change my team name", conversationId: id });
  const done = model.calls[2];
  assert.deepEqual(
    toolNames(done),
    ["ask", "help", "update_state"],
    "step tools and put_off close; changes stay open",
  );
  assert.match(done.instructions, /all done/);
  assert.match(done.instructions, /can no longer be changed here: team/);
  assert.match(done.instructions, /read their dashboard/);
  assert.doesNotMatch(done.instructions, /Guided steps|Current step/);
  assert.match(
    JSON.stringify(model.calls[3].messages.at(-1).results[0].output),
    /team can no longer be changed/,
  );
  assert.equal((await store.get(id)).mission.state.team, "acme");
  const progress = second.filter((e) => e.type === "MISSION_PROGRESS").at(-1).progress;
  assert.equal(progress.complete, true);

  for (let i = 0; i < 3; i++)
    await turn(agent, { text: "and this?", conversationId: id });
  assert.equal(feed.at(-1).stuck, undefined, "a finished mission is never stuck");
  assert.doesNotMatch(model.calls.at(-1).instructions, /not moved/);

  // A fact that turns off reopens its step, with its instructions and tools;
  // the final step is still done, so its field stays fixed.
  facts.emailVerified = false;
  const reopened = await turn(agent, { text: "I changed my email", conversationId: id });
  const step = model.calls[7];
  assert.ok(toolNames(step).includes("send_code"));
  assert.ok(toolNames(step).includes("put_off"));
  assert.match(step.instructions, /Ask for their email and send the code/);
  assert.doesNotMatch(step.instructions, /all done/);
  assert.match(
    JSON.stringify(model.calls[8].messages.at(-1).results[0].output),
    /team can no longer be changed/,
  );
  assert.equal((await store.get(id)).mission.state.team, "acme");
  const after = reopened.filter((e) => e.type === "MISSION_PROGRESS").at(-1).progress;
  assert.equal(after.complete, false);
  assert.equal(after.current, "verify_email");
});

test("the restore route returns where the mission stands and the pinned card", async () => {
  const { agent } = setup({
    mission: { startsActive: true },
    rounds: [[call("w", "update_state", { changes: { team: "acme" } })], [text("ok")]],
  });
  const events = await turn(agent, { text: "acme" });
  const body = await (
    await agent.handle(
      new Request(`http://host/api/agent/conversation?id=${events[0].conversationId}`, {
        headers: { "x-user": "ana" },
      }),
    )
  ).json();
  assert.equal(body.mission.progress.current, "choose_plan");
  assert.equal(body.mission.pinned.pinned, true);
  assert.deepEqual(body.mission.pinned.messages, [{ state: { team: "acme" } }]);
});

test("mission mode needs its config, and built-in tool names are reserved", () => {
  const base = {
    instructions: "x",
    model: scriptedRunner([]),
    resolveSession: () => ({}),
    conversationKey: () => "k",
  };
  assert.throws(() => createAgent({ ...base, mode: "mission" }), /needs `mission`/);
  assert.throws(
    () =>
      createAgent({
        ...base,
        mode: "free",
        tools: [
          {
            name: "update_state",
            description: "x",
            inputSchema: { type: "object" },
            run: () => ({}),
          },
        ],
      }),
    /reserved/,
  );
  assert.throws(
    () =>
      createAgent({
        ...base,
        mode: "mission",
        mission: { ...missionConfig(), steps: [{ id: "a", label: "A", needs: ["zzz"] }] },
      }),
    /unknown step/,
  );
});
