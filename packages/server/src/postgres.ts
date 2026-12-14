import type { PlanV3_1 } from "@renderyes/core";
import type {
  CatalogSnapshot,
  CatalogStore,
  PublishedCatalogRecord,
} from "./catalogs.js";
import type { SavedView, ViewStore } from "./views.js";
import type { PlanCache } from "./index.js";

/**
 * Postgres-backed stores, so a multi-replica host loses nothing on restart.
 *
 * No driver is imported: the host hands in whatever has `query(text,
 * params)` — a `pg` `Pool` or `Client`, or anything with that shape — and
 * these build the SQL. Every table is created on first use with
 * `CREATE TABLE IF NOT EXISTS`, so a fresh database needs no migration step;
 * call `ensureSchema()` at boot to fail early instead.
 *
 * Rows hold the records as `jsonb`, whole. The stores are keyed exactly as
 * the file stores are, so a host can move from one to the other by changing
 * the factory.
 */
export interface SqlClient {
  query(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export interface PostgresStoreOptions {
  /** Prefix of every table name. `renderyes_` by default. */
  tablePrefix?: string;
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

function tableName(options: PostgresStoreOptions | undefined, suffix: string): string {
  const prefix = options?.tablePrefix ?? "renderyes_";
  const name = `${prefix}${suffix}`;
  if (!IDENTIFIER.test(name)) {
    throw new Error(`Table name "${name}" must be a plain lowercase identifier`);
  }
  return name;
}

function stampFor(record: PublishedCatalogRecord): string {
  const iso = typeof record.publishedAt === "string" ? record.publishedAt : "";
  return iso.replace(/[:.]/g, "-") || "unknown";
}

function once<T>(run: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => {
    pending ??= run().catch((cause) => {
      pending = undefined;
      throw cause;
    });
    return pending;
  };
}

/** Creates every table the three stores use. Idempotent. */
export async function ensurePostgresSchema(
  client: SqlClient,
  options?: PostgresStoreOptions,
): Promise<void> {
  const catalogs = tableName(options, "catalogs");
  const history = tableName(options, "catalog_history");
  const views = tableName(options, "views");
  const plans = tableName(options, "plan_cache");
  await client.query(
    `CREATE TABLE IF NOT EXISTS ${catalogs} (
      kind text NOT NULL,
      id text NOT NULL,
      body jsonb NOT NULL,
      published_at text NOT NULL,
      PRIMARY KEY (kind, id)
    )`,
  );
  await client.query(
    `CREATE TABLE IF NOT EXISTS ${history} (
      kind text NOT NULL,
      id text NOT NULL,
      stamp text NOT NULL,
      body jsonb NOT NULL,
      published_at text NOT NULL,
      PRIMARY KEY (kind, id, stamp)
    )`,
  );
  await client.query(
    `CREATE TABLE IF NOT EXISTS ${views} (
      id text PRIMARY KEY,
      owner_key text NOT NULL,
      body jsonb NOT NULL,
      updated_at text NOT NULL
    )`,
  );
  await client.query(
    `CREATE TABLE IF NOT EXISTS ${plans} (
      key text PRIMARY KEY,
      plan jsonb NOT NULL,
      expires_at bigint NOT NULL
    )`,
  );
}

function parseJson<T>(value: unknown): T {
  return (typeof value === "string" ? JSON.parse(value) : value) as T;
}

export interface PostgresCatalogStore extends CatalogStore {
  ensureSchema(): Promise<void>;
}

export function createPostgresCatalogStore(
  client: SqlClient,
  options?: PostgresStoreOptions,
): PostgresCatalogStore {
  const catalogs = tableName(options, "catalogs");
  const history = tableName(options, "catalog_history");
  const ready = once(() => ensurePostgresSchema(client, options));
  return {
    ensureSchema: ready,
    async put(record) {
      await ready();
      const body = JSON.stringify(record);
      await client.query(
        `INSERT INTO ${catalogs} (kind, id, body, published_at) VALUES ($1, $2, $3::jsonb, $4)
         ON CONFLICT (kind, id) DO UPDATE SET body = EXCLUDED.body, published_at = EXCLUDED.published_at`,
        [record.kind, record.id, body, record.publishedAt],
      );
      await client.query(
        `INSERT INTO ${history} (kind, id, stamp, body, published_at) VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (kind, id, stamp) DO UPDATE SET body = EXCLUDED.body, published_at = EXCLUDED.published_at`,
        [record.kind, record.id, stampFor(record), body, record.publishedAt],
      );
    },
    async list() {
      await ready();
      const { rows } = await client.query(
        `SELECT body FROM ${catalogs} ORDER BY kind, id`,
      );
      return rows.map((row) => parseJson<PublishedCatalogRecord>(row.body));
    },
    async history(kind, id) {
      await ready();
      const { rows } = await client.query(
        `SELECT stamp, published_at FROM ${history} WHERE kind = $1 AND id = $2 ORDER BY stamp DESC`,
        [kind, id],
      );
      return rows.map((row): CatalogSnapshot => ({
        stamp: String(row.stamp),
        at: String(row.published_at),
      }));
    },
    async readSnapshot(kind, id, stamp) {
      await ready();
      const { rows } = await client.query(
        `SELECT body FROM ${history} WHERE kind = $1 AND id = $2 AND stamp = $3`,
        [kind, id, stamp],
      );
      const row = rows[0];
      return row ? parseJson<PublishedCatalogRecord>(row.body) : undefined;
    },
    async remove(kind, id) {
      await ready();
      const { rows } = await client.query(
        `DELETE FROM ${catalogs} WHERE kind = $1 AND id = $2 RETURNING id`,
        [kind, id],
      );
      return rows.length > 0;
    },
  };
}

export interface PostgresViewStore extends ViewStore {
  ensureSchema(): Promise<void>;
}

export function createPostgresViewStore(
  client: SqlClient,
  options?: PostgresStoreOptions,
): PostgresViewStore {
  const views = tableName(options, "views");
  const ready = once(() => ensurePostgresSchema(client, options));
  return {
    ensureSchema: ready,
    async save(view) {
      await ready();
      await client.query(
        `INSERT INTO ${views} (id, owner_key, body, updated_at) VALUES ($1, $2, $3::jsonb, $4)
         ON CONFLICT (id) DO UPDATE SET owner_key = EXCLUDED.owner_key, body = EXCLUDED.body, updated_at = EXCLUDED.updated_at`,
        [view.id, view.ownerKey, JSON.stringify(view), view.updatedAt],
      );
    },
    async get(id, ownerKey) {
      await ready();
      const { rows } = await client.query(
        `SELECT body FROM ${views} WHERE id = $1 AND owner_key = $2`,
        [id, ownerKey],
      );
      const row = rows[0];
      return row ? parseJson<SavedView>(row.body) : undefined;
    },
    async list(ownerKey) {
      await ready();
      const { rows } = await client.query(
        `SELECT body FROM ${views} WHERE owner_key = $1 ORDER BY updated_at DESC`,
        [ownerKey],
      );
      return rows.map((row) => parseJson<SavedView>(row.body));
    },
    async delete(id, ownerKey) {
      await ready();
      const { rows } = await client.query(
        `DELETE FROM ${views} WHERE id = $1 AND owner_key = $2 RETURNING id`,
        [id, ownerKey],
      );
      return rows.length > 0;
    },
  };
}

export interface PostgresPlanCache extends PlanCache {
  ensureSchema(): Promise<void>;
}

/**
 * A plan cache shared across replicas. Entries expire by `ttlMs` (fifteen
 * minutes by default) and are read with the same key the memory cache uses,
 * so a plan one replica composed answers the next replica's identical prompt.
 */
export function createPostgresPlanCache(
  client: SqlClient,
  options: PostgresStoreOptions & { ttlMs?: number; now?: () => number } = {},
): PostgresPlanCache {
  const plans = tableName(options, "plan_cache");
  const ttlMs = options.ttlMs ?? 15 * 60 * 1000;
  const now = options.now ?? Date.now;
  const ready = once(() => ensurePostgresSchema(client, options));
  return {
    ensureSchema: ready,
    async get(key) {
      await ready();
      const { rows } = await client.query(
        `SELECT plan, expires_at FROM ${plans} WHERE key = $1`,
        [key],
      );
      const row = rows[0];
      if (!row) return undefined;
      if (Number(row.expires_at) <= now()) {
        await client.query(`DELETE FROM ${plans} WHERE key = $1`, [key]);
        return undefined;
      }
      return parseJson<PlanV3_1>(row.plan);
    },
    async set(key, plan) {
      await ready();
      await client.query(
        `INSERT INTO ${plans} (key, plan, expires_at) VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (key) DO UPDATE SET plan = EXCLUDED.plan, expires_at = EXCLUDED.expires_at`,
        [key, JSON.stringify(plan), now() + ttlMs],
      );
    },
  };
}
