/**
 * One turn: the visitor's message in, the model and its tools until there is a
 * reply, everything saved.
 *
 * Rules this file keeps, each from a way agent loops are known to break:
 * - Every tool call the model makes gets a result, even when the tool is
 *   unknown, the input is invalid, the tool throws, or the turn is cut short.
 *   A call with no result makes the next model call fail.
 * - A call and its results are saved together, so a crash between them cannot
 *   leave a call with no result in the stored thread.
 * - Tools run one at a time, in the order asked, and the input is checked
 *   against the tool's schema before its code sees it. Bad input goes back to
 *   the model with the reasons, so it can correct itself.
 * - The model is never retried here; rounds, time and history are capped.
 * - What a tool returns reaches only the model. The visitor sees the reply and
 *   any cards; an error's detail goes to the host's error hook.
 */
import type { ErrorObject, ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import type { AgentCard, AgentEvent } from "./events.js";
import { MISSION_TOOL_NAMES, type MissionTurn } from "./mission.js";
import { errorDetail, type TurnRecord } from "./records.js";
import type {
  AgentMessage,
  JsonSchema,
  ModelRunner,
  ModelToolSpec,
  ToolCallRecord,
  ToolResultRecord,
} from "./runner.js";
import type { Conversation, ConversationStore } from "./store.js";

export interface AgentToolContext<Session> {
  session: Session;
  /**
   * The visitor's own request, for tools that call RenderYes's server: it
   * resolves the session from the request itself. Its body is already read.
   */
  request: Request;
  conversationId: string;
  /** Aborted when the turn times out. */
  signal: AbortSignal;
}

export interface AgentToolOutcome {
  /** What the model sees. */
  result: unknown;
  /** What the visitor sees, drawn in the thread. */
  cards?: AgentCard[];
}

export interface AgentTool<Session = unknown> {
  /** Letters, digits, `_` and `-`; unique within an agent. */
  name: string;
  /** Written for the model: what it does and when to use it. */
  description: string;
  inputSchema: JsonSchema;
  run(
    input: unknown,
    context: AgentToolContext<Session>,
  ): AgentToolOutcome | Promise<AgentToolOutcome>;
}

export interface TurnSettings<Session> {
  instructions: string;
  model: ModelRunner;
  tools: readonly AgentTool<Session>[];
  store: ConversationStore;
  maxRounds: number;
  historyTurns: number;
  turnTimeoutMs: number;
  reportError: (error: unknown) => void;
  /** The daily spend cap: checked before every model call, charged after. */
  spend?: {
    allowed(): Promise<boolean>;
    charge(call: {
      inputTokens: number;
      outputTokens: number;
      modelId?: string;
    }): Promise<void>;
  };
}

/** What started a turn: the visitor's message, or an event from the host's code. */
export type TurnInput =
  | { kind: "message"; text: string; page?: string }
  | { kind: "event"; type: string; data?: unknown };

export interface Turn<Session> {
  conversation: Conversation;
  session: Session;
  request: Request;
  input: TurnInput;
  /** Mission mode only. */
  mission?: MissionTurn<Session>;
  runId: string;
  emit: (event: AgentEvent) => void;
  /** Filled in as the turn runs; the caller sets its end and saves it. */
  record: TurnRecord;
}

/** Said when the round cap stops a turn that was still calling tools. */
export const ROUND_CAP_REPLY =
  "I couldn't finish that. Could you ask in a different way?";
const MODEL_FAILED = "Something went wrong on our side. Please try again.";
const TIMED_OUT = "That took too long. Please try again.";
const LIMIT_REACHED =
  "The assistant has reached its limit for today. Please try again tomorrow.";

const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const ajv = new Ajv2020({ allErrors: true, strict: false });

/** Checks a tool list once, when the agent is created. */
export function prepareTools<Session>(tools: readonly AgentTool<Session>[]): {
  specs: ModelToolSpec[];
  byName: Map<string, { tool: AgentTool<Session>; validate: ValidateFunction }>;
} {
  const byName = new Map<
    string,
    { tool: AgentTool<Session>; validate: ValidateFunction }
  >();
  for (const tool of tools) {
    if (!TOOL_NAME.test(tool.name))
      throw new Error(`Tool name "${tool.name}" is not allowed`);
    if (byName.has(tool.name)) throw new Error(`Tool "${tool.name}" is registered twice`);
    if (MISSION_TOOL_NAMES.includes(tool.name)) {
      throw new Error(`Tool name "${tool.name}" is reserved for mission mode`);
    }
    byName.set(tool.name, { tool, validate: ajv.compile(tool.inputSchema) });
  }
  return {
    specs: tools.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    })),
    byName,
  };
}

