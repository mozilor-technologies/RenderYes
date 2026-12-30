/**
 * The agent's two routes, as a fetch-standard handler like `@renderyes/server`'s:
 *
 * - `POST {basePath}/turn` takes `{ conversationId?, text, page? }` and answers
 *   with the turn's events as Server-Sent Events.
 * - `GET {basePath}/conversation?id=…` answers with the visible thread, to
 *   restore it after a reload.
 * - `POST {basePath}/confirm` takes `{ conversationId, confirmationId, answer }`,
 *   the person's press on a tool's confirm card: `yes` runs the tool with the
 *   input it was asked with, then the agent replies as from `/turn`.
 *
 * - `POST {basePath}/stop` takes `{ conversationId }` and stops its running
 *   reply: what was said so far is kept, a tool already running finishes, and
 *   the conversation is free for the next message.
 * - `POST {basePath}/idle` takes `{ conversationId }` when the page sees the
 *   person has gone quiet; mission mode with `idle` only.
 *
 * - `GET {basePath}/listen?id=…` streams turns of that conversation as they
 *   happen, including ones the host started with `wake`, so another tab sees them.
 * - `GET {basePath}/admin/conversations` and `…/admin/conversations/{id}` give
 *   the owner every conversation with its tool inputs, outputs and turn
 *   records. Off unless the host supplies `requireAdmin`.
 *
 * Every visitor request resolves the host's session first, and every
 * conversation is read through its owner, so an id alone opens nothing. A second turn on a
 * conversation that is still running is refused rather than queued: the
 * browser waits for the first to finish.
 */
import type { ViewHttpCorsOptions } from "@renderyes/server";
import type { ModelCallObserver } from "@renderyes/server/observability";
import {
  createMemoryEventChannel,
  createMemoryTurnLock,
  type EventChannel,
  type TurnLock,
} from "./coordination.js";
import { findPending } from "./confirm.js";
import { encodeAgentEvent, type AgentCard, type AgentEvent } from "./events.js";
import {
  abortable,
  confirmCardId,
  prepareTools,
  runTurn,
  TOOL_TIMED_OUT,
  type AgentTool,
  type ConfirmCard,
  type TurnInput,
} from "./loop.js";
import { Limits, type LimitsConfig } from "./limits.js";
import {
  actionAllowed,
  computeProgress,
  MissionTurn,
  newMissionRecord,
  prepareMission,
  type MissionConfig,
  type MissionFacts,
  type MissionProgress,
  type MissionRecord,
  type MissionState,
} from "./mission.js";
import {
  errorDetail,
  toTelemetry,
  TURN_OUTCOMES,
  type TurnOutcome,
  type TurnRecord,
  type TurnTelemetry,
} from "./records.js";
import type { AgentMessage, ModelRunner } from "./runner.js";
import {
  createMemoryConversationStore,
  summarize,
  type Conversation,
  type ConversationStore,
} from "./store.js";

export type AgentMode = "mission" | "free";

export interface AgentConfig<Session> {
  /** `mission` needs `mission` config: steps the conversation works through. */
  mode: AgentMode;
  mission?: MissionConfig<Session>;
  instructions: string;
  model: ModelRunner;
  /** The host's own session check. Throw to refuse the request. */
  resolveSession: (request: Request) => Session | Promise<Session>;
  /**
   * Who owns a conversation: a visitor cookie before sign-in, the account
   * after. Required, because without it any holder of an id could read the
   * thread. Return undefined to refuse.
   */
  conversationKey: (session: Session) => string | undefined;
  store?: ConversationStore;
  tools?: readonly AgentTool<Session>[];
  /**
   * The card that asks the person to confirm a tool with `confirm`, built from
   * your own components. Its button sends the `confirmationId` to the confirm
   * route. Required when any tool has `confirm`.
   */
  confirmCard?: ConfirmCard;
  /**
   * Reads each message before it is stored or reaches the model, for something
   * the model must not see (a one-time code, say). Return nothing to carry on,
   * `{ text }` to carry on with that text instead, `{ event }` to run the turn
   * on your own event in place of the message, or `{ response }` to answer the
   * request yourself. With `event` or `response` the message is never stored.
   */
  beforeTurn?: (
    message: BeforeTurnMessage<Session>,
  ) => BeforeTurnResult | void | Promise<BeforeTurnResult | void>;
  /** The longest message a person may send, in characters. Default 2,000. */
  maxMessageLength?: number;
  /** Model calls per turn. Default 6. */
  maxRounds?: number;
  /** Earlier turns the model sees. Default 20. */
  historyTurns?: number;
  /** Default 60 seconds. */
  turnTimeoutMs?: number;
  /** Default `/api/agent`. */
  basePath?: string;
  /** Operator-facing errors. The visitor only ever gets a fixed sentence. */
  onError?: (error: unknown, request: Request) => void;
  /**
   * The analytics feed: once per turn, after it is saved. Carries no content
   * and nothing that identifies the person unless `turnTelemetryContent` is
   * set. A feed that throws is reported to `onError`; the turn is unaffected.
   */
  onTurn?: (record: TurnTelemetry) => void | Promise<void>;
  turnTelemetryContent?: boolean;
  /**
   * Tracing, once per model call: the turn is the trace (`traceIdForTurn`),
   * the conversation its session, with the model, tokens, time, outcome and
   * the names of the tools it asked for. Pass `createOtlpModelObserver(...)
   * .observe` from `@renderyes/server` to send it to Langfuse or any
   * OpenTelemetry collector. An observer that throws is reported to `onError`;
   * the turn is unaffected.
   */
  onModelCall?: ModelCallObserver;
  /**
   * Adds the instructions, the conversation as the model saw it, the reply and
   * the tools' inputs to each `onModelCall` event. Off by default and never
   * implied by `onModelCall`: they hold the person's own words and your
   * instructions, which you may have promised not to send to a third party.
   */
  captureModelPrompts?: boolean;
  /** Turns the owner's admin routes on. Without it they answer 404. */
  requireAdmin?: (request: Request) => boolean | Promise<boolean>;
  /**
   * Called before every admin read is served, so access to the records is
   * itself on record. If it throws, the read is refused.
   */
  onAdminAccess?: (access: AdminAccess) => void | Promise<void>;
  /**
   * How often one person may send a message (on by default: 20 a minute) and
   * the daily model spend (off until set). See `LimitsConfig`.
   */
  limits?: LimitsConfig<Session>;
  /**
   * For a page on another origin: the exact origins allowed to make
   * credentialed requests, as in RenderYes's server. Off unless supplied.
   */
  cors?: ViewHttpCorsOptions;
  /**
   * With several server processes: a shared lock (one turn per conversation)
   * and a shared channel (a turn's events reach tabs on any process). The
   * defaults work within one process. See `createPostgresTurnLock`.
   */
  lock?: TurnLock;
  channel?: EventChannel;
}

