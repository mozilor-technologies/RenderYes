import assert from "node:assert/strict";
import test from "node:test";
import {
  createAgent,
  createMemoryConversationStore,
  readAgentEvents,
  scriptedRunner,
  traceIdForTurn,
} from "../dist/index.js";
import { createOtlpModelObserver } from "@renderyes/server";

/**
 * Tracing a turn's model calls (`onModelCall`): every call is observed, all of
 * a turn's calls share one trace, nothing a person wrote goes out unless the
 * host asks for it, and a broken observer never breaks a turn.
 */

const text = (delta) => ({ type: "text", delta });
const call = (id, name, input) => ({ type: "tool_call", id, name, input });
const finish = (inputTokens, outputTokens) => ({
  type: "finish",
  usage: { inputTokens, outputTokens },
  modelId: "gpt-test",
  providerId: "openai",
});

const lookup = {
  name: "lookup",
  description: "Finds an order.",
  inputSchema: {
    type: "object",
    properties: { order: { type: "string" } },
    required: ["order"],
  },
  run: ({ order }) => ({ result: { order, status: "shipped" } }),
};

function setup({ rounds, ...options }) {
  const model = scriptedRunner(rounds);
  const observed = [];
  const errors = [];
  const agent = createAgent({
    mode: "free",
    instructions: "You help with refunds.",
    model,
    store: createMemoryConversationStore(),
    tools: [lookup],
    resolveSession: () => ({ user: "ana" }),
    conversationKey: (session) => session.user,
    onError: (error) => errors.push(error),
    onModelCall: (event) => observed.push(event),
    ...options,
  });
  return { agent, model, observed, errors };
}

