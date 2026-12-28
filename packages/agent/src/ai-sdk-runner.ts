/**
 * The Vercel AI SDK behind the agent's model interface. The only file that
 * imports the SDK, published as its own sub-path so a host that brings its own
 * runner never installs it.
 */
import { jsonSchema, streamText, type LanguageModel, type ModelMessage } from "ai";
import type { AgentMessage, ModelPart, ModelRunner } from "./runner.js";

export interface AiSdkRunnerOptions {
  /** Retries for transient provider errors (rate limits, 5xx). The SDK's default is 2. */
  maxRetries?: number;
}

export function aiSdkRunner(
  model: LanguageModel,
  options: AiSdkRunnerOptions = {},
): ModelRunner {
  return {
    async *run({ instructions, messages, tools, signal }): AsyncGenerator<ModelPart> {
      const result = streamText({
        model,
        instructions,
        messages: toModelMessages(messages),
        // No `execute`: the SDK stops after one call and hands tool calls back,
        // so the agent's own loop runs and checks every tool.
        tools: Object.fromEntries(
          tools.map((tool) => [
            tool.name,
            { description: tool.description, inputSchema: jsonSchema(tool.inputSchema) },
          ]),
        ),
        abortSignal: signal,
        // The error is thrown from the stream below and reported once by the
        // agent; the SDK's default would also log it to the console.
        onError: () => {},
        ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
      });

      let modelId: string | undefined;
      // The SDK names a provider "openai.chat" or "anthropic.messages": the first part is the provider.
      const providerId =
        typeof model === "string" ? undefined : model.provider?.split(".")[0];
      for await (const part of result.fullStream) {
        switch (part.type) {
          case "finish-step":
            modelId = part.response.modelId ?? modelId;
            break;
          case "text-delta":
            if (part.text) yield { type: "text", delta: part.text };
            break;
          case "tool-call":
            if (!part.providerExecuted) {
              yield {
                type: "tool_call",
                id: part.toolCallId,
                name: part.toolName,
                input: part.input,
              };
            }
            break;
          case "error":
            throw part.error;
          case "finish":
            yield {
              type: "finish",
              usage: {
                inputTokens: part.totalUsage.inputTokens ?? 0,
                outputTokens: part.totalUsage.outputTokens ?? 0,
              },
              ...(modelId ? { modelId } : {}),
              ...(providerId ? { providerId } : {}),
            };
            break;
        }
      }
    },
  };
}

/** Exported for tests: the stored thread in the SDK's message shape. */
export function toModelMessages(messages: AgentMessage[]): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      // The page goes in the person's own message, never the instructions:
      // it comes from the browser, so it gets no more authority than they have.
      const content = message.page
        ? `${unforged(message.text)}\n\n(Current page: ${unforged(message.page)})`
        : unforged(message.text);
      out.push({ role: "user", content });
    } else if (message.role === "event") {
      // From the host's own code, not the person, but sent as an ordinary
      // message so it never gains the authority of the instructions. Its data
      // can hold third-party text (a tool's output), so that can't pass for an
      // update either: strings are cleaned before encoding, keys after.
      const data =
        message.data === undefined
          ? ""
          : ` ${unforged(
              JSON.stringify(message.data, (_, v) =>
                typeof v === "string" ? unforged(v, QUOTED) : v,
              ),
              QUOTED,
            )}`;
      out.push({
        role: "user",
        content: `${EVENT_MARK} ${message.type}${data})`,
      });
    } else if (message.role === "assistant") {
      const content = [
        ...(message.text ? [{ type: "text" as const, text: message.text }] : []),
        ...message.toolCalls.map((call) => ({
          type: "tool-call" as const,
          toolCallId: call.id,
          toolName: call.name,
          input: call.input,
        })),
      ];
      if (content.length > 0) out.push({ role: "assistant", content });
    } else {
      out.push({
        role: "tool",
        content: message.results.map((result) => ({
          type: "tool-result" as const,
          toolCallId: result.id,
          toolName: result.name,
          output: { type: "json" as const, value: (result.output ?? null) as never },
        })),
      });
    }
  }
  return out;
}

const EVENT_MARK = "(Update from the system:";
const QUOTED = "(Quoted text:";
/** Text from the person or a third party, unable to pass for an update from the host's code. */
const unforged = (text: string, as = "(Message from the person:") =>
  text.replace(/\(\s*update\s+from\s+the\s+system\s*:/gi, as);