export interface BeforeTurnMessage<Session> {
  text: string;
  page?: string;
  /** The person's own conversation; absent when the message starts a new one. */
  conversationId?: string;
  session: Session;
  request: Request;
}

export type BeforeTurnResult =
  { text: string } | { event: { type: string; data?: unknown } } | { response: Response };

export interface AdminAccess {
  request: Request;
  action: "list" | "read";
  conversationId?: string;
  at: number;
}

export interface Agent<Session = unknown> {
  mode: AgentMode;
  handle(request: Request): Promise<Response>;
  /**
   * Starts a turn without a message from the visitor, for something that
   * happened elsewhere (a payment arrived, an email was verified). Open tabs on
   * `/listen` see the turn. Resolves when the turn is over.
   */
  wake(input: WakeInput<Session>): Promise<{ ok: true; turnId: string } | WakeRefusal>;
  /**
   * Mission mode: whether a catalog action may run now, from where the
   * conversation stands: `conversationId` when you know which one the press
   * came from, else the owner's latest. Pass it to the server's
   * `allowExecution` hook so an out-of-order change is refused however it is
   * called. Actions no step gates are always allowed.
   */
  missionAllows(input: {
    session: Session;
    actionId: string;
    conversationId?: string;
  }): Promise<boolean>;
  /**
   * Gives a visitor's conversations to their account when they sign in, so
   * the thread and the mission carry on. Host code only, never a route: only
   * the host knows both sessions are one person. Refused while a turn of the
   * visitor's is running.
   */
  handOver(input: {
    from: Session;
    to: Session;
  }): Promise<{ ok: true; moved: number } | { ok: false; reason: "busy" | "invalid" }>;
  /**
   * Mission mode: changes what was gathered outside a turn, for a press on a
   * card of your own that must not go through the model. Takes the
   * conversation's lock, checks the change against the schema and `check` as
   * `update_state` does, saves it, and tells open tabs; the next turn sees it.
   * Host code only, never a route. It may change a `final` step's fields.
   */
  updateState(input: UpdateStateInput<Session>): Promise<UpdateStateResult>;
  /**
   * Mission mode: the person's press on a card of yours. Under the
   * conversation's lock it refuses a card that is closed or replaced, applies
   * your changes (checked like `updateState`), writes the cards you give into
   * the thread, and tells open tabs. With `event` the agent then replies to it,
   * streamed in `reply`; without, nothing more runs. Host code only.
   */
  press(input: PressInput<Session>): Promise<PressResult>;
}

export interface PressInput<Session> {
  conversationId: string;
  session: Session;
  /** The card pressed. Refused as `stale` once closed, replaced or never shown. */
  cardId: string;
  /**
   * The fields that change, or a function of the current state run under the
   * lock, so your rules read the state a turn cannot change underneath them.
   * Absent or empty: nothing changes.
   */
  changes?:
    MissionState | ((state: MissionState) => PressDecision | Promise<PressDecision>);
  /** Written into the thread: a card with an id already there takes its place. */
  cards?: AgentCard[];
  /** Cards this press closes, `cardId` among them when it answers that card. */
  closes?: string[];
  /** The agent replies to this event after the press is saved. Absent: no reply. */
  event?: { type: string; data?: unknown };
  /** Passed to `facts`, `onError` and tools; a placeholder when absent. */
  request?: Request;
}

/** What `changes` decides: the fields that change, or your refusal. */
export type PressDecision =
  | { changes?: MissionState }
  | { refuse: { code: string; message: string; status?: number } };

export type PressResult =
  | {
      ok: true;
      progress: MissionProgress;
      /** With `event`: the reply as server-sent events, to return from your route. */
      reply?: Response;
    }
  | {
      ok: false;
      reason: "not-found" | "busy" | "invalid" | "stale";
      problems?: string[];
    }
  | { ok: false; reason: "refused"; code: string; message: string; status?: number };

export interface UpdateStateInput<Session> {
  conversationId: string;
  session: Session;
  /** Only the fields that change; null clears a field. */
  changes: MissionState;
  /** Passed to `facts` and `onError`; a placeholder when absent. */
  request?: Request;
}

export type UpdateStateResult =
  | { ok: true; progress: MissionProgress }
  | {
      ok: false;
      reason: "not-found" | "busy" | "invalid";
      /** Why the change was refused, when it was checked. */
      problems?: string[];
    };

export interface WakeInput<Session> {
  conversationId: string;
  owner: string;
  /** The session tools run under. The host builds it, since no visitor request exists. */
  session: Session;
  /** Passed to tools that need a request; a placeholder when absent. */
  request?: Request;
  event: { type: string; data?: unknown };
}

export type WakeRefusal = { ok: false; reason: "not-found" | "busy" | "invalid" };

/**
 * One entry of the visible thread. Tool calls and their results never appear.
 * `turnId` names the turn it came from, absent for what a press wrote.
 */
export type ThreadItem = (
  | { role: "user" | "assistant"; text: string; at: number }
  | { role: "card"; card: AgentCard; at: number }
) & { turnId?: string };

/** Per turn, on restore: the tools it ran, by name, and whether each worked. */
export interface TurnActivity {
  turnId: string;
  tools: Array<{ name: string; ok: boolean }>;
}

/** Mission mode: what the restore route adds, for the step rail and the pinned card. */
export interface MissionView {
  progress: MissionProgress;
  pinned?: AgentCard;
}

/** The default for `maxMessageLength`. */
export const MAX_TEXT_LENGTH = 2_000;
const MAX_PAGE_LENGTH = 500;
const MAX_BODY_BYTES = 64_000;
const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVENT_TYPE = /^[A-Za-z0-9_.-]{1,64}$/;
/** Written only by the agent itself; a host's event cannot forge one. */
const RESERVED_EVENTS = ["confirmation", "confirmation_result", "idle", "card_pressed"];
/** At most this many idle nudges between two things the person does. */
const MAX_IDLES = 2;
const LISTEN_PING_MS = 25_000;
const DEFAULT_PAGE = 50;
const MAX_PAGE = 200;

