/**
 * The one boundary between the agent and a model provider.
 *
 * The loop speaks only this interface, so the SDK behind it can change, and a
 * host with its own model code can supply its own. One `run` is one model
 * call: it streams text and asks for tools, and the loop decides what happens
 * next. Retrying transient provider errors is the runner's job; the loop never
 * retries, because a retried call samples a new answer rather than the old one.
 */

import type { AgentCard } from "./events.js";

export type JsonSchema = Record<string, unknown>;

/** What the model is told about a tool. */
export interface ModelToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  input: unknown;
}

export interface ToolResultRecord {
  id: string;
  name: string;
  ok: boolean;
  /** What the model sees. Never shown to the visitor. */
  output: unknown;
}

/** One stored message. The thread a model receives is built from these. */
/** `turnId`: the turn that saved it, for the restored thread; absent outside a turn. */
export type AgentMessage = (
  | {
      role: "user";
      text: string;
      /** Where the person was when they wrote it, as the host described it. */
      page?: string;
      /** An answered question's card, drawn again in its place. Never sent to the model. */
      cards?: AgentCard[];
      at: number;
    }
  | { role: "assistant"; text: string; toolCalls: ToolCallRecord[]; at: number }
  | {
      /** Something that happened outside the conversation, from the host's code. */
      role: "event";
      type: string;
      data?: unknown;
      /** Cards the host's code produced with it, kept for restoring the thread. */
      cards?: AgentCard[];
      at: number;
    }
  | {
      role: "tool";
      results: ToolResultRecord[];
      /** Cards the tools produced, kept for restoring the thread. */
      cards: AgentCard[];
      at: number;
    }
) & { turnId?: string };

export type ModelPart =
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | {
      type: "finish";
      usage: { inputTokens: number; outputTokens: number };
      /** Which model answered, when the provider says. */
      modelId?: string;
      /** Which provider answered (openai, anthropic, ...), when the runner knows. For tracing. */
      providerId?: string;
    };

export interface ModelRunInput {
  instructions: string;
  messages: AgentMessage[];
  tools: ModelToolSpec[];
  signal: AbortSignal;
  /**
   * The turn this call belongs to. A runner that wraps the model can tie its
   * own trace events to the turn's trace with `traceIdForTurn(turnId)`.
   */
  turnId?: string;
}

export interface ModelRunner {
  run(input: ModelRunInput): AsyncIterable<ModelPart>;
}

/**
 * A model that plays back fixed rounds, one per call, for tests and for
 * rehearsing an integration without a key. A round that is an Error throws.
 * Every call's input is kept on `calls`, so a test can check what the model saw.
 */
export function scriptedRunner(rounds: Array<ModelPart[] | Error>): ModelRunner & {
  calls: ModelRunInput[];
} {
  const calls: ModelRunInput[] = [];
  let next = 0;
  return {
    calls,
    async *run(input) {
      calls.push({ ...input, messages: [...input.messages] });
      const round = rounds[next++];
      if (round === undefined)
        throw new Error("scriptedRunner: no round left for this call");
      if (round instanceof Error) throw round;
      for (const part of round) {
        if (input.signal.aborted) return;
        yield part;
      }
    },
  };
}
