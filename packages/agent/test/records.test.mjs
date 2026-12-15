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
const finish = (inputTokens, outputTokens) => ({
  type: "finish",
  usage: { inputTokens, outputTokens },
  modelId: "test-model",
});

const lookup = {
  name: "lookup",
  description: "Look up refunds.",
  inputSchema: { type: "object" },
  run: (input) => ({ result: { total: 3, asked: input } }),
};
const boom = {
  name: "boom",
  description: "Fails.",
  inputSchema: { type: "object" },
  run: () => {
    throw new Error("database password rejected");
  },
};

function setup({ rounds, tools = [lookup, boom], ...options }) {
  const store = createMemoryConversationStore();
  const feed = [];
  const errors = [];
  const access = [];
  const agent = createAgent({
    mode: "free",
    instructions: "Help.",
    model: scriptedRunner(rounds),
    store,
    tools,
    resolveSession: (request) => ({ user: request.headers.get("x-user") ?? "ana" }),
    conversationKey: (session) => session.user,
    onError: (error) => errors.push(error),
    onTurn: (record) => feed.push(record),
    requireAdmin: (request) => request.headers.get("x-admin") === "yes",
    onAdminAccess: (entry) => access.push(entry),
    ...options,
  });
  return { agent, store, feed, errors, access };
}

const post = (body, user = "ana") =>
  new Request("http://host/api/agent/turn", {
    method: "POST",
    headers: { "content-type": "application/json", "x-user": user },
    body: JSON.stringify(body),
  });

async function turn(agent, body, user) {
  const response = await agent.handle(post(body, user));
  return readAgentEvents(await response.text()).events;
}

const adminGet = (agent, path, admin = "yes") =>
  agent.handle(
    new Request(`http://host/api/agent/admin/conversations${path}`, {
      headers: admin ? { "x-admin": admin } : {},
    }),
  );

test("a finished turn records its model calls and tool calls with inputs and outputs", async () => {
  const { agent, store } = setup({
    rounds: [
      [call("c1", "lookup", { region: "west" }), finish(100, 10)],
      [text("Three."), finish(150, 5)],
    ],
  });
  const events = await turn(agent, { text: "refunds?", page: "/billing" });
  const saved = await store.get(events[0].conversationId);
  const [record] = saved.turns;

  assert.equal(record.outcome, "finished");
  assert.equal(record.visitorLeft, false);
  assert.equal(record.page, "/billing");
  assert.equal(record.owner, "ana");
  assert.equal(record.inputTokens, 250);
  assert.equal(record.outputTokens, 15);
  assert.deepEqual(
    record.modelCalls.map((m) => [m.round, m.inputTokens, m.modelId, m.ok]),
    [
      [1, 100, "test-model", true],
      [2, 150, "test-model", true],
    ],
  );
  assert.deepEqual(record.toolCalls[0].input, { region: "west" });
  assert.deepEqual(record.toolCalls[0].output, { total: 3, asked: { region: "west" } });
  assert.equal(typeof record.toolCalls[0].durationMs, "number");
  assert.ok(record.endedAt >= record.startedAt);
});

test("a tool's real error is recorded for the owner and never streamed", async () => {
  const { agent, store } = setup({ rounds: [[call("b", "boom", {})], [text("Sorry.")]] });
  const events = await turn(agent, { text: "go" });
  assert.equal(JSON.stringify(events).includes("password"), false);
  const [record] = (await store.get(events[0].conversationId)).turns;
  assert.match(record.toolCalls[0].error, /database password rejected/);
  assert.equal(record.toolCalls[0].ok, false);
});

test("each way a turn can end is recorded", async () => {
  const model = setup({ rounds: [new Error("provider exploded")] });
  const modelEvents = await turn(model.agent, { text: "x" });
  const modelRecord = (await model.store.get(modelEvents[0].conversationId)).turns[0];
  assert.equal(modelRecord.outcome, "model-error");
  assert.match(modelRecord.error, /provider exploded/);
  assert.equal(modelRecord.modelCalls[0].ok, false);

  const cap = setup({ maxRounds: 1, rounds: [[call("1", "lookup", {})]] });
  const capEvents = await turn(cap.agent, { text: "x" });
  assert.equal(
    (await cap.store.get(capEvents[0].conversationId)).turns[0].outcome,
    "round-cap",
  );

  const slow = setup({
    turnTimeoutMs: 20,
    tools: [
      {
        name: "slow",
        description: "s",
        inputSchema: { type: "object" },
        run: () => new Promise(() => {}),
      },
    ],
    rounds: [[call("s", "slow", {})]],
  });
  const slowEvents = await turn(slow.agent, { text: "x" });
  assert.equal(
    (await slow.store.get(slowEvents[0].conversationId)).turns[0].outcome,
    "timeout",
  );

  const broken = createMemoryConversationStore();
  const failing = setup({
    store: { ...broken, append: async () => Promise.reject(new Error("disk full")) },
    rounds: [[text("never")]],
  });
  const failEvents = await turn(failing.agent, { text: "x" });
  assert.equal(failEvents.at(-1).kind, "failed");
  const failRecord = failing.feed[0];
  assert.equal(failRecord.outcome, "failed");
});

