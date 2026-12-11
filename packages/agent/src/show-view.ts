/**
 * The tool that lets the agent show something: it hands RenderYes's compose a
 * sentence and puts the resulting view in the thread as a card.
 *
 * Every check compose already makes still holds, because this is compose:
 * only approved reads, only registered components, the visitor's own identity.
 * The model gets back what was shown and where it came from, never the values,
 * so it cannot repeat a number it was not given. Code put the values on screen.
 */
import type { ComposeResult } from "@renderyes/server";
import type { AgentCard } from "./events.js";
import type { AgentTool } from "./loop.js";

/** The one server method this tool needs; a `ViewServer` satisfies it. */
export interface ComposesViews {
  composeAgainstPublishedCatalogs(input: {
    catalogId: string;
    uiCatalogId?: string;
    surfaceId?: string;
    prompt: string;
    request: unknown;
    previousPlanId?: string;
  }): Promise<ComposeResult>;
}

export interface ShowViewOptions {
  viewServer: ComposesViews;
  catalogId: string;
  uiCatalogId?: string;
  /** Which of the site's surfaces to compose into. Compose picks its default when absent. */
  surfaceId?: string;
  /** Default `show_view`. Give each catalog its own name when there are several. */
  name?: string;
  /** Replaces the default description the model reads. */
  description?: string;
}

const DEFAULT_DESCRIPTION =
  "Show the person a view built from their own data: a table, chart, list or card. " +
  "Use it when seeing the data answers better than words. Describe what to show in plain words. " +
  "To change a view shown earlier, pass its viewId as `revise` and say what to change. " +
  "You are told which components were shown, never the values in them: " +
  "do not state numbers or records you were not given.";

/** Errors compose throws that the model should hear about as a plain reason. */
const THROWN_REASONS: Record<string, string> = {
  ComposeRateLimitedError:
    "Too many requests right now. The person can try again in a moment.",
  UnauthenticatedError: "The person needs to sign in to see this.",
  VisitorIdentityRequiredError: "The person needs to sign in to see this.",
};

export function showView<Session>(options: ShowViewOptions): AgentTool<Session> {
  const { viewServer, catalogId, uiCatalogId, surfaceId } = options;
  return {
    name: options.name ?? "show_view",
    description: options.description ?? DEFAULT_DESCRIPTION,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["show"],
      properties: {
        show: {
          type: "string",
          minLength: 1,
          maxLength: 500,
          description: "What to show, in plain words.",
        },
        revise: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "The viewId of a view shown earlier, to change it rather than start over.",
        },
      },
    },
    async run(input, context) {
      const { show, revise } = input as { show: string; revise?: string };

      let result: ComposeResult;
      try {
        result = await viewServer.composeAgainstPublishedCatalogs({
          catalogId,
          ...(uiCatalogId ? { uiCatalogId } : {}),
          ...(surfaceId ? { surfaceId } : {}),
          prompt: show,
          request: context.request,
          ...(revise ? { previousPlanId: revise } : {}),
        });
      } catch (error) {
        const reason = error instanceof Error ? THROWN_REASONS[error.name] : undefined;
        if (reason) return { result: { shown: false, reason } };
        throw error;
      }

      if (result.ok) {
        const failed = result.requests.filter((request) => !request.ok);
        const card: AgentCard = {
          id: result.planId,
          surfaceId: surfaceOf(result.messages) ?? result.planId,
          messages: result.messages,
          pinned: false,
          ...(revise ? { replaces: revise } : {}),
        };
        return {
          result: {
            shown: true,
            viewId: result.planId,
            components: componentsOf(result.messages),
            sources: unique(result.requests.map((request) => request.capabilityId)),
            ...(failed.length > 0
              ? {
                  partial: true,
                  failedSources: unique(failed.map((request) => request.capabilityId)),
                }
              : {}),
          },
          cards: [card],
        };
      }

      // Every `reason` compose returns is written for a visitor: constraints, never data.
      switch (result.kind) {
        case "needs-clarification":
          return {
            result: {
              shown: false,
              needsClarification: true,
              question: result.question ?? result.reason,
              ...(result.options?.length ? { options: result.options } : {}),
            },
          };
        case "provider-error":
          return {
            result: { shown: false, reason: "A view could not be built right now." },
          };
        default:
          return { result: { shown: false, kind: result.kind, reason: result.reason } };
      }
    },
  };
}

type Message = {
  createSurface?: { surfaceId: string };
  updateComponents?: { components: Array<Record<string, unknown>> };
};

function surfaceOf(messages: readonly unknown[]): string | undefined {
  for (const message of messages as Message[]) {
    if (message.createSurface?.surfaceId) return message.createSurface.surfaceId;
  }
  return undefined;
}

function componentsOf(messages: readonly unknown[]): string[] {
  const names = (messages as Message[]).flatMap((message) =>
    (message.updateComponents?.components ?? []).map((component) => component.component),
  );
  return unique(names.filter((name): name is string => typeof name === "string"));
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}
