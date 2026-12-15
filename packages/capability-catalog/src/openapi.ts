import { z } from "zod";
import {
  assertCapabilityCatalog,
  createPlannerManifest,
  defaultSupportsForApprovedFields,
  type PlannerManifest,
} from "./compile.js";
import { canonicalize, hashContent } from "./hash.js";
import { ActionPolicySchema, CapabilityPolicySchema } from "./schema.js";
import type {
  ActionDescriptor,
  ActionPolicy,
  CapabilityCatalog,
  CapabilityPolicy,
  CapabilitySupport,
  DataTypeDescriptor,
  FieldDescriptor,
  JsonSchema,
  RelationshipDescriptor,
  ResultShape,
  SourceDescriptor,
} from "./schema.js";
import {
  inferSemanticType as inferSharedSemanticType,
  type SemanticValueKind,
} from "./semantic-type.js";
import type {
  OperationClassificationInput,
  OperationEffect,
  ResolvedOperationClassification,
} from "./operation-effect.js";

type UnknownRecord = Record<string, unknown>;

/**
 * How an operation's collection is paged, so the runtime can follow pages.
 *
 * Declared at review, never read by the planner: the parameters named here
 * are the runtime's to write, in addition to the visitor parameters the
 * review approved, and they are never offered as plan inputs. Every path is
 * a top-level property name of the response body.
 *
 * - `offset`: the upstream takes a row offset (`offsetParameter`) and
 *   optionally a page size (`sizeParameter`).
 * - `page`: the upstream takes a page number (`pageParameter`), counted from
 *   `firstPage` (1 unless said otherwise), and optionally a page size.
 * - `cursor`: the upstream takes an opaque cursor (`cursorParameter`) that
 *   its previous response carried at `nextCursorPath`; a missing or null
 *   cursor means the last page.
 *
 * `itemsPath` names the property holding the rows when the response is an
 * envelope (`{ items: [...], total }`); absent, the body itself is the list.
 * `hasMorePath` names a boolean saying whether another page exists; absent,
 * a page shorter than the page size is taken to be the last. `pageSize` is
 * sent through `sizeParameter` when one is declared, and is otherwise the
 * size the upstream is assumed to return.
 */
const pagingCommon = {
  sizeParameter: z.string().min(1).optional(),
  pageSize: z.number().int().positive().optional(),
  itemsPath: z.string().min(1).optional(),
  hasMorePath: z.string().min(1).optional(),
};
export const OpenApiPagingSchema = z.discriminatedUnion("style", [
  z.strictObject({
    style: z.literal("offset"),
    offsetParameter: z.string().min(1),
    ...pagingCommon,
  }),
  z.strictObject({
    style: z.literal("page"),
    pageParameter: z.string().min(1),
    firstPage: z.number().int().nonnegative().optional(),
    ...pagingCommon,
  }),
  z.strictObject({
    style: z.literal("cursor"),
    cursorParameter: z.string().min(1),
    nextCursorPath: z.string().min(1),
    ...pagingCommon,
  }),
]);
export type OpenApiPaging = z.infer<typeof OpenApiPagingSchema>;

/** Parameter names that usually select or size a page. A hint for the reviewer, never a decision. */
const PAGING_PARAMETER_NAMES =
  /^(page|page_?number|page_?index|offset|skip|start|cursor|after|next|limit|per_?page|page_?size|size|count|max_?results|top)$/i;
/** Response envelope fields that usually say how a collection continues. */
const PAGING_RESPONSE_FIELDS =
  /^(next|next_?cursor|next_?page|next_?token|has_?more|has_?next(_?page)?|total|total_?count|total_?pages|items|results|data|cursor|page|offset)$/i;

function pagingHintsFor(
  located: LocatedOperation,
  document: UnknownRecord,
  rawOutputSchema: JsonSchema,
): { parameters: string[]; responseFields: string[] } | undefined {
  const parameters = reviewParametersFor(located, document)
    .map((parameter) => parameter.transportName)
    .filter((name) => PAGING_PARAMETER_NAMES.test(name));
  const responseFields = isRecord(rawOutputSchema.properties)
    ? Object.keys(rawOutputSchema.properties).filter((name) =>
        PAGING_RESPONSE_FIELDS.test(name),
      )
    : [];
  if (parameters.length === 0 && responseFields.length === 0) return undefined;
  return { parameters, responseFields };
}

export interface OpenApiOperationSelection {
  /** Preferred stable selector. */
  operationId?: string;
  /** Fallback selector for documents that do not define operationId. */
  path?: string;
  method?: "get" | "post";
  capabilityId: string;
  purpose?: string;
  version?: string;
  dataTypeId: string;
  dataTypeVersion?: string;
  dataTypeDescription?: string;
  /** Stable approved output field for deterministic set composition. */
  matchKey?: string;
  resultShape: ResultShape;
  /** Planner-controlled query/path parameters approved by the host. */
  contentParameters: readonly string[];
  /**
   * Top-level JSON request-body properties approved as planner-controlled
   * inputs. These are kept separate from URL parameters so the server can
   * construct a POST body deterministically.
   */
  bodyParameters?: readonly string[];
  /** Top-level response fields approved for generated views. */
  exposeFields: readonly string[];
  fields?: Record<string, FieldDescriptor>;
  /**
   * Approved fields a model must never be sent, whatever `policy.modelReadable`
   * says: each becomes `sensitive: true` on the data type. A data type shared
   * by several operations is sensitive wherever any of them says so.
   */
  sensitiveFields?: readonly string[];
  supports?: CapabilitySupport;
  policy: OpenApiOperationPolicy;
  requiredSessionKeys?: readonly string[];
  /** How the collection is paged, so the runtime follows pages. See `OpenApiPaging`. */
  paging?: OpenApiPaging;
}

/**
 * Host policy for one approved OpenAPI operation.
 *
 * `authentication` is required and has no default, which is the whole point of
 * this type existing. The selection used to carry `policy?: Partial<...>` —
 * optional *and* partial — and compilation fell back to `"public"`. At execution
 * the gate tests `authentication === "session"` and iterates
 * `requiredPermissions ?? []`, so a defaulted `"public"` skipped both checks: a
 * capability nobody had decided about behaved exactly like one deliberately
 * opened, and no reviewer was ever shown the question.
 *
 * The GraphQL importer has always required it — `CuratedGraphQlCatalogPolicy`
 * declares `authentication` non-optional and its compiler consumes the field
 * with no fallback. This is that discipline, not a REST-shaped invention.
 *
 * Every other field stays optional, because each one narrows: omitting
 * `requiredPermissions` grants nothing extra, and omitting `maximumRows` or
 * `timeoutMs` falls back to a bound rather than to no bound.
 */
export interface OpenApiOperationPolicy extends Partial<
  Omit<CapabilityPolicy, "authentication">
> {
  authentication: CapabilityPolicy["authentication"];
  /**
   * Largest age the host will accept for a returned result, in seconds.
   *
   * Not on `CapabilityPolicy`, because it is a transport-level limit rather than
   * part of the canonical catalog — the same reason
   * `CuratedGraphQlCatalogPolicy` carries its own copy. It reaches the runtime
   * through `OpenApiOperationBinding.freshnessMaximumAgeSeconds`.
   */
  freshnessMaximumAgeSeconds?: number;
}

export interface OpenApiCatalogImportOptions {
  document: unknown;
  catalog: {
    id: string;
    version: string;
    description: string;
  };
  source: SourceDescriptor;
  /**
   * Explicit allow-list. Importing every operation automatically would silently grant the planner
   * capabilities the host did not review.
   */
  operations: readonly OpenApiOperationSelection[];
  relationships?: readonly RelationshipDescriptor[];
  /**
   * State-changing operations the host approved as actions. Same allow-list
   * rule as `operations`: nothing in the document becomes an action because it
   * is a POST. Absent or empty, the catalog declares no actions and its hash
   * is unchanged from before actions existed.
   */
  actions?: readonly OpenApiActionSelection[];
}

/** The HTTP methods an action may be bound to. GET is never an action. */
export type OpenApiActionMethod = "post" | "put" | "patch" | "delete";

/**
 * One state-changing OpenAPI operation approved as a catalog action.
 *
 * The mirror of `OpenApiOperationSelection` for writes. It compiles to an
 * `ActionDescriptor` the catalog publishes and an `OpenApiActionBinding` the
 * server keeps, so a host whose API is already described needs no
 * `defineAction` in code: the review decides which fields a visitor may send,
 * who may press it, and whether a confirmation comes first, and the binding
 * becomes the runtime.
 *
 * `policy` is the action policy as published — `confirm` is required and has
 * no default, for the same reason `authentication` has none on reads: a write
 * nobody decided about must not behave like one somebody opened.
 */
export interface OpenApiActionSelection {
  operationId?: string;
  path?: string;
  method?: OpenApiActionMethod;
  actionId: string;
  purpose?: string;
  version?: string;
  /** Query/path parameters a pressing component may send. */
  contentParameters: readonly string[];
  /** Top-level JSON request-body properties a pressing component may send. */
  bodyParameters?: readonly string[];
  /**
   * Top-level fields of the success response returned to the browser. Empty
   * when the operation answers with no body (204) or nothing should go back.
   */
  exposeFields: readonly string[];
  requiredSessionKeys?: readonly string[];
  policy: ActionPolicy;
}

/** What a host names before the review decides parameters, fields and policy. */
export type OpenApiActionReviewSelection = Omit<
  OpenApiActionSelection,
  "contentParameters" | "bodyParameters" | "exposeFields" | "policy"
>;

/**
 * Server-side binding for one approved action. Never reaches a browser or a
 * model. Same drift rule as `OpenApiOperationBinding.documentHash`.
 */
export interface OpenApiActionBinding {
  actionId: string;
  operationId?: string;
  method: "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  serverUrl?: string;
  contentParameters: readonly string[];
  bodyParameters: readonly string[];
  exposeFields: readonly string[];
  documentHash: string;
}

