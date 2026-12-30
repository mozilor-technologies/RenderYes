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
 * - A tool with `confirm` never runs here. The model's call shows the person a
 *   card, and only their press, through the agent's confirm route, runs it.
 * - A stop ends the model's reply where it is and keeps what was said. A tool
 *   already running finishes, since it may be changing something; no new one
 *   starts.
 */
import type { ErrorObject, ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import type { AgentCard, AgentEvent } from "./events.js";
import { MISSION_TOOL_NAMES, type MissionTurn } from "./mission.js";
import { traceIdForTurn, type ModelCallObserver } from "@renderyes/server/observability";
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
  /** Aborted when the tool or the turn runs out of time. */
  signal: AbortSignal;
}

export interface AgentToolOutcome {
  /** What the model sees. */
  result: unknown;
  /** The tool ran but what it did failed: recorded and shown as not ok. */
  failed?: boolean;
  /** What the visitor sees, drawn in the thread. */
  cards?: AgentCard[];
}

export interface AgentTool<Session = unknown> {
  /** Letters, digits, `_` and `-`; unique within an agent. */
  name: string;
  /** Written for the model: what it does and when to use it. */
  description: string;
  inputSchema: JsonSchema;
  /**
   * Makes the person confirm before the tool runs, for a change they must
   * agree to (creating an account, say). Returns the question their card asks,
   * from the input the model gave and the person's session, so it can look up
   * a price or a date. Their press runs exactly that input.
   */
  confirm?: (input: unknown, session: Session) => string | Promise<string>;
  /**
   * How long the tool may run, in ms. Default: the turn's limit. A tool that
   * runs out of time is not stopped, so the model is told it may still finish.
   */
  timeoutMs?: number;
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
  /** Draws the card that asks the person to confirm a tool with `confirm`. */
  confirmCard?: ConfirmCard;
  /**
   * Tracing: once per model call (`ModelCallEvent`, operation `chat`). No
   * prompt, conversation or reply unless `captureModelPrompts`. An observer
   * that throws is reported to `reportError`; the turn is unaffected.
   */
  onModelCall?: ModelCallObserver;
  captureModelPrompts?: boolean;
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
  | { kind: "event"; type: string; data?: unknown; cards?: AgentCard[] };

/**
 * Builds the card for a tool waiting on the person, with the host's own
 * components. Called again with `closed` once they answer, to draw the answered
 * card in its place: `answer` is "yes" or "no". The agent sets the card's id.
 */
export type ConfirmCard = (ask: {
  confirmationId: string;
  tool: string;
  question: string;
  closed?: { answer?: string };
}) => AgentCard;

/** The id of a confirm card, so its answered version takes the same place. */
export const confirmCardId = (confirmationId: string) => `confirm-${confirmationId}`;

/** The key a waiting tool's result carries, which the confirm route looks for. */
export const CONFIRMATION_KEY = "confirmationId";

/** Told to the model on every turn: a change needs the person to ask for it. */
export const CHANGE_RULE =
  "Change something only when the person asked for that change. If they asked a question " +
  "about it, answer it and offer to make the change.";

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
  /** Aborted when the person stops the reply. */
  stop?: AbortSignal;
}

/** Said when the round cap stops a turn that was still calling tools. */
export const ROUND_CAP_REPLY =
  "I couldn't finish that. Could you ask in a different way?";