export function createAgent<Session>(config: AgentConfig<Session>): Agent<Session> {
  if (!config.instructions) throw new Error("createAgent: instructions are required");
  if (typeof config.conversationKey !== "function") {
    throw new Error("createAgent: conversationKey is required");
  }
  if (config.mode === "mission" && !config.mission) {
    throw new Error("createAgent: mission mode needs `mission` config");
  }
  if (config.tools?.some((tool) => tool.confirm) && !config.confirmCard) {
    throw new Error("createAgent: a tool with `confirm` needs `confirmCard`");
  }
  const maxMessageLength = config.maxMessageLength ?? MAX_TEXT_LENGTH;
  if (!Number.isInteger(maxMessageLength) || maxMessageLength < 1) {
    throw new Error("createAgent: maxMessageLength must be a positive whole number");
  }
  // Room for the longest message at four bytes a character, and the rest of the body.
  const maxBodyBytes = Math.max(MAX_BODY_BYTES, maxMessageLength * 4 + 4_000);
  const store = config.store ?? createMemoryConversationStore();
  const prepared = prepareTools(config.tools ?? []);
  const mission = config.mission ? prepareMission(config.mission) : undefined;
  const limits = new Limits(config.limits);
  const spend = {
    allowed: () => limits.spendAllowed(),
    charge: (call: { inputTokens: number; outputTokens: number; modelId?: string }) =>
      limits.chargeSpend(call),
  };
  const basePath = (config.basePath ?? "/api/agent").replace(/\/+$/, "");
  const lock = config.lock ?? createMemoryTurnLock();
  // shortcut: a stop reaches only turns running in this process; with several
  // processes, route a conversation's requests to one (sticky sessions).
  const running = new Map<string, AbortController>();
  const channel = config.channel ?? createMemoryEventChannel();
  const turnTimeoutMs = config.turnTimeoutMs ?? 60_000;
  // Outlives the turn's own timeout, which still leaves the record to save.
  const lockTtlMs = turnTimeoutMs + 30_000;
  // A confirmed tool runs first, under the same lock, for up to its own limit.
  const confirmLockTtlMs =
    lockTtlMs +
    Math.max(turnTimeoutMs, ...(config.tools ?? []).map((t) => t.timeoutMs ?? 0));

  async function missionFacts(
    session: Session,
    state: MissionState,
    request?: Request,
  ): Promise<MissionFacts> {
    try {
      return (await mission?.config.facts?.(session, state)) ?? {};
    } catch (error) {
      if (request) config.onError?.(error, request);
      return {};
    }
  }

  /**
   * One turn, whoever started it. The caller has taken the conversation's
   * lock; this releases it. The record and the mission are saved even when
   * the turn fails.
   */
  async function executeTurn(args: {
    conversation: Conversation;
    session: Session;
    request: Request;
    input: TurnInput;
    trigger: TurnRecord["trigger"];
    emit?: (event: AgentEvent) => void;
    isOpen: () => boolean;
    lockToken: string;
    /** The state changed just before the turn, so it redraws the pinned card. */
    stateChanged?: boolean;
    /**
     * Runs first, inside the turn, so the visitor sees it start: a confirmed
     * tool. Gives the turn its input and the call for the record.
     */
    runFirst?: (
      send: (event: Record<string, unknown> & { type: AgentEvent["type"] }) => void,
    ) => Promise<{ input: TurnInput; toolCall: TurnRecord["toolCalls"][number] }>;
  }): Promise<string> {
    const { conversation, request } = args;
    let input = args.input;
    const runId = `run-${globalThis.crypto.randomUUID()}`;
    const reportError = (error: unknown) => config.onError?.(error, request);
    const emit = (event: AgentEvent) => {
      args.emit?.(event);
      try {
        void Promise.resolve(channel.publish(conversation.id, event)).catch(reportError);
      } catch (error) {
        reportError(error);
      }
    };
    const page = input.kind === "message" ? input.page : undefined;
    const record: TurnRecord = {
      turnId: runId,
      conversationId: conversation.id,
      owner: conversation.owner,
      startedAt: Date.now(),
      endedAt: 0,
      outcome: "failed",
      visitorLeft: false,
      trigger: args.trigger,
      ...(page ? { page } : {}),
      inputTokens: 0,
      outputTokens: 0,
      modelCalls: [],
      toolCalls: [],
    };
    let missionTurn: MissionTurn<Session> | undefined;
    const stopper = new AbortController();
    running.set(conversation.id, stopper);
    try {
      emit({
        type: "RUN_STARTED",
        runId,
        timestamp: Date.now(),
        conversationId: conversation.id,
        turnId: runId,
      });
      if (args.runFirst) {
        const first = await args.runFirst((event) =>
          emit({ ...event, runId, timestamp: Date.now() } as AgentEvent),
        );
        input = first.input;
        record.toolCalls.push(first.toolCall);
      }
      if (mission) {
        const saved: MissionRecord = conversation.mission ?? newMissionRecord(mission);
        const facts = await missionFacts(args.session, saved.state, request);
        missionTurn = new MissionTurn(mission, saved, facts);
        if (missionTurn.stuck) record.stuck = true;
        if (args.stateChanged) missionTurn.markChanged();
        if (input.kind === "event" && input.type === "idle") {
          const { step, putOff } = (input.data ?? {}) as {
            step?: string;
            putOff?: boolean;
          };
          const label = (step && mission.byId.get(step)?.label) ?? step;
          missionTurn.note(
            putOff
              ? `The person has not answered about "${label}" for a while, so it was left for later. Briefly move on to the current step.`
              : `The person has been quiet since your last reply. Briefly ask again about "${label}", without repeating everything.`,
          );
        } else {
          // Anything but a nudge means the person (or the host) acted: nudges start over.
          delete missionTurn.record.idles;
        }
      }
      await runTurn(
        {
          instructions: config.instructions,
          model: config.model,
          tools: config.tools ?? [],
          store,
          maxRounds: config.maxRounds ?? 6,
          historyTurns: config.historyTurns ?? 20,
          turnTimeoutMs,
          reportError,
          spend,
          ...(config.onModelCall
            ? {
                onModelCall: config.onModelCall,
                captureModelPrompts: config.captureModelPrompts === true,
              }
            : {}),
          ...(config.confirmCard ? { confirmCard: config.confirmCard } : {}),
        },
        prepared,
        {
          conversation,
          session: args.session,
          request,
          input,
          ...(missionTurn ? { mission: missionTurn } : {}),
          runId,
          emit,
          record,
          stop: stopper.signal,
        },
      );
    } catch (error) {
      record.outcome = "failed";
      record.error = errorDetail(error);
      reportError(error);
      emit({
        type: "RUN_ERROR",
        runId,
        timestamp: Date.now(),
        kind: "failed",
        reason: "Something went wrong on our side. Please try again.",
      });
    } finally {
      if (missionTurn) {
        Object.assign(record, missionTurn.finish());
        try {
          await store.saveMission(
            conversation.id,
            conversation.owner,
            missionTurn.record,
          );
        } catch (error) {
          reportError(error);
        }
      }
      if (running.get(conversation.id) === stopper) running.delete(conversation.id);
      record.endedAt = Date.now();
      record.visitorLeft = !args.isOpen();
      await finishRecord(record, request);
      await lock.release(conversation.id, args.lockToken).catch(reportError);
    }
    return runId;
  }

  async function owner(
    request: Request,
  ): Promise<{ session: Session; key: string } | Response> {
    let session: Session;
    try {
      session = await config.resolveSession(request);
    } catch {
      return json(401, { ok: false, error: "Sign in to continue." });
    }
    const key = config.conversationKey(session);
    if (!key) return json(401, { ok: false, error: "Sign in to continue." });
    return { session, key };
  }

  /** The session and owner, after the request limit. */
  async function admitted(
    request: Request,
  ): Promise<{ session: Session; key: string } | Response> {
    const who = await owner(request);
    if (who instanceof Response) return who;
    // Counted before anything else is read, so a flood of bad requests is limited too.
    const retryAfter = await limits.takeRequest(who.session, request, who.key);
    if (retryAfter === undefined) return who;
    return tooMany("messages", retryAfter);
  }

  function tooMany(what: string, retryAfter: number): Response {
    return new Response(
      JSON.stringify({
        ok: false,
        error: `Too many ${what}. Please try again in ${retryAfter} seconds.`,
      }),
      {
        status: 429,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "retry-after": String(retryAfter),
        },
      },
    );
  }

  async function turn(request: Request): Promise<Response> {
    // A CSRF control: another site's form can post text/plain without a
    // preflight, so only JSON gets the origin allowlist's protection.
    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("application/json")) {
      return json(415, { ok: false, error: "Send the message as JSON." });
    }
    const who = await admitted(request);
    if (who instanceof Response) return who;
    const body = await readBody(request);
    if (body instanceof Response) return body;

    let text = typeof body.text === "string" ? body.text.trim() : "";
    const tooLong = () =>
      json(400, {
        ok: false,
        error: `Write a message of 1 to ${maxMessageLength} characters.`,
      });
    if (!text || text.length > maxMessageLength) return tooLong();
    const { conversationId, page } = body;
    if (conversationId !== undefined && !isConversationId(conversationId)) {
      return json(400, { ok: false, error: "That conversation id is not valid." });
    }
    if (
      page !== undefined &&
      (typeof page !== "string" || page.length > MAX_PAGE_LENGTH)
    ) {
      return json(400, { ok: false, error: "That page description is not valid." });
    }

    // Loaded before beforeTurn, so the hook only ever sees the person's own conversation.
    let conversation =
      conversationId === undefined
        ? undefined
        : await store.load(conversationId as string, who.key);
    if (conversationId !== undefined && !conversation) {
      return json(404, { ok: false, error: "Conversation not found." });
    }

    // Locked before beforeTurn, so the hook's work (spending a one-time code,
    // say) is never done for a message then refused as busy.
    let lockToken = conversation
      ? await lock.acquire(conversation.id, conversation.owner, lockTtlMs)
      : undefined;
    if (conversation && !lockToken) {
      return json(409, { ok: false, error: "Wait for the current reply to finish." });
    }
    let handedOver = false;
    try {
      let input: TurnInput = {
        kind: "message",
        text,
        ...(page ? { page: page as string } : {}),
      };
      const taken = await config.beforeTurn?.({
        text,
        ...(page ? { page: page as string } : {}),
        ...(conversationId !== undefined
          ? { conversationId: conversationId as string }
          : {}),
        session: who.session,
        request,
      });
      if (taken && "response" in taken) return taken.response;
      if (taken && "event" in taken) {
        const { type, data } = taken.event;
        if (!EVENT_TYPE.test(type) || RESERVED_EVENTS.includes(type)) {
          throw new Error(`beforeTurn: event type "${type}" is not allowed`);
        }
        input = { kind: "event", type, ...(data !== undefined ? { data } : {}) };
      } else if (taken && "text" in taken) {
        text = taken.text.trim();
        if (!text || text.length > maxMessageLength) return tooLong();
        input = { ...input, text };
      }

      if (!conversation) {
        // Counted only once the message itself is acceptable, so a bad request
        // is not a new conversation. It was already counted as a request above.
        const wait = await limits.takeConversation(who.session, request, who.key);
        if (wait !== undefined) return tooMany("new conversations", wait);
        conversation = await store.create(who.key);
        // A new conversation: nothing else can hold its lock yet.
        lockToken = await lock.acquire(conversation.id, conversation.owner, lockTtlMs);
        if (!lockToken) {
          return json(409, { ok: false, error: "Wait for the current reply to finish." });
        }
      }
      const response = streamTurn({
        conversation,
        session: who.session,
        request,
        input,
        lockToken: lockToken!,
      });
      handedOver = true;
      return response;
    } finally {
      if (lockToken && !handedOver) {
        await lock
          .release(conversation!.id, lockToken)
          .catch((error: unknown) => config.onError?.(error, request));
      }
    }
  }

  /** The person's answer on a confirm card: runs the asked tool on yes, then a turn. */
  async function confirm(request: Request): Promise<Response> {
    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("application/json")) {
      return json(415, { ok: false, error: "Send the answer as JSON." });
    }
    const who = await admitted(request);
    if (who instanceof Response) return who;
    const body = await readBody(request);
    if (body instanceof Response) return body;
    const { conversationId, confirmationId, answer } = body;
    if (
      !isConversationId(conversationId) ||
      typeof confirmationId !== "string" ||
      !UUID.test(confirmationId) ||
      (answer !== "yes" && answer !== "no")
    ) {
      return json(400, {
        ok: false,
        error: 'Send the conversationId, the confirmationId and "yes" or "no".',
      });
    }
    if (!(await store.load(conversationId, who.key))) {
      return json(404, { ok: false, error: "Conversation not found." });
    }
    const lockToken = await lock.acquire(conversationId, who.key, confirmLockTtlMs);
    if (!lockToken) {
      return json(409, { ok: false, error: "Wait for the current reply to finish." });
    }
    let handedOver = false;
    try {
      // Read again under the lock, so two presses cannot both run the tool.
      const conversation = await store.load(conversationId, who.key);
      if (!conversation)
        return json(404, { ok: false, error: "Conversation not found." });
      const pending = findPending(
        conversation.messages,
        confirmationId,
        Date.now(),
        (name) => Boolean(prepared.byName.get(name)?.tool.confirm),
      );
      if (!pending.ok) return json(pending.status, { ok: false, error: pending.error });
      const entry = prepared.byName.get(pending.tool)!;
      // The card again, answered, in the same place: live now and on restore.
      let closed: AgentCard[] = [];
      try {
        closed = [
          {
            ...config.confirmCard!({
              confirmationId,
              tool: pending.tool,
              question: await abortable(
                Promise.resolve(entry.tool.confirm!(pending.input, who.session)),
                AbortSignal.timeout(turnTimeoutMs),
              ),
              closed: { answer },
            }),
            id: confirmCardId(confirmationId),
          },
        ];
      } catch (error) {
        config.onError?.(error, request);
      }

      const answeredEvent: TurnInput = {
        kind: "event",
        type: "confirmation",
        data: { confirmationId, tool: pending.tool, answer },
        ...(closed.length ? { cards: closed } : {}),
      };
      if (answer === "yes") {
        if (!(await toolOpen(conversation, who.session, pending.tool, request))) {
          return json(409, { ok: false, error: "That can't be done at this step." });
        }
        // Marked answered before the tool runs: if anything fails after it,
        // a second press is refused rather than running the tool again.
        await store.append(conversationId, who.key, [
          {
            role: "event",
            type: "confirmation",
            data: { confirmationId, tool: pending.tool, answer },
            ...(closed.length ? { cards: closed } : {}),
            at: Date.now(),
          },
        ]);
      }
      const toolTimeoutMs = entry.tool.timeoutMs ?? turnTimeoutMs;
      handedOver = true;
      return streamTurn({
        conversation,
        session: who.session,
        request,
        input: answeredEvent,
        lockToken,
        ...(answer === "yes"
          ? {
              runFirst: async (send) => {
                for (const card of closed) send({ type: "CARD", card });
                const started = Date.now();
                send({
                  type: "TOOL_CALL_START",
                  toolCallId: confirmationId,
                  toolName: pending.tool,
                });
                const signal = AbortSignal.timeout(toolTimeoutMs);
                let ran: { ok: boolean; result: unknown; cards: AgentCard[] };
                let error: string | undefined;
                try {
                  const outcome = await abortable(
                    Promise.resolve(
                      entry.tool.run(pending.input, {
                        session: who.session,
                        request,
                        conversationId,
                        signal,
                      }),
                    ),
                    signal,
                  );
                  ran = {
                    ok: outcome.failed !== true,
                    result: outcome.result ?? null,
                    cards: outcome.cards ?? [],
                  };
                } catch (thrown) {
                  config.onError?.(thrown, request);
                  error = errorDetail(thrown);
                  ran = {
                    ok: false,
                    result: {
                      error: signal.aborted ? TOOL_TIMED_OUT : "It could not be done.",
                    },
                    cards: [],
                  };
                }
                const durationMs = Date.now() - started;
                send({
                  type: "TOOL_CALL_END",
                  toolCallId: confirmationId,
                  toolName: pending.tool,
                  ok: ran.ok,
                  durationMs,
                });
                return {
                  input: {
                    kind: "event",
                    type: "confirmation_result",
                    data: {
                      confirmationId,
                      tool: pending.tool,
                      ok: ran.ok,
                      result: ran.result,
                    },
                    ...(ran.cards.length ? { cards: ran.cards } : {}),
                  },
                  toolCall: {
                    id: confirmationId,
                    name: pending.tool,
                    input: pending.input,
                    output: ran.result,
                    ok: ran.ok,
                    durationMs,
                    ...(error ? { error } : {}),
                  },
                };
              },
            }
          : {}),
      });
    } finally {
      if (!handedOver) {
        await lock
          .release(conversationId, lockToken)
          .catch((error: unknown) => config.onError?.(error, request));
      }
    }
  }

  /** The person's Stop: ends the conversation's running reply, keeping what was said. */
  async function stop(request: Request): Promise<Response> {
    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("application/json")) {
      return json(415, { ok: false, error: "Send the request as JSON." });
    }
    const who = await owner(request);
    if (who instanceof Response) return who;
    const body = await readBody(request);
    if (body instanceof Response) return body;
    const { conversationId } = body;
    if (!isConversationId(conversationId)) {
      return json(400, { ok: false, error: "That conversation id is not valid." });
    }
    if (!(await store.load(conversationId, who.key))) {
      return json(404, { ok: false, error: "Conversation not found." });
    }
    const turn = running.get(conversationId);
    if (turn) {
      turn.abort();
      return json(200, { ok: true, stopped: true });
    }
    if (await lock.isHeld(conversationId)) {
      return json(409, { ok: false, error: "That reply can't be stopped from here." });
    }
    return json(200, { ok: true, stopped: false });
  }

  /**
   * The page's word that the person has gone quiet. Checked here, not trusted:
   * a step is open, no turn runs, and at most two nudges come between two
   * things the person does. The first asks the step again; the second puts it
   * off, unless the step says it cannot be, and then nothing happens.
   */
  async function idle(request: Request): Promise<Response> {
    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("application/json")) {
      return json(415, { ok: false, error: "Send the request as JSON." });
    }
    if (!mission?.config.idle) return json(404, { ok: false, error: "Not found." });
    const who = await admitted(request);
    if (who instanceof Response) return who;
    const body = await readBody(request);
    if (body instanceof Response) return body;
    const { conversationId } = body;
    if (!isConversationId(conversationId)) {
      return json(400, { ok: false, error: "That conversation id is not valid." });
    }
    if (!(await store.load(conversationId, who.key))) {
      return json(404, { ok: false, error: "Conversation not found." });
    }
    const lockToken = await lock.acquire(conversationId, who.key, lockTtlMs);
    if (!lockToken) {
      return json(409, { ok: false, error: "Wait for the current reply to finish." });
    }
    let handedOver = false;
    try {
      const found = await store.load(conversationId, who.key);
      if (!found) return json(404, { ok: false, error: "Conversation not found." });
      const saved = found.mission ?? newMissionRecord(mission);
      const facts = await missionFacts(who.session, saved.state, request);
      const turn = new MissionTurn(mission, saved, facts);
      const step =
        turn.record.active && !turn.finished ? turn.progress().current : undefined;
      // Nudges count for one step: a step the host moved on to starts at its first.
      const idles = step === turn.record.lastStep ? (turn.record.idles ?? 0) : 0;
      if (!step || idles >= MAX_IDLES) return json(200, { ok: true, nudged: false });
      turn.record.idles = idles + 1;
      const putOff = idles + 1 === MAX_IDLES;
      if (putOff && !turn.putOff(step)) {
        // A step that cannot be put off waits for the person; this nudge is spent.
        await store.saveMission(found.id, found.owner, turn.record);
        return json(200, { ok: true, nudged: false });
      }
      handedOver = true;
      return streamTurn({
        conversation: { ...found, mission: turn.record },
        session: who.session,
        request,
        input: {
          kind: "event",
          type: "idle",
          data: { step, ...(putOff ? { putOff } : {}) },
        },
        lockToken,
        stateChanged: putOff,
      });
    } finally {
      if (!handedOver) {
        await lock
          .release(conversationId, lockToken)
          .catch((error: unknown) => config.onError?.(error, request));
      }
    }
  }

  /** In mission mode a step's tools are open only while it is current, at the press too. */
  async function toolOpen(
    conversation: Conversation,
    session: Session,
    tool: string,
    request: Request,
  ): Promise<boolean> {
    if (!mission) return true;
    const saved = conversation.mission ?? newMissionRecord(mission);
    const facts = await missionFacts(session, saved.state, request);
    return new MissionTurn(mission, saved, facts).openTools([tool]).has(tool);
  }

  async function readBody(request: Request): Promise<Record<string, unknown> | Response> {
    const raw = await readCapped(request, maxBodyBytes);
    if (raw === undefined) return json(413, { ok: false, error: "Request too large." });
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return json(400, { ok: false, error: "The body must be JSON." });
    }
    if (!isRecord(body))
      return json(400, { ok: false, error: "The body must be an object." });
    return body;
  }

  /** Runs a turn the person started and streams its events back. Takes over the lock. */
  function streamTurn(args: {
    conversation: Conversation;
    session: Session;
    request: Request;
    input: TurnInput;
    lockToken: string;
    runFirst?: Parameters<typeof executeTurn>[0]["runFirst"];
    stateChanged?: boolean;
  }): Response {
    const encoder = new TextEncoder();
    let open = true;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        open = false;
      },
      async start(controller) {
        await executeTurn({
          ...args,
          trigger: "visitor",
          emit: (event) => {
            if (!open) return;
            try {
              controller.enqueue(encoder.encode(encodeAgentEvent(event)));
            } catch {
              // The visitor went away. The turn still finishes and is saved, so
              // the thread is whole when they come back.
              open = false;
            }
          },
          isOpen: () => open,
        });
        try {
          controller.close();
        } catch {
          // already closed by the visitor going away
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        // Stops proxies from buffering the stream into one late response.
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      },
    });
  }

  async function finishRecord(record: TurnRecord, request: Request): Promise<void> {
    try {
      await store.recordTurn(record.conversationId, record.owner, record);
    } catch (error) {
      config.onError?.(error, request);
    }
    if (!config.onTurn) return;
    try {
      await config.onTurn(toTelemetry(record, config.turnTelemetryContent === true));
    } catch (error) {
      // Broken telemetry must not break a working conversation.
      config.onError?.(error, request);
    }
  }

  async function admin(request: Request, url: URL, rest: string): Promise<Response> {
    if (!config.requireAdmin) return json(404, { ok: false, error: "Not found." });
    if (request.method !== "GET") return methodNotAllowed("GET");
    if (!(await config.requireAdmin(request))) {
      return json(403, { ok: false, error: "Not allowed." });
    }

    if (rest === "") {
      const query = parseListQuery(url.searchParams);
      if (typeof query === "string") return json(400, { ok: false, error: query });
      await config.onAdminAccess?.({ request, action: "list", at: Date.now() });
      const page = await store.list(query);
      return json(200, { ok: true, ...page });
    }

    const id = rest.slice(1);
    if (!rest.startsWith("/") || !isConversationId(id)) {
      return json(404, { ok: false, error: "Not found." });
    }
    await config.onAdminAccess?.({
      request,
      action: "read",
      conversationId: id,
      at: Date.now(),
    });
    const found = await store.get(id);
    if (!found) return json(404, { ok: false, error: "Conversation not found." });
    return json(200, {
      ok: true,
      summary: summarize(found),
      messages: found.messages,
      turns: found.turns,
    });
  }

  async function conversation(request: Request, url: URL): Promise<Response> {
    const who = await owner(request);
    if (who instanceof Response) return who;
    const id = url.searchParams.get("id");
    if (!isConversationId(id))
      return json(400, { ok: false, error: "That conversation id is not valid." });
    const found = await store.load(id, who.key);
    if (!found) return json(404, { ok: false, error: "Conversation not found." });
    let missionView: MissionView | undefined;
    if (mission) {
      const saved = found.mission ?? newMissionRecord(mission);
      const facts = await missionFacts(who.session, saved.state, request);
      let pinned: AgentCard | undefined;
      try {
        pinned = await mission.config.pinned?.(saved.state);
      } catch (error) {
        config.onError?.(error, request);
      }
      missionView = {
        progress: computeProgress(mission, saved, facts),
        ...(pinned ? { pinned: { ...pinned, pinned: true } } : {}),
      };
    }
    return json(200, {
      ok: true,
      conversationId: found.id,
      running: await lock.isHeld(found.id),
      items: visibleThread(found.messages),
      turns: found.turns
        .filter((turn) => turn.toolCalls.length > 0)
        .map((turn): TurnActivity => ({
          turnId: turn.turnId,
          tools: turn.toolCalls.map(({ name, ok }) => ({ name, ok })),
        })),
      ...(missionView ? { mission: missionView } : {}),
    });
  }

  async function listen(request: Request, url: URL): Promise<Response> {
    // Limited like a message: each stream stays open, so they must not pile up.
    const who = await admitted(request);
    if (who instanceof Response) return who;
    const id = url.searchParams.get("id");
    if (!isConversationId(id))
      return json(400, { ok: false, error: "That conversation id is not valid." });
    if (!(await store.load(id, who.key))) {
      return json(404, { ok: false, error: "Conversation not found." });
    }
    // The per-minute limit above counts a stream once, when it opens. This
    // counts the ones still open, which is what holds timers and subscriptions.
    const release = limits.openListener(who.key);
    if (!release) {
      return json(429, {
        ok: false,
        error: "Too many open connections. Close another tab and try again.",
      });
    }
    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | undefined;
    let ping: ReturnType<typeof setInterval> | undefined;
    const stop = () => {
      unsubscribe?.();
      unsubscribe = undefined;
      if (ping) clearInterval(ping);
      release();
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (text: string) => {
          try {
            controller.enqueue(encoder.encode(text));
          } catch {
            stop();
          }
        };
        unsubscribe = channel.subscribe(id, (event) => write(encodeAgentEvent(event)));
        write(": listening\n\n");
        // A comment line now and then keeps proxies from closing an idle stream.
        ping = setInterval(() => write(": ping\n\n"), LISTEN_PING_MS);
        // Node only: an idle listener must not keep the process alive.
        (ping as unknown as { unref?: () => void }).unref?.();
      },
      cancel: stop,
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      },
    });
  }

  async function wake(input: WakeInput<Session>) {
    const refuse = (reason: WakeRefusal["reason"]): WakeRefusal => ({
      ok: false,
      reason,
    });
    if (
      !isConversationId(input.conversationId) ||
      !EVENT_TYPE.test(input.event?.type ?? "") ||
      RESERVED_EVENTS.includes(input.event.type)
    ) {
      return refuse("invalid");
    }
    const found = await store.load(input.conversationId, input.owner);
    if (!found) return refuse("not-found");
    const lockToken = await lock.acquire(found.id, found.owner, lockTtlMs);
    if (!lockToken) return refuse("busy");
    const request =
      input.request ??
      new Request(`http://agent.invalid${basePath}/wake`, { method: "POST" });
    const turnId = await executeTurn({
      conversation: found,
      session: input.session,
      request,
      input: {
        kind: "event",
        type: input.event.type,
        ...(input.event.data !== undefined ? { data: input.event.data } : {}),
      },
      trigger: "wake",
      isOpen: () => true,
      lockToken,
    });
    return { ok: true as const, turnId };
  }

  async function missionAllows(input: {
    session: Session;
    actionId: string;
    conversationId?: string;
  }) {
    if (!mission || !mission.gatedActions.has(input.actionId)) return true;
    const key = config.conversationKey(input.session);
    if (!key) return false;
    const found =
      input.conversationId === undefined
        ? await store.latest(key)
        : isConversationId(input.conversationId)
          ? await store.load(input.conversationId, key)
          : undefined;
    if (!found?.mission) return false;
    const facts = await missionFacts(input.session, found.mission.state);
    return actionAllowed(mission, found.mission, facts, input.actionId);
  }

  async function handOver(input: { from: Session; to: Session }) {
    const from = config.conversationKey(input.from);
    const to = config.conversationKey(input.to);
    if (!from || !to) return { ok: false as const, reason: "invalid" as const };
    if (from === to) return { ok: true as const, moved: 0 };
    // shortcut: a turn starting between this check and the move fails to save;
    // the visitor retries after signing in.
    if (await lock.heldBy(from)) {
      return { ok: false as const, reason: "busy" as const };
    }
    return { ok: true as const, moved: await store.transfer(from, to) };
  }

  async function updateState(
    input: UpdateStateInput<Session>,
  ): Promise<UpdateStateResult> {
    if (!isRecord(input.changes)) return { ok: false, reason: "invalid" };
    const result = await outsideTurn(input);
    // Without a card there is nothing to be stale, and without a function nothing refuses.
    return result.ok
      ? { ok: true, progress: result.progress }
      : (result as UpdateStateResult);
  }

  async function press(input: PressInput<Session>): Promise<PressResult> {
    if (typeof input.cardId !== "string" || input.cardId.length === 0) {
      return { ok: false, reason: "invalid" };
    }
    return outsideTurn(input);
  }

  /** A change from the host's code between turns: `updateState`, or a press with its card. */
  async function outsideTurn(
    input: Omit<PressInput<Session>, "cardId"> & { cardId?: string },
  ): Promise<PressResult> {
    const refuse = (reason: "not-found" | "busy" | "invalid" | "stale") => ({
      ok: false as const,
      reason,
    });
    const key = config.conversationKey(input.session);
    const { changes, cards = [], closes = [], event } = input;
    if (
      !mission ||
      !key ||
      !isConversationId(input.conversationId) ||
      (changes !== undefined && typeof changes !== "function" && !isRecord(changes)) ||
      !Array.isArray(cards) ||
      !cards.every((card) => isRecord(card) && typeof card.id === "string") ||
      !Array.isArray(closes) ||
      !closes.every((id) => typeof id === "string") ||
      (event !== undefined &&
        (!EVENT_TYPE.test(event?.type ?? "") || RESERVED_EVENTS.includes(event.type)))
    ) {
      return refuse("invalid");
    }
    if (!(await store.load(input.conversationId, key))) return refuse("not-found");
    const lockToken = await lock.acquire(input.conversationId, key, lockTtlMs);
    if (!lockToken) return refuse("busy");
    const request =
      input.request ??
      new Request(`http://agent.invalid${basePath}/state`, { method: "POST" });
    let handedOver = false;
    try {
      // Read again under the lock, so a turn that just ended is not overwritten.
      const found = await store.load(input.conversationId, key);
      if (!found) return refuse("not-found");
      const saved = found.mission ?? newMissionRecord(mission);
      if (input.cardId !== undefined && !cardOpen(found, saved, input.cardId)) {
        return refuse("stale");
      }
      const facts = await missionFacts(input.session, saved.state, request);
      const turn = new MissionTurn(mission, saved, facts);
      let decided: MissionState | undefined;
      if (typeof changes === "function") {
        const decision: Record<string, unknown> | undefined = await changes(
          structuredClone(turn.record.state),
        );
        if (isRecord(decision) && isRecord(decision.refuse)) {
          const { code, message, status } = decision.refuse;
          return {
            ok: false,
            reason: "refused",
            code: String(code),
            message: String(message),
            ...(typeof status === "number" ? { status } : {}),
          };
        }
        const chosen = isRecord(decision) ? decision.changes : undefined;
        if (chosen !== undefined && !isRecord(chosen)) return refuse("invalid");
        decided = chosen;
      } else decided = changes;
      if (decided && Object.keys(decided).length > 0) {
        // The host's own code: it may change a final step's fields.
        const problems = turn.change(decided, true);
        if (problems.length > 0) return { ok: false, reason: "invalid", problems };
        // A question waiting on a field this change sets is answered, so the next
        // message is not read as its answer.
        const waiting = turn.record.waiting;
        if (waiting && Object.hasOwn(decided, waiting.field)) delete turn.record.waiting;
      }
      if (input.cardId !== undefined) {
        // The person did something, so the idle nudges start over.
        delete turn.record.idles;
        const closed = [...(turn.record.closedCards ?? []), ...closes];
        // shortcut: keeps the newest 200 closed ids; an older card shows as still open.
        turn.record.closedCards = [...new Set(closed)].slice(-200);
      }
      if (!event) {
        // No turn follows to mark it, so the step the person now sees counts as asked.
        const current = turn.record.active ? turn.progress().current : undefined;
        if (current) turn.markAsked(current);
      }
      await store.saveMission(found.id, found.owner, turn.record);
      const progress = turn.progress();

      if (event) {
        handedOver = true;
        return {
          ok: true,
          progress,
          reply: streamTurn({
            conversation: { ...found, mission: turn.record },
            session: input.session,
            request,
            input: {
              kind: "event",
              type: event.type,
              ...(event.data !== undefined ? { data: event.data } : {}),
              ...(cards.length ? { cards } : {}),
            },
            lockToken,
            stateChanged: true,
          }),
        };
      }
      if (cards.length > 0) {
        await store.append(found.id, found.owner, [
          {
            role: "event",
            type: "card_pressed",
            data: { cardId: input.cardId },
            cards,
            at: Date.now(),
          },
        ]);
      }
      // Open tabs redraw the cards, the step rail and the pinned card, as after a turn.
      const runId = `state-${globalThis.crypto.randomUUID()}`;
      const publish = (event: Record<string, unknown> & { type: AgentEvent["type"] }) =>
        Promise.resolve()
          .then(() =>
            channel.publish(found.id, {
              ...event,
              runId,
              timestamp: Date.now(),
            } as AgentEvent),
          )
          .catch((error: unknown) => config.onError?.(error, request));
      for (const card of cards) await publish({ type: "CARD", card });
      try {
        const pinned = await mission.config.pinned?.(turn.record.state);
        if (pinned) await publish({ type: "CARD", card: { ...pinned, pinned: true } });
      } catch (error) {
        config.onError?.(error, request);
      }
      await publish({ type: "MISSION_PROGRESS", progress });
      return { ok: true, progress };
    } finally {
      if (!handedOver) {
        await lock
          .release(input.conversationId, lockToken)
          .catch((error: unknown) => config.onError?.(error, request));
      }
    }
  }

  /** A card can be pressed while it is in the thread, not closed and not replaced. */
  function cardOpen(found: Conversation, saved: MissionRecord, cardId: string): boolean {
    if (saved.closedCards?.includes(cardId)) return false;
    let shown = false;
    for (const item of visibleThread(found.messages)) {
      if (item.role !== "card") continue;
      if (item.card.id === cardId) shown = true;
      if (item.card.replaces === cardId) return false;
    }
    return shown;
  }

  return {
    mode: config.mode,
    wake,
    missionAllows,
    handOver,
    updateState,
    press,
    async handle(request) {
      const origin = request.headers.get("origin");
      // Only an allowed origin gets headers; any other is refused by the browser.
      const allowed = Boolean(origin && config.cors?.allowedOrigins.includes(origin));
      if (request.method === "OPTIONS") {
        if (!config.cors) return new Response(null, { status: 405 });
        const headers = new Headers();
        if (allowed) {
          headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
          headers.set("Access-Control-Allow-Headers", "content-type, authorization");
          headers.set("Access-Control-Max-Age", "600");
        }
        return withCors(new Response(null, { status: 204, headers }));
      }
      return withCors(await route(request));

      function withCors(response: Response): Response {
        if (config.cors) response.headers.append("Vary", "Origin");
        if (allowed) {
          response.headers.set("Access-Control-Allow-Origin", origin!);
          response.headers.set("Access-Control-Allow-Credentials", "true");
        }
        return response;
      }
    },
  };

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");
    try {
      if (path === `${basePath}/turn`) {
        return request.method === "POST" ? await turn(request) : methodNotAllowed("POST");
      }
      if (path === `${basePath}/stop`) {
        return request.method === "POST" ? await stop(request) : methodNotAllowed("POST");
      }
      if (path === `${basePath}/idle`) {
        return request.method === "POST" ? await idle(request) : methodNotAllowed("POST");
      }
      if (path === `${basePath}/confirm`) {
        return request.method === "POST"
          ? await confirm(request)
          : methodNotAllowed("POST");
      }
      const adminBase = `${basePath}/admin/conversations`;
      if (path === adminBase || path.startsWith(`${adminBase}/`)) {
        return await admin(request, url, path.slice(adminBase.length));
      }
      if (path === `${basePath}/listen`) {
        return request.method === "GET"
          ? await listen(request, url)
          : methodNotAllowed("GET");
      }
      if (path === `${basePath}/conversation`) {
        return request.method === "GET"
          ? await conversation(request, url)
          : methodNotAllowed("GET");
      }
      return json(404, { ok: false, error: "Not found." });
    } catch (error) {
      config.onError?.(error, request);
      return json(500, { ok: false, error: "Something went wrong on our side." });
    }
  }
}

