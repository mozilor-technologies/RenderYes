/**
 * Postgres-backed stores, for conversations and limits that survive a restart
 * and are shared by every server process.
 *
 * No driver is bundled: pass your own `query`, such as
 * `(text, params) => pool.query(text, params)` for node-postgres. Pass the
 * arrow, not `pool.query` itself, which loses its pool. Create the tables with
 * `AGENT_POSTGRES_TABLES` (safe to run more than once) from your migrations.
 */
import type { MissionRecord } from "./mission.js";
import type { TurnLock } from "./coordination.js";
import type { LimitStore } from "./limits.js";
import type { TurnOutcome, TurnRecord } from "./records.js";
import type { AgentMessage } from "./runner.js";
import type { Conversation, ConversationStore, ConversationSummary } from "./store.js";

/** Runs one parameterised statement ($1, $2, ...) and returns its rows. */
export type PostgresQuery = (
  text: string,
  params?: unknown[],
) => Promise<{ rows: Record<string, unknown>[] }>;

export const AGENT_POSTGRES_TABLES = `
CREATE TABLE IF NOT EXISTS agent_conversations (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  created_at bigint NOT NULL,
  last_activity_at bigint NOT NULL,
  mission jsonb,
  turn_count integer NOT NULL DEFAULT 0,
  last_outcome text,
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS agent_conversations_owner
  ON agent_conversations (owner, last_activity_at);
CREATE INDEX IF NOT EXISTS agent_conversations_activity
  ON agent_conversations (last_activity_at);
CREATE TABLE IF NOT EXISTS agent_messages (
  conversation_id uuid NOT NULL REFERENCES agent_conversations (id) ON DELETE CASCADE,
  seq integer NOT NULL,
  message jsonb NOT NULL,
  PRIMARY KEY (conversation_id, seq)
);
CREATE TABLE IF NOT EXISTS agent_turns (
  conversation_id uuid NOT NULL REFERENCES agent_conversations (id) ON DELETE CASCADE,
  seq integer NOT NULL,
  record jsonb NOT NULL,
  PRIMARY KEY (conversation_id, seq)
);
CREATE TABLE IF NOT EXISTS agent_limits (
  key text NOT NULL,
  window_ms bigint NOT NULL,
  window_start bigint NOT NULL,
  total double precision NOT NULL,
  PRIMARY KEY (key, window_ms, window_start)
);
CREATE INDEX IF NOT EXISTS agent_limits_window ON agent_limits (window_start);
CREATE TABLE IF NOT EXISTS agent_locks (
  conversation_id text PRIMARY KEY,
  owner text NOT NULL,
  token text NOT NULL,
  expires_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_locks_owner ON agent_locks (owner);
`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createPostgresConversationStore(options: {
  query: PostgresQuery;
  now?: () => number;
}): ConversationStore {
  const { query } = options;
  const now = options.now ?? Date.now;
  const notFound = (id: string) => new Error(`Conversation ${id} not found`);

  // shortcut: loads the whole thread and every turn record; fine for chat-length
  // conversations, page them if threads grow to thousands of messages.
  async function read(id: string, owner?: string): Promise<Conversation | undefined> {
    if (!UUID.test(id)) return undefined;
    const found = await query(
      owner === undefined
        ? "SELECT * FROM agent_conversations WHERE id = $1"
        : "SELECT * FROM agent_conversations WHERE id = $1 AND owner = $2",
      owner === undefined ? [id] : [id, owner],
    );
    const row = found.rows[0];
    if (!row) return undefined;
    const [messages, turns] = await Promise.all([
      query(
        "SELECT message FROM agent_messages WHERE conversation_id = $1 ORDER BY seq",
        [id],
      ),
      query("SELECT record FROM agent_turns WHERE conversation_id = $1 ORDER BY seq", [
        id,
      ]),
    ]);
    return {
      id: String(row.id),
      owner: String(row.owner),
      messages: messages.rows.map((r) => r.message as AgentMessage),
      turns: turns.rows.map((r) => r.record as TurnRecord),
      ...(row.mission ? { mission: row.mission as MissionRecord } : {}),
      createdAt: Number(row.created_at),
      lastActivityAt: Number(row.last_activity_at),
    };
  }

  return {
    async create(owner) {
      const at = now();
      const id = globalThis.crypto.randomUUID();
      await query(
        "INSERT INTO agent_conversations (id, owner, created_at, last_activity_at) VALUES ($1, $2, $3, $3)",
        [id, owner, at],
      );
      return { id, owner, messages: [], turns: [], createdAt: at, lastActivityAt: at };
    },
    load: (id, owner) => read(id, owner),
    get: (id) => read(id),
    async append(id, owner, messages) {
      if (messages.length === 0) return;
      // One statement, so several messages are written together or not at all.
      const result = await query(
        `WITH owned AS (
           UPDATE agent_conversations SET last_activity_at = $4
           WHERE id = $1 AND owner = $2 RETURNING id
         )
         INSERT INTO agent_messages (conversation_id, seq, message)
         SELECT owned.id,
                (SELECT COALESCE(MAX(seq), 0) FROM agent_messages WHERE conversation_id = $1) + t.n,
                t.m
         FROM owned, jsonb_array_elements($3::jsonb) WITH ORDINALITY AS t(m, n)
         RETURNING seq`,
        [UUID.test(id) ? id : null, owner, JSON.stringify(messages), now()],
      );
      if (result.rows.length === 0) throw notFound(id);
    },
    async recordTurn(id, owner, record) {
      const result = await query(
        `WITH owned AS (
           UPDATE agent_conversations SET
             last_activity_at = GREATEST(last_activity_at, $4),
             turn_count = turn_count + 1,
             last_outcome = $5,
             input_tokens = input_tokens + $6,
             output_tokens = output_tokens + $7
           WHERE id = $1 AND owner = $2 RETURNING id
         )
         INSERT INTO agent_turns (conversation_id, seq, record)
         SELECT owned.id,
                (SELECT COALESCE(MAX(seq), 0) FROM agent_turns WHERE conversation_id = $1) + 1,
                $3::jsonb
         FROM owned
         RETURNING seq`,
        [
          UUID.test(id) ? id : null,
          owner,
          JSON.stringify(record),
          record.endedAt,
          record.outcome,
          record.inputTokens,
          record.outputTokens,
        ],
      );
      if (result.rows.length === 0) throw notFound(id);
    },
    async saveMission(id, owner, mission) {
      const result = await query(
        "UPDATE agent_conversations SET mission = $3::jsonb WHERE id = $1 AND owner = $2 RETURNING id",
        [UUID.test(id) ? id : null, owner, JSON.stringify(mission)],
      );
      if (result.rows.length === 0) throw notFound(id);
    },
    async latest(owner) {
      const found = await query(
        "SELECT id FROM agent_conversations WHERE owner = $1 ORDER BY last_activity_at DESC LIMIT 1",
        [owner],
      );
      const id = found.rows[0]?.id;
      return id === undefined ? undefined : read(String(id), owner);
    },
    async list(q) {
      const parsed = Number(q.cursor ?? 0);
      const offset = Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
      const found = await query(
        `SELECT id, owner, created_at, last_activity_at, turn_count, last_outcome,
                input_tokens, output_tokens
         FROM agent_conversations
         WHERE ($1::bigint IS NULL OR last_activity_at >= $1)
           AND ($2::bigint IS NULL OR last_activity_at < $2)
           AND ($3::text IS NULL OR last_outcome = $3)
         ORDER BY last_activity_at DESC, id
         LIMIT $4 OFFSET $5`,
        [q.since ?? null, q.until ?? null, q.outcome ?? null, q.limit + 1, offset],
      );
      const items = found.rows.slice(0, q.limit).map((row): ConversationSummary => ({
        id: String(row.id),
        owner: String(row.owner),
        createdAt: Number(row.created_at),
        lastActivityAt: Number(row.last_activity_at),
        turnCount: Number(row.turn_count),
        ...(row.last_outcome ? { lastOutcome: row.last_outcome as TurnOutcome } : {}),
        inputTokens: Number(row.input_tokens),
        outputTokens: Number(row.output_tokens),
      }));
      return {
        items,
        ...(found.rows.length > q.limit ? { nextCursor: String(offset + q.limit) } : {}),
      };
    },
    async deleteBefore(time) {
      const result = await query(
        "DELETE FROM agent_conversations WHERE last_activity_at < $1 RETURNING id",
        [time],
      );
      return result.rows.length;
    },
    async transfer(from, to) {
      const result = await query(
        "UPDATE agent_conversations SET owner = $2 WHERE owner = $1 RETURNING id",
        [from, to],
      );
      return result.rows.length;
    },
  };
}

