import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  assertCapabilityCatalog,
  createPlannerManifest,
  hashCapabilityCatalog,
  validateCapabilityCatalogDefinition,
} from "../src/index.js";
import {
  compileActions,
  createManualCatalog,
  defineAction,
  defineCapability,
  defineDataType,
  findActionRuntime,
  validateActionInput,
  validateActionOutput,
  type ManualActionRegistration,
} from "../src/server.js";

/**
 * A write registered beside the reads.
 *
 * These pin the two things that make an action safe to have in the catalog
 * at all: it is published, hashed and validated like a read, and it is never
 * projected into anything a model reads.
 */

const Draft = z.strictObject({ id: z.string(), status: z.string() });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function bundleWith(actions: readonly ManualActionRegistration<any, any>[]) {
  return createManualCatalog({
    id: "setup",
    version: "1.0.0",
    description: "A setup draft and its confirmation.",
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
        purpose: "Read the visitor's current draft.",
        kind: "query",
        inputSchema: z.strictObject({}),
        outputSchema: Draft,
        output: { dataTypeId: "draft", shape: "entity" },
        requiredSessionKeys: ["visitorId"],
        sourceIds: ["drafts"],
        policy: { authentication: "session" },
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
    actions,
  });
}

const confirmDraft = defineAction({
  id: "draft.confirm",
  version: "1.0.0",
  purpose: "Mark the visitor's draft as confirmed, so the emailed link applies it.",
  inputSchema: z.strictObject({ draftId: z.string() }),
  outputSchema: z.strictObject({ status: z.literal("confirmed") }),
  requiredSessionKeys: ["visitorId"],
  sourceIds: ["drafts"],
  policy: { authentication: "session", confirm: true },
  execute: async (input, context) => ({
    ok: true,
    data: { status: "confirmed" as const, ...(context.identity.visitorId ? {} : {}) },
    ...(input.draftId ? {} : {}),
  }),
});

describe("actions in the capability catalog", () => {
  it("are published as descriptors and executed through a separate runtime map", async () => {
    const bundle = bundleWith([confirmDraft]);

    expect(bundle.catalog.actions).toEqual([
      expect.objectContaining({
        id: "draft.confirm",
        kind: "action",
        requiredSessionKeys: ["visitorId"],
        policy: { authentication: "session", confirm: true },
      }),
    ]);
    expect(bundle.catalog.actions?.[0]?.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: { draftId: { type: "string" } },
    });
    expect(bundle.runtimes.has("draft.confirm")).toBe(false);

    const runtime = findActionRuntime(bundle.actionRuntimes, "draft.confirm");
    expect(runtime?.actionId).toBe("draft.confirm");
    const result = await runtime!.execute(
      { draftId: "d1" },
      { identity: { visitorId: "v1" } },
    );
    expect(result).toEqual({ ok: true, data: { status: "confirmed" } });
  });

  it("never reach the planner manifest, and change the catalog hash", () => {
    const withAction = bundleWith([confirmDraft]);
    const without = bundleWith([]);

    const serialized = JSON.stringify(withAction.plannerManifest);
    expect(serialized).not.toContain("draft.confirm");
    expect(serialized).not.toContain("action");
    expect("actions" in createPlannerManifest(withAction.catalog)).toBe(false);
    expect(hashCapabilityCatalog(withAction.catalog)).not.toBe(
      hashCapabilityCatalog(without.catalog),
    );
    expect("actions" in without.catalog).toBe(false);
  });

  it("validate browser input and host output against the declared schemas", () => {
    const { catalog } = bundleWith([confirmDraft]);

    expect(validateActionInput(catalog, "draft.confirm", { draftId: "d1" })).toEqual({
      ok: true,
    });
    const extra = validateActionInput(catalog, "draft.confirm", {
      draftId: "d1",
      visitorId: "v9",
    });
    expect(extra.ok).toBe(false);
    const unknown = validateActionInput(catalog, "nope", {});
    expect(unknown.ok).toBe(false);
    expect(
      validateActionOutput(catalog, "draft.confirm", { status: "confirmed" }),
    ).toEqual({ ok: true });
    expect(validateActionOutput(catalog, "draft.confirm", { status: "done" }).ok).toBe(
      false,
    );
  });

  it("re-parse the input with the host's own schema before execute sees it", async () => {
    const seen: unknown[] = [];
    const { runtimes } = compileActions([
      defineAction({
        id: "draft.touch",
        version: "1.0.0",
        purpose: "Touch.",
        inputSchema: z.strictObject({ count: z.coerce.number() }),
        outputSchema: z.strictObject({}),
        requiredSessionKeys: [],
        sourceIds: ["drafts"],
        policy: { authentication: "public", confirm: false },
        execute: async (input) => {
          seen.push(input);
          return { ok: true, data: {} };
        },
      }),
    ]);
    await runtimes.get("draft.touch")!.execute({ count: "3" }, { identity: {} });
    expect(seen).toEqual([{ count: 3 }]);
    await expect(
      runtimes.get("draft.touch")!.execute({ count: "x" }, { identity: {} }),
    ).rejects.toThrow();
  });
});