export interface OpenApiInventoryIssue {
  severity: "warning" | "error";
  path: string;
  message: string;
}

export interface OpenApiOperationBinding {
  capabilityId: string;
  operationId?: string;
  method: "GET" | "POST";
  path: string;
  serverUrl?: string;
  contentParameters: readonly string[];
  bodyParameters?: readonly string[];
  exposeFields: readonly string[];
  /**
   * Hash of the OpenAPI description this operation was approved against.
   *
   * The GraphQL binding carries `schemaHash` and its compiler re-hashes the
   * schema on every request, because a GraphQL endpoint can be introspected. A
   * REST API generally cannot: the description is a document the host holds, not
   * something the API serves, so there is nothing to re-hash per request and
   * pretending otherwise would mean either trusting a self-reported version or
   * fetching a document on the hot path.
   *
   * So the check moves to where a description actually exists — see
   * `detectOpenApiDocumentDrift`, which a host runs at boot, in CI, or before
   * republishing. The per-request half of the same guarantee is already covered
   * from the other direction: `validateCapabilityResult` validates every
   * response against the approved output schema, so a contract that moved shows
   * up as a rejected response rather than as silently different data.
   */
  documentHash: string;
  /**
   * Largest age, in seconds, the host will accept for a returned result.
   *
   * Enforced against the age the *upstream* reports — `Last-Modified`, or `Date`
   * less `Age` — not against the moment we fetched. Stamping the fetch time and
   * comparing a limit to it would always pass, which is a check that reads as a
   * guarantee and is not one.
   *
   * Omitted, no freshness limit applies.
   *
   * A limit also cannot be enforced against an upstream that reports no age at
   * all — no `Last-Modified`, no `Date`/`Age`. Those results are accepted rather
   * than refused, because most REST APIs report nothing and refusing would make
   * the option unusable; provenance then carries the fetch time, so the value is
   * "when we asked" rather than a claim about the data. That is a deliberate
   * choice not to fail closed, and the one place on this path where a stated
   * limit can be silently inapplicable.
   */
  freshnessMaximumAgeSeconds?: number;
  /** How to follow pages, when the review declared it. See `OpenApiPaging`. */
  paging?: OpenApiPaging;
}

export interface CompiledOpenApiCatalog {
  catalog: CapabilityCatalog;
  plannerManifest: PlannerManifest;
  bindings: ReadonlyMap<string, OpenApiOperationBinding>;
  /** One per approved action. Empty for a read-only catalog. */
  actionBindings: ReadonlyMap<string, OpenApiActionBinding>;
  issues: OpenApiInventoryIssue[];
}

/**
 * Metadata required to review an explicitly selected OpenAPI operation before it
 * becomes a capability.
 *
 * `policy` is omitted rather than required here: reviewing is the step where a
 * host decides authentication, so demanding the decision as an input to the
 * review would put it before the question is asked. It becomes required on
 * `OpenApiOperationSelection`, at decisions, which is the point the answer has to
 * exist.
 */
export type OpenApiOperationReviewSelection = Omit<
  OpenApiOperationSelection,
  "contentParameters" | "exposeFields" | "fields" | "policy"
>;

export interface OpenApiCatalogReviewOptions {
  document: unknown;
  catalog: OpenApiCatalogImportOptions["catalog"];
  source: SourceDescriptor;
  /** The host must name each candidate operation. There is no whole-document auto-exposure. */
  operations: readonly OpenApiOperationReviewSelection[];
  relationships?: readonly RelationshipDescriptor[];
  /** State-changing operations named for review as actions. See `draftOpenApiActionSelections`. */
  actions?: readonly OpenApiActionReviewSelection[];
}

/**
 * A read-only operation discovered in an OpenAPI document. Discovery is intentionally separate
 * from import: seeing an operation never grants it to a catalog or planner.
 */
export interface OpenApiGetOperation {
  operationId?: string;
  path: string;
  method: "get";
  summary?: string;
  description?: string;
  /** OpenAPI tags are the preferred owner-facing grouping when a source provides them. */
  tags: string[];
  /** Whether Phase 1 can read a JSON success response from this operation. */
  support: {
    status: "supported" | "unsupported";
    reason?: string;
  };
}

/**
 * A GET or POST candidate for semantic-effect classification. This remains a
 * discovery artifact: neither `support` nor a future classifier suggestion is
 * permission to execute it.
 */
export interface OpenApiOperationCandidate {
  operationId?: string;
  path: string;
  method: "get" | "post";
  summary?: string;
  description?: string;
  tags: string[];
  explicitEffect?: OperationEffect;
  classificationInput: OperationClassificationInput;
  classificationIssues: OpenApiInventoryIssue[];
  support: OpenApiGetOperation["support"];
}

export interface OpenApiReviewParameter {
  id: string;
  label: string;
  description?: string;
  location: "query" | "path" | "body";
  /** The planner-safe decisions ID. Body fields use `body.<field>`. */
  transportName: string;
  required: boolean;
}

export interface OpenApiReviewField {
  id: string;
  label: string;
  description?: string;
  semanticType: FieldDescriptor["semanticType"];
  /**
   * The field's name or format looks personal or secret (an email, a phone
   * number, an IP address, a token), so a reviewer letting a model read this
   * operation should mark it sensitive. A hint only: nothing is hidden until
   * the decisions list it in `sensitiveFields`.
   */
  suggestSensitive?: boolean;
}

export interface OpenApiOperationInventory {
  capabilityId: string;
  purpose: string;
  operationId?: string;
  path: string;
  method: "GET" | "POST";
  availableVisitorParameters: OpenApiReviewParameter[];
  serverOnlyKeys: string[];
  availableOutputFields: OpenApiReviewField[];
  /**
   * Parameters and response fields whose names look like paging, for the
   * reviewer deciding a `paging` declaration. A hint only: nothing is
   * followed until the decisions say how.
   */
  pagingHints?: { parameters: string[]; responseFields: string[] };
}

export interface OpenApiActionInventory {
  actionId: string;
  purpose: string;
  operationId?: string;
  path: string;
  method: OpenApiActionBinding["method"];
  availableVisitorParameters: OpenApiReviewParameter[];
  serverOnlyKeys: string[];
  /** Empty when the success response carries no JSON object. */
  availableOutputFields: OpenApiReviewField[];
}

/** Serializable local-review model. It contains source metadata, but no runtime binding or records. */
export interface OpenApiCatalogInventory {
  schemaVersion: "1.0";
  reviewSourceHash: string;
  catalog: OpenApiCatalogImportOptions["catalog"];
  source: SourceDescriptor;
  relationships: readonly RelationshipDescriptor[];
  /** The host-selected operation metadata needed to compile an approved review. */
  operationSelections: readonly OpenApiOperationReviewSelection[];
  operations: OpenApiOperationInventory[];
  /** Optional on inventories written before actions existed; read as empty. */
  actionSelections?: readonly OpenApiActionReviewSelection[];
  actions?: OpenApiActionInventory[];
  issues: OpenApiInventoryIssue[];
}

/** The decisions file a host stores alongside the OpenAPI review configuration. */
export const OpenApiCatalogDecisionsSchema = z.strictObject({
  schemaVersion: z.literal("1.0"),
  reviewSourceHash: z.string().min(1),
  operations: z.array(
    z.strictObject({
      capabilityId: z.string().min(1),
      approvedVisitorParameters: z.array(z.string().min(1)),
      approvedOutputFields: z.array(z.string().min(1)),
      /** Declares or replaces the selection's `paging`; see `OpenApiPaging`. */
      paging: OpenApiPagingSchema.optional(),
      /**
       * Approved output fields a model must never be sent. Each must be one of
       * `approvedOutputFields`. Whether a model may read the operation at all
       * is `policy.modelReadable`, absent unless the reviewer sets it.
       */
      sensitiveFields: z.array(z.string().min(1)).optional(),
      /**
       * The reviewer's access decision, recorded in the artifact.
       *
       * This field did not exist, which is why compilation had to invent one:
       * the decisions file described *which fields* were approved and said
       * nothing about *who may read them*, so `authentication` was defaulted to
       * `"public"` downstream and both the authentication and permission gates
       * were skipped at execution.
       *
       * `CapabilityPolicySchema` already requires `authentication`, so reusing
       * it means a decisions file that omits the decision fails validation instead of
       * acquiring one. Existing decisions files predate this field and will be
       * rejected — deliberately: a decisions file with no recorded access decision is
       * exactly what should not compile.
       */
      policy: CapabilityPolicySchema,
    }),
  ),
  /**
   * The reviewer's decisions on each named action: which parameters a visitor
   * may send, which response fields come back, and the policy — including
   * `confirm`, which has no default. Omitted for a read-only review.
   */
  actions: z
    .array(
      z.strictObject({
        actionId: z.string().min(1),
        approvedVisitorParameters: z.array(z.string().min(1)),
        approvedOutputFields: z.array(z.string().min(1)),
        policy: ActionPolicySchema,
      }),
    )
    .optional(),
});
export type OpenApiCatalogDecisions = z.infer<typeof OpenApiCatalogDecisionsSchema>;

interface LocatedOperation {
  operation: UnknownRecord;
  pathItem: UnknownRecord;
  path: string;
  method: LocatableMethod;
}

type DiscoverableMethod = "get" | "post";
type LocatableMethod = DiscoverableMethod | OpenApiActionMethod;
const ACTION_METHODS: readonly OpenApiActionMethod[] = ["post", "put", "patch", "delete"];

function isRecord(value: unknown): value is UnknownRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertOpenApi3Document(document: unknown): UnknownRecord {
  const parsed = requiredRecord(document, "document");
  if (typeof parsed.openapi !== "string" || !parsed.openapi.startsWith("3.")) {
    throw new Error("Phase 1 supports OpenAPI 3.x documents only");
  }
  return parsed;
}

