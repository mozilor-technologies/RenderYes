// The Postgres stores against real Postgres (PGlite, in process), and the
// same checks against the memory stores, so the two behave alike.
import assert from "node:assert/strict";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  AGENT_POSTGRES_TABLES,
  createAgent,
  createMemoryConversationStore,
  createMemoryLimitStore,
  createPostgresConversationStore,
  createPostgresLimitStore,
  createPostgresTurnLock,
  createMemoryEventChannel,
  readAgentEvents,
  scriptedRunner,
} from "../dist/index.js";

async function database() {
  const db = new PGlite();
  await db.exec(AGENT_POSTGRES_TABLES);
  await db.exec(AGENT_POSTGRES_TABLES); // safe to run again
  return db;
}

const kinds = {
  memory: async (now) => ({
    conversations: createMemoryConversationStore({ now }),
    limits: createMemoryLimitStore({ now }),
  }),
  postgres: async (now) => {
    const db = await database();
    const query = (text, params) => db.query(text, params);
    return {
      conversations: createPostgresConversationStore({ query, now }),
      limits: createPostgresLimitStore({ query, now }),
      db,
    };
  },
};

const turnRecord = (conversationId, owner, outcome, endedAt, tokens) => ({
  turnId: `t-${endedAt}`,
  conversationId,
  owner,
  startedAt: endedAt - 5,
  endedAt,
  outcome,
  visitorLeft: false,
  trigger: "message",
  inputTokens: tokens,
  outputTokens: 1,
  modelCalls: [],
  toolCalls: [],
});

for (const [kind, make] of Object.entries(kinds)) {
  test(`${kind}: conversations keep order, owners and records`, async () => {
    let clock = 1_000;
    const { conversations: store } = await make(() => clock);
    const a = await store.create("ana");
    await store.append(a.id, "ana", [{ role: "user", text: "one", at: 1 }]);
    await store.append(a.id, "ana", [
      { role: "assistant", text: "two", toolCalls: [], at: 2 },
      { role: "user", text: "three", at: 3 },
    ]);
    await store.recordTurn(a.id, "ana", turnRecord(a.id, "ana", "finished", 1_500, 10));
    await store.saveMission(a.id, "ana", {
      active: true,
      state: { team: "acme" },
      putOff: [],
      quietTurns: 0,
    });

    const loaded = await store.load(a.id, "ana");
    assert.deepEqual(
      loaded.messages.map((m) => m.text),
      ["one", "two", "three"],
    );
    assert.equal(loaded.turns[0].outcome, "finished");
    assert.equal(loaded.mission.state.team, "acme");
    assert.equal(loaded.lastActivityAt, 1_500);

    // Another owner, or a malformed id, sees nothing and cannot write.
    assert.equal(await store.load(a.id, "ben"), undefined);
    assert.equal(await store.load("not-an-id", "ana"), undefined);
    await assert.rejects(store.append(a.id, "ben", [{ role: "user", text: "x", at: 4 }]));
    await assert.rejects(
      store.recordTurn(a.id, "ben", turnRecord(a.id, "ben", "finished", 1_600, 1)),
    );
    await assert.rejects(
      store.saveMission(a.id, "ben", {
        active: false,
        state: {},
        putOff: [],
        quietTurns: 0,
      }),
    );
    assert.equal((await store.load(a.id, "ana")).messages.length, 3);

    clock = 2_000;
    const b = await store.create("ana");
    assert.equal((await store.latest("ana")).id, b.id);
    assert.equal((await store.get(a.id)).owner, "ana");
  });

  test(`${kind}: the owner's list pages and filters`, async () => {
    let clock = 0;
    const { conversations: store } = await make(() => clock);
    const ids = [];
    for (let i = 1; i <= 5; i++) {
      clock = i * 100;
      const c = await store.create(`user-${i}`);
      ids.push(c.id);
      await store.recordTurn(
        c.id,
        `user-${i}`,
        turnRecord(c.id, `user-${i}`, i % 2 ? "finished" : "model-error", clock, i),
      );
    }
    const first = await store.list({ limit: 2 });
    assert.deepEqual(
      first.items.map((s) => s.id),
      [ids[4], ids[3]],
    );
    assert.equal(first.items[0].turnCount, 1);
    assert.equal(first.items[0].inputTokens, 5);
    assert.equal(first.items[0].lastOutcome, "finished");
    const second = await store.list({ limit: 2, cursor: first.nextCursor });
    assert.deepEqual(
      second.items.map((s) => s.id),
      [ids[2], ids[1]],
    );
    const last = await store.list({ limit: 2, cursor: second.nextCursor });
    assert.equal(last.items.length, 1);
    assert.equal(last.nextCursor, undefined);

    const errors = await store.list({ limit: 10, outcome: "model-error" });
    assert.deepEqual(
      errors.items.map((s) => s.id),
      [ids[3], ids[1]],
    );
    const window = await store.list({ limit: 10, since: 200, until: 400 });
    assert.deepEqual(
      window.items.map((s) => s.id),
      [ids[2], ids[1]],
    );
  });

  test(`${kind}: retention and sign-in hand-over`, async () => {
    let clock = 1_000;
    const { conversations: store } = await make(() => clock);
    const old = await store.create("visitor-1");
    await store.append(old.id, "visitor-1", [{ role: "user", text: "hi", at: 1 }]);
    clock = 5_000;
    const recent = await store.create("visitor-1");
    const other = await store.create("ben");

    assert.equal(await store.transfer("visitor-1", "ana"), 2);
    assert.equal(await store.load(recent.id, "visitor-1"), undefined);
    assert.ok(await store.load(recent.id, "ana"));
    assert.equal((await store.get(other.id)).owner, "ben");

    assert.equal(await store.deleteBefore(3_000), 1);
    assert.equal(await store.get(old.id), undefined);
    assert.ok(await store.get(recent.id));
  });

  test(`${kind}: limit counts add up within a window and reset after it`, async () => {
    let clock = 10_000;
    const { limits } = await make(() => clock);
    assert.equal(await limits.add("requests:ana", 1, 60_000), 1);
    assert.equal(await limits.add("requests:ana", 1, 60_000), 2);
    assert.equal(await limits.add("requests:ben", 1, 60_000), 1);
    assert.equal(await limits.add("spend:agent", 2.5, 86_400_000), 2.5);
    assert.equal(await limits.get("requests:ana", 60_000), 2);
    clock = 70_000;
    assert.equal(await limits.get("requests:ana", 60_000), 0);
    assert.equal(await limits.add("requests:ana", 1, 60_000), 1);
    assert.equal(await limits.get("spend:agent", 86_400_000), 2.5);
  });
}

