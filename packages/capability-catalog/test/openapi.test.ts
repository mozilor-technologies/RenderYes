import { describe, expect, it } from "vitest";
import {
  compileApprovedOpenApiCatalog,
  createOpenApiCatalogInventory,
  detectOpenApiDocumentDrift,
  draftOpenApiActionSelections,
  hashOpenApiDocument,
  importOpenApiCatalogInventory,
  listOpenApiActionCandidates,
  listOpenApiGetOperations,
  listOpenApiOperations,
  looksSensitiveField,
} from "../src/openapi.js";
import { OperationClassificationResultSchema } from "../src/operation-effect.js";

describe("OpenAPI onboarding smoke test", () => {
  it("imports only the explicitly approved GET capability and fields", () => {
    const result = importOpenApiCatalogInventory({
      document: {
        openapi: "3.1.0",
        info: { title: "Products", version: "1.0.0" },
        paths: {
          "/products": {
            get: {
              operationId: "listProducts",
              parameters: [
                {
                  name: "maximumStock",
                  in: "query",
                  schema: { type: "integer", minimum: 0 },
                },
              ],
              responses: {
                "200": {
                  description: "Products",
                  content: {
                    "application/json": {
                      schema: {
                        type: "array",
                        items: {
                          type: "object",
                          additionalProperties: false,
                          properties: {
                            id: { type: "string" },
                            name: { type: "string" },
                            stock: { type: "integer" },
                            internalCost: { type: "number" },
                          },
                          required: ["id", "name", "stock"],
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      catalog: {
        id: "approved-products",
        version: "1.0.0",
        description: "Approved product API capabilities.",
      },
      source: { id: "product-api", label: "Product API" },
      operations: [
        {
          operationId: "listProducts",
          capabilityId: "products.search",
          dataTypeId: "product",
          matchKey: "id",
          resultShape: "collection",
          contentParameters: ["maximumStock"],
          exposeFields: ["id", "name", "stock"],
          // Required now, with no default. This selection used to omit it and
          // compile to `authentication: "public"`, which skipped both the
          // authentication and the permission gate at execution.
          policy: { authentication: "session" },
        },
      ],
    });

    expect(result.catalog.capabilities).toHaveLength(1);
    expect(result.catalog.dataTypes[0]?.fields).not.toHaveProperty("internalCost");
    expect(JSON.stringify(result.plannerManifest)).not.toContain("/products");
    expect(result.bindings.get("products.search")?.path).toBe("/products");
  });
});

describe("OpenAPI semantic-effect discovery", () => {
  const document = {
    openapi: "3.1.0",
    info: { title: "Support", version: "1.0.0" },
    security: [{ bearerAuth: [] }],
    paths: {
      "/health": {
        get: {
          operationId: "health",
          summary: "Service health",
          responses: {
            "200": {
              description: "Health",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { status: { type: "string" } },
                  },
                },
              },
            },
          },
        },
      },
      "/conversation-list": {
        post: {
          operationId: "getConversationList",
          summary: "Get Conversation List",
          description: "Returns filtered support conversations.",
          tags: ["Chat"],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["workspace"],
                  properties: {
                    workspace: { type: "string", description: "Workspace code" },
                    search: { type: "string" },
                    page: { type: "integer", default: 1 },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Conversations",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      items: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: { ticket_id: { type: "string" } },
                        },
                      },
                      total: { type: "integer" },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/ticket-update": {
        post: {
          operationId: "updateTicket",
          summary: "Update ticket",
          "x-renderyes-effect": "action",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { status: { type: "string" } },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Updated ticket",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { id: { type: "string" } },
                  },
                },
              },
            },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer" },
      },
    },
  };

  it("discovers typed POST operations without granting or classifying them", () => {
    const operations = listOpenApiOperations(document);
    expect(
      operations.map((operation) => `${operation.method}:${operation.path}`),
    ).toEqual(["get:/health", "post:/conversation-list", "post:/ticket-update"]);

    const conversationList = operations[1]!;
    expect(conversationList.support.status).toBe("supported");
    expect(conversationList.explicitEffect).toBeUndefined();
    expect(conversationList.classificationInput).toMatchObject({
      operationKey: "post:/conversation-list",
      protocol: "openapi",
      coordinate: "POST /conversation-list",
      operationName: "getConversationList",
      summary: "Get Conversation List",
      tags: ["Chat"],
      security: [{ bearerAuth: [] }],
      inputShape: {
        requestBody: {
          required: true,
          schema: {
            type: "object",
            required: ["workspace"],
            properties: {
              workspace: { type: "string", description: "Workspace code" },
              search: { type: "string" },
              page: { type: "integer", default: 1 },
            },
          },
        },
      },
    });
    // Discovery supplies evidence only. It deliberately does not invent an
    // effect or an executable capability.
    expect(conversationList.classificationInput.explicitEffect).toBeUndefined();
    expect(conversationList).not.toHaveProperty("capabilityId");
  });

  it("honors an explicit publisher effect annotation as highest-priority metadata", () => {
    const update = listOpenApiOperations(document).find(
      (operation) => operation.path === "/ticket-update",
    );
    expect(update?.explicitEffect).toBe("state-changing-action");
    expect(update?.classificationInput.explicitEffect).toBe("state-changing-action");
  });

  it("keeps the old GET-only discovery API backward compatible", () => {
    expect(listOpenApiGetOperations(document).map((operation) => operation.path)).toEqual(
      ["/health"],
    );
  });

  it("compiles a reviewed read-only POST with a constrained JSON body binding", () => {
    const draft = createOpenApiCatalogInventory({
      document,
      catalog: {
        id: "support-reads",
        version: "1.0.0",
        description: "Approved support reads.",
      },
      source: { id: "support-api", label: "Support API" },
      operations: [
        {
          operationId: "getConversationList",
          method: "post",
          capabilityId: "conversations.list",
          purpose: "List support conversations using approved search filters.",
          dataTypeId: "ConversationList",
          resultShape: "search-results",
        },
      ],
    });
    const compiled = compileApprovedOpenApiCatalog(document, draft, {
      schemaVersion: "1.0",
      reviewSourceHash: draft.reviewSourceHash,
      operations: [
        {
          capabilityId: "conversations.list",
          approvedVisitorParameters: ["body.workspace", "body.search"],
          approvedOutputFields: ["ticket_id"],
          // The reviewer's access decision now lives in the approval artifact
          // itself, so an approval that records which fields were approved but
          // not who may read them no longer validates.
          policy: { authentication: "session" },
        },
      ],
    });

    expect(compiled.bindings.get("conversations.list")).toMatchObject({
      method: "POST",
      path: "/conversation-list",
      contentParameters: [],
      bodyParameters: ["workspace", "search"],
    });
    expect(compiled.catalog.capabilities[0]?.inputSchema).toMatchObject({
      required: ["workspace"],
      properties: { workspace: { type: "string" }, search: { type: "string" } },
    });
  });

  it("rejects a read-only POST when a required JSON body field is not approved", () => {
    const draft = createOpenApiCatalogInventory({
      document,
      catalog: {
        id: "support-reads",
        version: "1.0.0",
        description: "Approved support reads.",
      },
      source: { id: "support-api", label: "Support API" },
      operations: [
        {
          operationId: "getConversationList",
          method: "post",
          capabilityId: "conversations.list",
          dataTypeId: "ConversationList",
          resultShape: "search-results",
        },
      ],
    });
    expect(() =>
      compileApprovedOpenApiCatalog(document, draft, {
        schemaVersion: "1.0",
        reviewSourceHash: draft.reviewSourceHash,
        operations: [
          {
            capabilityId: "conversations.list",
            approvedVisitorParameters: ["body.search"],
            approvedOutputFields: ["ticket_id"],
            policy: { authentication: "session" },
          },
        ],
      }),
    ).toThrow("Required JSON body parameter(s) must be approved");
  });

  it("rejects malformed model classifications at the shared contract boundary", () => {
    expect(() =>
      OperationClassificationResultSchema.parse({
        operationKey: "post:/conversation-list",
        effect: "read-only-query",
        confidence: 2,
        reason: "Looks like a read",
        riskSignals: [],
      }),
    ).toThrow();
  });
});

describe("OpenAPI description drift", () => {
  const productsDocument = {
    openapi: "3.1.0",
    info: { title: "Products", version: "1.0.0" },
    paths: {
      "/products": {
        get: {
          operationId: "listProducts",
          responses: {
            "200": {
              description: "Products",
              content: {
                "application/json": {
                  schema: {
                    type: "array",
                    items: {
                      type: "object",
                      additionalProperties: false,
                      properties: { id: { type: "string" }, name: { type: "string" } },
                      required: ["id", "name"],
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };

  function approve(document: unknown) {
    return importOpenApiCatalogInventory({
      document,
      catalog: { id: "products", version: "1.0.0", description: "Products." },
      source: { id: "product-api", label: "Product API" },
      operations: [
        {
          operationId: "listProducts",
          capabilityId: "products.list",
          dataTypeId: "product",
          matchKey: "id",
          resultShape: "collection",
          contentParameters: [],
          exposeFields: ["id", "name"],
          policy: { authentication: "session" },
        },
      ],
    });
  }

  it("records the description hash on every binding", () => {
    const draft = approve(productsDocument);
    const binding = draft.bindings.get("products.list");
    expect(binding?.documentHash).toBeTypeOf("string");
    expect(binding?.documentHash).toBe(hashOpenApiDocument(productsDocument));
  });

  it("reports nothing when the description has not moved, key order aside", () => {
    const draft = approve(productsDocument);
    expect(
      detectOpenApiDocumentDrift([...draft.bindings.values()], productsDocument),
    ).toEqual([]);

    // Canonicalised, so a re-serialised document is not drift. Without this a
    // host whose description round-trips through a formatter would be told every
    // capability had changed, and would stop believing the check.
    const reordered = {
      paths: productsDocument.paths,
      info: productsDocument.info,
      openapi: productsDocument.openapi,
    };
    expect(detectOpenApiDocumentDrift([...draft.bindings.values()], reordered)).toEqual(
      [],
    );
  });

  it("reports the affected capability when the description changes", () => {
    const draft = approve(productsDocument);
    // A field turning optional: still a valid response shape, so the per-request
    // output validation would not notice, which is the gap this closes.
    const moved = structuredClone(productsDocument);
    moved.paths["/products"].get.responses["200"].content[
      "application/json"
    ].schema.items.required = ["id"];

    const drift = detectOpenApiDocumentDrift([...draft.bindings.values()], moved);
    expect(drift).toHaveLength(1);
    expect(drift[0]?.capabilityId).toBe("products.list");
    expect(drift[0]?.approvedDocumentHash).toBe(hashOpenApiDocument(productsDocument));
    expect(drift[0]?.currentDocumentHash).toBe(hashOpenApiDocument(moved));
    expect(drift[0]?.approvedDocumentHash).not.toBe(drift[0]?.currentDocumentHash);
  });
});

describe("OpenAPI actions bound from the same review", () => {
  const hotelDocument = {
    openapi: "3.1.0",
    info: { title: "Hotel", version: "1.0.0" },
    servers: [{ url: "https://api.hotel.test" }],
    paths: {
      "/rooms": {
        get: {
          operationId: "listRooms",
          responses: {
            "200": {
              description: "Rooms",
              content: {
                "application/json": {
                  schema: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: { id: { type: "string" }, name: { type: "string" } },
                      required: ["id", "name"],
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/rooms/{roomId}/book": {
        post: {
          operationId: "bookRoom",
          summary: "Book this room for the signed-in guest.",
          parameters: [
            { name: "roomId", in: "path", required: true, schema: { type: "string" } },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    nights: { type: "integer", minimum: 1 },
                    promoCode: { type: "string" },
                  },
                  required: ["nights"],
                },
              },
            },
          },
          responses: {
            "201": {
              description: "Booked",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      bookingId: { type: "string" },
                      total: { type: "number" },
                      internalMargin: { type: "number" },
                    },
                    required: ["bookingId", "total"],
                  },
                },
              },
            },
          },
        },
      },
      "/bookings/{bookingId}": {
        delete: {
          operationId: "cancelBooking",
          summary: "Cancel a booking.",
          parameters: [
            { name: "bookingId", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: { "204": { description: "Cancelled" } },
        },
      },
    },
  };
  const catalog = {
    id: "hotel",
    version: "1.0.0",
    description: "Hotel reads and writes.",
  };
  const source = { id: "hotel-api", label: "Hotel API" };
  const reads = [
    {
      operationId: "listRooms",
      capabilityId: "rooms.list",
      dataTypeId: "room",
      resultShape: "collection" as const,
    },
  ];

  it("compiles a reviewed POST into an action descriptor and a server-side binding", () => {
    const inventory = createOpenApiCatalogInventory({
      document: hotelDocument,
      catalog,
      source,
      operations: reads,
      actions: [
        {
          operationId: "bookRoom",
          actionId: "rooms.book",
          requiredSessionKeys: ["guestId"],
        },
        { operationId: "cancelBooking", actionId: "bookings.cancel" },
      ],
    });
    expect(inventory.actions?.map((action) => action.method)).toEqual(["POST", "DELETE"]);
    expect(inventory.actions?.[0]?.availableVisitorParameters.map((p) => p.id)).toEqual([
      "roomId",
      "body.nights",
      "body.promoCode",
    ]);
    expect(inventory.actions?.[1]?.availableOutputFields).toEqual([]);

    const compiled = compileApprovedOpenApiCatalog(hotelDocument, inventory, {
      schemaVersion: "1.0",
      reviewSourceHash: inventory.reviewSourceHash,
      operations: [
        {
          capabilityId: "rooms.list",
          approvedVisitorParameters: [],
          approvedOutputFields: ["id", "name"],
          policy: { authentication: "public" },
        },
      ],
      actions: [
        {
          actionId: "rooms.book",
          approvedVisitorParameters: ["roomId", "body.nights"],
          approvedOutputFields: ["bookingId", "total"],
          policy: { authentication: "session", confirm: true },
        },
        {
          actionId: "bookings.cancel",
          approvedVisitorParameters: ["bookingId"],
          approvedOutputFields: [],
          policy: {
            authentication: "session",
            confirm: true,
            requiredPermissions: ["guest"],
          },
        },
      ],
    });

    expect(compiled.catalog.actions).toHaveLength(2);
    const book = compiled.catalog.actions?.[0];
    expect(book).toMatchObject({
      id: "rooms.book",
      kind: "action",
      purpose: "Book this room for the signed-in guest.",
      requiredSessionKeys: ["guestId"],
      sourceIds: ["hotel-api"],
      policy: { authentication: "session", confirm: true },
    });
    // Only the approved parameters, and the required body field is enforced.
    expect(book?.inputSchema).toMatchObject({
      additionalProperties: false,
      properties: { roomId: { type: "string" }, nights: { type: "integer" } },
    });
    expect(book?.inputSchema.properties).not.toHaveProperty("promoCode");
    // Only the approved response fields, closed.
    expect(book?.outputSchema).toMatchObject({
      additionalProperties: false,
      properties: { bookingId: { type: "string" }, total: { type: "number" } },
    });
    expect(book?.outputSchema.properties).not.toHaveProperty("internalMargin");
    // A 204 is the empty object.
    expect(compiled.catalog.actions?.[1]?.outputSchema).toEqual({
      type: "object",
      properties: {},
      additionalProperties: false,
    });

    expect(compiled.actionBindings.get("rooms.book")).toMatchObject({
      method: "POST",
      path: "/rooms/{roomId}/book",
      serverUrl: "https://api.hotel.test",
      contentParameters: ["roomId"],
      bodyParameters: ["nights"],
      exposeFields: ["bookingId", "total"],
    });
    expect(compiled.actionBindings.get("bookings.cancel")).toMatchObject({
      method: "DELETE",
      bodyParameters: [],
    });
    // Never in the planner's view.
    expect(JSON.stringify(compiled.plannerManifest)).not.toContain("rooms.book");
  });

  it("keeps the review hash and catalog hash unchanged when no actions are named", () => {
    const before = createOpenApiCatalogInventory({
      document: hotelDocument,
      catalog,
      source,
      operations: reads,
    });
    const withEmpty = createOpenApiCatalogInventory({
      document: hotelDocument,
      catalog,
      source,
      operations: reads,
      actions: [],
    });
    expect(withEmpty.reviewSourceHash).toBe(before.reviewSourceHash);
    expect(withEmpty).not.toHaveProperty("actions");
    const compiled = compileApprovedOpenApiCatalog(hotelDocument, before, {
      schemaVersion: "1.0",
      reviewSourceHash: before.reviewSourceHash,
      operations: [
        {
          capabilityId: "rooms.list",
          approvedVisitorParameters: [],
          approvedOutputFields: ["id"],
          policy: { authentication: "public" },
        },
      ],
    });
    expect(compiled.catalog).not.toHaveProperty("actions");
    expect(compiled.actionBindings.size).toBe(0);
  });

  it("refuses a named action the decisions say nothing about, or decide without confirm", () => {
    const inventory = createOpenApiCatalogInventory({
      document: hotelDocument,
      catalog,
      source,
      operations: reads,
      actions: [{ operationId: "bookRoom", actionId: "rooms.book" }],
    });
    const readDecision = {
      capabilityId: "rooms.list",
      approvedVisitorParameters: [],
      approvedOutputFields: ["id"],
      policy: { authentication: "public" as const },
    };
    expect(() =>
      compileApprovedOpenApiCatalog(hotelDocument, inventory, {
        schemaVersion: "1.0",
        reviewSourceHash: inventory.reviewSourceHash,
        operations: [readDecision],
      }),
    ).toThrow(/exactly one selection for action "rooms.book"/);
    expect(() =>
      compileApprovedOpenApiCatalog(hotelDocument, inventory, {
        schemaVersion: "1.0",
        reviewSourceHash: inventory.reviewSourceHash,
        operations: [readDecision],
        actions: [
          {
            actionId: "rooms.book",
            approvedVisitorParameters: ["roomId", "body.nights"],
            approvedOutputFields: [],
            policy: { authentication: "session" } as never,
          },
        ],
      }),
    ).toThrow();
    // Naming an action changes the review hash, so stale decisions do not bind.
    const without = createOpenApiCatalogInventory({
      document: hotelDocument,
      catalog,
      source,
      operations: reads,
    });
    expect(without.reviewSourceHash).not.toBe(inventory.reviewSourceHash);
  });

  it("lists state-changing candidates and drafts selections only for those the classifier confirms", () => {
    const candidates = listOpenApiActionCandidates(hotelDocument);
    expect(
      candidates.map((candidate) => `${candidate.method} ${candidate.path}`),
    ).toEqual(["post /rooms/{roomId}/book", "delete /bookings/{bookingId}"]);
    expect(candidates[1]?.classificationInput).not.toHaveProperty("outputShape");

    const drafts = draftOpenApiActionSelections({
      candidates,
      classifications: [
        { operationKey: "post:/rooms/{roomId}/book", effect: "state-changing-action" },
        { operationKey: "delete:/bookings/{bookingId}", effect: "ambiguous" },
      ],
    });
    expect(drafts).toEqual([
      {
        actionId: "bookRoom",
        operationId: "bookRoom",
        method: "post",
        purpose: "Book this room for the signed-in guest.",
      },
    ]);
  });
});

describe("OpenAPI paging declared at review", () => {
  const document = {
    openapi: "3.1.0",
    info: { title: "Shop", version: "1.0.0" },
    paths: {
      "/products": {
        get: {
          operationId: "listProducts",
          summary: "List products",
          parameters: [
            { name: "category", in: "query", schema: { type: "string" } },
            { name: "page", in: "query", schema: { type: "integer" } },
            { name: "per_page", in: "query", schema: { type: "integer" } },
          ],
          responses: {
            "200": {
              description: "A page of products",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      items: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: {
                            sku: { type: "string" },
                            name: { type: "string" },
                          },
                        },
                      },
                      hasMore: { type: "boolean" },
                      total: { type: "integer" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
  const inventory = () =>
    createOpenApiCatalogInventory({
      document,
      catalog: { id: "shop", version: "1.0.0", description: "Products." },
      source: { id: "shop-api", label: "Shop API" },
      operations: [
        {
          operationId: "listProducts",
          capabilityId: "products.list",
          purpose: "List products.",
          dataTypeId: "Product",
          resultShape: "collection",
        },
      ],
    });

  it("hints at the parameters and response fields that look like paging, and reviews the rows, not the envelope", () => {
    const draft = inventory();
    expect(draft.operations[0]?.pagingHints).toEqual({
      parameters: ["page", "per_page"],
      responseFields: ["items", "hasMore", "total"],
    });
    expect(draft.operations[0]?.availableOutputFields.map((field) => field.id)).toEqual([
      "sku",
      "name",
    ]);
  });

  it("carries the reviewer's paging decision into the binding, and keeps the hash without one", () => {
    const draft = inventory();
    const decide = (paging?: Record<string, unknown>) =>
      compileApprovedOpenApiCatalog(document, draft, {
        schemaVersion: "1.0",
        reviewSourceHash: draft.reviewSourceHash,
        operations: [
          {
            capabilityId: "products.list",
            approvedVisitorParameters: ["category"],
            approvedOutputFields: ["sku", "name"],
            policy: { authentication: "public" },
            ...(paging ? { paging } : {}),
          },
        ],
      });
    const paged = decide({
      style: "page",
      pageParameter: "page",
      sizeParameter: "per_page",
      pageSize: 50,
      itemsPath: "items",
      hasMorePath: "hasMore",
    });
    expect(paged.bindings.get("products.list")?.paging).toEqual({
      style: "page",
      pageParameter: "page",
      sizeParameter: "per_page",
      pageSize: 50,
      itemsPath: "items",
      hasMorePath: "hasMore",
    });
    // The page parameters are the runtime's, never the planner's.
    expect(paged.bindings.get("products.list")?.contentParameters).toEqual(["category"]);
    expect(
      Object.keys(paged.catalog.capabilities[0]!.inputSchema.properties as object),
    ).toEqual(["category"]);

    const plain = decide();
    expect(plain.bindings.get("products.list")?.paging).toBeUndefined();
    expect(() =>
      decide({ style: "cursor", cursorParameter: "after" } as Record<string, unknown>),
    ).toThrow();
  });
});

describe("letting a model read an operation, decided in the review", () => {
  const document = {
    openapi: "3.1.0",
    info: { title: "Orders", version: "1.0.0" },
    paths: {
      "/orders": {
        get: {
          operationId: "listOrders",
          summary: "The signed-in customer's orders.",
          responses: {
            "200": {
              description: "Orders",
              content: {
                "application/json": {
                  schema: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        orderId: { type: "string" },
                        item: { type: "string" },
                        total: { type: "number" },
                        description: { type: "string" },
                        shippingMethod: { type: "string" },
                        contactEmail: { type: "string" },
                        delivery_phone: { type: "string" },
                        visitorIp: { type: "string" },
                        contact: { type: "string", format: "email" },
                        apiKey: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/orders/latest": {
        get: {
          operationId: "latestOrder",
          summary: "The customer's latest order.",
          responses: {
            "200": {
              description: "Order",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      orderId: { type: "string" },
                      item: { type: "string" },
                      total: { type: "number" },
                      delivery_phone: { type: "string" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
  const options = {
    document,
    catalog: { id: "shop", version: "1.0.0", description: "A shop's orders." },
    source: { id: "shop-api", label: "Shop API" },
    operations: [
      {
        operationId: "listOrders",
        capabilityId: "orders.list",
        dataTypeId: "Order",
        dataTypeDescription: "One order.",
        resultShape: "collection" as const,
        requiredSessionKeys: ["customerId"],
      },
      {
        operationId: "latestOrder",
        capabilityId: "orders.latest",
        dataTypeId: "Order",
        dataTypeDescription: "One order.",
        resultShape: "entity" as const,
        requiredSessionKeys: ["customerId"],
      },
    ],
  };
  const inventory = createOpenApiCatalogInventory(options);
  const fields = ["orderId", "item", "total", "delivery_phone"];
  const decisions = (
    list: Record<string, unknown> = {},
    latest: Record<string, unknown> = {},
  ) => ({
    schemaVersion: "1.0",
    reviewSourceHash: inventory.reviewSourceHash,
    operations: [
      {
        capabilityId: "orders.list",
        approvedVisitorParameters: [],
        approvedOutputFields: fields,
        policy: { authentication: "session" },
        ...list,
      },
      {
        capabilityId: "orders.latest",
        approvedVisitorParameters: [],
        approvedOutputFields: fields,
        policy: { authentication: "session" },
        ...latest,
      },
    ],
  });
  const order = (compiled: ReturnType<typeof compileApprovedOpenApiCatalog>) =>
    compiled.catalog.dataTypes.find((type) => type.id === "Order")!;
  const capability = (
    compiled: ReturnType<typeof compileApprovedOpenApiCatalog>,
    id: string,
  ) => compiled.catalog.capabilities.find((entry) => entry.id === id)!;

  it("suggests the fields that look personal or secret, by whole word and by format", () => {
    const suggested = inventory.operations[0]!.availableOutputFields.filter(
      (field) => field.suggestSensitive,
    ).map((field) => field.id);
    expect(suggested).toEqual([
      "contactEmail",
      "delivery_phone",
      "visitorIp",
      "contact",
      "apiKey",
    ]);
    // `description` and `shippingMethod` contain "ip"; neither is an IP address.
    expect(looksSensitiveField("description", {})).toBe(false);
    expect(looksSensitiveField("shippingMethod", {})).toBe(false);
    expect(looksSensitiveField("ip", {})).toBe(true);
    expect(looksSensitiveField("billing-address", {})).toBe(true);
    expect(looksSensitiveField("dateOfBirth", {})).toBe(true);
    expect(looksSensitiveField("note", { format: "ipv4" })).toBe(true);
    expect(looksSensitiveField("clientIPv4", {})).toBe(true);
    expect(looksSensitiveField("IPAddress", {})).toBe(true);
    expect(looksSensitiveField("first_name", {})).toBe(true);
    expect(looksSensitiveField("name", {})).toBe(false);
  });

  it("a review that says nothing leaves every operation unreadable by a model, and compiles as before", () => {
    const compiled = compileApprovedOpenApiCatalog(document, inventory, decisions());
    for (const entry of compiled.catalog.capabilities) {
      expect(entry.policy.modelReadable).toBeUndefined();
    }
    expect(JSON.stringify(compiled.catalog)).not.toContain("sensitive");
    expect(JSON.stringify(compiled.catalog)).not.toContain("modelReadable");
  });

  it("carries the reviewer's modelReadable and sensitiveFields into the catalog", () => {
    const compiled = compileApprovedOpenApiCatalog(
      document,
      inventory,
      decisions({
        policy: { authentication: "session", modelReadable: { maximumRows: 50 } },
        sensitiveFields: ["delivery_phone"],
      }),
    );
    expect(capability(compiled, "orders.list").policy.modelReadable).toEqual({
      maximumRows: 50,
    });
    // Only the operation the reviewer switched on.
    expect(capability(compiled, "orders.latest").policy.modelReadable).toBeUndefined();
    expect(order(compiled).fields.delivery_phone!.sensitive).toBe(true);
    expect(order(compiled).fields.total!.sensitive).toBeUndefined();
    expect(compiled.issues.filter((issue) => issue.path.endsWith(".sensitive"))).toEqual([]);
  });

  it("a field one operation calls sensitive is sensitive on the data type they share, whichever comes first", () => {
    const second = compileApprovedOpenApiCatalog(
      document,
      inventory,
      decisions({}, { sensitiveFields: ["delivery_phone"] }),
    );
    expect(order(second).fields.delivery_phone!.sensitive).toBe(true);
  });

  it("does not write the mark into the fields object a caller passed in", () => {
    const shared = {
      orderId: { label: "Order", semanticType: "identifier" as const },
      delivery_phone: { label: "Phone", semanticType: "text" as const },
    };
    const policy = { authentication: "session" as const };
    const imported = importOpenApiCatalogInventory({
      ...options,
      operations: [
        {
          ...options.operations[0]!,
          contentParameters: [],
          exposeFields: ["orderId", "delivery_phone"],
          fields: shared,
          policy,
        },
        {
          ...options.operations[1]!,
          contentParameters: [],
          exposeFields: ["orderId", "delivery_phone"],
          fields: shared,
          sensitiveFields: ["delivery_phone"],
          policy,
        },
      ],
    });
    expect(
      imported.catalog.dataTypes.find((type) => type.id === "Order")!.fields
        .delivery_phone!.sensitive,
    ).toBe(true);
    expect(shared.delivery_phone).toEqual({ label: "Phone", semanticType: "text" });
    expect(() =>
      importOpenApiCatalogInventory({
        ...options,
        operations: [
          {
            ...options.operations[0]!,
            contentParameters: [],
            exposeFields: ["orderId"],
            sensitiveFields: ["delivery_phone"],
            policy,
          },
        ],
      }),
    ).toThrow(/not one of its exposed fields/);
  });

  it("warns when a model may read an operation and a personal-looking field is left unmarked", () => {
    const compiled = compileApprovedOpenApiCatalog(
      document,
      inventory,
      decisions({ policy: { authentication: "session", modelReadable: {} } }),
    );
    const warnings = compiled.issues.filter((issue) => issue.path.endsWith(".sensitive"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      severity: "warning",
      path: "operations.orders.list.fields.delivery_phone.sensitive",
    });
    // Not for an operation no model may read.
    expect(
      compileApprovedOpenApiCatalog(document, inventory, decisions()).issues.filter(
        (issue) => issue.path.endsWith(".sensitive"),
      ),
    ).toEqual([]);
  });

  it("refuses a sensitive mark on a field that was not approved, or named twice", () => {
    expect(() =>
      compileApprovedOpenApiCatalog(
        document,
        inventory,
        decisions({ sensitiveFields: ["visitorIp"] }),
      ),
    ).toThrow(/sensitive field/);
    expect(() =>
      compileApprovedOpenApiCatalog(
        document,
        inventory,
        decisions({ sensitiveFields: ["delivery_phone", "delivery_phone"] }),
      ),
    ).toThrow(/sensitive field/);
    expect(() =>
      compileApprovedOpenApiCatalog(
        document,
        inventory,
        decisions({ policy: { authentication: "session", modelReadable: { maximumRows: 0 } } }),
      ),
    ).toThrow();
  });
});