function explicitEffectFor(operation: UnknownRecord): {
  effect?: OperationEffect;
  issues: OpenApiInventoryIssue[];
} {
  const value = operation["x-renderyes-effect"];
  if (value === undefined) return { issues: [] };
  const normalized =
    value === "query"
      ? "read-only-query"
      : value === "action"
        ? "state-changing-action"
        : value;
  if (
    normalized === "read-only-query" ||
    normalized === "state-changing-action" ||
    normalized === "ambiguous"
  ) {
    return { effect: normalized, issues: [] };
  }
  return {
    issues: [
      {
        severity: "warning",
        path: "x-renderyes-effect",
        message:
          'Expected "query", "action", "read-only-query", "state-changing-action", or "ambiguous"',
      },
    ],
  };
}

function compactSchemaShape(value: unknown, depth = 0): unknown {
  if (!isRecord(value)) return value;
  const summary: UnknownRecord = {};
  for (const key of [
    "type",
    "format",
    "title",
    "description",
    "enum",
    "default",
  ] as const) {
    if (value[key] !== undefined) summary[key] = value[key];
  }
  if (Array.isArray(value.required)) {
    summary.required = value.required.filter(
      (entry): entry is string => typeof entry === "string",
    );
  }
  if (depth < 2 && isRecord(value.properties)) {
    summary.properties = Object.fromEntries(
      Object.entries(value.properties).map(([name, schema]) => [
        name,
        compactSchemaShape(schema, depth + 1),
      ]),
    );
  }
  if (depth < 2 && value.items !== undefined) {
    summary.items = compactSchemaShape(value.items, depth + 1);
  }
  for (const combinator of ["oneOf", "anyOf", "allOf"] as const) {
    if (depth < 2 && Array.isArray(value[combinator])) {
      summary[combinator] = value[combinator].map((entry) =>
        compactSchemaShape(entry, depth + 1),
      );
    }
  }
  return summary;
}

function requestBodyShapeFor(
  located: LocatedOperation,
  document: UnknownRecord,
): { shape?: unknown; unsupportedReason?: string } {
  if (located.operation.requestBody === undefined) return {};
  const requestBody = requiredRecord(
    dereference(located.operation.requestBody, document),
    `request body for ${located.path}`,
  );
  const content = requiredRecord(
    requestBody.content,
    `request body content for ${located.path}`,
  );
  const mediaType =
    content["application/json"] ??
    Object.entries(content).find(([key]) => key.endsWith("+json"))?.[1];
  if (!mediaType) {
    return {
      unsupportedReason:
        "Read-only POST onboarding currently requires a documented JSON request body",
    };
  }
  const media = requiredRecord(mediaType, `JSON request media type for ${located.path}`);
  const schema = dereference(media.schema, document);
  return {
    shape: {
      required: requestBody.required === true,
      schema: compactSchemaShape(schema),
    },
  };
}

/**
 * Returns the full documented JSON request-body schema. Read-only POST
 * onboarding deliberately supports only top-level object bodies in this
 * first slice: it makes every planner input independently reviewable and
 * prevents the runtime from inventing a nested payload shape.
 */
function requestBodySchemaFor(
  located: LocatedOperation,
  document: UnknownRecord,
): { schema?: JsonSchema; required: boolean } {
  if (located.operation.requestBody === undefined) return { required: false };
  const requestBody = requiredRecord(
    dereference(located.operation.requestBody, document),
    `request body for ${located.path}`,
  );
  const content = requiredRecord(
    requestBody.content,
    `request body content for ${located.path}`,
  );
  const mediaType =
    content["application/json"] ??
    Object.entries(content).find(([key]) => key.endsWith("+json"))?.[1];
  if (!mediaType) {
    throw new Error("Read-only POST onboarding requires a documented JSON request body");
  }
  const media = requiredRecord(mediaType, `JSON request media type for ${located.path}`);
  const rawSchema = dereference(media.schema, document);
  const schema = requiredRecord(
    rawSchema,
    `JSON request body schema for ${located.path}`,
  );
  if (schema.type !== "object" || !isRecord(schema.properties)) {
    throw new Error(
      "Read-only POST onboarding currently requires a documented top-level JSON object body",
    );
  }
  return { schema, required: requestBody.required === true };
}

function classificationInputFor(
  located: LocatedOperation,
  document: UnknownRecord,
  explicitEffect: OperationEffect | undefined,
): OperationClassificationInput {
  const parameters = mergedParameters(located, document).map((parameter) => ({
    ...(typeof parameter.name === "string" ? { name: parameter.name } : {}),
    ...(typeof parameter.in === "string" ? { location: parameter.in } : {}),
    required: parameter.required === true,
    ...(typeof parameter.description === "string"
      ? { description: parameter.description }
      : {}),
    schema: compactSchemaShape(dereference(parameter.schema, document)),
  }));
  const requestBody = requestBodyShapeFor(located, document).shape;
  const outputShape = compactSchemaShape(responseSchemaFor(located, document));
  const security = located.operation.security ?? document.security;
  return {
    operationKey: `${located.method}:${located.path}`,
    protocol: "openapi",
    coordinate: `${located.method.toUpperCase()} ${located.path}`,
    ...(typeof located.operation.operationId === "string"
      ? { operationName: located.operation.operationId }
      : {}),
    ...(typeof located.operation.summary === "string"
      ? { summary: located.operation.summary }
      : {}),
    ...(typeof located.operation.description === "string"
      ? { description: located.operation.description }
      : {}),
    tags: Array.isArray(located.operation.tags)
      ? located.operation.tags.filter((tag): tag is string => typeof tag === "string")
      : [],
    inputShape: {
      parameters,
      ...(requestBody ? { requestBody } : {}),
    },
    outputShape,
    ...(security !== undefined ? { security: canonicalize(security) } : {}),
    ...(explicitEffect ? { explicitEffect } : {}),
  };
}

/**
 * Lists typed GET and POST candidates for semantic classification. Discovery
 * never grants planner or runtime access.
 */
export function listOpenApiOperations(
  documentInput: unknown,
): OpenApiOperationCandidate[] {
  const document = assertOpenApi3Document(documentInput);
  const paths = requiredRecord(document.paths, "paths");

  return Object.entries(paths).flatMap(([path, rawPathItem]) => {
    if (!isRecord(rawPathItem)) return [];
    return (["get", "post"] as const).flatMap((method) => {
      if (!isRecord(rawPathItem[method])) return [];
      const operation = rawPathItem[method];
      const located: LocatedOperation = {
        operation,
        pathItem: rawPathItem,
        path,
        method,
      };
      const explicit = explicitEffectFor(operation);
      let support: OpenApiOperationCandidate["support"];
      let classificationInput: OperationClassificationInput;
      try {
        const body = requestBodyShapeFor(located, document);
        if (method === "post" && body.unsupportedReason) {
          throw new Error(body.unsupportedReason);
        }
        const rawOutputSchema = responseSchemaFor(located, document);
        if (!hasReviewableFields(rawOutputSchema)) {
          throw new Error(
            "This operation's success response declares no object shape, so it exposes no reviewable fields. Add a documented response schema to make it onboardable.",
          );
        }
        support = { status: "supported" };
        classificationInput = classificationInputFor(located, document, explicit.effect);
      } catch (error) {
        support = {
          status: "unsupported",
          reason:
            error instanceof Error
              ? error.message
              : "This operation is not structurally supported",
        };
        classificationInput = {
          operationKey: `${method}:${path}`,
          protocol: "openapi",
          coordinate: `${method.toUpperCase()} ${path}`,
          ...(typeof operation.operationId === "string"
            ? { operationName: operation.operationId }
            : {}),
          ...(typeof operation.summary === "string"
            ? { summary: operation.summary }
            : {}),
          ...(typeof operation.description === "string"
            ? { description: operation.description }
            : {}),
          tags: Array.isArray(operation.tags)
            ? operation.tags.filter((tag): tag is string => typeof tag === "string")
            : [],
          ...(explicit.effect ? { explicitEffect: explicit.effect } : {}),
        };
      }

      return [
        {
          path,
          method,
          ...(typeof operation.operationId === "string"
            ? { operationId: operation.operationId }
            : {}),
          ...(typeof operation.summary === "string"
            ? { summary: operation.summary }
            : {}),
          ...(typeof operation.description === "string"
            ? { description: operation.description }
            : {}),
          tags: classificationInput.tags as string[],
          ...(explicit.effect ? { explicitEffect: explicit.effect } : {}),
          classificationInput,
          classificationIssues: explicit.issues.map((issue) => ({
            ...issue,
            path: `paths.${path}.${method}.${issue.path}`,
          })),
          support,
        },
      ];
    });
  });
}

/** @deprecated Use listOpenApiOperations for effect-aware GET/POST discovery. */
export function listOpenApiGetOperations(documentInput: unknown): OpenApiGetOperation[] {
  return listOpenApiOperations(documentInput)
    .filter((operation) => operation.method === "get")
    .map(
      ({
        classificationInput: _input,
        classificationIssues: _issues,
        explicitEffect: _effect,
        ...operation
      }) => ({
        ...operation,
        method: "get" as const,
      }),
    );
}

function requiredRecord(value: unknown, label: string): UnknownRecord {
  if (!isRecord(value)) {
    throw new Error(`Invalid OpenAPI document: ${label} must be an object`);
  }
  return value;
}

function findOperation(
  document: UnknownRecord,
  selection: Pick<
    OpenApiOperationSelection,
    "operationId" | "path" | "method" | "capabilityId"
  >,
): LocatedOperation {
  return locateOperation(document, { ...selection, label: selection.capabilityId }, [
    "get",
    "post",
  ]);
}

function findActionOperation(
  document: UnknownRecord,
  selection: Pick<OpenApiActionSelection, "operationId" | "path" | "method" | "actionId">,
): LocatedOperation {
  return locateOperation(
    document,
    { ...selection, label: selection.actionId },
    ACTION_METHODS,
  );
}