/** Fixed windows, as the memory store: shared by every process. */
export function createPostgresLimitStore(options: {
  query: PostgresQuery;
  now?: () => number;
}): LimitStore {
  const { query } = options;
  const now = options.now ?? Date.now;
  const windowStart = (windowMs: number) => Math.floor(now() / windowMs) * windowMs;
  let lastSweep = 0;

  return {
    async add(key, amount, windowMs) {
      // Old windows are swept at most once a minute, by whichever process adds.
      if (now() - lastSweep > 60_000) {
        lastSweep = now();
        await query("DELETE FROM agent_limits WHERE window_start + window_ms <= $1", [
          now(),
        ]);
      }
      const result = await query(
        `INSERT INTO agent_limits (key, window_ms, window_start, total)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (key, window_ms, window_start)
         DO UPDATE SET total = agent_limits.total + EXCLUDED.total
         RETURNING total`,
        [key, windowMs, windowStart(windowMs), amount],
      );
      return Number(result.rows[0]?.total ?? 0);
    },
    async get(key, windowMs) {
      const result = await query(
        "SELECT total FROM agent_limits WHERE key = $1 AND window_ms = $2 AND window_start = $3",
        [key, windowMs, windowStart(windowMs)],
      );
      return Number(result.rows[0]?.total ?? 0);
    },
  };
}

