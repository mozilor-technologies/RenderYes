import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  createManualCatalog,
  defineAction,
  defineCapability,
  defineDataType,
} from "@renderyes/capability-catalog/server";
import { authorizeAction, bindActionRuntimes, executeAction } from "../dist/index.js";

/**
 * The one path by which a press changes state, under attack.
 *
 * Every gate here is a refusal that must happen before the host's code runs:
 * no audit sink, an action the catalog does not declare, a declared action
 * with no runtime, a signed-out session, a missing permission, an unresolved
 * identity, input the schema rejects, and a confirming action asked to run
 * without its confirmation. Then the things that happen when it does run:
 * identity comes from the session and never from the input, the output is
 * validated, a throw is a failure and not a crash, and the audit line is
 * written for every outcome and awaited.
 */

const Draft = z.strictObject({ id: z.string(), status: z.string() });

function bundle({
  execute,
  confirm = true,
  authentication = "session",
  permissions,
} = {}) {
  return createManualCatalog({
    id: "setup",
    version: "1.0.0",
    description: "A draft and its confirmation.",
    dataTypes: [
      defineDataType({
        id: "draft",
        version: "1.0.0",
        description: "A setup draft.",
        schema: Draft,
        fields: {
          id: { label: "Draft", semanticType: "identifier" },
          status: { label: "Status", semanticType: "status" },
        },
      }),
    ],
    sources: [{ id: "drafts", label: "Draft store" }],
    capabilities: [
      defineCapability({
        id: "draft.read",
        version: "1.0.0",
        purpose: "Read the draft.",
        kind: "query",
        inputSchema: z.strictObject({}),
        outputSchema: Draft,
        output: { dataTypeId: "draft", shape: "entity" },
        requiredSessionKeys: [],
        sourceIds: ["drafts"],
        policy: { authentication: "public" },
        execute: async () => ({
          ok: true,
          data: { id: "d1", status: "draft" },
          provenance: {
            sources: [{ sourceId: "drafts" }],
            freshness: { asOf: new Date().toISOString() },
          },
        }),
      }),
    ],
    actions: [
      defineAction({
        id: "draft.confirm",
        version: "1.0.0",
        purpose: "Confirm the draft.",
        inputSchema: z.strictObject({ draftId: z.string() }),
        outputSchema: z.strictObject({ status: z.literal("confirmed") }),
        requiredSessionKeys: ["visitorId"],
        sourceIds: ["drafts"],
        policy: {
          authentication,
          confirm,
          ...(permissions ? { requiredPermissions: permissions } : {}),
        },
        execute:
          execute ??
          (async (input, context) => ({
            ok: true,
            data: { status: "confirmed" },
            seen: { input, identity: context.identity },
          })),
      }),
    ],
  });
}

function hostWith(overrides = {}) {
  const audited = [];
  return {
    audited,
    host: {
      isAuthenticated: (session) => Boolean(session.signedIn),
      hasPermission: (session, permission) =>
        (session.permissions ?? []).includes(permission),
      getSessionValue: (session, key) => session[key],
      auditAction: (event) => {
        audited.push(event);
      },
      ...overrides,
    },
  };
}

const SESSION = { signedIn: true, visitorId: "v1", permissions: ["setup.write"] };

function run(
  bundleOf,
  {
    session = SESSION,
    confirmed = true,
    input = { draftId: "d1" },
    actionId = "draft.confirm",
    host,
    options,
    signal,
  } = {},
) {
  return executeAction({
    catalog: bundleOf.catalog,
    actionRuntimes: bundleOf.actionRuntimes,
    actionId,
    input,
    session,
    host,
    confirmed,
    origin: { surfaceId: "main", sourceComponentId: "n1", componentId: "LawList" },
    ...(options ? { options } : {}),
    ...(signal ? { signal } : {}),
  });
}

test("refuses to run anywhere without an audit sink, before touching anything", async () => {
  let ran = false;
  const b = bundle({
    execute: async () => ((ran = true), { ok: true, data: { status: "confirmed" } }),
  });
  const { host } = hostWith({ auditAction: undefined });
  const result = await run(b, { host });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "CONFIGURATION_ERROR");
  assert.match(result.error.message, /auditAction/);
  assert.equal(ran, false);
});

test("refuses an undeclared action and a declared one with no runtime", async () => {
  const b = bundle();
  const { host, audited } = hostWith();
  const unknown = await run(b, { host, actionId: "draft.delete" });
  assert.equal(unknown.error.code, "UNKNOWN_ACTION");

  const unbound = await executeAction({
    catalog: b.catalog,
    actionRuntimes: new Map(),
    actionId: "draft.confirm",
    input: { draftId: "d1" },
    session: SESSION,
    host,
    confirmed: true,
  });
  assert.equal(unbound.error.code, "RUNTIME_NOT_FOUND");
  assert.deepEqual(
    audited.map((event) => [event.actionId, event.outcome, event.failureCode]),
    [
      ["draft.delete", "refused", "UNKNOWN_ACTION"],
      ["draft.confirm", "refused", "RUNTIME_NOT_FOUND"],
    ],
  );
});

