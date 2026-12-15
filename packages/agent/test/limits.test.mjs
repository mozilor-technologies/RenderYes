import assert from "node:assert/strict";
import test from "node:test";
import {
  createAgent,
  createMemoryConversationStore,
  createMemoryLimitStore,
  readAgentEvents,
  scriptedRunner,
} from "../dist/index.js";

const text = (delta) => ({ type: "text", delta });
const finish = (inputTokens, outputTokens, modelId) => ({
  type: "finish",
  usage: { inputTokens, outputTokens },
  ...(modelId ? { modelId } : {}),
});

function setup({ rounds, limits, tools = [] }) {
  const model = scriptedRunner(rounds);
  const store = createMemoryConversationStore();
  const refused = [];
  const feed = [];
  const agent = createAgent({
    mode: "free",
    instructions: "Help.",
    model,
    store,
    tools,
    resolveSession: (request) => ({
      user: request.headers.get("x-user") ?? "ana",
      ip: request.headers.get("x-ip") ?? "1.1.1.1",
    }),
    conversationKey: (session) => session.user,
    onTurn: (record) => feed.push(record),
    limits: limits && { ...limits, onLimit: (event) => refused.push(event) },
  });
  return { agent, model, store, refused, feed };
}

const post = (user = "ana", ip) =>
  new Request("http://host/api/agent/turn", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-user": user,
      ...(ip ? { "x-ip": ip } : {}),
    },
    body: JSON.stringify({ text: "hi" }),
  });

async function events(response) {
  return readAgentEvents(await response.text()).events;
}

const many = (n) => Array.from({ length: n }, () => [text("ok")]);

test("the default request limit allows 20 turns a minute per person, then refuses with Retry-After", async () => {
  // A fixed clock: on the real one, a run that crosses a minute starts a new window.
  const store = createMemoryLimitStore({ now: () => 1_800_000_030_000 });
  const { agent, model } = setup({ rounds: many(25), limits: { store } });
  for (let i = 0; i < 20; i++) assert.equal((await agent.handle(post())).status, 200);
  const refused = await agent.handle(post());
  assert.equal(refused.status, 429);
  const wait = Number(refused.headers.get("retry-after"));
  assert.ok(wait >= 1 && wait <= 60);
  assert.match((await refused.json()).error, /Too many messages/);
  assert.equal(model.calls.length, 20, "nothing ran for the refused turn");
  assert.equal(
    (await agent.handle(post("ben"))).status,
    200,
    "another person is unaffected",
  );
});

test("the request limit's number, window and key are the host's", async () => {
  const shared = setup({
    rounds: many(10),
    limits: {
      requests: { perWindow: 2, windowMs: 60_000, key: (session) => session.ip },
    },
  });
  assert.equal((await shared.agent.handle(post("ana", "9.9.9.9"))).status, 200);
  assert.equal((await shared.agent.handle(post("ben", "9.9.9.9"))).status, 200);
  assert.equal(
    (await shared.agent.handle(post("cy", "9.9.9.9"))).status,
    429,
    "same IP, shared count",
  );
  assert.equal((await shared.agent.handle(post("cy", "8.8.8.8"))).status, 200);
  assert.deepEqual(shared.refused[0], {
    ...shared.refused[0],
    kind: "requests",
    key: "9.9.9.9",
  });

  const short = setup({
    rounds: many(5),
    limits: { requests: { perWindow: 1, windowMs: 40 } },
  });
  assert.equal((await short.agent.handle(post())).status, 200);
  assert.equal((await short.agent.handle(post())).status, 429);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(
    (await short.agent.handle(post())).status,
    200,
    "a new window starts fresh",
  );

  const listening = setup({ rounds: many(1), limits: { requests: { perWindow: 1 } } });
  const [started] = await events(await listening.agent.handle(post()));
  const listen = new Request(
    `http://host/api/agent/listen?id=${started.conversationId}`,
    { headers: { "x-user": "ana" } },
  );
  assert.equal(
    (await listening.agent.handle(listen)).status,
    429,
    "an open stream counts like a message",
  );

  const off = setup({ rounds: many(30), limits: { requests: false } });
  for (let i = 0; i < 30; i++) assert.equal((await off.agent.handle(post())).status, 200);
});

test("the spend cap is checked before every model call, and refuses once the day's budget is used", async () => {
  const { agent, model, refused, feed } = setup({
    rounds: [
      [text("one"), finish(60, 20)],
      [text("two"), finish(20, 10)],
      [text("never")],
    ],
    limits: { spend: { perDay: 100 } },
  });
  await events(await agent.handle(post()));
  await events(await agent.handle(post()));
  const third = await events(await agent.handle(post()));
  assert.equal(third.at(-1).type, "RUN_ERROR");
  assert.equal(third.at(-1).kind, "limit");
  assert.match(third.at(-1).reason, /limit for today/);
  assert.equal(model.calls.length, 2, "no model call once over budget");
  assert.equal(feed.at(-1).outcome, "limit");
  assert.equal(refused.at(-1).kind, "spend");
});

test("a turn already running stops at its next model call when the budget runs out", async () => {
  const lookup = {
    name: "lookup",
    description: "x",
    inputSchema: { type: "object" },
    run: () => ({ result: "found" }),
  };
  const { agent, model, store } = setup({
    tools: [lookup],
    rounds: [
      [{ type: "tool_call", id: "c", name: "lookup", input: {} }, finish(150, 10)],
      [text("never")],
    ],
    limits: { spend: { perDay: 100 } },
  });
  const list = await events(await agent.handle(post()));
  assert.equal(model.calls.length, 1);
  assert.equal(list.at(-1).kind, "limit");
  const saved = await store.get(list[0].conversationId);
  assert.ok(
    saved.messages.some((message) => message.role === "tool"),
    "the tool result is kept",
  );
});

test("the host can price calls by model, making the cap a money budget", async () => {
  const prices = { cheap: 0.001, dear: 0.01 };
  const { agent, model } = setup({
    rounds: [[text("a"), finish(100, 0, "dear")], [text("b")]],
    limits: {
      spend: {
        perDay: 0.5,
        cost: ({ inputTokens, outputTokens, modelId }) =>
          (inputTokens + outputTokens) * (prices[modelId] ?? 0.01),
      },
    },
  });
  await events(await agent.handle(post()));
  const second = await events(await agent.handle(post()));
  assert.equal(
    second.at(-1).kind,
    "limit",
    "100 tokens of the dear model cost 1.0, over 0.5",
  );
  assert.equal(model.calls.length, 1);
});

test("counts can live in a shared store, and bad settings are refused at start", async () => {
  const store = createMemoryLimitStore();
  const a = setup({ rounds: many(3), limits: { store, requests: { perWindow: 2 } } });
  const b = setup({ rounds: many(3), limits: { store, requests: { perWindow: 2 } } });
  assert.equal((await a.agent.handle(post())).status, 200);
  assert.equal((await b.agent.handle(post())).status, 200);
  assert.equal((await a.agent.handle(post())).status, 429, "two agents, one count");

  assert.throws(
    () => setup({ rounds: [], limits: { requests: { perWindow: 0 } } }),
    /positive/,
  );
  assert.throws(
    () => setup({ rounds: [], limits: { spend: { perDay: 0 } } }),
    /positive/,
  );
});
