import { z } from "zod";
import type {
  ActionExecutionContext,
  ActionRuntime,
  CapabilityExecutionContext,
  CapabilityRuntime,
} from "@renderyes/capability-catalog/server";
import type {
  ActionExecutionResult,
  CapabilityExecutionResult,
} from "@renderyes/capability-catalog";
import type {
  OpenApiActionBinding,
  OpenApiPaging,
  OpenApiOperationBinding,
} from "@renderyes/capability-catalog/openapi";

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 200;
/** Upstream calls one request may make while following pages, when the executor says nothing. */
const DEFAULT_MAX_PAGES = 10;
/** Rows one request walks toward when neither the plan nor the executor bounds it. */
const DEFAULT_WALK_ROWS = 1000;
/** Rows assumed per page when the declaration names no `pageSize` and sends no size parameter. */
const DEFAULT_PAGE_SIZE = 100;

export interface OpenApiRuntimeOptions {
  /** The compiled binding for one approved operation, from an CompiledOpenApiCatalog. */
  binding: OpenApiOperationBinding;
  /** Must match a sourceId declared on the compiled capability catalog. */
  sourceId: string;
  /** Used when the binding itself carries no serverUrl. */
  baseUrl?: string;
  /**
   * Resolves server-only auth headers at request time. Never sourced from planner
   * params — this is where a host injects its own API key/token.
   *
   * Receives the trusted session values the capability declared in
   * `requiredSessionKeys`, already resolved and verified present by the
   * executor. That is what makes an identity-scoped OpenAPI capability
   * honest: without it the keys were resolved, failed closed when absent, and
   * then discarded, so `requiredSessionKeys: ["userId"]` amounted to "the
   * session must have a userId" and never to "these rows belong to that user".
   *
   * A capability declaring `requiredSessionKeys` with no hook here is refused
   * at execution — see `forwardsIdentity` on `CapabilityRuntime`.
   */
  headers?: (context: OpenApiHeaderContext) => MaybePromise<Record<string, string>>;
  /**
   * Re-checks the resolved URL against the host's upstream allowlist, on every
   * request, immediately before the credential is attached.
   *
   * The allowlist is already enforced when a catalog is published, which covers
   * a binding that named a destination nobody approved. It does not cover the
   * host *narrowing* the allowlist afterwards: without this hook an already
   * published catalog kept calling a revoked origin until someone republished
   * it. The GraphQL transport has always re-checked here for that reason; this
   * is the same check, and the OpenAPI path went without it.
   *
   * Throws to refuse. Omitted, only the publish-time check applies.
   */
  assertAllowedUpstream?: (url: string) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
}

type MaybePromise<T> = T | Promise<T>;

/**
 * What a header resolver is told about the call it is about to credential.
 *
 * `identity` is what the executor resolved from the session for the declared
 * `requiredSessionKeys`. `url` is the resolved destination, already checked
 * against the allowlist, so a resolver can vary the credential by where the
 * request is going. Exactly one of `capabilityId` and `actionId` is set.
 */
export interface OpenApiHeaderContext {
  identity: Readonly<Record<string, unknown>>;
  capabilityId?: string;
  actionId?: string;
  sourceId: string;
  method: string;
  url: string;
}

/**
 * Builds a fetch-based CapabilityRuntime for one approved, read-only OpenAPI
 * operation. Returns raw parsed JSON on success — this relies on the catalog's
 * compiled outputSchema (additionalProperties:false) and the trusted executor's
 * validateCapabilityResult to fail closed on any field the owner didn't approve;
 * this adapter must never filter or reshape the response itself.
 */