function locateOperation(
  document: UnknownRecord,
  selection: {
    operationId?: string | undefined;
    path?: string | undefined;
    method?: LocatableMethod | undefined;
    label: string;
  },
  methods: readonly LocatableMethod[],
): LocatedOperation {
  const paths = requiredRecord(document.paths, "paths");

  if (selection.operationId) {
    for (const [path, rawPathItem] of Object.entries(paths)) {
      if (!isRecord(rawPathItem)) continue;
      for (const method of methods) {
        const operation = rawPathItem[method];
        if (
          isRecord(operation) &&
          operation.operationId === selection.operationId &&
          (selection.method === undefined || selection.method === method)
        ) {
          return { operation, pathItem: rawPathItem, path, method };
        }
      }
    }
    throw new Error(`OpenAPI operationId "${selection.operationId}" was not found`);
  }

  if (!selection.path || !selection.method || !methods.includes(selection.method)) {
    throw new Error(
      `OpenAPI selection "${selection.label}" must provide operationId or path + method (${methods.join(", ")})`,
    );
  }

  const pathItem = requiredRecord(paths[selection.path], `paths.${selection.path}`);
  const operation = requiredRecord(
    pathItem[selection.method],
    `paths.${selection.path}.${selection.method}`,
  );
  return { operation, pathItem, path: selection.path, method: selection.method };
}

function decodeJsonPointerPart(part: string): string {
  return part.replaceAll("~1", "/").replaceAll("~0", "~");
}

function resolvePointer(document: UnknownRecord, pointer: string): unknown {
  if (!pointer.startsWith("#/")) {
    throw new Error(
      `Only local OpenAPI references are supported in Phase 1: "${pointer}"`,
    );
  }

  return pointer
    .slice(2)
    .split("/")
    .map(decodeJsonPointerPart)
    .reduce<unknown>((current, part) => {
      if (!isRecord(current) || !(part in current)) {
        throw new Error(`OpenAPI reference "${pointer}" could not be resolved`);
      }
      return current[part];
    }, document);
}

function dereference(
  value: unknown,
  document: UnknownRecord,
  references: readonly string[] = [],
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => dereference(item, document, references));
  }
  if (!isRecord(value)) return value;

  if (typeof value.$ref === "string") {
    if (references.includes(value.$ref)) {
      throw new Error(
        `Circular OpenAPI reference is not supported in Phase 1: "${value.$ref}"`,
      );
    }
    return dereference(resolvePointer(document, value.$ref), document, [
      ...references,
      value.$ref,
    ]);
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, nested]) => [
      key,
      dereference(nested, document, references),
    ]),
  );
}

function mergedParameters(
  located: LocatedOperation,
  document: UnknownRecord,
): UnknownRecord[] {
  const pathParameters = Array.isArray(located.pathItem.parameters)
    ? located.pathItem.parameters
    : [];
  const operationParameters = Array.isArray(located.operation.parameters)
    ? located.operation.parameters
    : [];

  return [...pathParameters, ...operationParameters].map((parameter) => {
    const resolved = dereference(parameter, document);
    return requiredRecord(resolved, `parameters for ${located.path}`);
  });
}

function inputSchemaFor(
  located: LocatedOperation,
  document: UnknownRecord,
  approvedParameters: readonly string[],
  approvedBodyParameters: readonly string[] = [],
): JsonSchema {
  const properties: Record<string, unknown> = {};
  const required = new Set<string>();
  const available = new Set<string>();

  for (const parameter of mergedParameters(located, document)) {
    // Header and cookie parameters may carry identity or credentials and are never planner input.
    if (parameter.in !== "query" && parameter.in !== "path") continue;
    if (typeof parameter.name !== "string") continue;
    available.add(parameter.name);
    if (!approvedParameters.includes(parameter.name)) continue;

    const rawSchema = dereference(parameter.schema, document);
    const schema = isRecord(rawSchema) ? { ...rawSchema } : {};
    if (typeof parameter.description === "string" && schema.description === undefined) {
      schema.description = parameter.description;
    }
    properties[parameter.name] = schema;
    if (parameter.required === true || parameter.in === "path") {
      required.add(parameter.name);
    }
  }

  const missing = approvedParameters.filter((parameter) => !available.has(parameter));
  if (missing.length > 0) {
    throw new Error(
      `Approved content parameter(s) not found on ${located.path}: ${missing.join(", ")}`,
    );
  }

  const body = requestBodySchemaFor(located, document);
  if (body.schema) {
    const bodyProperties = requiredRecord(
      body.schema.properties,
      `JSON request body properties for ${located.path}`,
    );
    const bodyRequired = new Set(
      Array.isArray(body.schema.required)
        ? body.schema.required.filter((name): name is string => typeof name === "string")
        : [],
    );
    const unknownBody = approvedBodyParameters.filter(
      (name) => !(name in bodyProperties),
    );
    if (unknownBody.length > 0) {
      throw new Error(
        `Approved JSON body parameter(s) not found on ${located.path}: ${unknownBody.join(", ")}`,
      );
    }
    const missingRequiredBody = [...bodyRequired].filter(
      (name) => !approvedBodyParameters.includes(name),
    );
    if (missingRequiredBody.length > 0) {
      throw new Error(
        `Required JSON body parameter(s) must be approved for ${located.path}: ${missingRequiredBody.join(", ")}`,
      );
    }
    for (const name of approvedBodyParameters) {
      if (name in properties) {
        throw new Error(
          `OpenAPI input name "${name}" is used by both URL and JSON body parameters`,
        );
      }
      properties[name] = bodyProperties[name];
      if (bodyRequired.has(name)) required.add(name);
    }
  } else if (approvedBodyParameters.length > 0) {
    throw new Error(`Approved JSON body parameters are not available on ${located.path}`);
  }

  return {
    type: "object",
    properties,
    ...(required.size > 0 ? { required: [...required] } : {}),
    additionalProperties: false,
  };
}

function reviewBodyParametersFor(
  located: LocatedOperation,
  document: UnknownRecord,
): OpenApiReviewParameter[] {
  const body = requestBodySchemaFor(located, document);
  if (!body.schema) return [];
  const properties = requiredRecord(
    body.schema.properties,
    `JSON request body properties for ${located.path}`,
  );
  const required = new Set(
    Array.isArray(body.schema.required)
      ? body.schema.required.filter((name): name is string => typeof name === "string")
      : [],
  );
  return Object.entries(properties).map(([name, rawSchema]) => {
    const schema = requiredRecord(
      rawSchema,
      `JSON request body property ${name} for ${located.path}`,
    );
    const description = descriptionFrom(schema);
    return {
      id: `body.${name}`,
      transportName: name,
      label: titleForField(name),
      location: "body",
      required: required.has(name),
      ...(description ? { description } : {}),
    };
  });
}

