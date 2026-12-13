import type { ActionDefinition } from "@renderyes/core";
import { createContext, useContext, useRef } from "react";
import { useView, type ViewConfig } from "./provider.js";

/**
 * Actions: what a visitor does from a rendered component, carried back to the
 * host — and, when the host wired it so, run on the server.
 *
 * Composition is read-only and stays so. A plan names components and binds
 * data to them; it never names what a press does. What a press does is
 * declared by the host on the component (`actions` in `defineView` /
 * `defineHostComponent`), raised by the host's own component code through
 * `useViewAction`, and received by the host through `onAction` on the
 * provider or the surface. Nothing in between interprets it: the name and
 * context arrive exactly as the component raised them, stamped with which
 * surface and which component instance they came from.
 *
 * A declared action may also say what it `runs`: a capability-catalog action
 * the server executes. Then the press goes to `/api/actions` first — the
 * server checks the published UI catalog wired this component, under this
 * name, to that action, resolves the visitor's session, validates the input
 * and either runs it or asks for a confirmation — and the host's listeners
 * receive the press with the service's answer attached. The component gets
 * the same answer back from `act()`, which is how it can draw the confirm
 * step and then press again with the token.
 *
 * Why a hook rather than an injected prop: a prop named `act` (or anything
 * else) would collide with a host prop of the same name silently, and a
 * component rendered in an old turn — a surface the host keeps on screen
 * after composing again — still has to reach the listeners of the surface
 * that drew it, not the live one. Both contexts are provided per rendered
 * instance, so both hold.
 */

/** What the visitor is being asked to confirm, from a `confirm` outcome. */
export interface ActionConfirmation {
  /** Single-use; send it back as `act(name, context, { confirmation: token })`. */
  token: string;
  /** ISO 8601. After this the token is refused and the visitor presses again. */
  expiresAt: string;
  /** The action's declared purpose: the sentence to show. */
  purpose: string;
  /** Exactly what the token is bound to, so the component can show what will run. */
  input: unknown;
}

/** What `act()` resolves to, and what listeners receive as `action.outcome`. */
export type ActionOutcome =
  /** The action declares no `runs`: the host's listeners handled it and the service took no part. */
  | { status: "handled" }
  /** Raised under a name the component does not declare; dropped with a console warning. */
  | { status: "dropped" }
  /** The server ran it. `data` is the host's own result, validated against the action's output schema. */
  | { status: "done"; data: unknown; completedAt: string; sourceIds: readonly string[] }
  /** The action's policy asks the visitor to confirm. Nothing ran. */
  | { status: "confirm"; confirmation: ActionConfirmation }
  /** The server refused or failed. `reason` is visitor-safe; `code` is for the host's own branching. */
  | { status: "refused"; code: string; reason: string };

/** One action as the host receives it. */
export interface ViewAction {
  /** The name the component raised, one of its declared `actions`. */
  name: string;
  /** The surface the component was rendered in. */
  surfaceId: string;
  /** The plan node (component instance) that raised it. */
  sourceComponentId: string;
  /** ISO 8601, when the visitor acted. */
  timestamp: string;
  /** What the component attached: ids, chosen values. Plain JSON, never rows the host did not put there. */
  context: Record<string, unknown>;
  /**
   * The service's answer, when the declared action `runs` a catalog action.
   * Absent for a press the host handles itself.
   */
  outcome?: Exclude<ActionOutcome, { status: "handled" } | { status: "dropped" }>;
}

export type ViewActionListener = (action: ViewAction) => void | Promise<void>;

/** What a component calls to raise one of its declared actions. */
export type RaiseViewAction = (
  name: string,
  context?: Record<string, unknown>,
  options?: {
    /** The token from a `confirm` outcome, on the press that confirms. */
    confirmation?: string;
  },
) => Promise<ActionOutcome>;

interface ActionDispatch {
  componentId: string;
  /** The plan node this instance renders. */
  nodeId: string;
  declared: Readonly<Record<string, ActionDefinition>>;
  /** A2UI's own dispatch, kept for a component rendered outside our surfaces. */
  dispatch: (payload: unknown) => Promise<void>;
}

export const ActionDispatchContext = createContext<ActionDispatch | null>(null);

/**
 * Provided by every surface this package renders, so a component inside it
 * knows which surface it is in and reaches that surface's listeners directly
 * — A2UI's component context does not expose the surface id, and the
 * service needs it to audit where a press came from.
 */
export interface SurfaceActions {
  surfaceId: string;
  listener: (action: ViewAction) => Promise<void>;
}

export const SurfaceActionContext = createContext<SurfaceActions | null>(null);

// Once per component and name for the page's lifetime: an undeclared name is
// a registration fact, and repeating it on every press buries it.
const warnedUndeclared = new Set<string>();

/**
 * Raises one of the component's declared actions.
 *
 * Outside a registered component — in the host's own chrome, say — there is
 * no surface to raise from, and the returned function says so by throwing
 * when called rather than by sending an action nothing can attribute.
 * An undeclared name is dropped with one console warning, never sent: the
 * catalog published to the server lists the component's actions, and a name
 * that is not on it would arrive at the host as a press it never agreed to
 * receive.
 */