export async function runTurn<Session>(
  settings: TurnSettings<Session>,
  prepared: ReturnType<typeof prepareTools<Session>>,
  turn: Turn<Session>,
): Promise<void> {
  const { store, model } = settings;
  const { conversation, emit, runId, record } = turn;
  const send = (event: Record<string, unknown> & { type: AgentEvent["type"] }) =>
    emit({ ...event, runId, timestamp: Date.now() } as AgentEvent);
  const save = (messages: AgentMessage[]) =>
    store.append(conversation.id, conversation.owner, messages);

  const { input, mission } = turn;
  // A waiting question or the host's reader gets the message before the model.
  if (mission && input.kind === "message") mission.readMessage(input.text);
  const userMessage: AgentMessage =
    input.kind === "message"
      ? {
          role: "user",
          text: input.text,
          ...(input.page ? { page: input.page } : {}),
          at: Date.now(),
        }
      : {
          role: "event",
          type: input.type,
          ...(input.data !== undefined ? { data: input.data } : {}),
          at: Date.now(),
        };
  // Saved before the model runs, so a failed turn still keeps what was asked.
  await save([userMessage]);

  /** Sends where the mission stands, and the pinned card when the state changed. */
  const announce = async (stateChanged: boolean) => {
    if (!mission) return;
    if (stateChanged && mission.prepared.config.pinned) {
      try {
        const card = await mission.prepared.config.pinned(mission.record.state);
        if (card) send({ type: "CARD", card: { ...card, pinned: true } });
      } catch (error) {
        settings.reportError(error);
      }
    }
    send({ type: "MISSION_PROGRESS", progress: mission.progress() });
  };
  await announce(mission?.takeChange() ?? false);
  const history = [
    ...trimHistory(conversation.messages, settings.historyTurns),
    userMessage,
  ];

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, settings.turnTimeoutMs);

  try {
    for (let round = 1; round <= settings.maxRounds; round++) {
      if (timedOut) {
        record.outcome = "timeout";
        send({ type: "RUN_ERROR", kind: "timeout", reason: TIMED_OUT });
        return;
      }
      const messageId = `msg-${globalThis.crypto.randomUUID()}`;
      let text = "";
      const calls: ToolCallRecord[] = [];
      const callStarted = Date.now();
      let usage = { inputTokens: 0, outputTokens: 0 };
      let modelId: string | undefined;
      const recordModelCall = (ok: boolean) => {
        record.modelCalls.push({
          round,
          durationMs: Date.now() - callStarted,
          ...usage,
          ...(modelId ? { modelId } : {}),
          ok,
        });
        record.inputTokens += usage.inputTokens;
        record.outputTokens += usage.outputTokens;
      };

      if (settings.spend && !(await settings.spend.allowed())) {
        record.outcome = "limit";
        send({ type: "RUN_ERROR", kind: "limit", reason: LIMIT_REACHED });
        return;
      }
      const charge = () =>
        settings.spend?.charge({ ...usage, ...(modelId ? { modelId } : {}) }) ??
        Promise.resolve();

      try {
        for await (const part of model.run({
          instructions: mission
            ? `${settings.instructions}\n\n${mission.instructions()}`
            : settings.instructions,
          messages: withoutCards(history),
          tools: toolsFor(prepared, mission),
          signal: controller.signal,
        })) {
          if (part.type === "text") {
            if (!text) send({ type: "TEXT_MESSAGE_START", messageId });
            text += part.delta;
            send({ type: "TEXT_MESSAGE_CONTENT", messageId, delta: part.delta });
          } else if (part.type === "tool_call") {
            calls.push({ id: part.id, name: part.name, input: part.input });
          } else if (part.type === "finish") {
            usage = part.usage;
            modelId = part.modelId;
          }
        }
        recordModelCall(true);
        await charge();
      } catch (error) {
        recordModelCall(false);
        await charge();
        record.outcome = timedOut ? "timeout" : "model-error";
        if (!timedOut) record.error = errorDetail(error);
        if (text) {
          send({ type: "TEXT_MESSAGE_END", messageId });
          await save([{ role: "assistant", text, toolCalls: [], at: Date.now() }]);
        }
        if (!timedOut) settings.reportError(error);
        send({
          type: "RUN_ERROR",
          kind: timedOut ? "timeout" : "model",
          reason: timedOut ? TIMED_OUT : MODEL_FAILED,
        });
        return;
      }
      if (text) send({ type: "TEXT_MESSAGE_END", messageId });

      const assistant: AgentMessage = {
        role: "assistant",
        text,
        toolCalls: calls,
        at: Date.now(),
      };
      if (calls.length === 0) {
        await save([assistant]);
        record.outcome = "finished";
        send({ type: "RUN_FINISHED" });
        return;
      }

      const results: ToolResultRecord[] = [];
      const cards: AgentCard[] = [];
      for (const call of calls) {
        if (controller.signal.aborted) {
          const output = { error: "Cancelled." };
          results.push({ id: call.id, name: call.name, ok: false, output });
          record.toolCalls.push({
            id: call.id,
            name: call.name,
            input: call.input,
            output,
            ok: false,
            durationMs: 0,
          });
          continue;
        }
        const started = Date.now();
        send({ type: "TOOL_CALL_START", toolCallId: call.id, toolName: call.name });
        const outcome = await runTool(settings, prepared, turn, call, controller.signal);
        const durationMs = Date.now() - started;
        results.push(outcome.result);
        record.toolCalls.push({
          id: call.id,
          name: call.name,
          input: call.input,
          output: outcome.result.output,
          ok: outcome.result.ok,
          durationMs,
          ...(outcome.error ? { error: outcome.error } : {}),
        });
        send({
          type: "TOOL_CALL_END",
          toolCallId: call.id,
          toolName: call.name,
          ok: outcome.result.ok,
          durationMs,
        });
        for (const card of outcome.cards) {
          cards.push(card);
          send({ type: "CARD", card });
        }
      }
      const toolMessage: AgentMessage = { role: "tool", results, cards, at: Date.now() };
      await save([assistant, toolMessage]);
      history.push(assistant, toolMessage);
      if (mission?.takeChange()) await announce(true);
    }

    if (timedOut) {
      record.outcome = "timeout";
      send({ type: "RUN_ERROR", kind: "timeout", reason: TIMED_OUT });
      return;
    }
    // Out of rounds with the model still asking for tools.
    const capId = `msg-${globalThis.crypto.randomUUID()}`;
    send({ type: "TEXT_MESSAGE_START", messageId: capId });
    send({ type: "TEXT_MESSAGE_CONTENT", messageId: capId, delta: ROUND_CAP_REPLY });
    send({ type: "TEXT_MESSAGE_END", messageId: capId });
    await save([
      { role: "assistant", text: ROUND_CAP_REPLY, toolCalls: [], at: Date.now() },
    ]);
    record.outcome = "round-cap";
    send({ type: "RUN_FINISHED" });
  } finally {
    clearTimeout(timer);
  }
}