export function visibleThread(messages: AgentMessage[]): ThreadItem[] {
  const items: ThreadItem[] = [];
  // A card sent again with its id (an answered confirm card) takes the first one's place.
  const placed = new Map<string, number>();
  const addCard = (card: AgentCard, at: number, turnId: string | undefined) => {
    const index = placed.get(card.id);
    const first = index !== undefined ? items[index]! : undefined;
    // A card sent again keeps its place, its time and the turn it first came from.
    const item: ThreadItem = { role: "card", card, at: first?.at ?? at };
    const from = first ? first.turnId : turnId;
    if (from) item.turnId = from;
    if (index !== undefined) items[index] = item;
    else {
      placed.set(card.id, items.length);
      items.push(item);
    }
  };
  for (const message of messages) {
    const turnId = message.turnId;
    if (message.role === "tool" || message.role === "event") {
      for (const card of message.cards ?? []) addCard(card, message.at, turnId);
    } else if (message.text) {
      items.push({
        role: message.role,
        text: message.text,
        at: message.at,
        ...(turnId ? { turnId } : {}),
      });
      if (message.role === "user") {
        for (const card of message.cards ?? []) addCard(card, message.at, turnId);
      }
    }
  }
  return items;
}

function parseListQuery(params: URLSearchParams) {
  const time = (name: string): number | undefined | string => {
    const value = params.get(name);
    if (value === null) return undefined;
    const parsed = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
    return Number.isFinite(parsed)
      ? parsed
      : `"${name}" must be a date or epoch milliseconds.`;
  };
  const since = time("since");
  if (typeof since === "string") return since;
  const until = time("until");
  if (typeof until === "string") return until;

  const limitText = params.get("limit");
  const limit = limitText === null ? DEFAULT_PAGE : Number(limitText);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) {
    return `"limit" must be a whole number from 1 to ${MAX_PAGE}.`;
  }
  const outcome = params.get("outcome");
  if (outcome !== null && !(TURN_OUTCOMES as readonly string[]).includes(outcome)) {
    return `"outcome" must be one of: ${TURN_OUTCOMES.join(", ")}.`;
  }
  const cursor = params.get("cursor");
  if (cursor !== null && (cursor.length === 0 || cursor.length > 200)) {
    return `"cursor" is not valid.`;
  }
  return {
    limit,
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(outcome !== null ? { outcome: outcome as TurnOutcome } : {}),
    ...(cursor !== null ? { cursor } : {}),
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function methodNotAllowed(allow: string): Response {
  return new Response(JSON.stringify({ ok: false, error: "Method not allowed." }), {
    status: 405,
    headers: { "content-type": "application/json; charset=utf-8", allow },
  });
}

function isConversationId(value: unknown): value is string {
  return typeof value === "string" && CONVERSATION_ID.test(value);
}

/**
 * The body as text, or undefined once it passes `maxBytes`: refused on the
 * declared length before anything is read, and cut off while reading, since a
 * chunked request declares none.
 */
async function readCapped(
  request: Request,
  maxBytes: number,
): Promise<string | undefined> {
  const declared = Number(request.headers.get("content-length"));
  if (declared > maxBytes) return undefined;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      return undefined;
    }
    text += decoder.decode(value, { stream: true });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
