/**
 * The agent's stream: what a browser receives while one turn runs.
 *
 * Same frame as the compose stream (`event: TYPE`, `data: JSON`) and the same
 * AG-UI-style names, so a client that already reads compose events reads these
 * the same way. Tool events carry a tool's name and timing only, never its input
 * or result: those are between the model and the server.
 *
 * No runtime dependencies, so a browser can import this sub-path without
 * pulling in server code.
 */

export const AGENT_EVENT_TYPES = [
  "RUN_STARTED",
  "TEXT_MESSAGE_START",
  "TEXT_MESSAGE_CONTENT",
  "TEXT_MESSAGE_END",
  "TOOL_CALL_START",
  "TOOL_CALL_END",
  "CARD",
  "MISSION_PROGRESS",
  "RUN_ERROR",
  "RUN_FINISHED",
] as const;

export type AgentEventType = (typeof AGENT_EVENT_TYPES)[number];

/** Why a turn ended early. `reason` is always safe to show a visitor. */
export const AGENT_ERROR_KINDS = ["model", "timeout", "limit", "failed"] as const;
export type AgentErrorKind = (typeof AGENT_ERROR_KINDS)[number];

/** Something to draw in the thread, produced by a tool. */
export interface AgentCard {
  id: string;
  surfaceId: string;
  /** A2UI messages for the surface, rendered by the host's RenderYes components. */
  messages: unknown[];
  /** A pinned card stays in place and updates, rather than joining the thread. */
  pinned: boolean;
  /** A revised view: the id of the card this one takes the place of. */
  replaces?: string;
}

/** Where the guided steps stand, for the step rail. Mission mode only. */
export interface AgentMissionProgress {
  active: boolean;
  steps: Array<{
    id: string;
    label: string;
    status: "done" | "put-off" | "open" | "locked";
    /** Done steps only: whether the person was asked for it, or it came from a message. */
    filled?: "asked" | "message";
  }>;
  current?: string;
  complete: boolean;
}

interface Frame {
  runId: string;
  timestamp: number;
}

export type AgentEvent =
  | (Frame & { type: "RUN_STARTED"; conversationId: string; turnId: string })
  | (Frame & { type: "TEXT_MESSAGE_START"; messageId: string })
  | (Frame & { type: "TEXT_MESSAGE_CONTENT"; messageId: string; delta: string })
  | (Frame & { type: "TEXT_MESSAGE_END"; messageId: string })
  | (Frame & { type: "TOOL_CALL_START"; toolCallId: string; toolName: string })
  | (Frame & {
      type: "TOOL_CALL_END";
      toolCallId: string;
      toolName: string;
      ok: boolean;
      durationMs: number;
    })
  | (Frame & { type: "CARD"; card: AgentCard })
  | (Frame & { type: "MISSION_PROGRESS"; progress: AgentMissionProgress })
  | (Frame & { type: "RUN_ERROR"; kind: AgentErrorKind; reason: string })
  /** `stopped`: the person stopped the reply; what was said so far is kept. */
  | (Frame & { type: "RUN_FINISHED"; stopped?: true });

export function encodeAgentEvent(event: AgentEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** Validates a decoded frame; undefined for anything that is not an agent event. */
export function parseAgentEvent(value: unknown): AgentEvent | undefined {
  if (!isRecord(value)) return undefined;
  const { type, runId, timestamp } = value;
  if (!isString(runId) || typeof timestamp !== "number") return undefined;
  if (!(AGENT_EVENT_TYPES as readonly unknown[]).includes(type)) return undefined;

  const ok = (() => {
    switch (type as AgentEventType) {
      case "RUN_STARTED":
        return isString(value.conversationId) && isString(value.turnId);
      case "TEXT_MESSAGE_START":
      case "TEXT_MESSAGE_END":
        return isString(value.messageId);
      case "TEXT_MESSAGE_CONTENT":
        return isString(value.messageId) && typeof value.delta === "string";
      case "TOOL_CALL_START":
        return isString(value.toolCallId) && isString(value.toolName);
      case "TOOL_CALL_END":
        return (
          isString(value.toolCallId) &&
          isString(value.toolName) &&
          typeof value.ok === "boolean" &&
          typeof value.durationMs === "number"
        );
      case "CARD":
        return isCard(value.card);
      case "MISSION_PROGRESS":
        return (
          isRecord(value.progress) &&
          typeof value.progress.active === "boolean" &&
          Array.isArray(value.progress.steps) &&
          typeof value.progress.complete === "boolean"
        );
      case "RUN_ERROR":
        return (
          (AGENT_ERROR_KINDS as readonly unknown[]).includes(value.kind) &&
          typeof value.reason === "string"
        );
      case "RUN_FINISHED":
        return true;
    }
  })();

  return ok ? (value as unknown as AgentEvent) : undefined;
}

/**
 * Pulls complete events out of a text buffer, keeping the unfinished remainder.
 * Malformed frames are skipped: a turn that has already drawn half its reply
 * should not be abandoned over one bad frame.
 */
export function readAgentEvents(buffer: string): { events: AgentEvent[]; rest: string } {
  const events: AgentEvent[] = [];
  const frames = buffer.split("\n\n");
  const rest = frames.pop() ?? "";
  for (const frame of frames) {
    const data = frame
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data) continue;
    try {
      const event = parseAgentEvent(JSON.parse(data));
      if (event) events.push(event);
    } catch {
      // skipped, see above
    }
  }
  return { events, rest };
}

function isCard(value: unknown): value is AgentCard {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isString(value.surfaceId) &&
    Array.isArray(value.messages) &&
    typeof value.pinned === "boolean" &&
    (value.replaces === undefined || isString(value.replaces))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
