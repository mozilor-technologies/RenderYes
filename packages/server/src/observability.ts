/**
 * Model-call observability, without a vendor in the package.
 *
 * Two layers, deliberately separate:
 *
 *  1. `ModelCallEvent` + the `onModelCall` config hook. Zero dependencies, no
 *     opinion about where traces go — the same shape as `onComposeMetrics`.
 *     A host can log to stdout, push to its own pipeline, or ignore it.
 *  2. `createOtlpModelObserver`, an OTLP/HTTP+JSON exporter emitting spans
 *     that follow the OpenTelemetry GenAI semantic conventions.
 *
 * Layer 2 has no dependency either — not on an observability SDK, not on
 * `@opentelemetry/api`. OTLP over HTTP with JSON encoding is a POST with a
 * JSON body, so a few dozen lines replace a dependency tree. That matters
 * more than usual here: this package is installed into someone else's
 * backend, and every dependency we add is one they inherit.
 *
 * The vendor-neutrality is real rather than nominal. Langfuse ingests these
 * spans natively at `/api/public/otel/v1/traces`; so does any OTLP collector,
 * which is what routes the same bytes to Datadog, Honeycomb, or Grafana. A
 * host switches backends by changing a URL, not by changing this package or
 * their own code.
 */

import type { SystemOneClassification } from "./system-one.js";

/** One logical model call. A planner repair attempt is a separate event. */
export interface ModelCallEvent {
  /**
   * What the call was for. `classify` is a System One decision — the
   * pre-planner classifier asked which capability answers a prompt — emitted
   * beside the `plan` event of the same attempt under the same trace id.
   * `chat` is one round of `@renderyes/agent`'s conversation loop: a turn is
   * one trace, each model call in it one span (`traceIdForTurn`).
   */
  operation: "plan" | "classify" | "chat";
  /**
   * The conversation a `chat` call belongs to, so a backend can group a
   * conversation's turns (Langfuse's session). An opaque id, never the person.
   */
  sessionId?: string;
  /**
   * The tools the model asked for in this call. Names always; `input` only
   * with `captureModelPrompts`, as it can hold what the person typed.
   */
  toolCalls?: Array<{ name: string; input?: unknown }>;
  /**
   * The conversation as the model saw it, for a `chat` call, only with
   * `captureModelPrompts`. `systemPrompt` carries the instructions.
   */
  messages?: unknown[];
  /**
   * Shared by every model call in one compose, so a repair loop reads as one
   * trace with three spans rather than three unrelated calls. This is the
   * whole reason the 23-57s latency question was hard to answer from logs.
   */
  traceId: string;
  providerId: string;
  modelId?: string;
  /** 0 on the first attempt; 1+ on planner repair attempts. */
  attempt: number;
  /** Epoch milliseconds when the call started. */
  startedAt: number;
  durationMs: number;
  inputTokens?: number;
  outputTokens?: number;
  /**
   * HTTP requests this one logical call actually made — 2 when a provider
   * rejected the structured schema and the adapter retried in plain JSON
   * mode. Reported because it is billed but otherwise invisible.
   */
  httpCalls?: number;
  outcome: "ok" | "error";
  /** Present when `outcome` is `"error"`. Redacted of credential shapes. */
  error?: string;
  catalogId?: string;
  /**
   * Prompt and completion text, present only when the host sets
   * `captureModelPrompts: true`.
   *
   * Off by default and never implied by enabling tracing. The prompt is the
   * visitor's own words and the system prompt contains the host's whole
   * catalog — capability descriptions, field names, component inventory. Both
   * are things a host may have promised not to send to a third party, so
   * turning on observability must not quietly start shipping them.
   */
  systemPrompt?: string;
  userPrompt?: string;
  completion?: string;
  /**
   * Present on `classify` events only: the System One decision, the path it
   * routed to, and — in shadow mode — whether the language model agreed.
   * Shape-only, like the rest of this event: ids, numbers and rule names,
   * never the prompt.
   */
  classification?: SystemOneClassification;
}

export type ModelCallObserver = (event: ModelCallEvent) => void;

/** 32 lowercase hex characters, as OTLP requires for a trace id. */
export function newTraceId(): string {
  return globalThis.crypto.randomUUID().replace(/-/g, "");
}

/**
 * The trace id of an agent turn, from its turn id (`run-<uuid>`): the same id
 * every time, so the turn's model calls, its end and anything the host adds
 * (`annotate`) land in one trace. Any other id is hashed to 32 hex characters.
 */