/** One turn per conversation across every process; a lapsed lock is taken over. */
export function createPostgresTurnLock(options: {
  query: PostgresQuery;
  now?: () => number;
}): TurnLock {
  const { query } = options;
  const now = options.now ?? Date.now;
  return {
    async acquire(conversationId, owner, ttlMs) {
      const token = globalThis.crypto.randomUUID();
      const result = await query(
        `INSERT INTO agent_locks (conversation_id, owner, token, expires_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (conversation_id) DO UPDATE
           SET owner = EXCLUDED.owner, token = EXCLUDED.token, expires_at = EXCLUDED.expires_at
           WHERE agent_locks.expires_at <= $5
         RETURNING token`,
        [conversationId, owner, token, now() + ttlMs, now()],
      );
      return result.rows[0]?.token === token ? token : undefined;
    },
    async release(conversationId, token) {
      await query("DELETE FROM agent_locks WHERE conversation_id = $1 AND token = $2", [
        conversationId,
        token,
      ]);
    },
    async isHeld(conversationId) {
      const result = await query(
        "SELECT 1 FROM agent_locks WHERE conversation_id = $1 AND expires_at > $2",
        [conversationId, now()],
      );
      return result.rows.length > 0;
    },
    async heldBy(owner) {
      const result = await query(
        "SELECT 1 FROM agent_locks WHERE owner = $1 AND expires_at > $2 LIMIT 1",
        [owner, now()],
      );
      return result.rows.length > 0;
    },
  };
}