function projectObjectSchema(
  schema: JsonSchema,
  exposeFields: readonly string[],
): JsonSchema {
  if (schema.type !== "object" || !isRecord(schema.properties)) {
    if (exposeFields.length > 0) {
      throw new Error("exposeFields can only be applied to object response records");
    }
    return schema;
  }

  const propertyMap = schema.properties;
  const available = new Set(Object.keys(propertyMap));
  const missing = exposeFields.filter((field) => !available.has(field));
  if (missing.length > 0) {
    throw new Error(
      `Approved output field(s) not found in response schema: ${missing.join(", ")}`,
    );
  }

  const properties = Object.fromEntries(
    exposeFields.map((field) => [field, propertyMap[field]]),
  );
  const required = Array.isArray(schema.required)
    ? schema.required.filter(
        (field): field is string =>
          typeof field === "string" && exposeFields.includes(field),
      )
    : [];
  const { required: _required, ...schemaWithoutRequired } = schema;

  return {
    ...schemaWithoutRequired,
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

function projectOutputSchema(
  outputSchema: JsonSchema,
  shape: ResultShape,
  exposeFields: readonly string[],
): { outputSchema: JsonSchema; itemSchema: JsonSchema } {
  if (
    shape === "collection" ||
    shape === "media-collection" ||
    shape === "search-results"
  ) {
    if (outputSchema.type === "array" && isRecord(outputSchema.items)) {
      const itemSchema = projectObjectSchema(outputSchema.items, exposeFields);
      return {
        outputSchema: { ...outputSchema, items: itemSchema },
        itemSchema,
      };
    }

    const properties = isRecord(outputSchema.properties)
      ? outputSchema.properties
      : undefined;
    const items = properties && isRecord(properties.items) ? properties.items : undefined;
    if (items?.type === "array" && isRecord(items.items)) {
      const itemSchema = projectObjectSchema(items.items, exposeFields);
      return {
        outputSchema: {
          ...outputSchema,
          properties: {
            ...properties,
            items: { ...items, items: itemSchema },
          },
        },
        itemSchema,
      };
    }
  }

  const itemSchema = projectObjectSchema(outputSchema, exposeFields);
  return { outputSchema: itemSchema, itemSchema };
}

function responseSchemaFor(
  located: LocatedOperation,
  document: UnknownRecord,
): JsonSchema {
  const responses = requiredRecord(
    located.operation.responses,
    `responses for ${located.path}`,
  );
  const successKey = Object.keys(responses)
    .filter((key) => /^2\d\d$/.test(key))
    .sort()[0];
  const rawResponse = successKey ? responses[successKey] : responses.default;
  const response = requiredRecord(
    dereference(rawResponse, document),
    `successful response for ${located.path}`,
  );
  const content = requiredRecord(
    response.content,
    `response content for ${located.path}`,
  );
  const mediaType =
    content["application/json"] ??
    Object.entries(content).find(([key]) => key.endsWith("+json"))?.[1];
  const media = requiredRecord(mediaType, `JSON response media type for ${located.path}`);
  const schema = dereference(media.schema, document);
  return requiredRecord(schema, `response schema for ${located.path}`);
}

function titleForField(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replaceAll("_", " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

/**
 * Adapts a JSON Schema property into the shared classifier's normalized
 * signal. The classification rules themselves live in `semantic-type.ts` so
 * this path and the GraphQL path cannot disagree about the same field.
 */
function inferSemanticType(
  name: string,
  schema: UnknownRecord,
): FieldDescriptor["semanticType"] {
  const declaredType = typeof schema.type === "string" ? schema.type : undefined;
  const kind: SemanticValueKind = Array.isArray(schema.enum)
    ? "enum"
    : declaredType === "string"
      ? "string"
      : declaredType === "integer"
        ? "integer"
        : declaredType === "number"
          ? "number"
          : declaredType === "boolean"
            ? "boolean"
            : declaredType === "object"
              ? "object"
              : declaredType === "array"
                ? "array"
                : "unknown";

  return inferSharedSemanticType({
    name,
    kind,
    ...(typeof schema.format === "string" ? { format: schema.format } : {}),
    ...(typeof schema.description === "string"
      ? { description: schema.description }
      : {}),
    ...(typeof schema.title === "string" ? { title: schema.title } : {}),
  });
}

function fieldsFromSchema(schema: JsonSchema): Record<string, FieldDescriptor> {
  const properties = isRecord(schema.properties) ? schema.properties : {};
  return Object.fromEntries(
    Object.entries(properties).map(([name, rawField]) => {
      const field = isRecord(rawField) ? rawField : {};
      return [
        name,
        {
          label: typeof field.title === "string" ? field.title : titleForField(name),
          ...(typeof field.description === "string"
            ? { description: field.description }
            : {}),
          semanticType: inferSemanticType(name, field),
        } satisfies FieldDescriptor,
      ];
    }),
  );
}

const PERSONAL_TOKENS = new Set([
  "email",
  "phone",
  "mobile",
  "telephone",
  "ip",
  "ipv4",
  "ipv6",
  "ssn",
  "passport",
  "dob",
  "birthday",
  "birthdate",
  "password",
  "passwd",
  "secret",
  "token",
  "credential",
  "credentials",
  "iban",
  "address",
  "street",
  "postcode",
  "zipcode",
]);
const PERSONAL_RUNS =
  /firstname|lastname|fullname|surname|dateofbirth|ipaddress|phonenumber|cardnumber|apikey|accesstoken|refreshtoken/;
const PERSONAL_FORMATS = new Set(["email", "idn-email", "ipv4", "ipv6", "password"]);

/**
 * Whether a response field looks personal or secret, from its name and its
 * declared `format`. Read as whole words (`visitor_ip`, `visitorIp`), so
 * `description` and `shipping` do not match `ip`. Used only to suggest: the
 * reviewer decides, and a field no pattern catches is theirs to mark.
 */
export function looksSensitiveField(name: string, schema: unknown): boolean {
  const format = isRecord(schema) && typeof schema.format === "string" ? schema.format : "";
  if (PERSONAL_FORMATS.has(format)) return true;
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.some((word) => PERSONAL_TOKENS.has(word))) return true;
  return PERSONAL_RUNS.test(words.join(""));
}

function descriptionFrom(value: unknown): string | undefined {
  return isRecord(value) && typeof value.description === "string"
    ? value.description
    : undefined;
}

function reviewParametersFor(
  located: LocatedOperation,
  document: UnknownRecord,
): OpenApiReviewParameter[] {
  return mergedParameters(located, document)
    .filter(
      (parameter): parameter is UnknownRecord & { in: "query" | "path"; name: string } =>
        (parameter.in === "query" || parameter.in === "path") &&
        typeof parameter.name === "string",
    )
    .map((parameter) => {
      const schema = dereference(parameter.schema, document);
      const description =
        (typeof parameter.description === "string" ? parameter.description : undefined) ??
        descriptionFrom(schema);
      return {
        id: parameter.name,
        transportName: parameter.name,
        label: titleForField(parameter.name),
        location: parameter.in,
        required: parameter.required === true || parameter.in === "path",
        ...(description ? { description } : {}),
      };
    });
}

/**
 * Whether any plausible unwrapping of a success response yields reviewable
 * object fields. The listing stage has no host-selected `resultShape` yet, so
 * it tries the same candidate shapes `reviewItemSchemaFor` would: the response
 * itself, its array items, or a `items[]` envelope.
 */
function hasReviewableFields(rawOutputSchema: JsonSchema): boolean {
  const candidates: JsonSchema[] = [rawOutputSchema];
  if (rawOutputSchema.type === "array" && isRecord(rawOutputSchema.items)) {
    candidates.push(rawOutputSchema.items as JsonSchema);
  }
  if (isRecord(rawOutputSchema.properties)) {
    const items = (rawOutputSchema.properties as UnknownRecord).items;
    if (isRecord(items) && items.type === "array" && isRecord(items.items)) {
      candidates.push(items.items as JsonSchema);
    }
  }
  return candidates.some(
    (candidate) => Object.keys(fieldsFromSchema(candidate)).length > 0,
  );
}

function reviewItemSchemaFor(
  rawOutputSchema: JsonSchema,
  shape: ResultShape,
): JsonSchema {
  const listShape =
    shape === "collection" || shape === "media-collection" || shape === "search-results";
  if (listShape && rawOutputSchema.type === "array" && isRecord(rawOutputSchema.items)) {
    return rawOutputSchema.items;
  }

  // An `items[]` envelope is reviewed as its rows for every list shape, as
  // `projectOutputSchema` compiles it: reviewing the envelope's own fields
  // (`items`, `hasMore`) offered nothing a reviewer could approve and then
  // failed at compile against the row fields it had unwrapped. A paged
  // response is such an envelope, so its rows are what the review shows.
  if (listShape && isRecord(rawOutputSchema.properties)) {
    const items = rawOutputSchema.properties.items;
    if (isRecord(items) && items.type === "array" && isRecord(items.items))
      return items.items;
  }

  return rawOutputSchema;
}

function reviewSourceHash(
  document: unknown,
  options: Omit<OpenApiCatalogReviewOptions, "document">,
): string {
  // `actions` enters the hash only when named, so a review that has none keeps
  // the hash it had before actions existed and its decisions file still binds.
  const { actions, ...rest } = options;
  return hashContent({
    document,
    ...rest,
    ...(actions && actions.length > 0 ? { actions } : {}),
  });
}

/**
 * The success response of an action, or undefined when it has none to review
 * — a 204, or a 2xx with no content. A read must answer with data; a write
 * may legitimately answer with nothing.
 */
function actionResponseSchemaFor(
  located: LocatedOperation,
  document: UnknownRecord,
): JsonSchema | undefined {
  const responses = requiredRecord(
    located.operation.responses,
    `responses for ${located.path}`,
  );
  const successKey = Object.keys(responses)
    .filter((key) => /^2\d\d$/.test(key))
    .sort()[0];
  const rawResponse = successKey ? responses[successKey] : responses.default;
  if (rawResponse === undefined) return undefined;
  const response = requiredRecord(
    dereference(rawResponse, document),
    `successful response for ${located.path}`,
  );
  if (!isRecord(response.content)) return undefined;
  const mediaType =
    response.content["application/json"] ??
    Object.entries(response.content).find(([key]) => key.endsWith("+json"))?.[1];
  if (!isRecord(mediaType)) return undefined;
  const schema = dereference(mediaType.schema, document);
  return isRecord(schema) ? schema : undefined;
}

const EMPTY_ACTION_OUTPUT: JsonSchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

function actionOutputSchema(
  located: LocatedOperation,
  document: UnknownRecord,
  exposeFields: readonly string[],
): JsonSchema {
  const schema = actionResponseSchemaFor(located, document);
  if (!schema) {
    if (exposeFields.length > 0) {
      throw new Error(
        `Action on ${located.path} declares no JSON success response, so no output fields can be exposed`,
      );
    }
    return EMPTY_ACTION_OUTPUT;
  }
  if (exposeFields.length === 0) return EMPTY_ACTION_OUTPUT;
  return projectObjectSchema(schema, exposeFields);
}

function actionPurpose(
  located: LocatedOperation,
  selection: Pick<OpenApiActionSelection, "actionId" | "purpose">,
  issues: OpenApiInventoryIssue[],
): string {
  const purpose =
    selection.purpose ??
    (typeof located.operation.summary === "string"
      ? located.operation.summary
      : undefined) ??
    (typeof located.operation.description === "string"
      ? located.operation.description
      : undefined);
  if (purpose) return purpose;
  issues.push({
    severity: "warning",
    path: `actions.${selection.actionId}.purpose`,
    message:
      "Add a purpose: it is shown to the visitor when this action asks for confirmation",
  });
  return `Review the purpose of ${selection.actionId}`;
}

function actionInventoryFor(
  document: UnknownRecord,
  selection: OpenApiActionReviewSelection,
  issues: OpenApiInventoryIssue[],
): OpenApiActionInventory {
  const located = findActionOperation(document, selection);
  const responseSchema = actionResponseSchemaFor(located, document);
  const fields = responseSchema ? fieldsFromSchema(responseSchema) : {};
  return {
    actionId: selection.actionId,
    purpose: actionPurpose(located, selection, issues),
    ...(typeof located.operation.operationId === "string"
      ? { operationId: located.operation.operationId }
      : {}),
    path: located.path,
    method: located.method.toUpperCase() as OpenApiActionBinding["method"],
    availableVisitorParameters: [
      ...reviewParametersFor(located, document),
      ...reviewBodyParametersFor(located, document),
    ],
    serverOnlyKeys: [...(selection.requiredSessionKeys ?? [])],
    availableOutputFields: Object.entries(fields).map(([id, field]) => ({
      id,
      label: field.label,
      semanticType: field.semanticType,
      ...(field.description ? { description: field.description } : {}),
    })),
  };
}

/**
 * Content hash of an OpenAPI description, independent of key order.
 *
 * Separate from `reviewSourceHash`, which also covers the host's selections: a
 * description can move while the selections stay identical, and that is exactly
 * the case this is for.
 */
export function hashOpenApiDocument(document: unknown): string {
  return hashContent(document);
}

export interface OpenApiDocumentDrift {
  capabilityId: string;
  /** The description hash recorded when this operation was approved. */
  approvedDocumentHash: string;
  /** The hash of the description supplied now. */
  currentDocumentHash: string;
}

/**
 * Reports approved operations whose source description has changed.
 *
 * The REST counterpart to GraphQL's per-request `schemaHash` check. A GraphQL
 * endpoint can be introspected on every call; a REST description is a document
 * the host holds, so this runs where one is available — at boot, in CI, or
 * before republishing — rather than on the hot path.
 *
 * Returns an empty array when nothing moved. Reporting rather than throwing:
 * drift is not automatically a failure. A description can gain an unrelated
 * endpoint, and the useful response is to re-review the affected capabilities,
 * which the caller can only decide with the list in hand.
 *
 * The response side is already guarded from the other direction —
 * `validateCapabilityResult` checks every response against the approved output
 * schema — so this closes the gap where a contract moves in a way that a
 * still-valid response would not reveal: a parameter that changed meaning, a
 * field that became optional, an endpoint that was removed.
 */
export function detectOpenApiDocumentDrift(
  bindings: Iterable<OpenApiOperationBinding>,
  document: unknown,
): OpenApiDocumentDrift[] {
  const currentDocumentHash = hashOpenApiDocument(document);
  const drifted: OpenApiDocumentDrift[] = [];
  for (const binding of bindings) {
    if (binding.documentHash !== currentDocumentHash) {
      drifted.push({
        capabilityId: binding.capabilityId,
        approvedDocumentHash: binding.documentHash,
        currentDocumentHash,
      });
    }
  }
  return drifted;
}

function approvalSelectionFor(
  decisions: OpenApiCatalogDecisions,
  capabilityId: string,
): OpenApiCatalogDecisions["operations"][number] {
  const matches = decisions.operations.filter(
    (entry) => entry.capabilityId === capabilityId,
  );
  if (matches.length !== 1) {
    throw new Error(
      `Decisions must contain exactly one selection for capability "${capabilityId}"; ` +
        `found ${matches.length}. A capability is dropped where the inventory is ` +
        `produced, not here: deselect the operation in the review app so it never ` +
        `enters the inventory.`,
    );
  }
  return matches[0]!;
}

function assertUniqueSubset(
  values: readonly string[],
  allowed: readonly string[],
  label: string,
  capabilityId: string,
): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      throw new Error(
        `Decisions repeats ${label} "${value}" for capability "${capabilityId}"`,
      );
    }
    seen.add(value);
    if (!allowed.includes(value)) {
      throw new Error(
        `Decisions selects unknown ${label} "${value}" for capability "${capabilityId}"`,
      );
    }
  }
}