export function useViewAction(): RaiseViewAction {
  const dispatch = useContext(ActionDispatchContext);
  const surface = useContext(SurfaceActionContext);
  const { config } = useView();
  return async (name, context = {}, options = {}) => {
    if (dispatch === null) {
      throw new Error(
        "useViewAction must be called from a component registered with defineView " +
          "or defineHostComponent: only a rendered component has a surface to raise an action from.",
      );
    }
    const declared = dispatch.declared[name];
    if (!declared) {
      const key = `${dispatch.componentId}\u0000${name}`;
      if (!warnedUndeclared.has(key)) {
        warnedUndeclared.add(key);
        console.warn(
          `[renderyes] ${dispatch.componentId} raised action "${name}", which it does not declare. ` +
            `Add it to the component's \`actions\` so the published catalog says the component can do it. ` +
            `The action was dropped.`,
        );
      }
      return { status: "dropped" };
    }

    // A component rendered by A2UI outside one of our surfaces has no
    // listeners of its own to reach; its press goes through A2UI's dispatch
    // to whatever handler built that processor, exactly as before.
    if (surface === null) {
      await dispatch.dispatch({ event: { name, context } });
      return { status: "handled" };
    }

    const action: ViewAction = {
      name,
      surfaceId: surface.surfaceId,
      sourceComponentId: dispatch.nodeId,
      timestamp: new Date().toISOString(),
      context,
    };
    let outcome: ActionOutcome = { status: "handled" };
    if (declared.runs !== undefined) {
      outcome = await callActionService(config, {
        catalogId: config.catalogId,
        actionId: declared.runs,
        input: context,
        ...(options.confirmation !== undefined
          ? { confirmationToken: options.confirmation }
          : {}),
        origin: {
          componentId: dispatch.componentId,
          actionName: name,
          surfaceId: surface.surfaceId,
          sourceComponentId: dispatch.nodeId,
        },
      });
      action.outcome = outcome as ViewAction["outcome"];
    }
    await surface.listener(action);
    return outcome;
  };
}

/** Ceiling on one `/api/actions` request: a write to the host's backend, not a model call. */
const ACTION_TIMEOUT_MS = 20_000;

/**
 * One POST to `/api/actions`, mapped to an outcome a component can branch on.
 *
 * Never throws: a press that could not reach the service, or that the
 * service refused, is an outcome the component shows, not an exception that
 * unmounts it. The visitor-safe sentence comes from the server where there
 * is one, and from here only for a transport failure.
 */
async function callActionService(
  config: ViewConfig,
  body: Record<string, unknown>,
): Promise<ActionOutcome> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), ACTION_TIMEOUT_MS);
  try {
    const authHeaders = (await config.getAuthHeaders?.()) ?? {};
    const response = await fetch(`${config.serviceUrl.replace(/\/$/, "")}/api/actions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      credentials: "include",
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    let payload: Record<string, unknown> = {};
    try {
      payload = (await response.json()) as Record<string, unknown>;
    } catch {
      payload = {};
    }
    if (response.status === 401) {
      return {
        status: "refused",
        code: "AUTHENTICATION_REQUIRED",
        reason: "Sign in to do this.",
      };
    }
    if (payload.ok === true && payload.status === "done") {
      return {
        status: "done",
        data: payload.data,
        completedAt:
          typeof payload.completedAt === "string"
            ? payload.completedAt
            : new Date().toISOString(),
        sourceIds: Array.isArray(payload.sourceIds)
          ? payload.sourceIds.filter((id): id is string => typeof id === "string")
          : [],
      };
    }
    if (payload.ok === true && payload.status === "confirmation-required") {
      const confirmation = (payload.confirmation ?? {}) as Record<string, unknown>;
      if (typeof confirmation.token === "string") {
        return {
          status: "confirm",
          confirmation: {
            token: confirmation.token,
            expiresAt:
              typeof confirmation.expiresAt === "string" ? confirmation.expiresAt : "",
            purpose: typeof confirmation.purpose === "string" ? confirmation.purpose : "",
            input: confirmation.input,
          },
        };
      }
    }
    return {
      status: "refused",
      code:
        typeof payload.code === "string"
          ? payload.code
          : typeof payload.kind === "string"
            ? payload.kind
            : "REQUEST_FAILED",
      reason:
        typeof payload.reason === "string"
          ? payload.reason
          : typeof payload.error === "string"
            ? payload.error
            : "That could not be done.",
    };
  } catch (cause) {
    return {
      status: "refused",
      code: controller.signal.aborted ? "TIMEOUT" : "NETWORK",
      reason: controller.signal.aborted
        ? "That took too long. Try again."
        : `Could not reach the service${cause instanceof Error && cause.message ? ` (${cause.message})` : ""}.`,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * The listener every surface's message processor is built with: the
 * surface's own `onAction`, then the provider's. Held in a ref so a host
 * passing a fresh arrow function each render does not rebuild the processor
 * — which would re-create every surface and drop the component state behind
 * every press.
 */
export function useActionListener(
  own?: ViewActionListener,
): (action: ViewAction) => Promise<void> {
  const { config } = useView();
  const latest = useRef<{ own?: ViewActionListener; shared?: ViewActionListener }>({});
  latest.current = { own, shared: config.onAction };
  const stable = useRef<((action: ViewAction) => Promise<void>) | null>(null);
  if (stable.current === null) {
    stable.current = async (action) => {
      const { own: current, shared } = latest.current;
      await current?.(action);
      await shared?.(action);
    };
  }
  return stable.current;
}
