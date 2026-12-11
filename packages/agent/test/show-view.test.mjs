import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createViewServer } from "@renderyes/server";
import {
  defineComponent,
  defineProps,
  defineSite,
  defineSurface,
  field,
  toSiteManifest,
} from "@renderyes/site-sdk";
import { createAgent, readAgentEvents, scriptedRunner, showView } from "../dist/index.js";

const request = new Request("http://host/api/agent/turn", {
  headers: { "x-user": "ana" },
});
const context = {
  session: {},
  request,
  conversationId: "c1",
  signal: new AbortController().signal,
};

const messages = [
  { version: "v0.9", createSurface: { surfaceId: "agent-s1", catalogId: "ui" } },
  {
    version: "v0.9",
    updateComponents: {
      surfaceId: "agent-s1",
      components: [
        { id: "root", component: "Column" },
        { id: "n1", component: "RefundTable" },
      ],
    },
  },
  {
    version: "v0.9",
    updateDataModel: { surfaceId: "agent-s1", path: "/", value: { total: 4210 } },
  },
];

function fakeServer(answer) {
  const calls = [];
  return {
    calls,
    async composeAgainstPublishedCatalogs(input) {
      calls.push(input);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

const success = {
  ok: true,
  catalogId: "shop",
  cached: false,
  planId: "plan-1",
  requests: [
    { requestId: "r1", capabilityId: "refunds.list", ok: true },
    {
      requestId: "r2",
      capabilityId: "regions.list",
      ok: false,
      error: "The data request failed.",
    },
  ],
  partial: true,
  messages,
};

test("a view goes to the visitor as a card, and the model gets no values", async () => {
  const server = fakeServer(success);
  const tool = showView({ viewServer: server, catalogId: "shop" });
  const outcome = await tool.run({ show: "refunds by region" }, context);

  assert.equal(server.calls[0].prompt, "refunds by region");
  assert.equal(server.calls[0].catalogId, "shop");
  assert.equal(
    server.calls[0].request,
    request,
    "compose resolves the visitor from their own request",
  );
  assert.equal(
    "surfaceId" in server.calls[0],
    false,
    "compose picks the site's default surface",
  );
  assert.deepEqual(outcome.cards, [
    { id: "plan-1", surfaceId: "agent-s1", messages, pinned: false },
  ]);
  assert.deepEqual(outcome.result, {
    shown: true,
    viewId: "plan-1",
    components: ["Column", "RefundTable"],
    sources: ["refunds.list", "regions.list"],
    partial: true,
    failedSources: ["regions.list"],
  });
  assert.equal(JSON.stringify(outcome.result).includes("4210"), false);
});

test("revising passes the earlier view's id to compose, and the card replaces it", async () => {
  const server = fakeServer(success);
  const tool = showView({ viewServer: server, catalogId: "shop" });
  const revised = await tool.run({ show: "only last month", revise: "plan-0" }, context);
  assert.equal(server.calls[0].previousPlanId, "plan-0");
  assert.equal(revised.cards[0].replaces, "plan-0");

  const fresh = await tool.run({ show: "refunds" }, context);
  assert.equal("replaces" in fresh.cards[0], false);
});

test("each way compose can decline becomes something the model can act on", async () => {
  const run = (answer) =>
    showView({ viewServer: fakeServer(answer), catalogId: "shop" }).run(
      { show: "x" },
      context,
    );

  const clarify = await run({
    ok: false,
    kind: "needs-clarification",
    reason: "Which period?",
    question: "Which period do you mean?",
    options: ["This month", "Last month"],
    issues: [],
  });
  assert.deepEqual(clarify.result, {
    shown: false,
    needsClarification: true,
    question: "Which period do you mean?",
    options: ["This month", "Last month"],
  });

  const unsupported = await run({
    ok: false,
    kind: "unsupported",
    reason: "No approved source has refunds by courier.",
    issues: [],
  });
  assert.deepEqual(unsupported.result, {
    shown: false,
    kind: "unsupported",
    reason: "No approved source has refunds by courier.",
  });

  const provider = await run({
    ok: false,
    kind: "provider-error",
    reason: "upstream 500 at …",
    issues: [],
  });
  assert.equal(provider.result.reason, "A view could not be built right now.");

  const limited = new Error("slow down");
  limited.name = "ComposeRateLimitedError";
  assert.match((await run(limited)).result.reason, /Too many requests/);

  await assert.rejects(() => run(new Error("unexpected")), /unexpected/);
});

// End to end: the agent, RenderYes's real compose pipeline, and a real upstream.

const catalog = {
  schemaVersion: "1.0",
  id: "support-assist",
  version: "1.0.0",
  description: "Approved reads.",
  dataTypes: [
    {
      id: "AgentReport",
      version: "1.0.0",
      description: "A report.",
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["status"],
        properties: { status: { type: "string" } },
      },
      fields: { status: { label: "Status", semanticType: "status" } },
    },
  ],
  sources: [{ id: "support-api", label: "Support API" }],
  capabilities: [
    {
      id: "agentReport.one",
      version: "1.0.0",
      purpose: "Show the latest report.",
      kind: "query",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      outputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["status"],
        properties: { status: { type: "string" } },
      },
      output: { dataTypeId: "AgentReport", shape: "entity" },
      requiredSessionKeys: [],
      sourceIds: ["support-api"],
      policy: { authentication: "public" },
    },
  ],
  relationships: [],
};

const bindings = {
  "agentReport.one": {
    capabilityId: "agentReport.one",
    method: "GET",
    path: "/api/v1/one",
    contentParameters: [],
    exposeFields: ["status"],
  },
};

const ReportCard = defineComponent({
  id: "ReportCard",
  version: "1.0.0",
  description: "Shows one report.",
  props: defineProps({ title: field.string({ default: "Report" }) }),
  renderer: {
    component: "ReportCard",
    props: { report: { path: "/report" }, state: { path: "/state" } },
  },
  dataSlots: { report: { accepts: [{ dataTypeId: "AgentReport", shapes: ["entity"] }] } },
});

const site = defineSite({
  id: "support-assist",
  name: "Support Assist",
  version: "1.0.0",
  catalogId: "https://support.example.com/catalog.json",
  components: [ReportCard],
  surfaces: [
    defineSurface({
      id: "main",
      description: "Main.",
      componentIds: ["ReportCard"],
      maxComponents: 4,
    }),
  ],
});

const plan = {
  status: "ready",
  dataRequests: [{ requestId: "r1", capabilityId: "agentReport.one", params: {} }],
  nodes: [
    {
      nodeId: "n1",
      componentId: "ReportCard",
      props: {},
      dataBindings: { report: { requestId: "r1" } },
    },
  ],
};

test("end to end: a message becomes a real RenderYes view in the agent's stream", async () => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "secret-status-value" }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${upstream.address().port}`;
  try {
    const viewServer = createViewServer({
      host: {
        isAuthenticated: () => true,
        hasPermission: () => true,
        getSessionValue: () => undefined,
      },
      resolveSession: () => ({ agentId: "ana", permissions: new Set() }),
      allowedUpstreamOrigins: [baseUrl],
      planProviders: [{ id: "rehearsal", plans: [plan] }],
    });
    await viewServer.publishReviewedCatalog({ catalog, bindings, baseUrl });
    await viewServer.publishUiCatalog({ manifest: toSiteManifest(site) });

    const model = scriptedRunner([
      [
        {
          type: "tool_call",
          id: "t1",
          name: "show_view",
          input: { show: "the latest report" },
        },
      ],
      [{ type: "text", delta: "Here is the latest report." }],
    ]);
    const agent = createAgent({
      mode: "free",
      instructions: "Help with support reports.",
      model,
      tools: [showView({ viewServer, catalogId: "support-assist" })],
      resolveSession: () => ({ user: "ana" }),
      conversationKey: (session) => session.user,
      onError: (error) => assert.fail(error),
    });

    const response = await agent.handle(
      new Request("http://host/api/agent/turn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "how is support doing?" }),
      }),
    );
    const { events } = readAgentEvents(await response.text());
    const card = events.find((event) => event.type === "CARD")?.card;
    assert.ok(
      card,
      `expected a card, got ${events.map((event) => event.type).join(", ")}`,
    );
    assert.ok(card.messages.some((message) => message.createSurface));
    assert.ok(
      JSON.stringify(card.messages).includes("secret-status-value"),
      "the card carries the data",
    );
    assert.equal(events.at(-1).type, "RUN_FINISHED");

    const toolResult = model.calls[1].messages.at(-1).results[0];
    assert.equal(toolResult.ok, true);
    assert.equal(toolResult.output.shown, true);
    assert.ok(toolResult.output.components.includes("ReportCard"));
    assert.deepEqual(toolResult.output.sources, ["agentReport.one"]);
    assert.equal(
      JSON.stringify(model.calls[1].messages).includes("secret-status-value"),
      false,
      "the model never sees the data",
    );
  } finally {
    await new Promise((resolve) => upstream.close(resolve));
  }
});
