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

  // A clock of the test's own: a slow runner could outlast a real 40 ms window.
  let clock = 1_800_000_000_000;
  const short = setup({
    rounds: many(5),
    limits: {
      store: createMemoryLimitStore({ now: () => clock }),
      requests: { perWindow: 1, windowMs: 40 },
    },
  });
  assert.equal((await short.agent.handle(post())).status, 200);
  assert.equal((await short.agent.handle(post())).status, 429);
  clock += 60;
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

test("open listen streams are capped per owner, and closing one gives its place back", async () => {
  const { agent, refused } = setup({ rounds: many(2), limits: {} });
  const [started] = await events(await agent.handle(post()));
  const listen = () =>
    agent.handle(
      new Request(`http://host/api/agent/listen?id=${started.conversationId}`, {
        headers: { "x-user": "ana" },
      }),
    );
  const open = async () => {
    const response = await listen();
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    await reader.read(); // ": listening"
    return reader;
  };

  const tabs = [await open(), await open(), await open()];
  const fourth = await listen();
  assert.equal(fourth.status, 429, "three by default");
  assert.match((await fourth.json()).error, /open connections/i);
  assert.equal(refused.at(-1).kind, "listeners");

  await tabs[0].cancel();
  await tabs[0].cancel(); // a second cancel must not give back a second place
  const fifth = await open();
  assert.equal((await listen()).status, 429, "one closed, one opened: full again");

  // Another person's streams are their own count.
  const [theirs] = await events(await agent.handle(post("ben")));
  const other = await agent.handle(
    new Request(`http://host/api/agent/listen?id=${theirs.conversationId}`, {
      headers: { "x-user": "ben" },
    }),
  );
  assert.equal(other.status, 200);
  await other.body.cancel();
  for (const tab of [tabs[1], tabs[2], fifth]) await tab.cancel();

  // A stream refused for another reason takes no place.
  const missing = setup({ rounds: many(1), limits: { listeners: 1 } });
  const [mine] = await events(await missing.agent.handle(post()));
  const none = await missing.agent.handle(
    new Request("http://host/api/agent/listen?id=00000000-0000-4000-8000-000000000000", {
      headers: { "x-user": "ana" },
    }),
  );
  assert.equal(none.status, 404);
  const only = await missing.agent.handle(
    new Request(`http://host/api/agent/listen?id=${mine.conversationId}`, {
      headers: { "x-user": "ana" },
    }),
  );
  assert.equal(only.status, 200, "the 404 above held nothing");
  await only.body.cancel();

  const uncapped = setup({ rounds: many(1), limits: { listeners: false } });
  const [free] = await events(await uncapped.agent.handle(post()));
  const held = [];
  for (let i = 0; i < 6; i++) {
    const response = await uncapped.agent.handle(
      new Request(`http://host/api/agent/listen?id=${free.conversationId}`, {
        headers: { "x-user": "ana" },
      }),
    );
    assert.equal(response.status, 200);
    held.push(response);
  }
  for (const response of held) await response.body.cancel();

  for (const listeners of [0, 1.5, -1]) {
    assert.throws(() => setup({ rounds: [], limits: { listeners } }), /listeners/);
  }
});

