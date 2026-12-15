/**
 * What several server processes must share: the lock that keeps one turn per
 * conversation, and the channel that carries a turn's events to tabs listening
 * on another process. The defaults are per process.
 */
import type { AgentEvent } from "./events.js";

export interface TurnLock {
  /**
   * Takes the conversation's lock and returns a token, or undefined while
   * another turn holds it. The lock lapses after `ttlMs`, so a process that
   * dies mid-turn cannot hold a conversation forever.
   */
  acquire(
    conversationId: string,
    owner: string,
    ttlMs: number,
  ): Promise<string | undefined>;
  /** Releases the lock only if `token` still holds it. */
  release(conversationId: string, token: string): Promise<void>;
  isHeld(conversationId: string): Promise<boolean>;
  /** Whether any turn of this owner's is running, for the sign-in hand-over. */
  heldBy(owner: string): Promise<boolean>;
}

export interface EventChannel {
  publish(conversationId: string, event: AgentEvent): void | Promise<void>;
  /** Returns the function that ends the subscription. */
  subscribe(conversationId: string, onEvent: (event: AgentEvent) => void): () => void;
}

export function createMemoryTurnLock(options: { now?: () => number } = {}): TurnLock {
  const now = options.now ?? Date.now;
  const held = new Map<string, { owner: string; token: string; expires: number }>();
  const live = (id: string) => {
    const lock = held.get(id);
    return lock && lock.expires > now() ? lock : undefined;
  };
  return {
    async acquire(id, owner, ttlMs) {
      if (live(id)) return undefined;
      const token = globalThis.crypto.randomUUID();
      held.set(id, { owner, token, expires: now() + ttlMs });
      return token;
    },
    async release(id, token) {
      if (held.get(id)?.token === token) held.delete(id);
    },
    async isHeld(id) {
      return live(id) !== undefined;
    },
    async heldBy(owner) {
      return [...held.keys()].some((id) => live(id)?.owner === owner);
    },
  };
}

export function createMemoryEventChannel(): EventChannel {
  const listeners = new Map<string, Set<(event: AgentEvent) => void>>();
  return {
    publish(id, event) {
      for (const listener of listeners.get(id) ?? []) {
        try {
          listener(event);
        } catch {
          // a closed listener; it removes itself when its stream ends
        }
      }
    },
    subscribe(id, onEvent) {
      if (!listeners.has(id)) listeners.set(id, new Set());
      listeners.get(id)!.add(onEvent);
      return () => {
        listeners.get(id)?.delete(onEvent);
        if (listeners.get(id)?.size === 0) listeners.delete(id);
      };
    },
  };
}
