import assert from "node:assert/strict";
import test from "node:test";
import { hashCapabilityCatalog } from "@renderyes/capability-catalog";
import { executePlanDataRequests, validateDataRequestQuery } from "../dist/index.js";
import { createPlannerManifest } from "@renderyes/capability-catalog";

/**
 * "Orders for the customers in region X" is two requests: customers filtered
 * by region, then orders whose customerId is among those customers' ids. The
 * plan names the first request and its id field; the ids themselves exist
 * only in the executor, between the two calls.
 */

const customerSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "region"],
  properties: { id: { type: "string" }, region: { type: "string" } },
};
const orderSchema = {
  type: "object",
  additionalProperties: false,
  required: ["orderId", "customerId", "total"],
  properties: {
    orderId: { type: "string" },
    customerId: { type: "string" },
    total: { type: "number" },
  },
};

const catalog = {
  schemaVersion: "1.0",
  id: "shop",
  version: "1.0.0",
  description: "Customers and their orders.",
  dataTypes: [
    {
      id: "Customer",
      version: "1.0.0",
      description: "One customer.",
      schema: customerSchema,
      fields: {
        id: { label: "Id", semanticType: "identifier" },
        region: { label: "Region", semanticType: "status" },
      },
      matchKey: "id",
    },
    {
      id: "Order",
      version: "1.0.0",
      description: "One order.",
      schema: orderSchema,
      fields: {
        orderId: { label: "Order", semanticType: "identifier" },
        customerId: { label: "Customer", semanticType: "identifier" },
        total: { label: "Total", semanticType: "money" },
      },
      matchKey: "orderId",
    },
  ],
  sources: [{ id: "shop-api", label: "Shop API" }],
  capabilities: [
    {
      id: "customers.list",
      version: "1.0.0",
      purpose: "Customers, optionally in one region.",
      kind: "query",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      outputSchema: { type: "array", items: customerSchema },
      output: { dataTypeId: "Customer", shape: "collection" },
      requiredSessionKeys: [],
      sourceIds: ["shop-api"],
      supports: { filterFields: ["region", "id"] },
      policy: { authentication: "public" },
    },
    {
      id: "orders.list",
      version: "1.0.0",
      purpose: "Orders, optionally for some customers.",
      kind: "query",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      outputSchema: { type: "array", items: orderSchema },
      output: { dataTypeId: "Order", shape: "collection" },
      requiredSessionKeys: [],
      sourceIds: ["shop-api"],
      supports: { filterFields: ["customerId", "total"] },
      policy: { authentication: "public" },
    },
  ],
  relationships: [],
};

const customers = [
  { id: "c1", region: "west" },
  { id: "c2", region: "west" },
  { id: "c3", region: "east" },
];
const orders = [
  { orderId: "o1", customerId: "c1", total: 10 },
  { orderId: "o2", customerId: "c3", total: 20 },
  { orderId: "o3", customerId: "c2", total: 30 },
];

const provenance = () => ({
  sources: [{ sourceId: "shop-api" }],
  freshness: { asOf: "2026-12-11T00:00:00.000Z" },
});

function runtimesWith({ customerResult, customerProvenance } = {}) {
  const seen = { customers: [], orders: [] };
  const runtimes = new Map([
    [
      "customers.list",
      {
        capabilityId: "customers.list",
        inputSchema: {},
        outputSchema: {},
        async execute(input, context) {
          seen.customers.push({ input, filter: context.filter });
          if (customerResult) return customerResult;
          return {
            ok: true,
            data: customers,
            provenance: customerProvenance ?? provenance(),
          };
        },
      },
    ],
    [
      "orders.list",
      {
        capabilityId: "orders.list",
        inputSchema: {},
        outputSchema: {},
        async execute(input, context) {
          seen.orders.push({ input, filter: context.filter });
          return { ok: true, data: orders, provenance: provenance() };
        },
      },
    ],
  ]);
  return { runtimes, seen };
}

const host = {
  isAuthenticated: () => true,
  hasPermission: () => true,
  getSessionValue: () => undefined,
  allowExecution: () => true,
};

function plan(orderFilter) {
  return {
    schemaVersion: "3.1",
    planId: "chain-plan",
    siteId: "shop",
    catalog: { id: "shop-ui", version: "1.0.0", fingerprint: "f" },
    dataCatalog: {
      id: catalog.id,
      version: catalog.version,
      hash: hashCapabilityCatalog(catalog),
    },
    dataRequests: [
      {
        requestId: "west-customers",
        capabilityId: "customers.list",
        params: {},
        query: {
          filter: {
            combine: "all",
            conditions: [{ field: "region", operator: "eq", value: "west" }],
          },
        },
      },
      {
        requestId: "their-orders",
        capabilityId: "orders.list",
        params: {},
        query: { filter: orderFilter },
      },
    ],
    surfaces: [],
    generation: {
      providerId: "hand-authored",
      modelId: "none",
      createdAt: "2026-12-11T00:00:00.000Z",
      repairCount: 0,
    },
  };
}