async function runTool<Session>(
  settings: TurnSettings<Session>,
  prepared: ReturnType<typeof prepareTools<Session>>,
  turn: Turn<Session>,
  call: ToolCallRecord,
  signal: AbortSignal,
): Promise<{ result: ToolResultRecord; cards: AgentCard[]; error?: string }> {
  const fail = (output: Record<string, unknown>, error?: string) => ({
    result: { id: call.id, name: call.name, ok: false, output },
    cards: [],
    ...(error ? { error } : {}),
  });
  const { mission } = turn;
  if (mission?.isBuiltin(call.name)) {
    const outcome = mission.runBuiltin(call.name, call.input);
    return { result: { id: call.id, name: call.name, ...outcome }, cards: [] };
  }
  const entry = prepared.byName.get(call.name);
  if (!entry) return fail({ error: `There is no tool named "${call.name}".` });
  if (mission && !mission.openTools([call.name]).has(call.name)) {
    return fail({ error: `"${call.name}" is not available at this step.` });
  }
  if (!entry.validate(call.input)) {
    return fail({
      error: "The input was not valid.",
      issues: describeIssues(entry.validate.errors),
    });
  }
  try {
    const outcome = await abortable(
      Promise.resolve(
        entry.tool.run(call.input, {
          session: turn.session,
          request: turn.request,
          conversationId: turn.conversation.id,
          signal,
        }),
      ),
      signal,
    );
    return {
      result: { id: call.id, name: call.name, ok: true, output: outcome.result ?? null },
      cards: outcome.cards ?? [],
    };
  } catch (error) {
    if (signal.aborted) return fail({ error: "Cancelled." });
    settings.reportError(error);
    return fail({ error: "The tool failed." }, errorDetail(error));
  }
}

/** The tools the model is offered this round: in mission mode, only those open now. */
function toolsFor<Session>(
  prepared: ReturnType<typeof prepareTools<Session>>,
  mission: MissionTurn<Session> | undefined,
): ModelToolSpec[] {
  if (!mission) return prepared.specs;
  const open = mission.openTools(prepared.byName.keys());
  return [
    ...prepared.specs.filter((spec) => open.has(spec.name)),
    ...mission.builtinSpecs(),
  ];
}

/**
 * The last `turns` turns, each starting at a person's message so no tool
 * result is cut off from its call. Tool results older than the last two turns
 * are replaced with a marker: they cost tokens and are rarely needed again.
 */
export function trimHistory(messages: AgentMessage[], turns: number): AgentMessage[] {
  const userIndexes = messages.flatMap((message, index) =>
    message.role === "user" || message.role === "event" ? [index] : [],
  );
  const start = userIndexes.length > turns ? userIndexes[userIndexes.length - turns]! : 0;
  const recentFrom = userIndexes.length >= 2 ? userIndexes[userIndexes.length - 2]! : 0;
  return messages.slice(start).map((message, offset) =>
    message.role === "tool" && start + offset < recentFrom
      ? {
          ...message,
          results: message.results.map((result) => ({
            ...result,
            output: { note: "Older result removed." },
          })),
        }
      : message,
  );
}

/**
 * Cards carry the view's data for the visitor's screen. They are stripped here,
 * at the boundary, so no runner (ours or a host's) is ever handed a value the
 * model was not meant to see.
 */
function withoutCards(messages: AgentMessage[]): AgentMessage[] {
  return messages.map((message) =>
    message.role === "tool" ? { ...message, cards: [] } : message,
  );
}

function describeIssues(errors: ErrorObject[] | null | undefined): string[] {
  return (errors ?? [])
    .slice(0, 5)
    .map((issue) => `${issue.instancePath || "input"} ${issue.message}`);
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
