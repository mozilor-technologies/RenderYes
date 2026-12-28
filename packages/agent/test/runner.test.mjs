import assert from "node:assert/strict";
import test from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { aiSdkRunner, toModelMessages } from "../dist/ai-sdk-runner.js";
import {
  AGENT_EVENT_TYPES,
  encodeAgentEvent,
  parseAgentEvent,
  readAgentEvents,
  scriptedRunner,
} from "../dist/index.js";

const frame = { runId: "run-1", timestamp: 1 };
const sample = {
  RUN_STARTED: { conversationId: "c1", turnId: "t1" },
  TEXT_MESSAGE_START: { messageId: "m1" },
  TEXT_MESSAGE_CONTENT: { messageId: "m1", delta: "Hi" },
  TEXT_MESSAGE_END: { messageId: "m1" },
  TOOL_CALL_START: { toolCallId: "x1", toolName: "lookup" },
  TOOL_CALL_END: { toolCallId: "x1", toolName: "lookup", ok: true, durationMs: 4 },
  CARD: {
    card: {
      id: "card2",
      surfaceId: "s1",
      messages: [],
      pinned: false,
      replaces: "card1",
    },
  },
  MISSION_PROGRESS: {
    progress: {
      active: true,
      steps: [{ id: "a", label: "A", status: "open" }],
      current: "a",
      complete: false,
    },
  },
  RUN_ERROR: { kind: "model", reason: "Something went wrong." },
  RUN_FINISHED: {},
};

test("every event type survives encode and parse", () => {
  assert.deepEqual(Object.keys(sample).sort(), [...AGENT_EVENT_TYPES].sort());
  const stream = AGENT_EVENT_TYPES.map((type) =>
    encodeAgentEvent({ type, ...frame, ...sample[type] }),
  ).join("");
  const { events, rest } = readAgentEvents(stream);
  assert.equal(rest, "");
  assert.deepEqual(
    events.map((event) => event.type),
    [...AGENT_EVENT_TYPES],
  );
});

test("the parser rejects unknown types and malformed fields", () => {
  assert.equal(parseAgentEvent({ type: "NOPE", ...frame }), undefined);
  assert.equal(
    parseAgentEvent({ type: "RUN_ERROR", ...frame, kind: "other", reason: "x" }),
    undefined,
  );
  assert.equal(parseAgentEvent({ type: "CARD", ...frame, card: { id: "c" } }), undefined);
  const card = { id: "c", surfaceId: "s", messages: [], pinned: false };
  assert.equal(
    parseAgentEvent({ type: "CARD", ...frame, card: { ...card, replaces: 4 } }),
    undefined,
  );
  assert.equal(
    parseAgentEvent({ type: "RUN_FINISHED", runId: "", timestamp: 1 }),
    undefined,
  );
});

test("a frame split across chunks waits for its end", () => {
  const encoded = encodeAgentEvent({ type: "RUN_FINISHED", ...frame });
  const first = readAgentEvents(encoded.slice(0, 10));
  assert.equal(first.events.length, 0);
  const second = readAgentEvents(first.rest + encoded.slice(10));
  assert.equal(second.events.length, 1);
});

test("the scripted runner plays rounds in order and records what it saw", async () => {
  const runner = scriptedRunner([[{ type: "text", delta: "one" }], new Error("down")]);
  const input = {
    instructions: "i",
    messages: [],
    tools: [],
    signal: new AbortController().signal,
  };
  const parts = [];
  for await (const part of runner.run(input)) parts.push(part);
  assert.deepEqual(parts, [{ type: "text", delta: "one" }]);
  await assert.rejects(async () => {
    for await (const _ of runner.run(input));
  }, /down/);
  assert.equal(runner.calls.length, 2);
});

const usage = {
  inputTokens: { total: 7, noCache: 7, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 3, text: 3, reasoning: undefined },
};

test("the AI SDK runner turns the SDK's stream into text, tool calls and usage", async () => {
  let prompt;
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompt = options;
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "t" },
            { type: "text-delta", id: "t", delta: "Looking" },
            { type: "text-end", id: "t" },
            {
              type: "tool-call",
              toolCallId: "call-1",
              toolName: "lookup",
              input: '{"q":"refunds"}',
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: undefined },
              usage,
            },
          ],
        }),
      };
    },
  });
  const parts = [];
  for await (const part of aiSdkRunner(model, { maxRetries: 0 }).run({
    instructions: "Be brief.",
    messages: [{ role: "user", text: "refunds?", at: 1 }],
    tools: [
      {
        name: "lookup",
        description: "Look something up.",
        inputSchema: {
          type: "object",
          properties: { q: { type: "string" } },
          required: ["q"],
        },
      },
    ],
    signal: new AbortController().signal,
  })) {
    parts.push(part);
  }
  assert.deepEqual(parts, [
    { type: "text", delta: "Looking" },
    { type: "tool_call", id: "call-1", name: "lookup", input: { q: "refunds" } },
    {
      type: "finish",
      usage: { inputTokens: 7, outputTokens: 3 },
      modelId: "mock-model-id",
      // The SDK's provider name ("mock-provider"), up to its first dot: for tracing.
      providerId: "mock-provider",
    },
  ]);
  assert.equal(prompt.tools?.[0]?.name, "lookup");
});

test("a provider error surfaces as a thrown error", async () => {
  const model = new MockLanguageModelV4({
    doStream: async () => {
      throw new Error("provider down");
    },
  });
  await assert.rejects(async () => {
    for await (const _ of aiSdkRunner(model, { maxRetries: 0 }).run({
      instructions: "",
      messages: [{ role: "user", text: "hi", at: 1 }],
      tools: [],
      signal: new AbortController().signal,
    }));
  }, /provider down/);
});

test("stored messages convert to the SDK's shape with every tool call paired", () => {
  const converted = toModelMessages([
    { role: "user", text: "hi", at: 1 },
    {
      role: "assistant",
      text: "",
      toolCalls: [{ id: "a", name: "lookup", input: { q: 1 } }],
      at: 2,
    },
    {
      role: "tool",
      results: [{ id: "a", name: "lookup", ok: true, output: { rows: 2 } }],
      cards: [],
      at: 3,
    },
    { role: "assistant", text: "", toolCalls: [], at: 4 },
  ]);
  assert.deepEqual(converted, [
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "a", toolName: "lookup", input: { q: 1 } },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "a",
          toolName: "lookup",
          output: { type: "json", value: { rows: 2 } },
        },
      ],
    },
  ]);
});