export function createOpenApiRuntime(options: OpenApiRuntimeOptions): CapabilityRuntime {
  // A host-approved POST may be semantically read-only, but retrying it after
  // a network failure could still repeat an upstream operation whose outcome
  // is uncertain. Keep automatic retries exclusively for idempotent GETs.
  const maxAttempts =
    options.binding.method === "POST"
      ? 1
      : positiveIntegerOr(options.maxAttempts, DEFAULT_MAX_ATTEMPTS);
  const retryBaseDelayMs = positiveIntegerOr(
    options.retryBaseDelayMs,
    DEFAULT_RETRY_BASE_DELAY_MS,
  );
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;

  return {
    capabilityId: options.binding.capabilityId,
    inputSchema: z.record(z.string(), z.unknown()),
    outputSchema: z.unknown(),
    // With no `headers` hook there is no path by which a resolved session value
    // could reach the upstream, so a capability declaring `requiredSessionKeys`
    // against this runtime cannot be scoped to that identity however it is
    // configured. Declared here so the executor can refuse rather than return
    // unscoped rows under a scoped capability's name.
    forwardsIdentity: options.headers !== undefined,
    execute: (input, context) =>
      executeOpenApiOperation(options, input, context, {
        maxAttempts,
        retryBaseDelayMs,
        fetchImpl,
        now,
      }),
  };
}

export interface OpenApiActionRuntimeOptions {
  /** The compiled binding for one approved action, from a CompiledOpenApiCatalog. */
  binding: OpenApiActionBinding;
  /** Must match the sourceId declared on the compiled action. */
  sourceId: string;
  baseUrl?: string;
  /** Same contract as `OpenApiRuntimeOptions.headers`. */
  headers?: OpenApiRuntimeOptions["headers"];
  /** Same contract as `OpenApiRuntimeOptions.assertAllowedUpstream`. */
  assertAllowedUpstream?: (url: string) => void;
  fetchImpl?: typeof fetch;
}

/**
 * Builds the runtime for one approved OpenAPI action: a single request, never
 * retried. A write whose outcome is uncertain must not be repeated by this
 * layer — the visitor sees the failure and decides. Forwards only the
 * approved URL and body allow-lists; the response goes back raw for the
 * executor to validate against the approved output schema, exactly as for a
 * read. A 2xx with no body is the empty object, which is what an action with
 * no exposed fields is declared to return.
 */
export function createOpenApiActionRuntime(
  options: OpenApiActionRuntimeOptions,
): ActionRuntime {
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    actionId: options.binding.actionId,
    inputSchema: z.record(z.string(), z.unknown()),
    outputSchema: z.unknown(),
    execute: (input, context) => executeOpenApiAction(options, input, context, fetchImpl),
  };
}