const post = (body) =>
  new Request("http://host/api/agent/turn", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

async function turn(agent, body) {
  const response = await agent.handle(post(body));
  assert.equal(response.status, 200);
  return readAgentEvents(await response.text()).events;
}

test("each model call of a turn is one event, in the turn's trace and the conversation's session, with no words", async () => {
  const { agent, model, observed } = setup({
    rounds: [
      [call("c1", "lookup", { order: "A-17" }), finish(120, 9)],
      [text("Order A-17 has shipped."), finish(160, 7)],
    ],
  });
  const events = await turn(agent, { text: "Where is my order A-17?" });
  const started = events.find((event) => event.type === "RUN_STARTED");

  assert.equal(observed.length, 2);
  for (const event of observed) {
    assert.equal(event.operation, "chat");
    assert.equal(event.traceId, traceIdForTurn(started.turnId));
    assert.match(event.traceId, /^[0-9a-f]{32}$/);
    assert.equal(event.sessionId, started.conversationId);
    assert.equal(event.providerId, "openai");
    assert.equal(event.modelId, "gpt-test");
    assert.equal(event.outcome, "ok");
    assert.ok(event.durationMs >= 0);
  }
  assert.deepEqual(
    observed.map((event) => [event.attempt, event.inputTokens, event.outputTokens]),
    [
      [observed[0].attempt, 120, 9],
      [observed[0].attempt + 1, 160, 7],
    ],
  );
  // The tool's name, never its input, without captureModelPrompts.
  assert.deepEqual(observed[0].toolCalls, [{ name: "lookup" }]);
  assert.deepEqual(observed[1].toolCalls, []);
  const sent = JSON.stringify(observed);
  for (const word of [
    "Where is my order",
    "A-17",
    "You help with refunds",
    "has shipped",
  ]) {
    assert.ok(!sent.includes(word), `"${word}" was sent`);
  }
  for (const field of ["systemPrompt", "messages", "completion"]) {
    assert.ok(!(field in observed[0]), `${field} was sent`);
  }
  // The runner is told which turn it is in, so a wrapper can add to the same trace.
  assert.deepEqual(
    model.calls.map((input) => input.turnId),
    [started.turnId, started.turnId],
  );
});

test("with captureModelPrompts, the instructions, the conversation, the reply and the tools' inputs go too", async () => {
  const { agent, observed } = setup({
    captureModelPrompts: true,
    rounds: [
      [call("c1", "lookup", { order: "A-17" }), finish(1, 1)],
      [text("Order A-17 has shipped."), finish(1, 1)],
    ],
  });
  await turn(agent, { text: "Where is my order A-17?" });
  const [first, second] = observed;
  assert.match(first.systemPrompt, /You help with refunds\./);
  assert.deepEqual(first.messages, [{ role: "user", text: "Where is my order A-17?" }]);
  assert.deepEqual(first.toolCalls, [{ name: "lookup", input: { order: "A-17" } }]);
  assert.equal(first.completion, "");
  // The second call saw the tool's result.
  assert.deepEqual(second.messages.at(-1), {
    role: "tool",
    results: [{ name: "lookup", ok: true, output: { order: "A-17", status: "shipped" } }],
  });
  assert.equal(second.completion, "Order A-17 has shipped.");
});

test("a failed model call is an error event; an observer that throws is reported and the turn goes on", async () => {
  const failing = setup({ rounds: [new Error("rate limited")] });
  await turn(failing.agent, { text: "hi" });
  assert.equal(failing.observed.length, 1);
  assert.equal(failing.observed[0].outcome, "error");
  assert.match(failing.observed[0].error, /rate limited/);

  const errors = [];
  const { agent } = setup({
    rounds: [[text("Hello."), finish(1, 1)]],
    onError: (error) => errors.push(error),
    onModelCall: () => {
      throw new Error("observer broke");
    },
  });
  const events = await turn(agent, { text: "hi" });
  assert.ok(events.some((event) => event.type === "RUN_FINISHED"));
  assert.ok(errors.some((error) => error.message === "observer broke"));
});

test("without onModelCall nothing is traced, and the runner still gets its turn id", async () => {
  const model = scriptedRunner([[text("Hello."), finish(1, 1)]]);
  const agent = createAgent({
    mode: "free",
    instructions: "You help.",
    model,
    store: createMemoryConversationStore(),
    resolveSession: () => ({ user: "ana" }),
    conversationKey: (session) => session.user,
  });
  const events = await turn(agent, { text: "hi" });
  assert.equal(
    model.calls[0].turnId,
    events.find((event) => event.type === "RUN_STARTED").turnId,
  );
});

test("through the OTLP exporter: a turn's calls, the host's annotation and the turn's end land in one Langfuse trace", async () => {
  const bodies = [];
  const tracing = createOtlpModelObserver({
    endpoint: "https://otel.test/v1/traces",
    environment: "local",
    tags: ["run:7"],
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return new Response("{}", { status: 200 });
    },
  });
  const turns = [];
  const { agent } = setup({
    captureModelPrompts: true,
    onModelCall: tracing.observe,
    onTurn: (record) => turns.push(record),
    rounds: [[text("Hello."), finish(10, 2)]],
  });
  const events = await turn(agent, { text: "hi" });
  const { turnId, conversationId } = events.find((event) => event.type === "RUN_STARTED");
  // What a host adds: its own event in the same turn's trace.
  tracing.annotate({
    traceId: traceIdForTurn(turnId),
    name: "guardrail G12",
    sessionId: conversationId,
    attributes: { guardrail: "G12" },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  tracing.turn(turns[0]);
  await tracing.flush();

  const spans = bodies.flatMap((body) => body.resourceSpans[0].scopeSpans[0].spans);
  const value = (span, key) => {
    const found = span.attributes.find((one) => one.key === key)?.value;
    return (
      found?.stringValue ??
      found?.intValue ??
      found?.boolValue ??
      found?.arrayValue?.values.map((one) => one.stringValue)
    );
  };
  assert.equal(new Set(spans.map((span) => span.traceId)).size, 1);
  const generation = spans.find(
    (span) => value(span, "langfuse.observation.type") === "generation",
  );
  assert.equal(value(generation, "langfuse.session.id"), conversationId);
  assert.equal(value(generation, "langfuse.environment"), "local");
  assert.deepEqual(value(generation, "langfuse.trace.tags"), ["run:7"]);
  assert.equal(value(generation, "gen_ai.usage.input_tokens"), "10");
  assert.deepEqual(JSON.parse(value(generation, "langfuse.observation.input")).messages, [
    { role: "user", text: "hi" },
  ]);
  assert.equal(
    JSON.parse(value(generation, "langfuse.observation.output")).text,
    "Hello.",
  );
  assert.equal(value(generation, "gen_ai.prompt"), undefined);
  const annotation = spans.find((span) => span.name === "guardrail G12");
  assert.equal(value(annotation, "langfuse.observation.type"), "event");
  assert.equal(value(annotation, "guardrail"), "G12");
  const ended = spans.find((span) => span.name === "turn finished");
  assert.equal(value(ended, "renderyes.outcome"), "finished");
  assert.equal(value(ended, "langfuse.trace.name"), "agent turn");
  const resource = bodies[0].resourceSpans[0].resource.attributes;
  assert.ok(
    resource.some(
      (one) => one.key === "deployment.environment" && one.value.stringValue === "local",
    ),
  );
});