const MODEL_FAILED = "Something went wrong on our side. Please try again.";
/** What the model hears about a tool that ran out of time. */
export const TOOL_TIMED_OUT =
  "It did not finish in time and may still complete. Do not run it again; check " +
  "whether it happened first.";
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
    if (tool.timeoutMs !== undefined && !(tool.timeoutMs > 0)) {
      throw new Error(`Tool "${tool.name}" needs a positive timeoutMs`);
    }
    if (MISSION_TOOL_NAMES.includes(tool.name)) {
      throw new Error(`Tool name "${tool.name}" is reserved for mission mode`);
    }
    byName.set(tool.name, { tool, validate: ajv.compile(tool.inputSchema) });
  }
  return {
    specs: tools.map(({ name, description, inputSchema, confirm }) => ({
      name,
      description: confirm
        ? `${description} The person confirms it with a button before it runs.`
        : description,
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
    store.append(
      conversation.id,
      conversation.owner,
      messages.map((message) => ({ ...message, turnId: runId })),
    );

  const { input, mission } = turn;
  // A waiting question or the host's reader gets the message before the model.
  const closed =
    mission && input.kind === "message" ? mission.readMessage(input.text) : undefined;
  const closedCards: AgentCard[] = [];
  const askCard = mission?.prepared.config.askCard;
  if (closed?.question.cardId && askCard && closed.question.expect !== "email") {
    try {
      const card = askCard({
        field: closed.question.field,
        expect: closed.question.expect,
        options: closed.question.options ?? ["Yes", "No"],
        closed: closed.answer !== undefined ? { answer: closed.answer } : {},
      });
      if (card) closedCards.push({ ...card, id: closed.question.cardId });
    } catch (error) {
      settings.reportError(error);
    }
  }
  const userMessage: AgentMessage =
    input.kind === "message"
      ? {
          role: "user",
          text: input.text,
          ...(input.page ? { page: input.page } : {}),
          ...(closedCards.length ? { cards: closedCards } : {}),
          at: Date.now(),
        }
      : {
          role: "event",
          type: input.type,
          ...(input.data !== undefined ? { data: input.data } : {}),
          ...(input.cards?.length ? { cards: input.cards } : {}),
          at: Date.now(),
        };
  // Saved before the model runs, so a failed turn still keeps what was asked.
  await save([userMessage]);
  for (const card of input.kind === "event" ? (input.cards ?? []) : closedCards) {
    send({ type: "CARD", card });
  }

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
  // The model hears a stop; tools only hear the time limit, so a running one finishes.
  const modelSignal = turn.stop
    ? AbortSignal.any([controller.signal, turn.stop])
    : controller.signal;
  const stopped = () => turn.stop?.aborted === true && !timedOut;
  const endStopped = () => {
    record.outcome = "stopped";
    send({ type: "RUN_FINISHED", stopped: true });
  };

  try {
    for (let round = 1; round <= settings.maxRounds; round++) {
      if (stopped()) return endStopped();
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
      let providerId: string | undefined;
      const instructions = [
        settings.instructions,
        CHANGE_RULE,
        ...(mission ? [mission.instructions()] : []),
      ].join("\n\n");
      const seen = withoutCards(history);
      const recordModelCall = (ok: boolean, error?: unknown) => {
        const durationMs = Date.now() - callStarted;
        record.modelCalls.push({
          round,
          durationMs,
          ...usage,
          ...(modelId ? { modelId } : {}),
          ok,
        });
        record.inputTokens += usage.inputTokens;
        record.outputTokens += usage.outputTokens;
        if (!settings.onModelCall) return;
        const content = settings.captureModelPrompts === true;
        try {
          settings.onModelCall({
            operation: "chat",
            traceId: traceIdForTurn(runId),
            sessionId: conversation.id,
            providerId: providerId ?? "unknown",
            ...(modelId ? { modelId } : {}),
            attempt: round,
            startedAt: callStarted,
            durationMs,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            outcome: ok ? "ok" : "error",
            ...(ok
              ? {}
              : { error: stopped() ? "Stopped by the person." : errorDetail(error) }),
            toolCalls: calls.map(({ name, input }) =>
              content ? { name, input } : { name },
            ),
            ...(content
              ? {
                  systemPrompt: instructions,
                  messages: seen.map(traced),
                  completion: text,
                }
              : {}),
          });
        } catch (observerError) {
          settings.reportError(observerError);
        }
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
          instructions,
          messages: seen,
          tools: toolsFor(prepared, mission),
          signal: modelSignal,
          turnId: runId,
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
            providerId = part.providerId;
          }
        }
        // Some runners (the AI SDK's) end the stream quietly when aborted.
        modelSignal.throwIfAborted();
        recordModelCall(true);
        await charge();
      } catch (error) {
        recordModelCall(false, error);
        await charge();
        if (stopped()) {
          if (text) {
            send({ type: "TEXT_MESSAGE_END", messageId });
            await save([{ role: "assistant", text, toolCalls: [], at: Date.now() }]);
          }
          return endStopped();
        }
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
        if (controller.signal.aborted || stopped()) {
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
    const cards: AgentCard[] = [];
    const asked = call.name === "ask" && outcome.ok ? mission.record.waiting : undefined;
    const askCard = mission.prepared.config.askCard;
    if (asked && asked.expect !== "email" && askCard) {
      try {
        const card = askCard({
          field: asked.field,
          expect: asked.expect,
          options: asked.options ?? ["Yes", "No"],
        });
        if (card) {
          const id = `ask-${globalThis.crypto.randomUUID()}`;
          asked.cardId = id;
          cards.push({ ...card, id });
        }
      } catch (error) {
        settings.reportError(error);
      }
    }
    return { result: { id: call.id, name: call.name, ...outcome }, cards };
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
  if (entry.tool.confirm) {
    const confirmationId = globalThis.crypto.randomUUID();
    try {
      const question = await abortable(
        Promise.resolve(entry.tool.confirm(call.input, turn.session)),
        signal,
      );
      const card = {
        ...settings.confirmCard!({ confirmationId, tool: call.name, question }),
        id: confirmCardId(confirmationId),
      };
      return {
        result: {
          id: call.id,
          name: call.name,
          ok: true,
          output: {
            [CONFIRMATION_KEY]: confirmationId,
            waiting:
              "The person was asked to confirm with a button. Nothing has run yet.",
          },
        },
        cards: [card],
      };
    } catch (error) {
      settings.reportError(error);
      return fail({ error: "The tool failed." }, errorDetail(error));
    }
  }
  const limit = entry.tool.timeoutMs
    ? AbortSignal.any([signal, AbortSignal.timeout(entry.tool.timeoutMs)])
    : signal;
  try {
    const outcome = await abortable(
      Promise.resolve(
        entry.tool.run(call.input, {
          session: turn.session,
          request: turn.request,
          conversationId: turn.conversation.id,
          signal: limit,
        }),
      ),
      limit,
    );
    return {
      result: {
        id: call.id,
        name: call.name,
        ok: outcome.failed !== true,
        output: outcome.result ?? null,
      },
      cards: outcome.cards ?? [],
    };
  } catch (error) {
    if (limit.aborted) return fail({ error: TOOL_TIMED_OUT });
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
/** A message as a trace shows it: who and what, without cards or the host's page. */
function traced(message: AgentMessage): Record<string, unknown> {
  switch (message.role) {
    case "user":
      return { role: "user", text: message.text };
    case "assistant":
      return {
        role: "assistant",
        text: message.text,
        ...(message.toolCalls.length
          ? { toolCalls: message.toolCalls.map(({ name, input }) => ({ name, input })) }
          : {}),
      };
    case "tool":
      return {
        role: "tool",
        results: message.results.map(({ name, ok, output }) => ({ name, ok, output })),
      };
    case "event":
      return { role: "event", type: message.type, data: message.data };
  }
}

function withoutCards(messages: AgentMessage[]): AgentMessage[] {
  return messages.map((message) => {
    if (message.role === "tool") return { ...message, cards: [] };
    if ((message.role === "event" || message.role === "user") && message.cards) {
      const { cards: _cards, ...rest } = message;
      return rest;
    }
    return message;
  });
}

function describeIssues(errors: ErrorObject[] | null | undefined): string[] {
  return (errors ?? [])
    .slice(0, 5)
    .map((issue) => `${issue.instancePath || "input"} ${issue.message}`);
}

export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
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