async function executeOpenApiAction(
  options: OpenApiActionRuntimeOptions,
  input: unknown,
  context: ActionExecutionContext,
  fetchImpl: typeof fetch,
): Promise<ActionExecutionResult<unknown>> {
  const binding: OpenApiOperationBinding = {
    capabilityId: options.binding.actionId,
    method: "POST",
    path: options.binding.path,
    ...(options.binding.serverUrl ? { serverUrl: options.binding.serverUrl } : {}),
    contentParameters: options.binding.contentParameters,
    bodyParameters: options.binding.bodyParameters,
    exposeFields: options.binding.exposeFields,
    documentHash: options.binding.documentHash,
  };
  const request = buildRequest(binding, options.baseUrl, input);
  if (!request.url) {
    return {
      ok: false,
      error: {
        code: "CONFIGURATION_ERROR",
        message: "This action has no resolvable upstream URL",
        retryable: false,
      },
    };
  }
  if (options.assertAllowedUpstream) options.assertAllowedUpstream(request.url);
  if (context.signal?.aborted) throw context.signal.reason ?? new Error("Aborted");

  const headers = options.headers
    ? await options.headers({
        identity: context.identity,
        actionId: options.binding.actionId,
        sourceId: options.sourceId,
        method: options.binding.method,
        url: request.url,
      })
    : {};
  // A body is sent only when the approved allow-list has one; a DELETE with
  // path parameters alone goes without.
  const body = options.binding.bodyParameters.length > 0 ? request.body : undefined;
  if (body !== undefined && !hasHeader(headers, "content-type")) {
    headers["content-type"] = "application/json";
  }

  let response: Response;
  try {
    response = await fetchImpl(request.url, {
      method: options.binding.method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: context.signal,
      // Same reasoning as the read path: a followed redirect would carry the
      // credential to a destination the allowlist never saw.
      redirect: "manual",
    });
  } catch (error) {
    if (context.signal?.aborted) throw context.signal.reason ?? error;
    return {
      ok: false,
      error: {
        code: "UPSTREAM_UNAVAILABLE",
        message: "The upstream API could not be reached",
        // Marked retryable for the caller's information only: this runtime
        // never retries a write itself.
        retryable: true,
      },
    };
  }

  if (response.status >= 300 && response.status < 400) {
    return {
      ok: false,
      error: {
        code: "UPSTREAM_REDIRECTED",
        message:
          "The approved endpoint redirected. Publish the final destination instead — a redirect leaves the origin the catalog approved.",
        retryable: false,
      },
    };
  }
  if (response.status === 429 || response.status >= 500) {
    return {
      ok: false,
      error: {
        code: response.status === 429 ? "UPSTREAM_RATE_LIMITED" : "UPSTREAM_UNAVAILABLE",
        message:
          response.status === 429
            ? "The upstream API rate-limited this request"
            : "The upstream API is currently unavailable",
        retryable: true,
      },
    };
  }
  if (!response.ok) {
    return {
      ok: false,
      error: {
        code: "UPSTREAM_ERROR",
        message: "The upstream API rejected this request",
        retryable: false,
      },
    };
  }

  const text = await response.text();
  if (text.trim() === "") return { ok: true, data: {} };
  try {
    return { ok: true, data: JSON.parse(text) as unknown };
  } catch {
    return {
      ok: false,
      error: {
        code: "UPSTREAM_INVALID_RESPONSE",
        message: "The upstream API returned a response that could not be parsed",
        retryable: false,
      },
    };
  }
}

interface ResolvedRuntimeConfig {
  maxAttempts: number;
  retryBaseDelayMs: number;
  fetchImpl: typeof fetch;
  now: () => number;
}

