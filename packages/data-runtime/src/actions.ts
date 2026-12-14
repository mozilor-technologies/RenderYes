/**
 * The action executor: the one path by which a visitor's press changes state.
 *
 * It runs the same gates a read does, in the same order — is there such an
 * action, is there a runtime for it, is the session signed in, does it hold
 * every declared permission, can every declared session key be resolved, does
 * the host veto it — and then two a read does not have: the input came from a
 * browser rather than a validated plan, so it is validated here against the
 * declared schema; and an action whose policy says `confirm` runs only when
 * the caller asserts the confirmation was obtained, which the server does only
 * after a single-use token round trip.
 *
 * `authorizeAction` is the chain without the execution. The server runs it
 * before issuing a confirmation token, so a visitor is never asked to confirm
 * something that would then be refused — and so the refusal reason reaches
 * them at the press, not after the confirm.
 *
 * Every execution is audited through `host.auditAction`, and the absence of
 * that hook is a refusal: there is no configuration in which this package
 * changes state silently.
 */
import { readVeto } from "./index.js";
import {
  findAction,
  type ActionDescriptor,
  type ActionExecutionResult,
  type CapabilityCatalog,
} from "@renderyes/capability-catalog";
import {
  validateActionInput,
  validateActionOutput,
  type ActionRuntime,
} from "@renderyes/capability-catalog/server";
import type {
  ActionAuditEvent,
  DataExecutorOptions,
  ExecutionFailure,
  ExecutionFailureCode,
  TrustedExecutionHost,
} from "./index.js";
import {
  createExecutionSignal,
  effectiveTimeout,
  raceWithAbort,
} from "./execution-shared.js";

/** Where a press came from, for the audit line and the host's veto. */
export interface ActionOrigin {
  surfaceId?: string;
  sourceComponentId?: string;
  componentId?: string;
}

export interface AuthorizeActionInput<Session> {
  catalog: CapabilityCatalog;
  actionRuntimes: ReadonlyMap<string, ActionRuntime>;
  actionId: string;
  /** What the pressing component sent. Validated here; trusted nowhere before this. */
  input: unknown;
  session: Session;
  host: TrustedExecutionHost<Session>;
  origin?: ActionOrigin;
}

export interface ExecuteActionInput<Session> extends AuthorizeActionInput<Session> {
  /**
   * Whether the visitor confirmed. The caller asserts it; this package cannot
   * verify a token it did not issue. The server sets it only after the
   * confirmation round trip, and a caller that sets it without one has made
   * the decision this flag records.
   */
  confirmed: boolean;
  signal?: AbortSignal;
  options?: Pick<DataExecutorOptions, "defaultTimeoutMs" | "maximumTimeoutMs" | "now">;
}

export interface AuthorizedAction {
  ok: true;
  action: ActionDescriptor;
  runtime: ActionRuntime;
  identity: Readonly<Record<string, unknown>>;
  permissions: ReadonlySet<string>;
}

export type ActionAuthorization = AuthorizedAction | ExecutionFailure;

export interface ActionSuccess {
  ok: true;
  data: unknown;
  /** ISO 8601, when the host's code returned. */
  completedAt: string;
  /** The declared sources the action changed, for a component that reports where. */
  sourceIds: readonly string[];
}

export type ActionOutcome = ActionSuccess | ExecutionFailure;

function failure(
  code: ExecutionFailureCode,
  message: string,
  retryable: boolean,
): ExecutionFailure {
  return { ok: false, error: { code, message, retryable } };
}

/**
 * Everything short of running it.
 *
 * Validation of the input happens here, before any upstream work, and before
 * a confirmation is issued — so the token the server mints is for an input
 * that would pass. Permissions and identity are resolved from the session the
 * same way a read's are; nothing in `input` can name either.
 */
export async function authorizeAction<Session>(
  input: AuthorizeActionInput<Session>,
): Promise<ActionAuthorization> {
  if (!input.host.auditAction) {
    return failure(
      "CONFIGURATION_ERROR",
      "Actions run only where TrustedExecutionHost.auditAction is wired. An unaudited " +
        "write is the one thing this executor exists to make impossible.",
      false,
    );
  }

  const action = findAction(input.catalog, input.actionId);
  if (!action) {
    return failure("UNKNOWN_ACTION", `Unknown action "${input.actionId}"`, false);
  }

  const runtime = input.actionRuntimes.get(action.id);
  if (!runtime || runtime.actionId !== action.id) {
    return failure(
      "RUNTIME_NOT_FOUND",
      `No runtime is registered for action "${action.id}". Supply it in the server's actionRuntimes.`,
      false,
    );
  }

  if (
    action.policy.authentication === "session" &&
    !(await input.host.isAuthenticated(input.session))
  ) {
    return failure(
      "AUTHENTICATION_REQUIRED",
      `Action "${action.id}" requires an authenticated session`,
      false,
    );
  }

  const permissions = new Set<string>();
  for (const permission of action.policy.requiredPermissions ?? []) {
    if (!(await input.host.hasPermission(input.session, permission))) {
      return failure(
        "PERMISSION_DENIED",
        `Missing required permission "${permission}"`,
        false,
      );
    }
    permissions.add(permission);
  }

  const identity: Record<string, unknown> = {};
  for (const key of action.requiredSessionKeys) {
    const value = await input.host.getSessionValue(input.session, key);
    if (value === undefined) {
      return failure(
        "MISSING_IDENTITY",
        `Missing required trusted session key "${key}"`,
        false,
      );
    }
    identity[key] = value;
  }

  // The host's last veto, with the same shape a read's has. `requestId` is
  // the action's own id here: there is no plan, so no request to name.
  if (input.host.allowExecution) {
    const vetoed = readVeto(
      await input.host.allowExecution({
        session: input.session,
        requestId: action.id,
        capabilityId: action.id,
      }),
      { code: "RATE_LIMITED", message: "The action is temporarily rate limited" },
    );
    if (vetoed) return vetoed;
  }

  const validated = validateActionInput(input.catalog, action.id, input.input);
  if (!validated.ok) {
    return failure(
      "INVALID_INPUT",
      validated.issues.map((issue) => `${issue.path} ${issue.message}`).join("; "),
      false,
    );
  }

  return {
    ok: true,
    action,
    runtime,
    identity: Object.freeze({ ...identity }),
    permissions,
  };
}

