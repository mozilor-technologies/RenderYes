import type { SystemOneClassification } from "./system-one.js";

/**
 * Why a question could not be answered, as a code and what it would take.
 *
 * A compose that produced no view says `ok: false` with a `kind` and a
 * `reason` written for people. Code beside the server — an agent telling a
 * visitor "I couldn't do this; it would need X exposed" and offering
 * alternatives, an owner reading what visitors asked for and did not get —
 * needs a name it can branch on and a sentence it can quote. The codes are
 * few and deliberately coarse: each names one thing an owner could change.
 */
export type UnansweredCode =
  /** No published capability holds the field or data the question needs. */
  | "NO_SOURCE_FOR_FIELD"
  /** The capability holds the field but does not let a plan narrow by it, or not that way. */
  | "FILTER_NOT_SUPPORTED"
  /** The capability does not support the grouping, aggregate or paging asked for. */
  | "AGGREGATE_NOT_SUPPORTED"
  /** The data fetched is not the whole dataset, so a total or ranking over it would be wrong. */
  | "RESULT_INCOMPLETE"
  /** A chained request would take more values than the executor allows. */
  | "CHAIN_TOO_WIDE"
  /** A value named in the question is not one the field declares. */
  | "VALUE_UNKNOWN"
  /** The data needs a signed-in visitor. */
  | "AUTHENTICATION_REQUIRED"
  /** The visitor's session lacks a permission the capability requires, or the data is someone's own. */
  | "PERMISSION_DENIED"
  /** The question asks to do something, not to see something. */
  | "ACTION_NOT_VIEW"
  /** The question is not one the published catalog can answer. */
  | "OUT_OF_SCOPE"
  /** The upstream, or the runtime in front of it, did not answer. */
  | "UPSTREAM_UNAVAILABLE"
  /** The planner itself failed or is not configured. */
  | "PLANNER_UNAVAILABLE"
  /** The planner needs the visitor to answer a question first. */
  | "NEEDS_ANSWER";

export interface UnansweredReason {
  code: UnansweredCode;
  /** What would have to change for this to be answered, in one sentence. */
  needs: string;
}

export interface ExplainUnansweredInput {
  kind: string;
  reason: string;
  issues?: ReadonlyArray<{ path?: string; message: string }>;
  /** Request outcomes of an executed plan, for `data-unavailable`. */
  requests?: ReadonlyArray<{ capabilityId: string; ok: boolean; errorCode?: string }>;
  /** The System One decision that refused, when one did. */
  classification?: Pick<SystemOneClassification, "reason"> | undefined;
}

const quoted = (text: string, pattern: RegExp): string | undefined => {
  const match = pattern.exec(text);
  return match?.[1];
};

/** Reads one validation issue into a code and a need, or nothing when it says nothing specific. */
function explainIssue(message: string): UnansweredReason | undefined {
  const field =
    quoted(message, /field "([^"]+)"/) ?? quoted(message, /expose field "([^"]+)"/);
  const capability = quoted(message, /Capability "([^"]+)"/);
  if (/does not advertise filter field/.test(message)) {
    return {
      code: "FILTER_NOT_SUPPORTED",
      needs: `"${field}" listed in \`supports.filterFields\` of "${capability}".`,
    };
  }
  if (/Operator "[^"]+" is not valid/.test(message)) {
    return {
      code: "FILTER_NOT_SUPPORTED",
      needs: `A field of a type that supports that comparison, or a different comparison on "${field}".`,
    };
  }
  if (/is not an allowed value/.test(message)) {
    return {
      code: "VALUE_UNKNOWN",
      needs: `The value added to the declared values of "${field}", or the question asked with one of them.`,
    };
  }
  if (
    /does not advertise group field|does not advertise aggregate|requires a numeric field|does not support pagination|aggregat/i.test(
      message,
    )
  ) {
    return {
      code: "AGGREGATE_NOT_SUPPORTED",
      needs: capability
        ? `"${capability}" declaring the grouping or aggregate in \`supports\`.`
        : "A capability that declares the grouping or aggregate asked for.",
    };
  }
  if (
    /does not expose field|Unknown planner capability|unknown data request|takes values from/.test(
      message,
    )
  ) {
    return {
      code: "NO_SOURCE_FOR_FIELD",
      needs: field
        ? `A published capability whose output exposes "${field}".`
        : "A published capability that holds the data asked for.",
    };
  }
  return undefined;
}

/** Reads a System One refusal into a code and a need. */
function explainClassification(reason: string): UnansweredReason {
  switch (reason) {
    case "action-verb":
      return {
        code: "ACTION_NOT_VIEW",
        needs:
          "A registered action a component on this surface runs, so the press can be offered.",
      };
    case "personal-data":
    case "other-person":
      return {
        code: "PERMISSION_DENIED",
        needs:
          "A session-scoped capability that resolves the visitor's own records from the session.",
      };
    case "external-data":
      return {
        code: "NO_SOURCE_FOR_FIELD",
        needs: "A published capability for that live or external data.",
      };
    case "identifier":
      return {
        code: "FILTER_NOT_SUPPORTED",
        needs:
          "A capability that looks a record up by its id, with the id as an approved parameter.",
      };
    default:
      return {
        code: "OUT_OF_SCOPE",
        needs: "A published capability whose purpose covers this question.",
      };
  }
}

