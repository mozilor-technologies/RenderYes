import assert from "node:assert/strict";
import test from "node:test";
import { newDb } from "pg-mem";
import {
  createPostgresCatalogStore,
  createPostgresPlanCache,
  createPostgresViewStore,
  ensurePostgresSchema,
} from "../dist/index.js";

/**
 * The Postgres stores against an in-memory Postgres (pg-mem): the same SQL
 * a real server runs, minus the network. What is checked is the contract
 * the file stores already keep — a put is a replace, history is newest
 * first, a view is only its owner's, a cached plan expires — so a host can
 * swap one factory for the other and see no difference.
 */

function client() {
  const db = newDb();
  const { Pool } = db.adapters.createPg();
  return new Pool();
}

const record = (kind, id, publishedAt, body = { id }) => ({
  kind,
  id,
  body,
  publishedAt,
});

test("catalog records are replaced on republish, listed, and kept in history newest first", async () => {
  const store = createPostgresCatalogStore(client());
  await store.put(record("capability", "shop", "2026-12-11T10:00:00.000Z", { v: 1 }));
  await store.put(record("capability", "shop", "2026-12-11T11:00:00.000Z", { v: 2 }));
  await store.put(record("ui", "shop", "2026-12-11T10:30:00.000Z"));

  const listed = await store.list();
  assert.deepEqual(
    listed.map((entry) => [entry.kind, entry.id, entry.body]),
    [
      ["capability", "shop", { v: 2 }],
      ["ui", "shop", { id: "shop" }],
    ],
  );
  const history = await store.history("capability", "shop");
  assert.deepEqual(
    history.map((snapshot) => snapshot.at),
    ["2026-12-11T11:00:00.000Z", "2026-12-11T10:00:00.000Z"],
  );
  const older = await store.readSnapshot("capability", "shop", history[1].stamp);
  assert.deepEqual(older.body, { v: 1 });
  assert.equal(await store.readSnapshot("capability", "shop", "nope"), undefined);

  assert.equal(await store.remove("capability", "shop"), true);
  assert.equal(await store.remove("capability", "shop"), false);
  assert.equal(
    (await store.list()).length,
    1,
    "history survives a remove; the live record goes",
  );
  assert.equal((await store.history("capability", "shop")).length, 2);
});

test("a saved view is its owner's alone, listed newest first, and deleted only by its owner", async () => {
  const store = createPostgresViewStore(client());
  const view = (id, ownerKey, updatedAt) => ({
    id,
    ownerKey,
    name: id,
    prompt: "p",
    catalogId: "shop",
    surfaceId: "main",
    planId: "plan",
    createdAt: updatedAt,
    updatedAt,
  });
  await store.save(view("a", "o1", "2026-12-11T10:00:00.000Z"));
  await store.save(view("b", "o1", "2026-12-11T12:00:00.000Z"));
  await store.save(view("c", "o2", "2026-12-11T11:00:00.000Z"));
  await store.save({ ...view("a", "o1", "2026-12-11T13:00:00.000Z"), name: "renamed" });

  assert.deepEqual(
    (await store.list("o1")).map((entry) => [entry.id, entry.name]),
    [
      ["a", "renamed"],
      ["b", "b"],
    ],
  );
  assert.equal((await store.get("a", "o1")).name, "renamed");
  assert.equal(await store.get("a", "o2"), undefined, "another owner sees nothing");
  assert.equal(await store.delete("a", "o2"), false);
  assert.equal(await store.delete("a", "o1"), true);
  assert.deepEqual(
    (await store.list("o1")).map((entry) => entry.id),
    ["b"],
  );
});

test("a cached plan is shared by key and expires", async () => {
  let now = 1_000_000;
  const cache = createPostgresPlanCache(client(), { ttlMs: 1_000, now: () => now });
  const plan = { schemaVersion: "3.1", planId: "p1", siteId: "s" };
  assert.equal(await cache.get("k"), undefined);
  await cache.set("k", plan);
  assert.deepEqual(await cache.get("k"), plan);
  now += 999;
  assert.deepEqual(await cache.get("k"), plan);
  now += 2;
  assert.equal(await cache.get("k"), undefined, "expired");
  assert.equal(await cache.get("k"), undefined);
});

test("ensureSchema runs once per store, and a table prefix must be a plain identifier", async () => {
  // pg-mem cannot replay CREATE TABLE IF NOT EXISTS over an existing table
  // (Postgres can), so idempotence is checked at the store's own guard: every
  // later call reuses the first's promise and sends no second statement.
  const pool = client();
  const statements = [];
  const original = pool.query.bind(pool);
  pool.query = (text, params) => (statements.push(text), original(text, params));
  const store = createPostgresCatalogStore(pool, { tablePrefix: "acme_" });
  await Promise.all([store.ensureSchema(), store.ensureSchema()]);
  await store.ensureSchema();
  await store.put(record("capability", "x", "2026-12-11T10:00:00.000Z"));
  assert.equal(statements.filter((text) => /CREATE TABLE/.test(text)).length, 4);
  assert.equal((await store.list()).length, 1);
  assert.match(
    statements.find((text) => /INSERT INTO acme_catalogs/.test(text)),
    /acme_catalogs/,
  );
  assert.throws(
    () => createPostgresCatalogStore(pool, { tablePrefix: "bad prefix;" }),
    /identifier/,
  );
  assert.ok(typeof ensurePostgresSchema === "function");
});