async function executeOpenApiOperation(
  options: OpenApiRuntimeOptions,
  input: unknown,
  context: CapabilityExecutionContext,
  config: ResolvedRuntimeConfig,
): Promise<CapabilityExecutionResult<unknown>> {
  const paging = options.binding.paging;
  if (!paging) {
    const page = await fetchPage(options, input, context, config, {});
    if (!page.ok) return page;
    return {
      ok: true,
      data: page.data,
      provenance: {
        sources: [{ sourceId: options.sourceId }],
        freshness: { asOf: new Date(page.asOf).toISOString() },
      },
    };
  }

  // Follow pages until the dataset ends, the rows wanted are in hand, or the
  // call cap is reached. The target is the plan's own limit when it named
  // one, else the executor's ceiling for this request: fetching past either
  // is work whose rows are cut anyway. The cap is what keeps a wide ask from
  // becoming a hundred calls; stopping on it is reported, never silent.
  const wanted =
    positiveIntegerOr(context.limit, 0) ||
    positiveIntegerOr(context.maximumRows, DEFAULT_WALK_ROWS);
  const maximumPages = positiveIntegerOr(context.maximumPages, DEFAULT_MAX_PAGES);
  const pageSize = positiveIntegerOr(paging.pageSize, DEFAULT_PAGE_SIZE);
  const sizeParameter =
    paging.sizeParameter !== undefined
      ? { [paging.sizeParameter]: String(Math.min(pageSize, wanted)) }
      : {};

  const rows: unknown[] = [];
  let envelope: Record<string, unknown> | undefined;
  let asOf: number | undefined;
  let moreAvailable = false;
  let position: { offset: number; page: number; cursor?: string } = {
    offset: 0,
    page: paging.style === "page" ? positiveIntegerOr(paging.firstPage, 1) : 0,
  };
  // `firstPage: 0` is legal and must not fall through to 1.
  if (paging.style === "page" && paging.firstPage === 0)
    position = { offset: 0, page: 0 };

  for (let pageIndex = 0; pageIndex < maximumPages; pageIndex += 1) {
    const extra: Record<string, string> = { ...sizeParameter };
    if (paging.style === "offset")
      extra[paging.offsetParameter] = String(position.offset);
    if (paging.style === "page") extra[paging.pageParameter] = String(position.page);
    if (paging.style === "cursor" && position.cursor !== undefined) {
      extra[paging.cursorParameter] = position.cursor;
    }

    const page = await fetchPage(options, input, context, config, extra);
    if (!page.ok) return page;
    asOf = asOf === undefined ? page.asOf : Math.min(asOf, page.asOf);

    const body = page.data;
    const pageRows = paging.itemsPath
      ? isPlainRecord(body)
        ? body[paging.itemsPath]
        : undefined
      : body;
    if (!Array.isArray(pageRows)) {
      return {
        ok: false,
        error: {
          code: "UPSTREAM_INVALID_RESPONSE",
          message: paging.itemsPath
            ? `The upstream response has no "${paging.itemsPath}" list to page through`
            : "The upstream response is not a list, so it cannot be paged through",
          retryable: false,
        },
      };
    }
    if (paging.itemsPath && isPlainRecord(body) && envelope === undefined)
      envelope = body;
    rows.push(...pageRows);

    const flagged = paging.hasMorePath
      ? isPlainRecord(body)
        ? body[paging.hasMorePath]
        : undefined
      : undefined;
    const nextCursor =
      paging.style === "cursor" && isPlainRecord(body)
        ? body[paging.nextCursorPath]
        : undefined;
    const hasMore =
      typeof flagged === "boolean"
        ? flagged
        : paging.style === "cursor"
          ? typeof nextCursor === "string" && nextCursor.length > 0
          : pageRows.length >= pageSize && pageRows.length > 0;
    if (!hasMore) break;
    if (rows.length >= wanted) {
      moreAvailable = true;
      break;
    }
    if (pageIndex === maximumPages - 1) {
      moreAvailable = true;
      break;
    }
    position =
      paging.style === "cursor"
        ? { ...position, cursor: nextCursor as string }
        : paging.style === "offset"
          ? { ...position, offset: position.offset + pageRows.length }
          : { ...position, page: position.page + 1 };
  }

  const kept = rows.length > wanted ? rows.slice(0, wanted) : rows;
  const cutByUs = rows.length > wanted;
  // `truncated` is about the ask: the plan named no limit, or named one this
  // walk did not reach, and the dataset goes on. A walk that got exactly the
  // rows asked for is complete, however many more exist.
  const askMet = context.limit !== undefined && kept.length >= context.limit;
  const data = paging.itemsPath
    ? { ...(envelope ?? {}), [paging.itemsPath]: kept }
    : kept;
  return {
    ok: true,
    data,
    provenance: {
      sources: [{ sourceId: options.sourceId }],
      freshness: { asOf: new Date(asOf ?? config.now()).toISOString() },
      ...(moreAvailable || cutByUs ? { moreAvailable: true } : {}),
      ...((moreAvailable || cutByUs) && !askMet ? { truncated: true } : {}),
    },
  };
}

type FetchedPage =
  | { ok: true; data: unknown; asOf: number }
  | { ok: false; error: { code: string; message: string; retryable: boolean } };

/**
 * One upstream call, with the retry and freshness rules every page shares.
 * `transport` carries the runtime's own parameters — paging, never a
 * visitor's — merged into the query string beside the approved ones.
 */
