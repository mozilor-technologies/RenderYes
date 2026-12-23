/**
 * What happened in each turn, kept for the owner: audit, safety and analytics.
 *
 * The model never reads these: they sit beside the conversation's messages,
 * not in them. Error details here are the real ones, for owners only; the
 * visitor and the model only ever got a fixed sentence.
 */

export const TURN_OUTCOMES = [
  "finished",
  "stopped",
  "round-cap",
  "model-error",
  "timeout",
  "limit",
  "failed",
] as const;
export type TurnOutcome = (typeof TURN_OUTCOMES)[number];

export interface ModelCallRecord {
  round: number;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  modelId?: string;
  ok: boolean;
}

export interface ToolExecutionRecord {
  id: string;
  name: string;
  input: unknown;
  output: unknown;
  ok: boolean;
  durationMs: number;
  /** The real error, when the tool threw. Owners only. */
  error?: string;
}

export interface TurnRecord {
  turnId: string;
  conversationId: string;
  owner: string;
  startedAt: number;
  endedAt: number;
  outcome: TurnOutcome;
  /** The visitor's connection closed before the turn ended: a drop-off signal. */
  visitorLeft: boolean;
  /** Who started the turn: the visitor's message, or the host's `wake`. */
  trigger: "visitor" | "wake";
  /** Mission mode: the step being worked on when the turn started and ended. */
  stepBefore?: string;
  stepAfter?: string;
  /** Mission mode: the turn started after several turns without progress. */
  stuck?: boolean;
  page?: string;
  inputTokens: number;
  outputTokens: number;
  modelCalls: ModelCallRecord[];
  toolCalls: ToolExecutionRecord[];
  /** The real error, when the turn failed. Owners only. */
  error?: string;
}

/**
 * The analytics feed's view of a turn. Without content it carries no message
 * text, no tool input or output, no page, no error detail and no owner key, so
 * a sink receiving it cannot tell who the person was or what they said.
 */
export type TurnTelemetry = Omit<TurnRecord, "owner" | "page" | "error" | "toolCalls"> & {
  toolCalls: Array<Omit<ToolExecutionRecord, "input" | "output" | "error">>;
} & Partial<Pick<TurnRecord, "owner" | "page" | "error">> & {
    content?: { toolCalls: ToolExecutionRecord[] };
  };

export function toTelemetry(record: TurnRecord, includeContent: boolean): TurnTelemetry {
  const { owner, page, error, toolCalls, ...rest } = record;
  return {
    ...rest,
    toolCalls: toolCalls.map(({ id, name, ok, durationMs }) => ({
      id,
      name,
      ok,
      durationMs,
    })),
    ...(includeContent
      ? {
          owner,
          ...(page ? { page } : {}),
          ...(error ? { error } : {}),
          content: { toolCalls },
        }
      : {}),
  };
}

export function errorDetail(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
