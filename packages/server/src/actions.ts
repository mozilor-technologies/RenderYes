/**
 * The server's side of an action: the confirmation round trip and the
 * envelope a browser receives.
 *
 * The executor in `@renderyes/data-runtime` decides whether an action may run.
 * What it cannot decide is whether the visitor confirmed, because it issues no
 * tokens. That is this file: a confirming action's first request is answered
 * with a single-use token bound to the catalog, the action, the exact input
 * and the visitor's owner key; the second request carries the token, and only
 * then is the executor told `confirmed: true`. A token for a different input,
 * a different visitor, a different action, or one already spent, confirms
 * nothing.
 */

/** What a token stands for. Never leaves the server. */
export interface ActionConfirmationRecord {
  catalogId: string;
  actionId: string;
  /** Canonical JSON of the input the visitor was shown, so the confirm cannot run a different one. */
  inputJson: string;
  /** The opaque owner key from `resolveViewOwner`, so one visitor's token is useless to another. */
  ownerKey: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

/**
 * Where pending confirmations live between the two requests.
 *
 * Deliberately narrow, and async, so a host running more than one process can
 * back it with the same store its sessions use. The default is in-memory and
 * therefore per-process: a visitor whose confirm lands on a different replica
 * is told the confirmation expired and asked to press again, which is the
 * safe failure.
 */
export interface ActionConfirmationStore {
  /** Records one pending confirmation and returns its token. */
  issue(record: ActionConfirmationRecord): Promise<string>;
  /**
   * Returns the record for a token and forgets it, so a token is spent whether
   * or not what follows succeeds. Undefined for a token it does not hold.
   */
  take(token: string): Promise<ActionConfirmationRecord | undefined>;
}

/** How long a visitor has to confirm. Long enough to read; short enough that a stale tab does not hold a live write. */
export const DEFAULT_CONFIRMATION_TTL_MS = 10 * 60 * 1000;

/** Bounds how many pending confirmations one process holds; the oldest go first. */
const MAX_PENDING_CONFIRMATIONS = 10_000;

export function createMemoryActionConfirmationStore(
  options: { now?: () => number } = {},
): ActionConfirmationStore {
  const now = options.now ?? Date.now;
  const pending = new Map<string, ActionConfirmationRecord>();
  return {
    async issue(record) {
      for (const [token, held] of pending) {
        if (held.expiresAt <= now()) pending.delete(token);
      }
      while (pending.size >= MAX_PENDING_CONFIRMATIONS) {
        const oldest = pending.keys().next().value;
        if (oldest === undefined) break;
        pending.delete(oldest);
      }
      const token = globalThis.crypto.randomUUID();
      pending.set(token, { ...record });
      return token;
    },
    async take(token) {
      const held = pending.get(token);
      pending.delete(token);
      return held ? { ...held } : undefined;
    },
  };
}

/**
 * Sorts object keys at every depth so two spellings of one input compare
 * equal, and two different inputs never do. Arrays keep their order.
 */
export function canonicalActionInput(value: unknown): string {
  const canonicalize = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(canonicalize);
    if (node === null || typeof node !== "object") return node;
    return Object.fromEntries(
      Object.entries(node as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, canonicalize(nested)]),
    );
  };
  return JSON.stringify(canonicalize(value));
}

/** Where a press says it came from. Checked against the published UI catalog. */
export interface ActionRequestOrigin {
  /** The registered component's id (`defineView` / `defineHostComponent`). */
  componentId: string;
  /** The declared action name the component raised. */
  actionName: string;
  surfaceId?: string;
  sourceComponentId?: string;
}

/** Everything `runAction` takes. */
export interface RunActionInput {
  catalogId: string;
  actionId: string;
  /** What the component attached. Validated server-side; trusted nowhere before that. */
  input: unknown;
  /** The token a `confirmation-required` answer carried, on the second request. */
  confirmationToken?: string;
  origin: ActionRequestOrigin;
  request: unknown;
}

export type ActionResult =
  | {
      ok: true;
      status: "done";
      catalogId: string;
      actionId: string;
      data: unknown;
      completedAt: string;
      sourceIds: readonly string[];
    }
  | {
      ok: true;
      status: "confirmation-required";
      catalogId: string;
      actionId: string;
      confirmation: {
        token: string;
        /** ISO 8601. */
        expiresAt: string;
        /** The action's declared purpose — what the visitor is being asked to confirm. */
        purpose: string;
        /** The input the token is bound to, echoed so the component can show exactly what will run. */
        input: unknown;
      };
    }
  | {
      ok: false;
      kind: "refused";
      catalogId: string;
      actionId: string;
      code: string;
      /** Visitor-safe. The operator's message went to the audit line, never here. */
      reason: string;
    };

/**
 * The one sentence per code a browser may receive. Everything the executor or
 * the host's code wrote is for an operator and stays in the audit line.
 */
const VISITOR_ACTION_REASON: Record<string, string> = {
  AUTHENTICATION_REQUIRED: "Sign in to do this.",
  MISSING_IDENTITY: "Sign in to do this.",
  PERMISSION_DENIED: "You do not have access to do this.",
  RATE_LIMITED: "Too many requests right now. Try again in a moment.",
  INVALID_INPUT: "That request was not valid.",
  UNKNOWN_ACTION: "That action is not available.",
  RUNTIME_NOT_FOUND: "That action is not available.",
  CONFIGURATION_ERROR: "That action is not available.",
  ACTION_NOT_DECLARED: "That action is not available from here.",
  CONFIRMATION_REQUIRED: "Confirm first.",
  CONFIRMATION_INVALID: "That confirmation has expired. Press again to confirm.",
  TIMEOUT: "That took too long. Try again.",
  ABORTED: "That was cancelled.",
};

export function visitorActionReason(code: string, hostReason?: string): string {
  // The host's own refusal (`allowExecution` with a code) carries a reason
  // written for the visitor; every other message is the operator's and
  // stays behind the code.
  return VISITOR_ACTION_REASON[code] ?? hostReason ?? "That could not be done.";
}