test("behind node:http, a tab that goes away gives its listen place back", async () => {
  const { createServer, request: httpRequest } = await import("node:http");
  const { toNodeHandler } = await import("@renderyes/server/node");
  // The per-minute limit is off so the retries below are counted by the listen cap alone.
  const { agent } = setup({ rounds: many(1), limits: { listeners: 1, requests: false } });
  const [started] = await events(await agent.handle(post()));

  const server = createServer(toNodeHandler((request) => agent.handle(request)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const listen = () =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: server.address().port,
          path: `/api/agent/listen?id=${started.conversationId}`,
          headers: { "x-user": "ana" },
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            return resolve({ status: res.statusCode, req });
          }
          res.once("data", () => resolve({ status: 200, req }));
        },
      );
      req.on("error", reject);
      req.end();
    });

  try {
    const tab = await listen();
    assert.equal(tab.status, 200);
    assert.equal((await listen()).status, 429, "the one place is taken");

    // The visitor closes the tab: no request is sent, the connection just ends.
    tab.req.destroy();
    const deadline = Date.now() + 2_000;
    let next;
    for (;;) {
      next = await listen();
      if (next.status === 200 || Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(next.status, 200, "the place came back once the connection closed");
    next.req.destroy();
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("several request rules count side by side: a turn is refused when any is over", async () => {
  // A fixed clock, so the minute and the hour windows cannot roll over mid-test.
  const store = createMemoryLimitStore({ now: () => 1_800_000_030_000 });
  const { agent, refused } = setup({
    rounds: many(12),
    limits: {
      store,
      requests: [
        { name: "address", perWindow: 2, key: (session) => session.ip },
        { name: "all", perWindow: 5, windowMs: 3_600_000, key: () => "all" },
      ],
    },
  });
  // One address is stopped by its own rule, whoever it says it is.
  assert.equal((await agent.handle(post("ana", "9.9.9.9"))).status, 200);
  assert.equal((await agent.handle(post("ben", "9.9.9.9"))).status, 200);
  const third = await agent.handle(post("cy", "9.9.9.9"));
  assert.equal(third.status, 429);
  assert.match((await third.json()).error, /Too many messages/);
  assert.deepEqual(
    refused.map((event) => [event.kind, event.rule, event.key]),
    [["requests", "address", "9.9.9.9"]],
  );

  // Everyone together is stopped by the other one. The refused turn above
  // counted there too: 3 so far, so two more fit and the sixth does not.
  assert.equal((await agent.handle(post("dee", "1.1.1.2"))).status, 200);
  assert.equal((await agent.handle(post("eli", "1.1.1.3"))).status, 200);
  const sixth = await agent.handle(post("fay", "1.1.1.4"));
  assert.equal(sixth.status, 429);
  assert.equal(refused.at(-1).rule, "all");
  assert.equal(refused.at(-1).key, "all");
  // The wait is the hour rule's, not the minute's.
  assert.ok(Number(sixth.headers.get("retry-after")) > 60);
});

test("rules in a list keep separate counts even when their keys are the same", async () => {
  const store = createMemoryLimitStore({ now: () => 1_800_000_030_000 });
  const { agent } = setup({
    rounds: many(6),
    limits: {
      store,
      requests: [
        { perWindow: 3, key: () => "same" },
        { perWindow: 3, windowMs: 3_600_000, key: () => "same" },
      ],
    },
  });
  // Shared counts would refuse the second turn (2 + 2 > 3); separate ones allow three.
  for (let i = 0; i < 3; i++) assert.equal((await agent.handle(post())).status, 200);
  assert.equal((await agent.handle(post())).status, 429);
});

test("the conversation limit counts only turns that start a new conversation", async () => {
  const store = createMemoryLimitStore({ now: () => 1_800_000_030_000 });
  const { agent, refused, model } = setup({
    rounds: many(10),
    limits: {
      store,
      requests: false,
      conversations: { perWindow: 2, windowMs: 3_600_000, key: (session) => session.ip },
    },
  });
  const say = (conversationId) =>
    new Request("http://host/api/agent/turn", {
      method: "POST",
      headers: { "content-type": "application/json", "x-user": "ana", "x-ip": "9.9.9.9" },
      body: JSON.stringify({ text: "hi", ...(conversationId ? { conversationId } : {}) }),
    });

  const [first] = await events(await agent.handle(say()));
  // Carrying on is not a new conversation, however often.
  for (let i = 0; i < 4; i++) {
    assert.equal((await agent.handle(say(first.conversationId))).status, 200);
  }
  assert.equal((await agent.handle(say())).status, 200, "the second new one");
  const third = await agent.handle(say());
  assert.equal(third.status, 429);
  assert.match((await third.json()).error, /new conversations/);
  assert.ok(Number(third.headers.get("retry-after")) >= 1);
  assert.deepEqual([refused.at(-1).kind, refused.at(-1).key], ["conversations", "9.9.9.9"]);
  assert.equal(model.calls.length, 6, "the refused one never reached the model");

  // The old conversation still works, and so does another address.
  assert.equal((await agent.handle(say(first.conversationId))).status, 200);
  assert.equal((await agent.handle(post("ben", "8.8.8.8"))).status, 200);

  // A message that is refused for itself is not a new conversation.
  const empty = new Request("http://host/api/agent/turn", {
    method: "POST",
    headers: { "content-type": "application/json", "x-user": "cy", "x-ip": "7.7.7.7" },
    body: JSON.stringify({ text: "" }),
  });
  const fresh = setup({
    rounds: many(3),
    limits: { requests: false, conversations: { perWindow: 1, key: (session) => session.ip } },
  });
  assert.equal((await fresh.agent.handle(empty)).status, 400);
  assert.equal((await fresh.agent.handle(post("cy", "7.7.7.7"))).status, 200);
});

test("without a conversation limit new conversations are not counted, and bad rules are refused at start", async () => {
  const { agent } = setup({ rounds: many(8), limits: { requests: false } });
  for (let i = 0; i < 8; i++) assert.equal((await agent.handle(post())).status, 200);

  assert.throws(
    () => setup({ rounds: [], limits: { conversations: {} } }),
    /limits\.conversations needs a positive perWindow/,
  );
  assert.throws(
    () => setup({ rounds: [], limits: { requests: [{ perWindow: 1 }, { perWindow: 0 }] } }),
    /positive/,
  );
  assert.throws(
    () =>
      setup({
        rounds: [],
        limits: { requests: [{ name: "a", perWindow: 1 }, { name: "a", perWindow: 2 }] },
      }),
    /two rules are named "a"/,
  );
  assert.throws(
    () => setup({ rounds: [], limits: { requests: [{ name: "a:b", perWindow: 1 }] } }),
    /name/,
  );
  // An empty list is no rule at all, like `false`.
  const none = setup({ rounds: many(25), limits: { requests: [] } });
  for (let i = 0; i < 25; i++) assert.equal((await none.agent.handle(post())).status, 200);
});

test("behind node:http, a rule can count by the connection's address", async () => {
  const { createServer, request: httpRequest } = await import("node:http");
  const { remoteAddressOf, toNodeHandler } = await import("@renderyes/server/node");
  const { agent, refused } = setup({
    rounds: many(3),
    limits: {
      requests: { perWindow: 1, key: (_session, request) => remoteAddressOf(request) },
    },
  });
  const server = createServer(toNodeHandler((request) => agent.handle(request)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const send = (user) =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: server.address().port,
          path: "/api/agent/turn",
          method: "POST",
          // A visitor can put anything here; the count must not follow it.
          headers: {
            "content-type": "application/json",
            "x-user": user,
            "x-forwarded-for": `198.51.100.${user.length}`,
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ text: "hi" }));
    });
  try {
    assert.equal(await send("ana"), 200);
    assert.equal(await send("benedict"), 429, "another name from the same address");
    assert.match(refused.at(-1).key, /127\.0\.0\.1|::1/);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
