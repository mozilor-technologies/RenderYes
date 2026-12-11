/**
 * The agent's two routes, as a fetch-standard handler like `@renderyes/server`'s:
 *
 * - `POST {basePath}/turn` takes `{ conversationId?, text, page? }` and answers
 *   with the turn's events as Server-Sent Events.
 * - `GET {basePath}/conversation?id=…` answers with the visible thread, to
 *   restore it after a reload.
 *
 * - `GET {basePath}/admin/conversations` and `…/admin/conversations/{id}` give
 *   the owner every conversation with its tool inputs, outputs and turn
 *   records. Off unless the host supplies `requireAdmin`.
 *
 * Every visitor request resolves the host's session first, and every
 * conversation is read through its owner, so an id alone opens nothing. A second turn on a
 * conversation that is still running is refused rather than queued: the
 * browser waits for the first to finish.
 */
import { encodeAgentEvent, type AgentCard, type AgentEvent } from "./events.js";
import { prepareTools, runTurn, type AgentTool } from "./loop.js";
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
  type ConversationStore,
} from "./store.js";

export type AgentMode = "mission" | "free";

export interface AgentConfig<Session> {
  /** Stored for the modes that build on this core. */
  mode: AgentMode;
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
  /** Turns the owner's admin routes on. Without it they answer 404. */
  requireAdmin?: (request: Request) => boolean | Promise<boolean>;
  /**
   * Called before every admin read is served, so access to the records is
   * itself on record. If it throws, the read is refused.
   */
  onAdminAccess?: (access: AdminAccess) => void | Promise<void>;
}

export interface AdminAccess {
  request: Request;
  action: "list" | "read";
  conversationId?: string;
  at: number;
}

export interface Agent {
  mode: AgentMode;
  handle(request: Request): Promise<Response>;
}

/** One entry of the visible thread. Tool calls and their results never appear. */
export type ThreadItem =
  | { role: "user" | "assistant"; text: string; at: number }
  | { role: "card"; card: AgentCard; at: number };

export const MAX_TEXT_LENGTH = 2_000;
const MAX_PAGE_LENGTH = 500;
const MAX_BODY_BYTES = 64_000;
const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_PAGE = 50;
const MAX_PAGE = 200;

export function createAgent<Session>(config: AgentConfig<Session>): Agent {
  if (!config.instructions) throw new Error("createAgent: instructions are required");
  if (typeof config.conversationKey !== "function") {
    throw new Error("createAgent: conversationKey is required");
  }
  const store = config.store ?? createMemoryConversationStore();
  const prepared = prepareTools(config.tools ?? []);
  const basePath = (config.basePath ?? "/api/agent").replace(/\/+$/, "");
  // shortcut: per-process lock; with several server processes, use a shared lock.
  const running = new Set<string>();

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

  async function turn(request: Request): Promise<Response> {
    const who = await owner(request);
    if (who instanceof Response) return who;

    const raw = await readCapped(request, MAX_BODY_BYTES);
    if (raw === undefined) return json(413, { ok: false, error: "Request too large." });
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return json(400, { ok: false, error: "The body must be JSON." });
    }
    if (!isRecord(body))
      return json(400, { ok: false, error: "The body must be an object." });

    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text || text.length > MAX_TEXT_LENGTH) {
      return json(400, {
        ok: false,
        error: `Write a message of 1 to ${MAX_TEXT_LENGTH} characters.`,
      });
    }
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

    const conversation =
      conversationId === undefined
        ? await store.create(who.key)
        : await store.load(conversationId, who.key);
    if (!conversation) return json(404, { ok: false, error: "Conversation not found." });
    if (running.has(conversation.id)) {
      return json(409, { ok: false, error: "Wait for the current reply to finish." });
    }
    running.add(conversation.id);

    const runId = `run-${globalThis.crypto.randomUUID()}`;
    const encoder = new TextEncoder();
    const reportError = (error: unknown) => config.onError?.(error, request);
    const record: TurnRecord = {
      turnId: runId,
      conversationId: conversation.id,
      owner: who.key,
      startedAt: Date.now(),
      endedAt: 0,
      outcome: "failed",
      visitorLeft: false,
      ...(page ? { page: page as string } : {}),
      inputTokens: 0,
      outputTokens: 0,
      modelCalls: [],
      toolCalls: [],
    };
    let open = true;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        open = false;
      },
      async start(controller) {
        const emit = (event: AgentEvent) => {
          if (!open) return;
          try {
            controller.enqueue(encoder.encode(encodeAgentEvent(event)));
          } catch {
            // The visitor went away. The turn still finishes and is saved, so
            // the thread is whole when they come back.
            open = false;
          }
        };
        emit({
          type: "RUN_STARTED",
          runId,
          timestamp: Date.now(),
          conversationId: conversation.id,
          turnId: runId,
        });
        try {
          await runTurn(
            {
              instructions: config.instructions,
              model: config.model,
              tools: config.tools ?? [],
              store,
              maxRounds: config.maxRounds ?? 6,
              historyTurns: config.historyTurns ?? 20,
              turnTimeoutMs: config.turnTimeoutMs ?? 60_000,
              reportError,
            },
            prepared,
            {
              conversation,
              session: who.session,
              request,
              text,
              ...(page ? { page: page as string } : {}),
              runId,
              emit,
              record,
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
          record.endedAt = Date.now();
          record.visitorLeft = !open;
          await finishRecord(record, request);
          running.delete(conversation.id);
          try {
            controller.close();
          } catch {
            // already closed by the visitor going away
          }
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
    return json(200, {
      ok: true,
      conversationId: found.id,
      running: running.has(found.id),
      items: visibleThread(found.messages),
    });
  }

  return {
    mode: config.mode,
    async handle(request) {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, "");
      try {
        if (path === `${basePath}/turn`) {
          return request.method === "POST"
            ? await turn(request)
            : methodNotAllowed("POST");
        }
        const adminBase = `${basePath}/admin/conversations`;
        if (path === adminBase || path.startsWith(`${adminBase}/`)) {
          return await admin(request, url, path.slice(adminBase.length));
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
    },
  };
}

export function visibleThread(messages: AgentMessage[]): ThreadItem[] {
  const items: ThreadItem[] = [];
  for (const message of messages) {
    if (message.role === "tool") {
      for (const card of message.cards)
        items.push({ role: "card", card, at: message.at });
    } else if (message.text) {
      items.push({ role: message.role, text: message.text, at: message.at });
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