test("postgres: an agent's turns, records and limits survive a restart", async () => {
  const db = await database();
  const query = (text, params) => db.query(text, params);
  const build = (rounds) =>
    createAgent({
      mode: "free",
      instructions: "You help.",
      model: scriptedRunner(rounds),
      store: createPostgresConversationStore({ query }),
      limits: { requests: { perWindow: 2 }, store: createPostgresLimitStore({ query }) },
      tools: [],
      resolveSession: () => ({ user: "ana" }),
      conversationKey: (s) => s.user,
      onError: (error) => {
        throw error;
      },
    });
  const post = (agent, body) =>
    agent.handle(
      new Request("http://host/api/agent/turn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

  const first = await post(build([[{ type: "text", delta: "Hi Ana." }]]), {
    text: "I am Ana",
  });
  const conversationId = readAgentEvents(await first.text()).events[0].conversationId;

  // A new agent over the same database: the thread is there, and so is the count.
  const model = [[{ type: "text", delta: "You are Ana." }]];
  const again = build(model);
  const second = await post(again, { text: "who am I?", conversationId });
  assert.equal(second.status, 200);
  await second.text();
  const third = await post(build([]), { text: "and again?", conversationId });
  assert.equal(third.status, 429);

  const saved = await createPostgresConversationStore({ query }).get(conversationId);
  assert.deepEqual(
    saved.messages.map((m) => m.text),
    ["I am Ana", "Hi Ana.", "who am I?", "You are Ana."],
  );
  assert.equal(saved.turns.length, 2);
});

test("postgres lock: one holder, lapsed locks are taken over, release needs the token", async () => {
  let clock = 1_000;
  const db = await database();
  const lock = createPostgresTurnLock({
    query: (t, p) => db.query(t, p),
    now: () => clock,
  });
  const id = "6f1c1a52-6a43-4d55-9a3f-0e6b0d6b8a01";

  const first = await lock.acquire(id, "ana", 500);
  assert.ok(first);
  assert.equal(await lock.acquire(id, "ana", 500), undefined);
  assert.equal(await lock.isHeld(id), true);
  assert.equal(await lock.heldBy("ana"), true);
  assert.equal(await lock.heldBy("ben"), false);

  clock = 2_000; // lapsed: a crashed process no longer holds it
  assert.equal(await lock.isHeld(id), false);
  const second = await lock.acquire(id, "ana", 500);
  assert.ok(second);
  await lock.release(id, first); // the old holder's release changes nothing
  assert.equal(await lock.isHeld(id), true);
  await lock.release(id, second);
  assert.equal(await lock.isHeld(id), false);
});

test("two processes sharing a lock and a channel: one turn at a time, events reach every tab", async () => {
  const db = await database();
  const query = (text, params) => db.query(text, params);
  const store = createPostgresConversationStore({ query });
  const lock = createPostgresTurnLock({ query });
  const channel = createMemoryEventChannel(); // stands in for a shared bus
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
  const process = (rounds) =>
    createAgent({
      mode: "free",
      instructions: "You help.",
      model: scriptedRunner(rounds),
      store,
      lock,
      channel,
      tools: [wait],
      resolveSession: () => ({ user: "ana" }),
      conversationKey: (s) => s.user,
      onError: (error) => {
        throw error;
      },
    });
  const a = process([
    [{ type: "tool_call", id: "w", name: "wait", input: {} }],
    [{ type: "text", delta: "Done." }],
  ]);
  const b = process([]);
  const conversation = await store.create("ana");
  const post = (agent) =>
    agent.handle(
      new Request("http://host/api/agent/turn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "go", conversationId: conversation.id }),
      }),
    );

  // A tab listening on process B.
  const listening = await b.handle(
    new Request(`http://host/api/agent/listen?id=${conversation.id}`),
  );
  const tab = listening.body.getReader();
  await tab.read(); // ": listening"

  const running = await post(a);
  const reader = running.body.getReader();
  await reader.read();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await post(b)).status, 409);
  release();
  while (!(await reader.read()).done);

  let heard = "";
  while (!heard.includes("RUN_FINISHED"))
    heard += new TextDecoder().decode((await tab.read()).value);
  await tab.cancel();
  assert.match(heard, /event: TEXT_MESSAGE_CONTENT/);
  assert.equal(await lock.isHeld(conversation.id), false);
});