async function fetchPage(
  options: OpenApiRuntimeOptions,
  input: unknown,
  context: CapabilityExecutionContext,
  config: ResolvedRuntimeConfig,
  transport: Record<string, string>,
): Promise<FetchedPage> {
  const request = buildRequest(options.binding, options.baseUrl, input, transport);
  const url = request.url;
  if (!url) {
    return {
      ok: false,
      error: {
        code: "CONFIGURATION_ERROR",
        message: "This capability has no resolvable upstream URL",
        retryable: false,
      },
    };
  }

  if (options.assertAllowedUpstream) {
    options.assertAllowedUpstream(url);
  }

  let lastTransientError: { code: string; message: string } | undefined;

  for (let attempt = 1; attempt <= config.maxAttempts; attempt += 1) {
    if (context.signal?.aborted) {
      throw context.signal.reason ?? new Error("Aborted");
    }

    const headers = options.headers
      ? await options.headers({
          identity: context.identity,
          capabilityId: options.binding.capabilityId,
          sourceId: options.sourceId,
          method: options.binding.method,
          url,
        })
      : {};
    if (request.body !== undefined && !hasHeader(headers, "content-type")) {
      headers["content-type"] = "application/json";
    }

    let response: Response;
    try {
      response = await config.fetchImpl(url, {
        method: options.binding.method,
        headers,
        ...(request.body !== undefined ? { body: request.body } : {}),
        signal: context.signal,
        redirect: "manual",
      });
    } catch (error) {
      if (context.signal?.aborted) {
        throw context.signal.reason ?? error;
      }
      lastTransientError = {
        code: "UPSTREAM_UNAVAILABLE",
        message: "The upstream API could not be reached",
      };
      if (attempt < config.maxAttempts) {
        await delay(backoffDelay(config.retryBaseDelayMs, attempt), context.signal);
        continue;
      }
      return { ok: false, error: { ...lastTransientError, retryable: true } };
    }

    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false,
        error: {
          code: "UPSTREAM_REDIRECTED",
          message:
            "The approved endpoint redirected. Publish the final destination instead — a redirect leaves the origin the catalog approved.",
          retryable: false,
        },
      };
    }

    if (response.status === 429 || response.status >= 500) {
      lastTransientError = {
        code: response.status === 429 ? "UPSTREAM_RATE_LIMITED" : "UPSTREAM_UNAVAILABLE",
        message:
          response.status === 429
            ? "The upstream API rate-limited this request"
            : "The upstream API is currently unavailable",
      };
      if (attempt < config.maxAttempts) {
        await delay(backoffDelay(config.retryBaseDelayMs, attempt), context.signal);
        continue;
      }
      return { ok: false, error: { ...lastTransientError, retryable: true } };
    }

    if (!response.ok) {
      return {
        ok: false,
        error: {
          code: "UPSTREAM_ERROR",
          message: "The upstream API rejected this request",
          retryable: false,
        },
      };
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      return {
        ok: false,
        error: {
          code: "UPSTREAM_INVALID_RESPONSE",
          message: "The upstream API returned a response that could not be parsed",
          retryable: false,
        },
      };
    }

    const fetchedAt = config.now();
    const reported = reportedDataAge(response.headers, fetchedAt);
    const limit = options.binding.freshnessMaximumAgeSeconds;
    if (limit !== undefined && reported !== undefined) {
      const ageSeconds = Math.max(0, (fetchedAt - reported.asOf) / 1000);
      if (ageSeconds > limit) {
        return {
          ok: false,
          error: {
            code: "STALE_UPSTREAM_RESULT",
            message: `The upstream reported data ${Math.round(ageSeconds)}s old, above the approved limit of ${limit}s`,
            retryable: false,
          },
        };
      }
    }

    return { ok: true, data, asOf: reported?.asOf ?? fetchedAt };
  }

  return {
    ok: false,
    error: {
      ...(lastTransientError ?? {
        code: "UPSTREAM_UNAVAILABLE",
        message: "The upstream API is currently unavailable",
      }),
      retryable: true,
    },
  };
}

