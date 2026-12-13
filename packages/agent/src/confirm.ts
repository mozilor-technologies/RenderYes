/**
 * Finds what a person's press confirms: the tool call that asked, read from
 * the stored thread, so the input that runs is the one the model gave when it
 * asked and nothing sent with the press.
 *
 * A request is answered once. It stops counting when the model asks the same
 * tool again, even later in the same reply (the newer card replaces it), and
 * after `CONFIRM_TTL_MS`.
 */
import { CONFIRMATION_KEY } from "./loop.js";
import type { AgentMessage } from "./runner.js";

export const CONFIRM_TTL_MS = 15 * 60_000;

export type PendingConfirmation =
  | { ok: true; tool: string; input: unknown }
  | { ok: false; status: number; error: string };

export function findPending(
  messages: AgentMessage[],
  confirmationId: string,
  now: number,
  /** Whether a tool asks for confirmation. Only those tools' results are read. */
  confirms: (tool: string) => boolean,
): PendingConfirmation {
  const asks = (output: unknown): output is Record<string, unknown> =>
    typeof output === "object" &&
    output !== null &&
    typeof (output as Record<string, unknown>)[CONFIRMATION_KEY] === "string";

  let asked: { tool: string; callId: string; at: number; index: number } | undefined;
  let replaced = false;
  let answered = false;
  messages.forEach((message, index) => {
    if (message.role === "event" && message.type === "confirmation") {
      const data = message.data as Record<string, unknown> | undefined;
      if (asked && data?.[CONFIRMATION_KEY] === confirmationId) answered = true;
    }
    if (message.role !== "tool") return;
    message.results.forEach((result) => {
      if (!confirms(result.name) || !asks(result.output)) return;
      if (result.output[CONFIRMATION_KEY] === confirmationId) {
        asked = { tool: result.name, callId: result.id, at: message.at, index };
      } else if (asked && result.name === asked.tool) {
        // A later ask of the same tool, in a later round or later in the same one.
        replaced = true;
      }
    });
  });
  if (!asked) return refused(404, "That request was not found.");
  if (answered) return refused(409, "That request was already answered.");
  if (replaced) return refused(409, "A newer request replaced that one.");
  if (now - asked.at > CONFIRM_TTL_MS) {
    return refused(410, "That request has expired. Ask again.");
  }

  // The call and its result are saved together, so the call is in the message before.
  const before = messages[asked.index - 1];
  const call =
    before?.role === "assistant"
      ? before.toolCalls.find((entry) => entry.id === asked!.callId)
      : undefined;
  if (!call) return refused(404, "That request was not found.");
  return { ok: true, tool: asked.tool, input: call.input };
}

function refused(status: number, error: string): PendingConfirmation {
  return { ok: false, status, error };
}
