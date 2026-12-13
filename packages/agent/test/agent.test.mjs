import assert from "node:assert/strict";
import test from "node:test";
import {
  createAgent,
  createMemoryConversationStore,
  readAgentEvents,
  ROUND_CAP_REPLY,
  scriptedRunner,
  trimHistory,
} from "../dist/index.js";

const text = (delta) => ({ type: "text", delta });
const call = (id, name, input) => ({ type: "tool_call", id, name, input });

function setup({ rounds, tools = [], ...options }) {
  const model = scriptedRunner(rounds);
  const store = createMemoryConversationStore();
  const errors = [];
  const agent = createAgent({
    mode: "free",
    instructions: "You help with refunds.",
    model,
    store,
    tools,
    resolveSession: (request) => {
      const user = request.headers.get("x-user");
      if (!user) throw new Error("no session");
      return { user };
    },
    conversationKey: (session) => session.user,
    onError: (error) => errors.push(error),
    ...options,
  });
  return { agent, model, store, errors };
}

function post(body, user = "ana") {
  return new Request("http://host/api/agent/turn", {
    method: "POST",
    headers: { "content-type": "application/json", ...(user ? { "x-user": user } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function events(response) {
  assert.equal(response.status, 200);
  const { events: parsed, rest } = readAgentEvents(await response.text());
  assert.equal(rest, "");
  return parsed;
}

const types = (list) => list.map((event) => event.type);

test("a turn streams the reply and finishes", async () => {
  const { agent } = setup({ rounds: [[text("Hel"), text("lo")]] });
  const list = await events(await agent.handle(post({ text: "hi" })));
  assert.deepEqual(types(list), [
    "RUN_STARTED",
    "TEXT_MESSAGE_START",
    "TEXT_MESSAGE_CONTENT",
    "TEXT_MESSAGE_CONTENT",
    "TEXT_MESSAGE_END",
    "RUN_FINISHED",
  ]);
  assert.equal(list.map((event) => event.delta ?? "").join(""), "Hello");
});

test("bad requests are refused before anything runs", async () => {
  const { agent, model } = setup({ rounds: [] });
  assert.equal((await agent.handle(post({ text: "hi" }, null))).status, 401);
  assert.equal((await agent.handle(post("not json"))).status, 400);
  assert.equal((await agent.handle(post({ text: "   " }))).status, 400);
  assert.equal((await agent.handle(post({ text: "x".repeat(2001) }))).status, 400);
  assert.equal(
    (await agent.handle(post({ text: "hi", conversationId: "../x" }))).status,
    400,
  );
  assert.equal((await agent.handle(post({ text: "hi", page: 5 }))).status, 400);
  assert.equal(
    (await agent.handle(post({ text: "hi", conversationId: "missing" }))).status,
    404,
  );
  const get = new Request("http://host/api/agent/turn", { headers: { "x-user": "ana" } });
  assert.equal((await agent.handle(get)).status, 405);
  assert.equal(model.calls.length, 0);
});

test("an oversized body is refused without reading it all", async () => {
  const { agent, model } = setup({ rounds: [] });
  const declared = post({ text: "hi" });
  declared.headers.set("content-length", "10000000");
  assert.equal((await agent.handle(declared)).status, 413);

  // Chunked, with no length: cut off once it passes the cap.
  let sent = 0;
  const endless = new ReadableStream({
    pull(controller) {
      sent++;
      controller.enqueue(new Uint8Array(16_000).fill(32));
    },
  });
  const chunked = new Request("http://host/api/agent/turn", {
    method: "POST",
    headers: { "content-type": "application/json", "x-user": "ana" },
    body: endless,
    duplex: "half",
  });
  assert.equal((await agent.handle(chunked)).status, 413);
  assert.ok(sent < 10, `read ${sent} chunks`);
  assert.equal(model.calls.length, 0);
});

test("another person's conversation cannot be read or continued", async () => {
  const { agent } = setup({ rounds: [[text("ok")], [text("again")]] });
  const first = await events(await agent.handle(post({ text: "hi" }, "ana")));
  const conversationId = first[0].conversationId;
  const theirs = await agent.handle(post({ text: "hi", conversationId }, "ben"));
  assert.equal(theirs.status, 404);
  const read = new Request(`http://host/api/agent/conversation?id=${conversationId}`, {
    headers: { "x-user": "ben" },
  });
  assert.equal((await agent.handle(read)).status, 404);
});

test("a tool call runs with checked input, and the model sees the result", async () => {
  const seen = [];
  const lookup = {
    name: "lookup",
    description: "Look up refunds.",
    inputSchema: {
      type: "object",
      properties: { region: { type: "string" } },
      required: ["region"],
      additionalProperties: false,
    },
    run: (input, context) => {
      seen.push({ input, user: context.session.user });
      return {
        result: { total: 3 },
        cards: [{ id: "card-1", surfaceId: "s1", messages: [], pinned: false }],
      };
    },
  };
  const { agent, model } = setup({
    tools: [lookup],
    rounds: [[call("c1", "lookup", { region: "west" })], [text("Three refunds.")]],
  });
  const list = await events(await agent.handle(post({ text: "refunds in the west?" })));
  assert.deepEqual(types(list), [
    "RUN_STARTED",
    "TOOL_CALL_START",
    "TOOL_CALL_END",
    "CARD",
    "TEXT_MESSAGE_START",
    "TEXT_MESSAGE_CONTENT",
    "TEXT_MESSAGE_END",
    "RUN_FINISHED",
  ]);
  assert.deepEqual(seen, [{ input: { region: "west" }, user: "ana" }]);
  const second = model.calls[1].messages;
  assert.deepEqual(second.at(-1).results, [
    { id: "c1", name: "lookup", ok: true, output: { total: 3 } },
  ]);
  assert.equal(
    JSON.stringify(list).includes("total"),
    false,
    "results never reach the browser",
  );
});

test("bad input, unknown tools and thrown errors still give every call a result", async () => {
  const boom = {
    name: "boom",
    description: "Fails.",
    inputSchema: { type: "object" },
    run: () => {
      throw new Error("secret detail");
    },
  };
  const strict = {
    name: "strict",
    description: "Needs a number.",
    inputSchema: {
      type: "object",
      properties: { n: { type: "number" } },
      required: ["n"],
    },
    run: () => ({ result: "never" }),
  };
  const { agent, model, errors } = setup({
    tools: [boom, strict],
    rounds: [
      [call("a", "strict", { n: "two" }), call("b", "nope", {}), call("c", "boom", {})],
      [text("Sorry.")],
    ],
  });
  const list = await events(await agent.handle(post({ text: "go" })));
  const ends = list.filter((event) => event.type === "TOOL_CALL_END");
  assert.deepEqual(
    ends.map((event) => [event.toolName, event.ok]),
    [
      ["strict", false],
      ["nope", false],
      ["boom", false],
    ],
  );
  const results = model.calls[1].messages.at(-1).results;
  assert.deepEqual(
    results.map((result) => result.id),
    ["a", "b", "c"],
  );
  assert.match(results[0].output.issues[0], /n/);
  assert.equal(JSON.stringify(results).includes("secret detail"), false);
  assert.equal(errors[0].message, "secret detail");
});

test("the round cap ends a turn that keeps calling tools", async () => {
  const echo = {
    name: "echo",
    description: "Echo.",
    inputSchema: { type: "object" },
    run: () => ({ result: "ok" }),
  };
  const { agent, model } = setup({
    tools: [echo],
    maxRounds: 2,
    rounds: [[call("1", "echo", {})], [call("2", "echo", {})], [text("never")]],
  });
  const list = await events(await agent.handle(post({ text: "loop" })));
  assert.equal(model.calls.length, 2);
  assert.ok(list.some((event) => event.delta === ROUND_CAP_REPLY));
  assert.equal(list.at(-1).type, "RUN_FINISHED");
});

test("a model failure ends the stream with an error and keeps the message", async () => {
  const { agent, store, errors } = setup({ rounds: [new Error("provider down")] });
  const list = await events(await agent.handle(post({ text: "hello?" })));
  assert.deepEqual(types(list), ["RUN_STARTED", "RUN_ERROR"]);
  assert.equal(list[1].kind, "model");
  assert.equal(list[1].reason.includes("provider"), false);
  assert.equal(errors[0].message, "provider down");
  const saved = await store.load(list[0].conversationId, "ana");
  assert.deepEqual(
    saved.messages.map((message) => message.role),
    ["user"],
  );
});

test("a slow tool is cut off by the turn timeout", async () => {
  const slow = {
    name: "slow",
    description: "Slow.",
    inputSchema: { type: "object" },
    run: () => new Promise(() => {}),
  };
  const { agent, store } = setup({
    tools: [slow],
    turnTimeoutMs: 30,
    rounds: [[call("s", "slow", {})]],
  });
  const list = await events(await agent.handle(post({ text: "wait" })));
  assert.equal(list.at(-1).type, "RUN_ERROR");
  assert.equal(list.at(-1).kind, "timeout");
  const saved = await store.load(list[0].conversationId, "ana");
  const tool = saved.messages.find((message) => message.role === "tool");
  assert.match(tool.results[0].output.error, /may still complete/);
});

test("a tool's own time limit cuts it off, and the turn carries on", async () => {
  const slow = {
    name: "slow",
    description: "Slow.",
    inputSchema: { type: "object" },
    timeoutMs: 20,
    run: () => new Promise(() => {}),
  };
  const { agent, model } = setup({
    tools: [slow],
    rounds: [[call("s", "slow", {})], [text("It is still going.")]],
  });
  // AbortSignal.timeout does not hold the process open; a server would.
  const alive = setInterval(() => {}, 1000);
  let list;
  try {
    list = await events(await agent.handle(post({ text: "wait" })));
  } finally {
    clearInterval(alive);
  }
  assert.equal(list.at(-1).type, "RUN_FINISHED");
  const result = model.calls[1].messages.at(-1).results[0];
  assert.equal(result.ok, false);
  assert.match(result.output.error, /Do not run it again/);
  assert.throws(
    () => setup({ tools: [{ ...slow, timeoutMs: 0 }], rounds: [] }),
    /positive timeoutMs/,
  );
});

test("the second turn remembers the first, and the thread can be restored", async () => {
  const { agent, model } = setup({
    rounds: [[text("Noted, Ana.")], [text("You are Ana.")]],
  });
  const first = await events(
    await agent.handle(post({ text: "I am Ana", page: "/billing" })),
  );
  const conversationId = first[0].conversationId;
  await events(await agent.handle(post({ text: "who am I?", conversationId })));
  const seen = model.calls[1].messages;
  assert.equal(seen[0].text, "I am Ana");
  assert.equal(seen[0].page, "/billing");
  assert.equal(seen[1].text, "Noted, Ana.");

  const response = await agent.handle(
    new Request(`http://host/api/agent/conversation?id=${conversationId}`, {
      headers: { "x-user": "ana" },
    }),
  );
  const body = await response.json();
  assert.equal(body.running, false);
  assert.deepEqual(
    body.items.map((item) => [item.role, item.text]),
    [
      ["user", "I am Ana"],
      ["assistant", "Noted, Ana."],
      ["user", "who am I?"],
      ["assistant", "You are Ana."],
    ],
  );
});

test("a second turn while one is running is refused", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const wait = {
    name: "wait",
    description: "Waits.",
    inputSchema: { type: "object" },
    run: async () => {
      await gate;
      return { result: "done" };
    },
  };
  const { agent } = setup({
    tools: [wait],
    rounds: [[text("ok")], [call("w", "wait", {})], [text("done")]],
  });
  const first = await events(await agent.handle(post({ text: "start" })));
  const conversationId = first[0].conversationId;
  const running = await agent.handle(post({ text: "go", conversationId }));
  const reader = running.body.getReader();
  await reader.read(); // the turn has started
  await new Promise((resolve) => setTimeout(resolve, 10));
  const overlap = await agent.handle(post({ text: "again", conversationId }));
  assert.equal(overlap.status, 409);
  release();
  while (!(await reader.read()).done);
});

test("history keeps whole turns and drops old tool results", () => {
  const turn = (n) => [
    { role: "user", text: `q${n}`, at: n },
    {
      role: "assistant",
      text: "",
      toolCalls: [{ id: `c${n}`, name: "t", input: {} }],
      at: n,
    },
    {
      role: "tool",
      results: [{ id: `c${n}`, name: "t", ok: true, output: { n } }],
      cards: [],
      at: n,
    },
    { role: "assistant", text: `a${n}`, toolCalls: [], at: n },
  ];
  const messages = [1, 2, 3, 4].flatMap(turn);
  const trimmed = trimHistory(messages, 3);
  assert.equal(trimmed[0].text, "q2");
  const outputs = trimmed
    .filter((m) => m.role === "tool")
    .map((m) => m.results[0].output);
  assert.deepEqual(outputs, [{ note: "Older result removed." }, { n: 3 }, { n: 4 }]);
});

test("tool names are checked when the agent is created", () => {
  const tool = (name) => ({
    name,
    description: "x",
    inputSchema: { type: "object" },
    run: () => ({}),
  });
  assert.throws(() => setup({ rounds: [], tools: [tool("has space")] }), /not allowed/);
  assert.throws(() => setup({ rounds: [], tools: [tool("a"), tool("a")] }), /twice/);
});

test("cards never reach the model runner", async () => {
  const draw = {
    name: "draw",
    description: "Draws.",
    inputSchema: { type: "object" },
    run: () => ({
      result: { shown: true },
      cards: [
        { id: "k", surfaceId: "s", messages: [{ value: "private-row" }], pinned: false },
      ],
    }),
  };
  const { agent, model } = setup({
    tools: [draw],
    rounds: [[call("d", "draw", {})], [text("done")], [text("again")]],
  });
  const first = await events(await agent.handle(post({ text: "draw" })));
  await events(
    await agent.handle(post({ text: "more", conversationId: first[0].conversationId })),
  );
  for (const seen of model.calls) {
    assert.equal(JSON.stringify(seen.messages).includes("private-row"), false);
  }
});

test("at sign-in the visitor's conversations move to the account", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const wait = {
    name: "wait",
    description: "Waits.",
    inputSchema: { type: "object" },
    run: async () => {
      await gate;
      return { result: "done" };
    },
  };
  const { agent } = setup({
    tools: [wait],
    rounds: [
      [text("Hi.")],
      [call("w", "wait", {})],
      [text("Back.")],
      [text("Still here.")],
    ],
  });
  const read = (user, id) =>
    agent.handle(
      new Request(`http://host/api/agent/conversation?id=${id}`, {
        headers: { "x-user": user },
      }),
    );
  const first = await events(await agent.handle(post({ text: "hello" }, "visitor-1")));
  const conversationId = first[0].conversationId;

  // Refused while a turn of the visitor's is running.
  const running = await agent.handle(post({ text: "go", conversationId }, "visitor-1"));
  const reader = running.body.getReader();
  await reader.read();
  const busy = await agent.handOver({ from: { user: "visitor-1" }, to: { user: "ana" } });
  assert.deepEqual(busy, { ok: false, reason: "busy" });
  release();
  while (!(await reader.read()).done);

  const moved = await agent.handOver({
    from: { user: "visitor-1" },
    to: { user: "ana" },
  });
  assert.deepEqual(moved, { ok: true, moved: 1 });
  assert.equal((await read("visitor-1", conversationId)).status, 404);
  await events(await agent.handle(post({ text: "it's me", conversationId }, "ana")));
  const thread = await (await read("ana", conversationId)).json();
  assert.equal(thread.items.at(0).text, "hello");
  assert.equal(thread.items.at(-1).text, "Still here.");

  assert.deepEqual(await agent.handOver({ from: { user: "" }, to: { user: "ana" } }), {
    ok: false,
    reason: "invalid",
  });
});

test("a page on another origin: allowed origins only, and only JSON is accepted", async () => {
  const { agent } = setup({
    rounds: [[text("Hi.")]],
    cors: { allowedOrigins: ["https://app.example"] },
  });
  const preflight = (origin) =>
    agent.handle(
      new Request("http://host/api/agent/turn", {
        method: "OPTIONS",
        headers: { origin },
      }),
    );

  const ok = await preflight("https://app.example");
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get("access-control-allow-origin"), "https://app.example");
  assert.equal(ok.headers.get("access-control-allow-credentials"), "true");
  assert.match(ok.headers.get("access-control-allow-headers"), /content-type/);
  const other = await preflight("https://evil.example");
  assert.equal(other.headers.get("access-control-allow-origin"), null);
  assert.equal(other.headers.get("access-control-allow-methods"), null);

  const allowed = await agent.handle(
    new Request("http://host/api/agent/turn", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-user": "ana",
        origin: "https://app.example",
      },
      body: JSON.stringify({ text: "hi" }),
    }),
  );
  assert.equal(allowed.headers.get("access-control-allow-origin"), "https://app.example");
  assert.match(allowed.headers.get("vary"), /Origin/);
  await events(allowed);

  // A form post from another site needs no preflight, so it is refused by type.
  const form = await agent.handle(
    new Request("http://host/api/agent/turn", {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "x-user": "ana",
        origin: "https://evil.example",
      },
      body: JSON.stringify({ text: "hi" }),
    }),
  );
  assert.equal(form.status, 415);

  const { agent: sameOrigin } = setup({ rounds: [] });
  const off = await sameOrigin.handle(
    new Request("http://host/api/agent/turn", { method: "OPTIONS" }),
  );
  assert.equal(off.status, 405);
});