export function traceIdForTurn(turnId: string): string {
  const hex = turnId.replace(/^run-/, "").replace(/-/g, "").toLowerCase();
  if (/^[0-9a-f]{32}$/.test(hex)) return hex;
  // FNV-1a over the id, four times with different seeds: stable and dependency-free.
  let out = "";
  for (let seed = 0; seed < 4; seed += 1) {
    let hash = 0x811c9dc5 ^ seed;
    for (let index = 0; index < turnId.length; index += 1) {
      hash ^= turnId.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }
    out += (hash >>> 0).toString(16).padStart(8, "0");
  }
  return out;
}

/** 16 lowercase hex characters, as OTLP requires for a span id. */
function newSpanId(): string {
  return globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

type OtlpValue =
  | { stringValue: string }
  | { intValue: string }
  | { boolValue: boolean }
  | { arrayValue: { values: Array<{ stringValue: string }> } };

function attr(
  key: string,
  value: string | number | boolean | string[] | undefined,
): Array<{ key: string; value: OtlpValue }> {
  if (value === undefined) return [];
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    return [
      {
        key,
        value: { arrayValue: { values: value.map((one) => ({ stringValue: one })) } },
      },
    ];
  }
  const otlp: OtlpValue =
    typeof value === "number"
      ? { intValue: String(Math.round(value)) }
      : typeof value === "boolean"
        ? { boolValue: value }
        : { stringValue: value };
  return [{ key, value: otlp }];
}

/** The longest captured text kept in one attribute: a span is not a transcript store. */
const LONGEST_ATTRIBUTE = 20_000;

/** JSON for a captured value, cut to LONGEST_ATTRIBUTE. */
function captured(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  let json: string;
  try {
    json = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    json = String(value);
  }
  return json.length > LONGEST_ATTRIBUTE
    ? `${json.slice(0, LONGEST_ATTRIBUTE)}… [${json.length - LONGEST_ATTRIBUTE} more characters]`
    : json;
}

/**
 * Maps our provider ids onto `gen_ai.system` values the conventions define.
 * An unknown id passes through rather than being dropped: a host running its
 * own provider should still see which one produced a span.
 */
function genAiSystem(providerId: string): string {
  if (providerId === "openai") return "openai";
  if (providerId === "gemini") return "gcp.gemini";
  return providerId;
}

/**
 * The System One decision as span attributes. Confidence travels as a
 * string: OTLP integers would round 0.93 to 1, and the whole point of the
 * number is the part after the point.
 */
function classificationAttributes(classification: SystemOneClassification | undefined) {
  if (!classification) return [];
  return [
    ...attr("renderyes.system_one.path", classification.path),
    ...attr("renderyes.system_one.reason", classification.reason),
    ...attr("renderyes.system_one.capability_id", classification.capabilityId),
    ...attr(
      "renderyes.system_one.confidence",
      classification.confidence !== undefined
        ? String(classification.confidence)
        : undefined,
    ),
    ...attr(
      "renderyes.system_one.in_scope",
      classification.inScope !== undefined ? String(classification.inScope) : undefined,
    ),
    ...attr(
      "renderyes.system_one.candidate_ids",
      classification.candidateIds ? classification.candidateIds.join(",") : undefined,
    ),
    ...attr(
      "renderyes.system_one.chosen_capability_id",
      classification.chosenCapabilityId,
    ),
    ...attr("renderyes.system_one.shadow", classification.shadow),
    ...attr(
      "renderyes.system_one.agreed",
      classification.agreed === null ? "unknown" : classification.agreed,
    ),
    ...attr(
      "renderyes.system_one.planner_capability_ids",
      classification.plannerCapabilityIds
        ? classification.plannerCapabilityIds.join(",")
        : undefined,
    ),
  ];
}

export interface OtlpObserverConfig {
  /**
   * Full OTLP traces endpoint. For Langfuse this is
   * `https://cloud.langfuse.com/api/public/otel/v1/traces` (or the `us.`,
   * `jp.`, or `hipaa.` host, or a self-hosted origin). For anything else it
   * is that backend's own OTLP/HTTP traces URL, or a local collector.
   */
  endpoint: string;
  /**
   * Sent verbatim. Langfuse expects
   * `{ authorization: "Basic " + base64(publicKey + ":" + secretKey) }` and
   * `{ "x-langfuse-ingestion-version": "4" }` for real-time ingestion.
   *
   * Credentials are taken as a value here rather than read from the
   * environment by this module, because a host already resolves its own
   * secrets and should not have to adopt our variable names to do it.
   */
  headers?: Record<string, string>;
  /** `service.name` on the resource. Defaults to `renderyes`. */
  serviceName?: string;
  /** Spans buffered before an early flush. Defaults to 20. */
  maxBatchSize?: number;
  /** Idle milliseconds before flushing a partial batch. Defaults to 2000. */
  flushIntervalMs?: number;
  /** Injectable for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Called when an export fails. Defaults to a single `console.warn`. */
  onExportError?: (error: unknown) => void;
  /**
   * `deployment.environment` on the resource and Langfuse's environment on
   * every span: production, staging, local. Lower-case letters, digits, `-`
   * and `_`.
   */
  environment?: string;
  /** Tags on every trace this observer sends (Langfuse's trace tags): a test run's name, say. */
  tags?: string[];
}