test("refuses a signed-out session, a missing permission, and an unresolved identity, in that order", async () => {
  const { host } = hostWith();
  const signedOut = await run(bundle(), { host, session: { signedIn: false } });
  assert.equal(signedOut.error.code, "AUTHENTICATION_REQUIRED");

  const noPermission = await run(bundle({ permissions: ["setup.write"] }), {
    host,
    session: { signedIn: true, visitorId: "v1", permissions: [] },
  });
  assert.equal(noPermission.error.code, "PERMISSION_DENIED");

  const noIdentity = await run(bundle(), { host, session: { signedIn: true } });
  assert.equal(noIdentity.error.code, "MISSING_IDENTITY");
  assert.match(noIdentity.error.message, /visitorId/);
});

test("validates the input against the declared schema: a session key in the input is refused, not overwritten", async () => {
  let ran = false;
  const b = bundle({
    execute: async () => ((ran = true), { ok: true, data: { status: "confirmed" } }),
  });
  const { host } = hostWith();
  const spoofed = await run(b, {
    host,
    input: { draftId: "d1", visitorId: "someone-else" },
  });
  assert.equal(spoofed.error.code, "INVALID_INPUT");
  assert.equal(ran, false);
  const wrongType = await run(b, { host, input: { draftId: 7 } });
  assert.equal(wrongType.error.code, "INVALID_INPUT");
  const notAnObject = await run(b, { host, input: "draftId=d1" });
  assert.equal(notAnObject.error.code, "INVALID_INPUT");
});

test("a confirming action does not run on a press alone", async () => {
  let ran = false;
  const b = bundle({
    execute: async () => ((ran = true), { ok: true, data: { status: "confirmed" } }),
  });
  const { host, audited } = hostWith();
  const result = await run(b, { host, confirmed: false });
  assert.equal(result.error.code, "CONFIRMATION_REQUIRED");
  assert.equal(ran, false);
  assert.equal(audited[0].confirmed, false);
  assert.equal(audited[0].outcome, "refused");

  const unconfirming = bundle({
    confirm: false,
    execute: async () => ((ran = true), { ok: true, data: { status: "confirmed" } }),
  });
  const plain = await run(unconfirming, { host, confirmed: false });
  assert.equal(plain.ok, true);
  assert.equal(ran, true);
});

test("the host's veto refuses one action without failing anything else", async () => {
  const { host } = hostWith({
    allowExecution: ({ capabilityId }) => capabilityId !== "draft.confirm",
  });
  const result = await run(bundle(), { host });
  assert.equal(result.error.code, "RATE_LIMITED");
  assert.equal(result.error.retryable, true);
});