describe("action catalog validation", () => {
  const base = {
    schemaVersion: "1.0",
    id: "setup",
    version: "1.0.0",
    description: "d",
    dataTypes: [],
    sources: [{ id: "drafts", label: "Draft store" }],
    capabilities: [],
    relationships: [],
  };
  const action = {
    id: "draft.confirm",
    version: "1.0.0",
    purpose: "Confirm.",
    kind: "action",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { draftId: { type: "string" } },
    },
    outputSchema: { type: "object", additionalProperties: false, properties: {} },
    requiredSessionKeys: ["visitorId"],
    sourceIds: ["drafts"],
    policy: { authentication: "session", confirm: true },
  };

  function issuesOf(catalog: unknown): string[] {
    const result = validateCapabilityCatalogDefinition(catalog);
    return result.ok
      ? []
      : result.issues.map((issue) => `${issue.path}: ${issue.message}`);
  }

  it("accepts a well-formed action and a catalog with none", () => {
    expect(issuesOf({ ...base, actions: [action] })).toEqual([]);
    expect(issuesOf(base)).toEqual([]);
    expect(assertCapabilityCatalog({ ...base, actions: [action] }).actions).toHaveLength(
      1,
    );
  });

  it("refuses an id shared with a capability, an unknown source, and a session key the browser could set", () => {
    const capability = {
      id: "draft.confirm",
      version: "1.0.0",
      purpose: "Read.",
      kind: "query",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      outputSchema: { type: "object" },
      output: { dataTypeId: "draft", shape: "entity" },
      requiredSessionKeys: [],
      sourceIds: ["drafts"],
      policy: { authentication: "public" },
    };
    expect(
      issuesOf({
        ...base,
        dataTypes: [
          {
            id: "draft",
            version: "1",
            description: "d",
            schema: { type: "object" },
            fields: {},
          },
        ],
        capabilities: [capability],
        actions: [action],
      }),
    ).toContainEqual(
      expect.stringMatching(
        /actions\[0\]\.id: Action id "draft.confirm" is also a capability id/,
      ),
    );
    expect(
      issuesOf({ ...base, actions: [{ ...action, sourceIds: ["elsewhere"] }] }),
    ).toContainEqual(expect.stringMatching(/Unknown source "elsewhere"/));
    expect(
      issuesOf({
        ...base,
        actions: [
          {
            ...action,
            inputSchema: {
              type: "object",
              additionalProperties: false,
              properties: { draftId: { type: "string" }, visitorId: { type: "string" } },
            },
          },
        ],
      }),
    ).toContainEqual(expect.stringMatching(/browser-controlled input property/));
  });

  it("requires a closed object input, session auth for permissions, and an explicit confirm flag", () => {
    expect(
      issuesOf({ ...base, actions: [{ ...action, inputSchema: { type: "object" } }] }),
    ).toContainEqual(expect.stringMatching(/must reject additional properties/));
    expect(
      issuesOf({
        ...base,
        actions: [
          {
            ...action,
            policy: {
              authentication: "public",
              confirm: false,
              requiredPermissions: ["x"],
            },
          },
        ],
      }),
    ).toContainEqual(expect.stringMatching(/must use session authentication/));
    expect(
      issuesOf({
        ...base,
        actions: [{ ...action, policy: { authentication: "session" } }],
      }),
    ).toContainEqual(expect.stringMatching(/policy\.confirm/));
    expect(issuesOf({ ...base, actions: [action, action] })).toContainEqual(
      expect.stringMatching(/Duplicate id "draft.confirm"/),
    );
  });
});
