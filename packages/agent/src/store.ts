import type { AgentMessage } from "./runner.js";

export interface Conversation {
  id: string;
  /** Who may read and continue it, from the host's `conversationKey`. */
  owner: string;
  messages: AgentMessage[];
  createdAt: number;
}

/**
 * Where conversations live. Every read and write names the owner, so a store
 * cannot hand one visitor's thread to another even if an id leaks.
 */
export interface ConversationStore {
  create(owner: string): Promise<Conversation>;
  /** Undefined when the id does not exist or belongs to someone else. */
  load(id: string, owner: string): Promise<Conversation | undefined>;
  /** Appends in order. Several messages in one call are written together. */
  append(id: string, owner: string, messages: AgentMessage[]): Promise<void>;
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

  return {
    async create(owner) {
      while (conversations.size >= max) {
        const oldest = conversations.keys().next().value;
        if (oldest === undefined) break;
        conversations.delete(oldest);
      }
      const conversation: Conversation = {
        id: globalThis.crypto.randomUUID(),
        owner,
        messages: [],
        createdAt: now(),
      };
      conversations.set(conversation.id, conversation);
      return { ...conversation, messages: [] };
    },
    async load(id, owner) {
      const held = conversations.get(id);
      if (!held || held.owner !== owner) return undefined;
      return { ...held, messages: [...held.messages] };
    },
    async append(id, owner, messages) {
      const held = conversations.get(id);
      if (!held || held.owner !== owner) throw new Error(`Conversation ${id} not found`);
      held.messages.push(...messages);
    },
  };
}