/**
 * Authorizes, runs, validates the result, and audits — in that order, and
 * the audit always, including for a refusal.
 */
export async function executeAction<Session>(
  input: ExecuteActionInput<Session>,
): Promise<ActionOutcome> {
  const now = input.options?.now ?? Date.now;
  const startedAt = now();
  // `ran` is whether the host's code was invoked, stated by the call site
  // rather than inferred from the code: a host's own `execute` may report
  // PERMISSION_DENIED, and that is a write that ran and failed, not one this
  // executor refused.
  const settle = async (
    outcome: ActionOutcome,
    detail: Pick<ActionAuditEvent, "input" | "identity">,
    ran: boolean,
  ): Promise<ActionOutcome> => {
    const event: ActionAuditEvent = {
      actionId: input.actionId,
      outcome: outcome.ok ? "succeeded" : ran ? "failed" : "refused",
      ...(outcome.ok
        ? {}
        : { failureCode: outcome.error.code, failureMessage: outcome.error.message }),
      ...detail,
      confirmed: input.confirmed,
      ...(input.origin ? { origin: input.origin } : {}),
      durationMs: Math.max(0, now() - startedAt),
      at: new Date(now()).toISOString(),
    };
    // Awaited, and a throw here is the host's audit sink failing — which is
    // reported as the action failing, because a write whose audit line was
    // lost is not a write this package will report as done.
    if (input.host.auditAction) {
      try {
        await input.host.auditAction(event);
      } catch (cause) {
        if (outcome.ok) {
          return failure(
            "RUNTIME_ERROR",
            `The action ran but its audit sink threw: ${cause instanceof Error ? cause.message : String(cause)}`,
            false,
          );
        }
      }
    }
    return outcome;
  };

  const authorized = await authorizeAction(input);
  if (!authorized.ok) return settle(authorized, {}, false);

  const { action, runtime, identity } = authorized;
  if (action.policy.confirm && !input.confirmed) {
    return settle(
      failure(
        "CONFIRMATION_REQUIRED",
        `Action "${action.id}" runs only after the visitor confirms`,
        false,
      ),
      { input: input.input, identity },
      false,
    );
  }

  const timeoutMs = effectiveTimeout(action.policy.timeoutMs, input.options);
  const executionSignal = createExecutionSignal(input.signal, timeoutMs);
  let result: ActionExecutionResult<unknown>;
  try {
    result = await raceWithAbort(
      runtime.execute(input.input, { identity, signal: executionSignal.signal }),
      executionSignal.signal,
    );
  } catch (cause) {
    const outcome = executionSignal.timedOut()
      ? failure("TIMEOUT", `Action "${action.id}" timed out after ${timeoutMs}ms`, true)
      : executionSignal.signal.aborted
        ? failure("ABORTED", "The action was cancelled", false)
        : failure(
            "RUNTIME_ERROR",
            // The host's own code threw; the message is theirs and goes to
            // their audit sink, never to a visitor.
            cause instanceof Error ? cause.message : "Action execution failed",
            false,
          );
    return settle(outcome, { input: input.input, identity }, true);
  } finally {
    executionSignal.cleanup();
  }

  if (!result.ok) {
    return settle(
      failure(
        // A host-reported failure keeps its own code where it is one of ours,
        // and is otherwise a runtime error with the host's message.
        isExecutionFailureCode(result.error.code) ? result.error.code : "RUNTIME_ERROR",
        result.error.message,
        result.error.retryable,
      ),
      { input: input.input, identity },
      true,
    );
  }

  const output = validateActionOutput(input.catalog, action.id, result.data);
  if (!output.ok) {
    return settle(
      failure(
        "INVALID_RUNTIME_RESULT",
        `Action "${action.id}" returned data its declared outputSchema rejects: ` +
          output.issues.map((issue) => `${issue.path} ${issue.message}`).join("; "),
        false,
      ),
      { input: input.input, identity },
      true,
    );
  }

  return settle(
    {
      ok: true,
      data: result.data,
      completedAt: new Date(now()).toISOString(),
      sourceIds: [...action.sourceIds],
    },
    { input: input.input, identity },
    true,
  );
}

const EXECUTION_FAILURE_CODES: ReadonlySet<string> = new Set<ExecutionFailureCode>([
  "DATA_CATALOG_MISMATCH",
  "UNKNOWN_CAPABILITY",
  "INVALID_QUERY",
  "RUNTIME_NOT_FOUND",
  "AUTHENTICATION_REQUIRED",
  "PERMISSION_DENIED",
  "MISSING_IDENTITY",
  "CONFIGURATION_ERROR",
  "INVALID_PARAMS",
  "INVALID_INPUT",
  "UNKNOWN_ACTION",
  "CONFIRMATION_REQUIRED",
  "RATE_LIMITED",
  "ABORTED",
  "TIMEOUT",
  "RUNTIME_ERROR",
  "INVALID_RUNTIME_RESULT",
  "TRUNCATED_AGGREGATION",
  "ORDERING_NOT_APPLIED",
]);

function isExecutionFailureCode(code: string): code is ExecutionFailureCode {
  return EXECUTION_FAILURE_CODES.has(code);
}