/**
 * Something the host adds to a trace beside the model calls: a guardrail that
 * answered without the model, a rule that fired, a retry. Shape and names
 * only, like the rest; never the person's words unless the host puts them
 * there itself.
 */
export interface TraceAnnotation {
  traceId: string;
  name: string;
  /** Epoch milliseconds. Defaults to now. */
  at?: number;
  sessionId?: string;
  attributes?: Record<string, string | number | boolean | string[]>;
  /** Marks the annotation as a warning or an error in the backend. */
  level?: "info" | "warning" | "error";
}

/**
 * The end of an agent turn, as `@renderyes/agent`'s `onTurn` reports it (its
 * `TurnTelemetry` fits): outcome, steps and totals. No content.
 */
export interface TraceTurn {
  turnId: string;
  conversationId: string;
  startedAt: number;
  endedAt: number;
  outcome: string;
  trigger?: string;
  stepBefore?: string;
  stepAfter?: string;
  stuck?: boolean;
  visitorLeft?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  modelCalls?: unknown[];
  toolCalls?: Array<{ name: string; ok?: boolean }>;
}

export interface OtlpModelObserver {
  /** Pass to `ViewServerConfig.onModelCall`, or to the agent's `onModelCall`. */
  observe: ModelCallObserver;
  /** Adds the host's own event to a trace (`traceIdForTurn` for an agent turn). */
  annotate: (annotation: TraceAnnotation) => void;
  /** The turn's end as one span over the whole turn: pass the agent's `onTurn` record. */
  turn: (record: TraceTurn) => void;
  /** Sends anything buffered. Await before exit so a batch isn't lost. */
  flush: () => Promise<void>;
}

/**
 * Builds an observer that exports GenAI-convention spans over OTLP/HTTP+JSON.
 *
 * Export is fire-and-forget and failure-tolerant by construction: a tracing
 * backend being down, slow, or misconfigured must never fail a compose or
 * delay a visitor. Spans are buffered and flushed on a timer, so a burst of
 * repair attempts costs one request rather than three.
 */