const chainedFilter = {
  combine: "all",
  conditions: [
    {
      field: "customerId",
      operator: "in",
      valuesFrom: { requestId: "west-customers", field: "id" },
    },
  ],
};

test("orders for the customers in a region: the second request is filtered by ids the plan never carried", async () => {
  const { runtimes, seen } = runtimesWith();
  const executed = await executePlanDataRequests({
    plan: plan(chainedFilter),
    catalog,
    runtimes,
    session: {},
    host,
  });
  const result = executed.results["their-orders"];
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(
    result.data.map((row) => row.orderId),
    ["o1", "o3"],
    "only the west customers' orders, filtered in the executor",
  );
  assert.equal(seen.customers.length, 1);
  assert.equal(seen.orders.length, 1, "one call, not one per customer");
  assert.equal(
    seen.orders[0].filter,
    undefined,
    "this runtime pushes no filter; the executor narrowed",
  );
  assert.equal(
    JSON.stringify(plan(chainedFilter)).includes("c1"),
    false,
    "the plan holds no id",
  );
  assert.equal(result.provenance.truncated, undefined);
});

test("a chained request fails plainly when its source failed, and is marked cut short when its source was", async () => {
  const failed = runtimesWith({
    customerResult: {
      ok: false,
      error: { code: "UPSTREAM_UNAVAILABLE", message: "down", retryable: true },
    },
  });
  const afterFailure = await executePlanDataRequests({
    plan: plan(chainedFilter),
    catalog,
    runtimes: failed.runtimes,
    session: {},
    host,
  });
  assert.equal(afterFailure.results["their-orders"].ok, false);
  assert.equal(afterFailure.results["their-orders"].error.code, "CHAIN_INPUT_FAILED");
  assert.equal(failed.seen.orders.length, 0, "never asked for orders");

  const partial = runtimesWith({
    customerProvenance: { ...provenance(), moreAvailable: true, truncated: true },
  });
  const afterPartial = await executePlanDataRequests({
    plan: plan(chainedFilter),
    catalog,
    runtimes: partial.runtimes,
    session: {},
    host,
  });
  const result = afterPartial.results["their-orders"];
  assert.equal(result.ok, true);
  assert.equal(
    result.provenance.truncated,
    true,
    "not all the customers, so not all their orders",
  );
  assert.equal(result.provenance.moreAvailable, true);
});

test("the value cap refuses a chain that would be too wide, and no match settles as empty without a call", async () => {
  const wide = runtimesWith();
  const capped = await executePlanDataRequests({
    plan: plan(chainedFilter),
    catalog,
    runtimes: wide.runtimes,
    session: {},
    host,
    options: { maxChainedValues: 1 },
  });
  assert.equal(capped.results["their-orders"].ok, false);
  assert.equal(capped.results["their-orders"].error.code, "CHAIN_TOO_WIDE");
  assert.equal(wide.seen.orders.length, 0);

  const none = runtimesWith({
    customerResult: { ok: true, data: [], provenance: provenance() },
  });
  const empty = await executePlanDataRequests({
    plan: plan(chainedFilter),
    catalog,
    runtimes: none.runtimes,
    session: {},
    host,
  });
  assert.equal(empty.results["their-orders"].ok, true);
  assert.deepEqual(empty.results["their-orders"].data, []);
  assert.equal(none.seen.orders.length, 0, "nothing to match, nothing asked");
});

test("validation refuses a chain from a request that does not expose the field, or that aggregates", () => {
  const manifest = createPlannerManifest(catalog);
  const requests = plan(chainedFilter).dataRequests;
  const good = validateDataRequestQuery(manifest, requests[1], requests);
  assert.equal(good.ok, true, JSON.stringify(good));

  const wrongField = validateDataRequestQuery(
    manifest,
    {
      ...requests[1],
      query: {
        filter: {
          combine: "all",
          conditions: [
            {
              field: "customerId",
              operator: "in",
              valuesFrom: { requestId: "west-customers", field: "email" },
            },
          ],
        },
      },
    },
    requests,
  );
  assert.equal(wrongField.ok, false);
  assert.match(wrongField.issues[0].message, /does not expose field "email"/);

  const aggregated = validateDataRequestQuery(manifest, requests[1], [
    {
      ...requests[0],
      query: { groupBy: ["region"], aggregates: [{ op: "count", as: "n" }] },
    },
    requests[1],
  ]);
  assert.equal(aggregated.ok, false);
  assert.match(aggregated.issues[0].message, /is an aggregation/);
});