/**
 * Build a local-review model from host-selected read operations. This discovers candidates only;
 * it does not create a planner catalog, expose an endpoint, or make a network request.
 */
export function createOpenApiCatalogInventory(
  options: OpenApiCatalogReviewOptions,
): OpenApiCatalogInventory {
  const document = assertOpenApi3Document(options.document);
  const issues: OpenApiInventoryIssue[] = [];
  const operations = options.operations.map((selection) => {
    const located = findOperation(document, selection);
    const rawOutputSchema = responseSchemaFor(located, document);
    const itemSchema = reviewItemSchemaFor(rawOutputSchema, selection.resultShape);
    const fields = fieldsFromSchema(itemSchema);

    if (Object.keys(fields).length === 0) {
      issues.push({
        severity: "error",
        path: `operations.${selection.capabilityId}.response`,
        message:
          "The selected response does not expose an object shape with reviewable fields",
      });
    }

    Object.entries(fields).forEach(([fieldName, field]) => {
      if (field.semanticType === "unknown") {
        issues.push({
          severity: "warning",
          path: `operations.${selection.capabilityId}.fields.${fieldName}`,
          message:
            "Confirm the field's semantic type before approving it for generated views",
        });
      }
    });

    const purpose = operationPurpose(located.operation, selection, issues);
    return {
      capabilityId: selection.capabilityId,
      purpose,
      ...(typeof located.operation.operationId === "string"
        ? { operationId: located.operation.operationId }
        : {}),
      path: located.path,
      method: located.method.toUpperCase() as "GET" | "POST",
      availableVisitorParameters: [
        ...reviewParametersFor(located, document),
        ...reviewBodyParametersFor(located, document),
      ],
      serverOnlyKeys: [...(selection.requiredSessionKeys ?? [])],
      availableOutputFields: Object.entries(fields).map(([id, field]) => ({
        id,
        label: field.label,
        semanticType: field.semanticType,
        ...(field.description ? { description: field.description } : {}),
        ...(looksSensitiveField(
          id,
          isRecord(itemSchema.properties) ? itemSchema.properties[id] : undefined,
        )
          ? { suggestSensitive: true }
          : {}),
      })),
      ...(() => {
        const hints = pagingHintsFor(located, document, rawOutputSchema);
        return hints ? { pagingHints: hints } : {};
      })(),
    };
  });

  const actionSelections = options.actions ?? [];
  const seenActionIds = new Set<string>();
  const actions = actionSelections.map((selection) => {
    if (seenActionIds.has(selection.actionId)) {
      throw new Error(`Action "${selection.actionId}" is named twice for review`);
    }
    seenActionIds.add(selection.actionId);
    return actionInventoryFor(document, selection, issues);
  });

  const optionsWithoutDocument = {
    catalog: options.catalog,
    source: options.source,
    operations: options.operations,
    relationships: options.relationships ?? [],
    actions: actionSelections,
  };
  return {
    schemaVersion: "1.0",
    reviewSourceHash: reviewSourceHash(options.document, optionsWithoutDocument),
    catalog: options.catalog,
    source: options.source,
    relationships: options.relationships ?? [],
    operationSelections: options.operations,
    operations,
    ...(actionSelections.length > 0 ? { actionSelections, actions } : {}),
    issues,
  };
}

/**
 * Compiles a reviewed OpenAPI decisions into the canonical catalog. Decisions is validated against
 * the exact reviewed source fingerprint and may only narrow the candidate surface, never expand it.
 */
export function compileApprovedOpenApiCatalog(
  document: unknown,
  inventory: OpenApiCatalogInventory,
  approvalInput: unknown,
): CompiledOpenApiCatalog {
  const decisions = OpenApiCatalogDecisionsSchema.parse(approvalInput);
  const expectedSourceHash = reviewSourceHash(document, {
    catalog: inventory.catalog,
    source: inventory.source,
    operations: inventory.operationSelections,
    relationships: inventory.relationships,
    actions: inventory.actionSelections ?? [],
  });
  if (
    decisions.reviewSourceHash !== inventory.reviewSourceHash ||
    inventory.reviewSourceHash !== expectedSourceHash
  ) {
    throw new Error(
      "OpenAPI review drift: decisions does not match the reviewed source document",
    );
  }

  const reviewCapabilityIds = inventory.operations.map(
    (operation) => operation.capabilityId,
  );
  if (
    new Set(decisions.operations.map((operation) => operation.capabilityId)).size !==
    decisions.operations.length
  ) {
    throw new Error("Decisions contains duplicate capability selections");
  }
  decisions.operations.forEach((operation) => {
    if (!reviewCapabilityIds.includes(operation.capabilityId)) {
      throw new Error(`Decisions selects unknown capability "${operation.capabilityId}"`);
    }
  });

  const modelReadWarnings: OpenApiInventoryIssue[] = [];
  const operations = inventory.operationSelections.map((selection) => {
    const reviewOperation = inventory.operations.find(
      (operation) => operation.capabilityId === selection.capabilityId,
    );
    if (!reviewOperation) {
      throw new Error(
        `Review inventory is missing capability "${selection.capabilityId}"`,
      );
    }
    const approved = approvalSelectionFor(decisions, selection.capabilityId);
    assertUniqueSubset(
      approved.approvedVisitorParameters,
      reviewOperation.availableVisitorParameters.map((parameter) => parameter.id),
      "visitor parameter",
      selection.capabilityId,
    );
    assertUniqueSubset(
      approved.approvedOutputFields,
      reviewOperation.availableOutputFields.map((field) => field.id),
      "output field",
      selection.capabilityId,
    );
    if (approved.approvedOutputFields.length === 0) {
      throw new Error(
        `Decisions must select at least one output field for capability "${selection.capabilityId}"`,
      );
    }
    // A sensitive mark on a field that was not approved would hide nothing and
    // read as if it did.
    assertUniqueSubset(
      approved.sensitiveFields ?? [],
      approved.approvedOutputFields,
      "sensitive field",
      selection.capabilityId,
    );
    if (approved.policy.modelReadable) {
      const marked = new Set(approved.sensitiveFields ?? []);
      for (const field of reviewOperation.availableOutputFields) {
        if (
          field.suggestSensitive &&
          approved.approvedOutputFields.includes(field.id) &&
          !marked.has(field.id)
        ) {
          modelReadWarnings.push({
            severity: "warning",
            path: `operations.${selection.capabilityId}.fields.${field.id}.sensitive`,
            message:
              `A model may read "${selection.capabilityId}", and "${field.id}" looks personal ` +
              "or secret but is not in sensitiveFields. Add it there unless a model is meant to read it.",
          });
        }
      }
    }

    const approvedUrlParameters = approved.approvedVisitorParameters
      .map((id) =>
        reviewOperation.availableVisitorParameters.find(
          (parameter) => parameter.id === id,
        ),
      )
      .filter(
        (parameter): parameter is OpenApiReviewParameter =>
          parameter?.location !== "body",
      )
      .map((parameter) => parameter.transportName);
    const approvedBodyParameters = approved.approvedVisitorParameters
      .map((id) =>
        reviewOperation.availableVisitorParameters.find(
          (parameter) => parameter.id === id,
        ),
      )
      .filter(
        (parameter): parameter is OpenApiReviewParameter =>
          parameter?.location === "body",
      )
      .map((parameter) => parameter.transportName);

    const paging = approved.paging ?? selection.paging;
    return {
      ...selection,
      contentParameters: approvedUrlParameters,
      ...(approvedBodyParameters.length
        ? { bodyParameters: approvedBodyParameters }
        : {}),
      exposeFields: approved.approvedOutputFields,
      // From the decisions artifact, not defaulted here. The reviewer decided it;
      // this step only carries the decision forward.
      policy: approved.policy,
      // The reviewer's paging declaration replaces the selection's, when given.
      ...(paging ? { paging } : {}),
      // The reviewer's list replaces the selection's, when given: an empty
      // list is a decision that nothing here is sensitive.
      ...(approved.sensitiveFields ? { sensitiveFields: approved.sensitiveFields } : {}),
    };
  });

  const actions = compileApprovedActions(inventory, decisions);

  const compiled = importOpenApiCatalogInventory({
    document,
    catalog: inventory.catalog,
    source: inventory.source,
    operations,
    relationships: inventory.relationships,
    ...(actions.length > 0 ? { actions } : {}),
  });
  return modelReadWarnings.length > 0
    ? { ...compiled, issues: [...compiled.issues, ...modelReadWarnings] }
    : compiled;
}

