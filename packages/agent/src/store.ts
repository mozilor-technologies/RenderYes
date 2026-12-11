import type { MissionRecord } from "./mission.js";
import type { TurnOutcome, TurnRecord } from "./records.js";
import type { AgentMessage } from "./runner.js";

export interface Conversation {
  id: string;
  /** Who may read and continue it, from the host's `conversationKey`. */
  owner: string;
  messages: AgentMessage[];
  /** One record per turn, for the owner. Never shown to the model. */
  turns: TurnRecord[];
  /** Mission mode only: where the guided steps stand. */
  mission?: MissionRecord;
  createdAt: number;
  lastActivityAt: number;
}

/** One row of the owner's list. */
export interface ConversationSummary {
  id: string;
  owner: string;
  createdAt: number;
  lastActivityAt: number;
  turnCount: number;
  lastOutcome?: TurnOutcome;
  inputTokens: number;
  outputTokens: number;
}

export interface ConversationQuery {
  /** Last activity at or after, epoch ms. */
  since?: number;
  /** Last activity before, epoch ms. */
  until?: number;
  /** Only conversations whose last turn ended this way. */
  outcome?: TurnOutcome;
  /** 1 to 200. */
  limit: number;
  /** From the previous page's `nextCursor`. */
  cursor?: string;
}

/**
 * Where conversations live. Every visitor-facing read and write names the
 * owner, so a store cannot hand one visitor's thread to another even if an id
 * leaks. `list` and `get` are the exception, for the owner's admin routes only.
 */
export interface ConversationStore {
  create(owner: string): Promise<Conversation>;
  /** Undefined when the id does not exist or belongs to someone else. */
  load(id: string, owner: string): Promise<Conversation | undefined>;
  /** Appends in order. Several messages in one call are written together. */
  append(id: string, owner: string, messages: AgentMessage[]): Promise<void>;
  recordTurn(id: string, owner: string, record: TurnRecord): Promise<void>;
  saveMission(id: string, owner: string, mission: MissionRecord): Promise<void>;
  /** The owner's most recently active conversation, for checks made outside a turn. */
  latest(owner: string): Promise<Conversation | undefined>;
  /** Newest activity first. */
  list(
    query: ConversationQuery,
  ): Promise<{ items: ConversationSummary[]; nextCursor?: string }>;
  /** Admin only: no owner check. */
  get(id: string): Promise<Conversation | undefined>;
  /** Retention: removes conversations with no activity since `time`. Returns how many. */
  deleteBefore(time: number): Promise<number>;
  /** Gives every conversation of one owner to another, at sign-in. Returns how many. */
  transfer(from: string, to: string): Promise<number>;
}

/**
 * Per-process and lost on restart: for development and tests.
 * shortcut: no persistence; a Postgres store comes with the Coco integration.
 */
export function createMemoryConversationStore(
  options: { maxConversations?: number; now?: () => number } = {},
): ConversationStore {
  const max = options.maxConversations ?? 10_000;
  const now = options.now ?? Date.now;
  const conversations = new Map<string, Conversation>();
  const copy = (held: Conversation): Conversation => ({
    ...held,
    messages: [...held.messages],
    turns: [...held.turns],
    ...(held.mission ? { mission: structuredClone(held.mission) } : {}),
  });
  const owned = (id: string, owner: string) => {
    const held = conversations.get(id);
    if (!held || held.owner !== owner) throw new Error(`Conversation ${id} not found`);
    return held;
  };

  return {
    async create(owner) {
      while (conversations.size >= max) {
        const oldest = conversations.keys().next().value;
        if (oldest === undefined) break;
        conversations.delete(oldest);
      }
      const at = now();
      const conversation: Conversation = {
        id: globalThis.crypto.randomUUID(),
        owner,
        messages: [],
        turns: [],
        createdAt: at,
        lastActivityAt: at,
      };
      conversations.set(conversation.id, conversation);
      return copy(conversation);
    },
    async load(id, owner) {
      const held = conversations.get(id);
      return held && held.owner === owner ? copy(held) : undefined;
    },
    async append(id, owner, messages) {
      const held = owned(id, owner);
      held.messages.push(...messages);
      held.lastActivityAt = now();
    },
    async recordTurn(id, owner, record) {
      const held = owned(id, owner);
      held.turns.push(record);
      held.lastActivityAt = Math.max(held.lastActivityAt, record.endedAt);
    },
    async saveMission(id, owner, mission) {
      owned(id, owner).mission = structuredClone(mission);
    },
    async latest(owner) {
      let found: Conversation | undefined;
      for (const held of conversations.values()) {
        if (
          held.owner === owner &&
          (!found || held.lastActivityAt >= found.lastActivityAt)
        ) {
          found = held;
        }
      }
      return found ? copy(found) : undefined;
    },
    async list(query) {
      const parsed = Number(query.cursor ?? 0);
      const offset = Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
      const matching = [...conversations.values()]
        .filter(
          (held) =>
            (query.since === undefined || held.lastActivityAt >= query.since) &&
            (query.until === undefined || held.lastActivityAt < query.until) &&
            (query.outcome === undefined || held.turns.at(-1)?.outcome === query.outcome),
        )
        .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
      const page = matching.slice(offset, offset + query.limit);
      return {
        items: page.map(summarize),
        ...(offset + query.limit < matching.length
          ? { nextCursor: String(offset + query.limit) }
          : {}),
      };
    },
    async get(id) {
      const held = conversations.get(id);
      return held ? copy(held) : undefined;
    },
    async deleteBefore(time) {
      let removed = 0;
      for (const [id, held] of conversations) {
        if (held.lastActivityAt < time) {
          conversations.delete(id);
          removed++;
        }
      }
      return removed;
    },
    async transfer(from, to) {
      let moved = 0;
      for (const held of conversations.values()) {
        if (held.owner === from) {
          held.owner = to;
          moved++;
        }
      }
      return moved;
    },
  };
}

export function summarize(conversation: Conversation): ConversationSummary {
  const last = conversation.turns.at(-1);
  return {
    id: conversation.id,
    owner: conversation.owner,
    createdAt: conversation.createdAt,
    lastActivityAt: conversation.lastActivityAt,
    turnCount: conversation.turns.length,
    ...(last ? { lastOutcome: last.outcome } : {}),
    inputTokens: conversation.turns.reduce((sum, turn) => sum + turn.inputTokens, 0),
    outputTokens: conversation.turns.reduce((sum, turn) => sum + turn.outputTokens, 0),
  };
}