/** Reads an execution failure code into a code and a need. */
function explainExecution(
  code: string,
  capabilityId: string,
): UnansweredReason | undefined {
  switch (code) {
    case "AUTHENTICATION_REQUIRED":
    case "MISSING_IDENTITY":
      return { code: "AUTHENTICATION_REQUIRED", needs: "A signed-in visitor." };
    case "PERMISSION_DENIED":
      return {
        code: "PERMISSION_DENIED",
        needs: `A session holding the permissions "${capabilityId}" requires.`,
      };
    case "TRUNCATED_AGGREGATION":
      return {
        code: "RESULT_INCOMPLETE",
        needs: `A filter that narrows "${capabilityId}" to fewer rows, or a higher row allowance on it.`,
      };
    case "CHAIN_TOO_WIDE":
      return {
        code: "CHAIN_TOO_WIDE",
        needs: "A narrower first request, or a higher chained-value allowance.",
      };
    case "INVALID_QUERY":
    case "INVALID_PARAMS":
      return undefined;
    default:
      return {
        code: "UPSTREAM_UNAVAILABLE",
        needs: `"${capabilityId}" answering: the request failed with ${code}.`,
      };
  }
}

/**
 * The code and need for a compose that produced no view. Deterministic: read
 * from the kind, the validation issues, the execution outcomes and the
 * classifier's own reason, never from the prose.
 */
export function explainUnanswered(input: ExplainUnansweredInput): UnansweredReason {
  if (input.kind === "needs-clarification") {
    return {
      code: "NEEDS_ANSWER",
      needs: "The visitor's answer to the planner's question.",
    };
  }
  if (input.kind === "provider-error") {
    return {
      code: "PLANNER_UNAVAILABLE",
      needs: "A configured, reachable planner; see describePlanningWiring.",
    };
  }
  if (input.kind === "data-unavailable") {
    for (const request of input.requests ?? []) {
      if (request.ok || !request.errorCode) continue;
      const explained = explainExecution(request.errorCode, request.capabilityId);
      if (explained) return explained;
    }
    if (/over one page|cannot be reported as an empty/.test(input.reason)) {
      return {
        code: "RESULT_INCOMPLETE",
        needs:
          "The upstream narrowing by that field, or a declared paging so every row is read.",
      };
    }
    return {
      code: "UPSTREAM_UNAVAILABLE",
      needs: "The data source answering the approved request.",
    };
  }
  for (const issue of input.issues ?? []) {
    const explained = explainIssue(issue.message);
    if (explained) return explained;
  }
  if (input.classification) return explainClassification(input.classification.reason);
  if (
    /\b(vote|comment|subscribe|buy|edit|delete|cannot act|action)\b/i.test(input.reason)
  ) {
    return {
      code: "ACTION_NOT_VIEW",
      needs:
        "A registered action a component on this surface runs, so the press can be offered.",
    };
  }
  return {
    code: "OUT_OF_SCOPE",
    needs: "A published capability whose purpose covers this question.",
  };
}

/** One question the compose could not answer, as the owner's log keeps it. */
export interface UnansweredEntry {
  at: string;
  catalogId: string;
  surfaceId?: string;
  kind: string;
  code: UnansweredCode;
  needs: string;
  reason: string;
  /** Only when the host opted in with `unansweredLog.keepPrompts`. */
  prompt?: string;
}

export interface UnansweredLogConfig {
  /**
   * Keep the visitor's words with each entry. Off by default: a prompt is the
   * visitor's intent and is not retained without the host saying so.
   */
  keepPrompts?: boolean;
  /** Entries kept in memory per process, oldest dropped first. 500 by default. */
  capacity?: number;
  /** Called with each entry as it is recorded, for a host's own store. */
  onEntry?: (entry: UnansweredEntry) => void | Promise<void>;
}

export function createUnansweredLog(config: UnansweredLogConfig = {}) {
  const capacity =
    config.capacity !== undefined &&
    Number.isInteger(config.capacity) &&
    config.capacity > 0
      ? config.capacity
      : 500;
  const entries: UnansweredEntry[] = [];
  return {
    async record(entry: UnansweredEntry): Promise<void> {
      const kept = config.keepPrompts
        ? entry
        : (({ prompt: _prompt, ...rest }) => rest)(entry);
      entries.push(kept);
      if (entries.length > capacity) entries.splice(0, entries.length - capacity);
      try {
        await config.onEntry?.(kept);
      } catch (cause) {
        console.error("[compose:unanswered] onEntry threw:", cause);
      }
    },
    list(catalogId?: string): UnansweredEntry[] {
      return entries.filter(
        (entry) => catalogId === undefined || entry.catalogId === catalogId,
      );
    },
  };
}