test("authorizeAction runs every gate and nothing else, so a confirmation is issued only for an input that would pass", async () => {
  let ran = false;
  const b = bundle({
    execute: async () => ((ran = true), { ok: true, data: { status: "confirmed" } }),
  });
  const { host, audited } = hostWith();
  const ok = await authorizeAction({
    catalog: b.catalog,
    actionRuntimes: b.actionRuntimes,
    actionId: "draft.confirm",
    input: { draftId: "d1" },
    session: SESSION,
    host,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.identity, { visitorId: "v1" });
  assert.equal(ran, false);
  assert.equal(
    audited.length,
    0,
    "authorizing is not executing, and is not audited as one",
  );

  const bad = await authorizeAction({
    catalog: b.catalog,
    actionRuntimes: b.actionRuntimes,
    actionId: "draft.confirm",
    input: {},
    session: SESSION,
    host,
  });
  assert.equal(bad.error.code, "INVALID_INPUT");
});

test("runs with identity from the session only, validates the output, and audits input and identity", async () => {
  const seen = [];
  const b = bundle({
    execute: async (input, context) => {
      seen.push({ input, identity: context.identity });
      return { ok: true, data: { status: "confirmed" } };
    },
  });
  const { host, audited } = hostWith();
  const result = await run(b, { host, options: { now: () => 1_700_000_000_000 } });
  assert.equal(result.ok, true);
  assert.deepEqual(result.data, { status: "confirmed" });
  assert.deepEqual(result.sourceIds, ["drafts"]);
  assert.equal(result.completedAt, "2023-11-14T22:13:20.000Z");
  assert.deepEqual(seen, [{ input: { draftId: "d1" }, identity: { visitorId: "v1" } }]);
  assert.ok(Object.isFrozen(seen[0].identity));

  assert.equal(audited.length, 1);
  assert.deepEqual(audited[0], {
    actionId: "draft.confirm",
    outcome: "succeeded",
    input: { draftId: "d1" },
    identity: { visitorId: "v1" },
    confirmed: true,
    origin: { surfaceId: "main", sourceComponentId: "n1", componentId: "LawList" },
    durationMs: 0,
    at: "2023-11-14T22:13:20.000Z",
  });
});

test("output the declared schema rejects is a failure, never data for a browser", async () => {
  const b = bundle({
    execute: async () => ({ ok: true, data: { status: "done", secret: "x" } }),
  });
  const { host, audited } = hostWith();
  const result = await run(b, { host });
  assert.equal(result.error.code, "INVALID_RUNTIME_RESULT");
  assert.equal(audited[0].outcome, "failed");
});

test("a throw, a reported failure, and a timeout each become a failure with the host's message kept for the audit line", async () => {
  const { host, audited } = hostWith();
  const threw = await run(
    bundle({
      execute: async () => {
        throw new Error("upstream said no");
      },
    }),
    { host },
  );
  assert.equal(threw.error.code, "RUNTIME_ERROR");
  assert.equal(threw.error.message, "upstream said no");

  const reported = await run(
    bundle({
      execute: async () => ({
        ok: false,
        error: { code: "PERMISSION_DENIED", message: "not yours", retryable: false },
      }),
    }),
    { host },
  );
  assert.equal(reported.error.code, "PERMISSION_DENIED");
  const foreign = await run(
    bundle({
      execute: async () => ({
        ok: false,
        error: { code: "E_DRAFT_GONE", message: "gone", retryable: false },
      }),
    }),
    { host },
  );
  assert.equal(foreign.error.code, "RUNTIME_ERROR");
  assert.equal(foreign.error.message, "gone");

  const slow = await run(bundle({ execute: () => new Promise(() => {}) }), {
    host,
    options: { defaultTimeoutMs: 20, maximumTimeoutMs: 20 },
  });
  assert.equal(slow.error.code, "TIMEOUT");
  assert.deepEqual(
    audited.map((event) => [event.outcome, event.failureCode, event.failureMessage]),
    [
      ["failed", "RUNTIME_ERROR", "upstream said no"],
      ["failed", "PERMISSION_DENIED", "not yours"],
      ["failed", "RUNTIME_ERROR", "gone"],
      ["failed", "TIMEOUT", 'Action "draft.confirm" timed out after 20ms'],
    ],
  );
});

test("a write whose audit line was lost is not reported as done", async () => {
  const b = bundle();
  const { host } = hostWith({
    auditAction: () => {
      throw new Error("disk full");
    },
  });
  const result = await run(b, { host });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "RUNTIME_ERROR");
  assert.match(result.error.message, /audit sink threw: disk full/);
});

test("bindActionRuntimes keeps only declared actions and refuses a runtime filed under the wrong id", () => {
  const b = bundle();
  const extra = {
    actionId: "draft.delete",
    inputSchema: z.any(),
    outputSchema: z.any(),
    execute: async () => ({ ok: true, data: {} }),
  };
  const bound = bindActionRuntimes(b.catalog, [...b.actionRuntimes.values(), extra]);
  assert.deepEqual([...bound.keys()], ["draft.confirm"]);
  assert.deepEqual([...bindActionRuntimes(b.catalog, undefined).keys()], []);
  assert.throws(
    () => bindActionRuntimes(b.catalog, new Map([["draft.confirm", extra]])),
    /filed under "draft.confirm" declares actionId "draft.delete"/,
  );
});

test("the host's veto may carry its own code and reason, and a bare veto stays rate limited", async () => {
  const { host, audited } = hostWith({
    allowExecution: () => ({
      allowed: false,
      code: "STEP_NOT_REACHED",
      reason: "Verify your email before confirming the draft.",
    }),
  });
  const result = await run(bundle(), { host });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "STEP_NOT_REACHED");
  assert.equal(result.error.message, "Verify your email before confirming the draft.");
  assert.equal(result.error.retryable, false);
  assert.equal(result.error.host, true);
  assert.equal(audited.at(-1).failureCode, "STEP_NOT_REACHED");

  const bare = hostWith({ allowExecution: () => ({ allowed: false }) });
  const plain = await run(bundle(), { host: bare.host });
  assert.equal(plain.error.code, "RATE_LIMITED");
  assert.equal(plain.error.host, undefined);

  const allowed = hostWith({ allowExecution: () => ({ allowed: true }) });
  const ran = await run(bundle(), { host: allowed.host });
  assert.equal(ran.ok, true);
});