/**
 * Carries the reviewer's action decisions into selections. Every named action
 * needs exactly one decision: an action is dropped by not naming it for
 * review, never by leaving it undecided, so a review that names a write and
 * then says nothing about it fails to compile instead of compiling it open.
 */
function compileApprovedActions(
  inventory: OpenApiCatalogInventory,
  decisions: OpenApiCatalogDecisions,
): OpenApiActionSelection[] {
  const decided = decisions.actions ?? [];
  const reviewed = inventory.actionSelections ?? [];
  const reviewedIds = reviewed.map((selection) => selection.actionId);
  if (new Set(decided.map((entry) => entry.actionId)).size !== decided.length) {
    throw new Error("Decisions contains duplicate action selections");
  }
  for (const entry of decided) {
    if (!reviewedIds.includes(entry.actionId)) {
      throw new Error(`Decisions selects unknown action "${entry.actionId}"`);
    }
  }

  return reviewed.map((selection) => {
    const review = (inventory.actions ?? []).find(
      (action) => action.actionId === selection.actionId,
    );
    if (!review) {
      throw new Error(`Review inventory is missing action "${selection.actionId}"`);
    }
    const approved = decided.find((entry) => entry.actionId === selection.actionId);
    if (!approved) {
      throw new Error(
        `Decisions must contain exactly one selection for action "${selection.actionId}". ` +
          "An action is dropped where the inventory is produced, not here: leave it out " +
          "of the review so it never enters the inventory.",
      );
    }
    assertUniqueSubset(
      approved.approvedVisitorParameters,
      review.availableVisitorParameters.map((parameter) => parameter.id),
      "visitor parameter",
      selection.actionId,
    );
    assertUniqueSubset(
      approved.approvedOutputFields,
      review.availableOutputFields.map((field) => field.id),
      "output field",
      selection.actionId,
    );
    const parameterById = new Map(
      review.availableVisitorParameters.map((parameter) => [parameter.id, parameter]),
    );
    const approvedParameters = approved.approvedVisitorParameters.map((id) =>
      parameterById.get(id)!,
    );
    const bodyParameters = approvedParameters
      .filter((parameter) => parameter.location === "body")
      .map((parameter) => parameter.transportName);
    return {
      ...selection,
      contentParameters: approvedParameters
        .filter((parameter) => parameter.location !== "body")
        .map((parameter) => parameter.transportName),
      ...(bodyParameters.length > 0 ? { bodyParameters } : {}),
      exposeFields: approved.approvedOutputFields,
      policy: approved.policy,
    };
  });
}

function operationPurpose(
  operation: UnknownRecord,
  selection: Pick<OpenApiOperationSelection, "capabilityId" | "purpose">,
  issues: OpenApiInventoryIssue[],
): string {
  const purpose =
    selection.purpose ??
    (typeof operation.summary === "string" ? operation.summary : undefined) ??
    (typeof operation.description === "string" ? operation.description : undefined);

  if (purpose) return purpose;
  issues.push({
    severity: "warning",
    path: `operations.${selection.capabilityId}.purpose`,
    message: "Add a business-purpose description before owner decisions",
  });
  return `Review the purpose of ${selection.capabilityId}`;
}

/**
 * Imports an explicitly allow-listed, read-only subset of an OpenAPI 3 document into the same
 * canonical catalog used by manual registration. The result is an inventory: operation bindings are
 * retained server-side and semantic gaps are reported for owner review.
 */
export function importOpenApiCatalogInventory(
  options: OpenApiCatalogImportOptions,
): CompiledOpenApiCatalog {
  const document = assertOpenApi3Document(options.document);

  const issues: OpenApiInventoryIssue[] = [];
  const capabilities: CapabilityCatalog["capabilities"] = [];
  const dataTypes = new Map<string, DataTypeDescriptor>();
  const bindings = new Map<string, OpenApiOperationBinding>();
  // Recorded on every binding, so a published catalog can be checked against a
  // later description without the original being kept alongside it.
  const documentHash = hashOpenApiDocument(options.document);
  const serverUrl =
    Array.isArray(document.servers) &&
    isRecord(document.servers[0]) &&
    typeof document.servers[0].url === "string"
      ? document.servers[0].url
      : undefined;

  for (const selection of options.operations) {
    const located = findOperation(document, selection);
    const inputSchema = inputSchemaFor(
      located,
      document,
      selection.contentParameters,
      selection.bodyParameters,
    );
    const rawOutputSchema = responseSchemaFor(located, document);
    const { outputSchema, itemSchema } = projectOutputSchema(
      rawOutputSchema,
      selection.resultShape,
      selection.exposeFields,
    );
    const declaredFields = selection.fields ?? fieldsFromSchema(itemSchema);
    const sensitive = new Set(selection.sensitiveFields ?? []);
    for (const name of sensitive) {
      if (!Object.hasOwn(declaredFields, name)) {
        throw new Error(
          `Capability "${selection.capabilityId}" marks "${name}" sensitive, ` +
            "but it is not one of its exposed fields",
        );
      }
    }
    // A mark the selection's own `fields` already carries is kept; the list
    // only ever adds one.
    const fields: Record<string, FieldDescriptor> =
      sensitive.size === 0
        ? declaredFields
        : Object.fromEntries(
            Object.entries(declaredFields).map(([name, field]) => [
              name,
              sensitive.has(name) ? { ...field, sensitive: true } : field,
            ]),
          );
    const dataTypeDescription =
      selection.dataTypeDescription ??
      (typeof itemSchema.description === "string" ? itemSchema.description : undefined) ??
      (typeof itemSchema.title === "string" ? itemSchema.title : undefined);

    if (!dataTypeDescription) {
      issues.push({
        severity: "warning",
        path: `dataTypes.${selection.dataTypeId}.description`,
        message: "Add a business description for this data type before owner decisions",
      });
    }

    for (const [fieldName, field] of Object.entries(fields)) {
      if (field.semanticType === "unknown") {
        issues.push({
          severity: "warning",
          path: `dataTypes.${selection.dataTypeId}.fields.${fieldName}`,
          message: "Confirm the field's semantic type for reliable component selection",
        });
      }
    }

    const dataType: DataTypeDescriptor = {
      id: selection.dataTypeId,
      version: selection.dataTypeVersion ?? "1.0",
      description: dataTypeDescription ?? `Data returned for ${selection.capabilityId}`,
      schema: itemSchema,
      fields,
      ...(selection.matchKey ? { matchKey: selection.matchKey } : {}),
    };
    const existing = dataTypes.get(dataType.id);
    if (existing) {
      // One data type, several operations: a field any of them calls sensitive
      // is sensitive for all, since the mark lives on the shared type.
      const newlySensitive = Object.entries(fields).filter(
        ([name, field]) =>
          field.sensitive === true &&
          existing.fields[name] !== undefined &&
          existing.fields[name].sensitive !== true,
      );
      if (newlySensitive.length > 0) {
        // A fresh object: `existing.fields` may be the caller's own `fields`.
        dataTypes.set(dataType.id, {
          ...existing,
          fields: {
            ...existing.fields,
            ...Object.fromEntries(
              newlySensitive.map(([name]) => [
                name,
                { ...existing.fields[name]!, sensitive: true },
              ]),
            ),
          },
        });
      }
    }
    if (!existing) {
      dataTypes.set(dataType.id, dataType);
    } else if (JSON.stringify(existing.schema) !== JSON.stringify(dataType.schema)) {
      issues.push({
        severity: "warning",
        path: `dataTypes.${dataType.id}.schema`,
        message:
          "Multiple operations produced different structural schemas for this data type",
      });
    }

    capabilities.push({
      id: selection.capabilityId,
      version: selection.version ?? "1.0",
      purpose: operationPurpose(located.operation, selection, issues),
      kind: "query",
      inputSchema,
      outputSchema,
      output: {
        dataTypeId: selection.dataTypeId,
        shape: selection.resultShape,
      },
      requiredSessionKeys: [...(selection.requiredSessionKeys ?? [])],
      sourceIds: [options.source.id],
      // Same default as the GraphQL importer, for the same reason: filtering
      // and sorting run locally over rows the owner already approved, so
      // requiring a second declaration to enable them bought no safety and
      // silently disabled the feature for every imported catalog. See
      // `defaultSupportsForApprovedFields` in compile.ts.
      //
      // `sourceNarrowingArguments` is deliberately not derived here. Every
      // approved content parameter is source-applied, but OpenAPI has no
      // spec-defined paging vocabulary (GraphQL's `first`/`after` is what
      // makes the Relay derivation sound), so separating "narrows which
      // records qualify" from "pages the response" would be name-guessing —
      // the same class of false advertisement the field exists to end. A
      // reviewer who knows their API states it in `selection.supports`.
      supports:
        selection.supports ??
        defaultSupportsForApprovedFields(selection.resultShape, selection.exposeFields),
      policy: {
        // No fallback, deliberately. See `OpenApiOperationPolicy`.
        authentication: selection.policy.authentication,
        ...(selection.policy.requiredPermissions !== undefined
          ? { requiredPermissions: [...selection.policy.requiredPermissions] }
          : {}),
        ...(selection.policy.maximumRows !== undefined
          ? { maximumRows: selection.policy.maximumRows }
          : {}),
        ...(selection.policy.timeoutMs !== undefined
          ? { timeoutMs: selection.policy.timeoutMs }
          : {}),
        ...(selection.policy.cacheTtlSeconds !== undefined
          ? { cacheTtlSeconds: selection.policy.cacheTtlSeconds }
          : {}),
        // The owner's approval for a model to read these rows. It was dropped
        // here, so a reviewer who set it got a capability no model could read
        // and no word about why.
        ...(selection.policy.modelReadable !== undefined
          ? { modelReadable: { ...selection.policy.modelReadable } }
          : {}),
      },
    });

    bindings.set(selection.capabilityId, {
      capabilityId: selection.capabilityId,
      ...(typeof located.operation.operationId === "string"
        ? { operationId: located.operation.operationId }
        : {}),
      method: located.method.toUpperCase() as "GET" | "POST",
      path: located.path,
      ...(serverUrl ? { serverUrl } : {}),
      contentParameters: [...selection.contentParameters],
      bodyParameters: [...(selection.bodyParameters ?? [])],
      exposeFields: [...selection.exposeFields],
      documentHash,
      ...(selection.policy.freshnessMaximumAgeSeconds !== undefined
        ? { freshnessMaximumAgeSeconds: selection.policy.freshnessMaximumAgeSeconds }
        : {}),
      ...(selection.paging ? { paging: selection.paging } : {}),
    });
  }

  const actions: ActionDescriptor[] = [];
  const actionBindings = new Map<string, OpenApiActionBinding>();
  for (const selection of options.actions ?? []) {
    const located = findActionOperation(document, selection);
    const inputSchema = inputSchemaFor(
      located,
      document,
      selection.contentParameters,
      selection.bodyParameters,
    );
    actions.push({
      id: selection.actionId,
      version: selection.version ?? "1.0",
      purpose: actionPurpose(located, selection, issues),
      kind: "action",
      inputSchema,
      outputSchema: actionOutputSchema(located, document, selection.exposeFields),
      requiredSessionKeys: [...(selection.requiredSessionKeys ?? [])],
      sourceIds: [options.source.id],
      policy: {
        authentication: selection.policy.authentication,
        confirm: selection.policy.confirm,
        ...(selection.policy.requiredPermissions !== undefined
          ? { requiredPermissions: [...selection.policy.requiredPermissions] }
          : {}),
        ...(selection.policy.timeoutMs !== undefined
          ? { timeoutMs: selection.policy.timeoutMs }
          : {}),
      },
    });
    actionBindings.set(selection.actionId, {
      actionId: selection.actionId,
      ...(typeof located.operation.operationId === "string"
        ? { operationId: located.operation.operationId }
        : {}),
      method: located.method.toUpperCase() as OpenApiActionBinding["method"],
      path: located.path,
      ...(serverUrl ? { serverUrl } : {}),
      contentParameters: [...selection.contentParameters],
      bodyParameters: [...(selection.bodyParameters ?? [])],
      exposeFields: [...selection.exposeFields],
      documentHash,
    });
  }

  const catalog = assertCapabilityCatalog({
    schemaVersion: "1.0",
    id: options.catalog.id,
    version: options.catalog.version,
    description: options.catalog.description,
    dataTypes: [...dataTypes.values()],
    sources: [options.source],
    capabilities,
    relationships: options.relationships ?? [],
    // Only when present: a read-only catalog keeps the hash it always had.
    ...(actions.length > 0 ? { actions } : {}),
  });

  return {
    catalog,
    plannerManifest: createPlannerManifest(catalog),
    bindings,
    actionBindings,
    issues,
  };
}