function backoffDelay(baseMs: number, attempt: number): number {
  const exponential = baseMs * 2 ** (attempt - 1);
  const jitter = Math.random() * baseMs;
  return exponential + jitter;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Forwards only the owner-approved URL/body allow-lists, regardless of what
 * extra keys `input` happens to carry. URL values become path/query values;
 * POST body values become top-level JSON object properties.
 */
function buildRequest(
  binding: OpenApiOperationBinding,
  baseUrl: string | undefined,
  input: unknown,
  transport: Record<string, string> = {},
): { url?: string; body?: string } {
  const base = binding.serverUrl ?? baseUrl;
  if (!base) return {};

  const params = isPlainRecord(input) ? input : {};
  let path = binding.path;
  const query = new URLSearchParams();

  for (const key of binding.contentParameters) {
    if (!(key in params)) continue;
    const value = params[key];
    if (value === undefined) continue;
    const placeholder = `{${key}}`;
    if (path.includes(placeholder)) {
      path = path.split(placeholder).join(encodeURIComponent(String(value)));
    } else {
      query.set(key, String(value));
    }
  }

  // The runtime's own parameters (paging) go beside the approved ones. They
  // never come from `params`: a plan cannot name a page, and a declared
  // paging parameter that is also an approved visitor parameter is the
  // runtime's to set, so it wins here.
  for (const [key, value] of Object.entries(transport)) query.set(key, value);

  const url = new URL(path, base);
  const queryString = query.toString();
  if (queryString) url.search = queryString;

  if (binding.method !== "POST") return { url: url.toString() };
  const body: Record<string, unknown> = {};
  for (const key of binding.bodyParameters ?? []) {
    if (!(key in params) || params[key] === undefined) continue;
    body[key] = params[key];
  }
  return { url: url.toString(), body: JSON.stringify(body) };
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const expected = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === expected);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveIntegerOr(value: number | undefined, fallback: number): number {
  return Number.isInteger(value) && Number(value) > 0 ? Number(value) : fallback;
}

/**
 * When the upstream says its data was current, from the response headers.
 *
 * This is the REST-shaped answer to a question GraphQL settles differently. A
 * GraphQL host supplies `resolveProvenance` and can report a cache timestamp
 * from wherever it knows one; a REST response carries the answer in the
 * protocol, so read it rather than asking the host to.
 *
 * `Last-Modified` is preferred — it is a statement about the data. `Date` less
 * `Age` is the fallback, which is what a caching proxy in front of the API
 * reports: `Date` is when the origin generated the response and `Age` is how
 * long the cache has held it, so the difference is when the data was actually
 * current. `Age` alone is relative to a `Date` we would then be guessing.
 *
 * Returns undefined when the upstream reports nothing, which is honest: no age
 * is not the same as age zero, and treating it as zero would let a freshness
 * limit pass on an API that never said anything.
 */
function reportedDataAge(
  headers: Headers,
  fetchedAt: number,
): { asOf: number } | undefined {
  const lastModified = headers.get("last-modified");
  if (lastModified) {
    const parsed = Date.parse(lastModified);
    if (Number.isFinite(parsed)) return { asOf: parsed };
  }

  const date = headers.get("date");
  const age = headers.get("age");
  if (date && age !== null) {
    const parsedDate = Date.parse(date);
    const parsedAge = Number(age);
    if (Number.isFinite(parsedDate) && Number.isInteger(parsedAge) && parsedAge >= 0) {
      // Clamped: a proxy reporting an Age larger than the document is old would
      // otherwise produce an asOf in the future relative to Date.
      return { asOf: Math.min(parsedDate - parsedAge * 1000, fetchedAt) };
    }
  }

  return undefined;
}