test("a visitor who leaves mid-turn: the turn finishes and the record says so", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const wait = {
    name: "wait",
    description: "w",
    inputSchema: { type: "object" },
    run: async () => {
      await gate;
      return { result: "done" };
    },
  };
  const { agent, feed } = setup({
    tools: [wait],
    rounds: [[call("w", "wait", {})], [text("done")]],
  });
  const response = await agent.handle(post({ text: "go" }));
  const reader = response.body.getReader();
  await reader.read();
  await reader.cancel();
  release();
  for (let i = 0; i < 50 && feed.length === 0; i++)
    await new Promise((r) => setTimeout(r, 5));
  assert.equal(feed[0].outcome, "finished");
  assert.equal(feed[0].visitorLeft, true);
});

test("the feed carries no content or identity unless the host asks", async () => {
  const quiet = setup({
    rounds: [[call("c", "lookup", { email: "ana@example.com" })], [text("ok")]],
  });
  await turn(quiet.agent, {
    text: "my email is ana@example.com",
    page: "/account?u=ana",
  });
  const plain = JSON.stringify(quiet.feed[0]);
  assert.equal(plain.includes("ana"), false, plain);
  assert.equal(quiet.feed[0].toolCalls[0].name, "lookup");
  assert.equal(quiet.feed[0].outcome, "finished");

  const full = setup({
    turnTelemetryContent: true,
    rounds: [[call("c", "lookup", { email: "ana@example.com" })], [text("ok")]],
  });
  await turn(full.agent, { text: "hi", page: "/account" });
  assert.equal(full.feed[0].owner, "ana");
  assert.equal(full.feed[0].page, "/account");
  assert.deepEqual(full.feed[0].content.toolCalls[0].input, { email: "ana@example.com" });
});

test("a feed that throws is reported and the turn is unaffected", async () => {
  const { agent, errors } = setup({
    rounds: [[text("fine")]],
    onTurn: () => {
      throw new Error("analytics down");
    },
  });
  const events = await turn(agent, { text: "hi" });
  assert.equal(events.at(-1).type, "RUN_FINISHED");
  assert.equal(errors[0].message, "analytics down");
});

test("owner routes are off without requireAdmin and refuse a non-admin", async () => {
  const off = setup({ rounds: [], requireAdmin: undefined });
  assert.equal((await adminGet(off.agent, "")).status, 404);
  const on = setup({ rounds: [] });
  assert.equal((await adminGet(on.agent, "", "no")).status, 403);
  assert.equal(on.access.length, 0);
});

test("the owner can list conversations and read one in full", async () => {
  const { agent, access } = setup({
    rounds: [
      [call("c1", "lookup", { region: "west" })],
      [text("Three.")],
      [text("Hi Ben.")],
    ],
  });
  const ana = await turn(agent, { text: "refunds?" }, "ana");
  await turn(agent, { text: "hello" }, "ben");

  const list = await (await adminGet(agent, "?limit=1")).json();
  assert.equal(list.items.length, 1);
  assert.ok(list.nextCursor);
  const next = await (await adminGet(agent, `?limit=1&cursor=${list.nextCursor}`)).json();
  assert.equal(next.items.length, 1);
  assert.notEqual(next.items[0].id, list.items[0].id);
  assert.equal(next.nextCursor, undefined);

  const finished = await (await adminGet(agent, "?outcome=finished")).json();
  assert.equal(finished.items.length, 2);
  assert.equal((await adminGet(agent, "?outcome=nope")).status, 400);
  assert.equal((await adminGet(agent, "?limit=500")).status, 400);
  assert.equal((await adminGet(agent, "?since=not-a-date")).status, 400);
  const future = await (await adminGet(agent, `?since=${Date.now() + 60_000}`)).json();
  assert.equal(future.items.length, 0);

  const id = ana[0].conversationId;
  const full = await (await adminGet(agent, `/${id}`)).json();
  assert.equal(full.summary.owner, "ana");
  assert.equal(full.summary.turnCount, 1);
  const toolMessage = full.messages.find((m) => m.role === "tool");
  assert.deepEqual(toolMessage.results[0].output, {
    total: 3,
    asked: { region: "west" },
  });
  assert.deepEqual(full.turns[0].toolCalls[0].input, { region: "west" });

  assert.equal((await adminGet(agent, "/missing")).status, 404);
  assert.deepEqual(
    access.map((entry) => [entry.action, entry.conversationId]),
    [
      ["list", undefined],
      ["list", undefined],
      ["list", undefined],
      ["list", undefined],
      ["read", id],
      ["read", "missing"],
    ],
  );
});

test("a read is refused when its access cannot be recorded", async () => {
  const { agent } = setup({
    rounds: [],
    onAdminAccess: () => {
      throw new Error("audit log down");
    },
  });
  assert.equal((await adminGet(agent, "")).status, 500);
});

test("retention removes old conversations and keeps recent ones", async () => {
  let clock = 1_000;
  const store = createMemoryConversationStore({ now: () => clock });
  const old = await store.create("ana");
  clock = 5_000;
  const recent = await store.create("ben");
  assert.equal(await store.deleteBefore(3_000), 1);
  assert.equal(await store.get(old.id), undefined);
  assert.ok(await store.get(recent.id));
});