/**
 * A state-changing operation found in an OpenAPI document, ready for the
 * effect classifier. Discovery grants nothing: a candidate becomes an action
 * only through `OpenApiCatalogReviewOptions.actions` and a decisions file.
 *
 * Listed apart from `listOpenApiOperations`, which exists to find reads and
 * refuses a POST with no JSON body or no object response. A write may have
 * either — a DELETE with a path parameter and a 204 is the common case.
 */
export interface OpenApiActionCandidate {
  path: string;
  method: OpenApiActionMethod;
  operationId?: string;
  summary?: string;
  description?: string;
  tags: string[];
  explicitEffect?: OperationEffect;
  classificationInput: OperationClassificationInput;
  classificationIssues: OpenApiInventoryIssue[];
}

export function listOpenApiActionCandidates(
  documentInput: unknown,
): OpenApiActionCandidate[] {
  const document = assertOpenApi3Document(documentInput);
  const paths = requiredRecord(document.paths, "paths");

  return Object.entries(paths).flatMap(([path, rawPathItem]) => {
    if (!isRecord(rawPathItem)) return [];
    return ACTION_METHODS.flatMap((method) => {
      const operation = rawPathItem[method];
      if (!isRecord(operation)) return [];
      const located: LocatedOperation = {
        operation,
        pathItem: rawPathItem,
        path,
        method,
      };
      const explicit = explicitEffectFor(operation);
      const tags = Array.isArray(operation.tags)
        ? operation.tags.filter((tag): tag is string => typeof tag === "string")
        : [];
      const base = {
        operationKey: `${method}:${path}`,
        protocol: "openapi" as const,
        coordinate: `${method.toUpperCase()} ${path}`,
        ...(typeof operation.operationId === "string"
          ? { operationName: operation.operationId }
          : {}),
        ...(typeof operation.summary === "string" ? { summary: operation.summary } : {}),
        ...(typeof operation.description === "string"
          ? { description: operation.description }
          : {}),
        tags,
        ...(explicit.effect ? { explicitEffect: explicit.effect } : {}),
      };
      let classificationInput: OperationClassificationInput = base;
      try {
        const parameters = mergedParameters(located, document).map((parameter) => ({
          ...(typeof parameter.name === "string" ? { name: parameter.name } : {}),
          ...(typeof parameter.in === "string" ? { location: parameter.in } : {}),
          required: parameter.required === true,
          ...(typeof parameter.description === "string"
            ? { description: parameter.description }
            : {}),
          schema: compactSchemaShape(dereference(parameter.schema, document)),
        }));
        const requestBody = requestBodyShapeFor(located, document).shape;
        const response = actionResponseSchemaFor(located, document);
        const security = located.operation.security ?? document.security;
        classificationInput = {
          ...base,
          inputShape: { parameters, ...(requestBody ? { requestBody } : {}) },
          ...(response ? { outputShape: compactSchemaShape(response) } : {}),
          ...(security !== undefined ? { security: canonicalize(security) } : {}),
        };
      } catch {
        // Malformed references or bodies: the classifier still gets the
        // operation's words, and the host sees the failure when they name it.
      }
      return [
        {
          path,
          method,
          ...(typeof operation.operationId === "string"
            ? { operationId: operation.operationId }
            : {}),
          ...(typeof operation.summary === "string"
            ? { summary: operation.summary }
            : {}),
          ...(typeof operation.description === "string"
            ? { description: operation.description }
            : {}),
          tags,
          ...(explicit.effect ? { explicitEffect: explicit.effect } : {}),
          classificationInput,
          classificationIssues: explicit.issues.map((issue) => ({
            ...issue,
            path: `paths.${path}.${method}.${issue.path}`,
          })),
        },
      ];
    });
  });
}

/**
 * Drafts review selections for the candidates the classifier called
 * state-changing. A draft, not an approval: each still needs a decision —
 * which parameters, which fields, who may press it, whether it confirms —
 * before `compileApprovedOpenApiCatalog` turns it into an action.
 *
 * Only `state-changing-action` qualifies. An `ambiguous` operation is left for
 * the host to name by hand, and a `read-only-query` is never an action however
 * it is spelled.
 */
export function draftOpenApiActionSelections(options: {
  candidates: readonly OpenApiActionCandidate[];
  classifications: readonly Pick<
    ResolvedOperationClassification,
    "operationKey" | "effect"
  >[];
}): OpenApiActionReviewSelection[] {
  const effectByKey = new Map(
    options.classifications.map((entry) => [entry.operationKey, entry.effect]),
  );
  const used = new Set<string>();
  return options.candidates.flatMap((candidate) => {
    if (
      effectByKey.get(`${candidate.method}:${candidate.path}`) !== "state-changing-action"
    ) {
      return [];
    }
    let actionId =
      candidate.operationId ?? actionIdFromCoordinate(candidate.method, candidate.path);
    if (used.has(actionId)) actionId = `${actionId}.${candidate.method}`;
    used.add(actionId);
    const purpose = candidate.summary ?? candidate.description;
    return [
      {
        actionId,
        ...(candidate.operationId
          ? { operationId: candidate.operationId }
          : { path: candidate.path }),
        method: candidate.method,
        ...(purpose ? { purpose } : {}),
      },
    ];
  });
}

function actionIdFromCoordinate(method: OpenApiActionMethod, path: string): string {
  const segments = path
    .split("/")
    .filter(Boolean)
    .map((segment) => segment.replace(/[{}]/g, "").replace(/[^A-Za-z0-9]+/g, "-"))
    .filter(Boolean);
  return [...segments, method].join(".");
}