export function createOtlpModelObserver(config: OtlpObserverConfig): OtlpModelObserver {
  const maxBatchSize = config.maxBatchSize ?? 20;
  const flushIntervalMs = config.flushIntervalMs ?? 2_000;
  const fetchImpl = config.fetchImpl ?? fetch;
  const onExportError =
    config.onExportError ??
    ((error: unknown) =>
      console.warn(`[renderyes:otel] export failed: ${String(error)}`));

  let buffer: unknown[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function send(spans: unknown[]): Promise<void> {
    if (spans.length === 0) return;
    const body = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              ...attr("service.name", config.serviceName ?? "renderyes"),
              ...attr("telemetry.sdk.name", "renderyes"),
              ...attr("deployment.environment", config.environment),
            ],
          },
          scopeSpans: [{ scope: { name: "@renderyes/server" }, spans }],
        },
      ],
    };
    try {
      const response = await fetchImpl(config.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", ...config.headers },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        onExportError(new Error(`OTLP endpoint returned ${response.status}`));
      }
    } catch (cause) {
      onExportError(cause);
    }
  }

  async function flush(): Promise<void> {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    const pending = buffer;
    buffer = [];
    await send(pending);
  }

  function scheduleFlush() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, flushIntervalMs);
    // Never hold the process open for telemetry.
    timer.unref?.();
  }

  /** What every span carries: the environment and the observer's tags. */
  const common = (sessionId: string | undefined) => [
    ...attr("langfuse.environment", config.environment),
    ...attr("langfuse.trace.tags", config.tags),
    ...attr("session.id", sessionId),
    ...attr("langfuse.session.id", sessionId),
  ];
  const push = (span: unknown) => {
    buffer.push(span);
    if (buffer.length >= maxBatchSize) void flush();
    else scheduleFlush();
  };
  const nano = (ms: number) => (BigInt(Math.round(ms)) * 1_000_000n).toString();
  const FAILED_OUTCOMES = new Set(["failed", "model-error", "timeout"]);

  return {
    flush,
    annotate(annotation) {
      const at = annotation.at ?? Date.now();
      push({
        traceId: annotation.traceId,
        spanId: newSpanId(),
        // `kind: 1` is INTERNAL — something this process did, not a call out.
        kind: 1,
        name: annotation.name,
        startTimeUnixNano: nano(at),
        endTimeUnixNano: nano(at),
        attributes: [
          ...common(annotation.sessionId),
          ...attr("langfuse.observation.type", "event"),
          ...attr(
            "langfuse.observation.level",
            annotation.level
              ? annotation.level.toUpperCase().replace("INFO", "DEFAULT")
              : undefined,
          ),
          ...Object.entries(annotation.attributes ?? {}).flatMap(([key, value]) =>
            attr(key, value),
          ),
        ],
        status:
          annotation.level === "error"
            ? { code: 2, message: annotation.name }
            : { code: 1 },
      });
    },
    turn(record) {
      const failed = FAILED_OUTCOMES.has(record.outcome);
      push({
        traceId: traceIdForTurn(record.turnId),
        spanId: newSpanId(),
        kind: 1,
        name: `turn ${record.outcome}`,
        startTimeUnixNano: nano(record.startedAt),
        endTimeUnixNano: nano(Math.max(record.endedAt, record.startedAt)),
        attributes: [
          ...common(record.conversationId),
          ...attr("langfuse.trace.name", "agent turn"),
          ...attr("renderyes.turn_id", record.turnId),
          ...attr("renderyes.outcome", record.outcome),
          ...attr("renderyes.trigger", record.trigger),
          ...attr("renderyes.step_before", record.stepBefore),
          ...attr("renderyes.step_after", record.stepAfter),
          ...attr("renderyes.stuck", record.stuck),
          ...attr("renderyes.visitor_left", record.visitorLeft),
          ...attr("gen_ai.usage.input_tokens", record.inputTokens),
          ...attr("gen_ai.usage.output_tokens", record.outputTokens),
          ...attr("renderyes.model_calls", record.modelCalls?.length),
          ...attr(
            "renderyes.tools",
            record.toolCalls?.map(
              (tool) => `${tool.name}${tool.ok === false ? " (failed)" : ""}`,
            ),
          ),
        ],
        status: failed ? { code: 2, message: record.outcome } : { code: 1 },
      });
    },
    observe(event) {
      const startNano = BigInt(Math.round(event.startedAt)) * 1_000_000n;
      const endNano = startNano + BigInt(Math.round(event.durationMs)) * 1_000_000n;
      const chat = event.operation === "chat";
      push({
        traceId: event.traceId,
        spanId: newSpanId(),
        // `kind: 3` is CLIENT — this process calling out to a model service.
        kind: 3,
        name: `${event.operation} ${event.modelId ?? event.providerId}`,
        startTimeUnixNano: startNano.toString(),
        endTimeUnixNano: endNano.toString(),
        attributes: [
          ...attr("gen_ai.system", genAiSystem(event.providerId)),
          ...attr("gen_ai.operation.name", event.operation === "plan" ? "chat" : "chat"),
          ...attr("gen_ai.request.model", event.modelId),
          ...attr("gen_ai.response.model", event.modelId),
          ...attr("gen_ai.usage.input_tokens", event.inputTokens),
          ...attr("gen_ai.usage.output_tokens", event.outputTokens),
          // Not in the conventions, but the two numbers that explain this
          // system's latency and cost — a repair is a whole extra call, and a
          // schema fallback silently doubles one.
          ...attr("renderyes.attempt", event.attempt),
          ...attr("renderyes.http_calls", event.httpCalls),
          ...attr("renderyes.catalog_id", event.catalogId),
          // A planner call's prompt and completion as plain text; a chat round's go
          // in Langfuse's input and output below, as structured JSON and cut to size.
          ...(chat
            ? []
            : [
                ...attr(
                  "gen_ai.prompt",
                  event.systemPrompt
                    ? `${event.systemPrompt}\n\n${event.userPrompt ?? ""}`
                    : event.userPrompt,
                ),
                ...attr("gen_ai.completion", event.completion),
              ]),
          ...attr("error.message", event.error),
          ...classificationAttributes(event.classification),
          ...common(event.sessionId),
          ...attr(
            "renderyes.tool_calls",
            event.toolCalls?.map((call) => call.name),
          ),
          // An agent round, in Langfuse's own words: a generation whose input is
          // the conversation and whose output is the reply and the tools it asked for.
          ...(chat
            ? [
                ...attr("langfuse.trace.name", "agent turn"),
                ...attr("langfuse.observation.type", "generation"),
                ...attr(
                  "langfuse.observation.input",
                  event.messages
                    ? captured({
                        instructions: event.systemPrompt,
                        messages: event.messages,
                      })
                    : undefined,
                ),
                ...attr(
                  "langfuse.observation.output",
                  event.completion !== undefined
                    ? captured({
                        text: event.completion,
                        ...(event.toolCalls?.length
                          ? { toolCalls: event.toolCalls }
                          : {}),
                      })
                    : undefined,
                ),
              ]
            : []),
        ],
        status:
          event.outcome === "ok" ? { code: 1 } : { code: 2, message: event.error ?? "" },
      });
    },
  };
}
