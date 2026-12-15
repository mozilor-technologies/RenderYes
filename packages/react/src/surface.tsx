import { A2uiSurface } from "@a2ui/react/v0_9";
import {
  MessageProcessor,
  type A2uiMessage,
  type Catalog,
  type SurfaceModel,
} from "@a2ui/web_core/v0_9";
import {
  Component,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react";
import {
  SurfaceActionContext,
  useActionListener,
  type ViewAction,
  type ViewActionListener,
} from "./actions.js";
import { RenderBoundary } from "./isolated-view.js";
import { useChromeOptions, useChromeState } from "./chrome-state.js";
import { SurfacePanels, panelHeading, topLevelPanelIds } from "./panels.js";
import { useView } from "./provider.js";
import { usePanelOrder, useSavedViews, useViewCompose } from "./use-compose.js";

const ERROR_STYLE = { color: "#b42318", fontSize: 13, margin: 0 } as const;

/**
 * Contains a render-time failure inside a composed view.
 *
 * RenderYes renders inside someone else's site, and a host component that
 * throws while rendering takes down every React tree above it — meaning a bad
 * plan, or one registered component with a bug, blanks the host's own page.
 * That is the worst possible failure mode for an embedded widget: the site
 * owner's product breaks because a visitor asked a question.
 *
 * A class component because this is the one thing hooks still cannot express.
 *
 * Exported for `SurfacePanels`, which renders host components without going
 * through `ViewSurface` and needs the identical containment — not part of the
 * package's public API (`index.ts` deliberately does not re-export it).
 */
export class SurfaceErrorBoundary extends Component<
  { children: ReactNode },
  { message: string | null }
> {
  state: { message: string | null } = { message: null };

  static getDerivedStateFromError(error: Error) {
    return { message: error.message };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Logged as well as displayed: the visible message is deliberately short,
    // and a host debugging its own component needs the stack.
    console.error("[renderyes] surface render failed", error, info.componentStack);
  }

  render() {
    if (this.state.message !== null) {
      return (
        <p role="alert" style={ERROR_STYLE}>
          Could not render this result: {this.state.message}
        </p>
      );
    }
    return this.props.children;
  }
}

/** What one view's message processor yields: the surfaces it holds, or why it could not read them. */
export interface LiveSurfaces {
  surfaces: SurfaceModel<never>[];
  processError: string | null;
}

interface LiveProcessor {
  processor: MessageProcessor;
  catalog: Catalog<never>;
  listener: (action: ViewAction) => Promise<void>;
  /** The message set the processor holds now; a different one is applied after render. */
  applied: readonly A2uiMessage[];
}

function surfacesOf(processor: MessageProcessor): SurfaceModel<never>[] {
  return Array.from(processor.model.surfacesMap.values()) as SurfaceModel<never>[];
}

/**
 * One message processor per view, fed each message set in place.
 *
 * `messages` is fully replaced (not appended to) on every `/api/compose`
 * response — see `submit()` in use-compose.ts — so each set starts from its
 * own `createSurface`. Before A2UI 0.11 this hook's predecessor built a new
 * processor per set, and React reconciled the old and new trees so a panel's
 * local state survived. The 0.11+ renderer keys every node by an instance id
 * the surface assigns, so a new surface is a remount: a refined table loses
 * its sort, a counter resets. Hence one processor for the view's life, and
 * each later set applied to it as an update: its `createSurface` for a
 * surface the processor already holds is skipped (it would throw `Surface
 * main already exists`), and its `updateComponents` and `updateDataModel` —
 * the compiled data model is always written whole at `/` — replace what is
 * on screen. Components a later set no longer references stay in the model,
 * unreachable from the root, until the processor goes.
 *
 * The first set is processed while rendering, so the view is there on the
 * first paint: nothing is subscribed to a processor that was just built. A
 * later set is applied in a layout effect, after the render and before the
 * paint. Applying it while rendering wrote to a model the components on
 * screen are subscribed to, which React reports as updating one component
 * while rendering another, and may refuse outright in a concurrent render.
 *
 * A new catalog or listener is a new processor: both are bound at
 * construction. The listener is stable for the component's lifetime (see
 * `useActionListener`) and the provider keeps the catalog while the
 * registrations are the same, so a host's re-render never rebuilds the
 * processor. Derived in `useMemo` rather than state so an unstable
 * `messages` reference (a fresh array literal each render) costs a no-op
 * update and nothing worse. Processing is caught rather than allowed to
 * throw out of render, because an error boundary cannot catch what the
 * component itself throws while rendering; a malformed stream is reported
 * to the host, not a reason to unmount the page.
 */
export function useLiveSurfaces(
  catalog: Catalog<never>,
  messages: readonly A2uiMessage[],
  listener: (action: ViewAction) => Promise<void>,
  enabled = true,
): LiveSurfaces {
  const live = useRef<LiveProcessor | null>(null);
  // Processors the render below stopped using, disposed after it. Disposing
  // one while rendering empties surfaces the components on screen are still
  // subscribed to: the same update-during-render as a later message set.
  const retired = useRef<MessageProcessor[]>([]);
  // Bumped when the effect below finds the processor gone while the view is
  // still mounted: React StrictMode runs mount, cleanup, mount in
  // development, and the cleanup disposed the processor the memo built. A
  // disposed surface renders nothing, with no error, which is how a card
  // vanished from a dev build while every test passed.
  const [generation, setGeneration] = useState(0);
  // What the layout effect below last did with a later message set: bumped
  // when it changed which surfaces exist, and the message when it failed.
  const [revision, setRevision] = useState(0);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const result = useMemo<LiveSurfaces>(() => {
    if (!enabled || messages.length === 0) {
      if (live.current) retired.current.push(live.current.processor);
      live.current = null;
      return { surfaces: [], processError: null };
    }
    try {
      const current = live.current;
      if (current && current.catalog === catalog && current.listener === listener) {
        // A later set for the processor on screen: shown as it is now, and
        // brought up to date by the layout effect.
        return { surfaces: surfacesOf(current.processor), processError: null };
      }
      if (current) retired.current.push(current.processor);
      live.current = null;
      const processor = new MessageProcessor([catalog], listener);
      processor.processMessages([...messages]);
      live.current = { processor, catalog, listener, applied: messages };
      return { surfaces: surfacesOf(processor), processError: null };
    } catch (cause) {
      return {
        surfaces: [],
        processError:
          cause instanceof Error ? cause.message : "Could not read the composed result.",
      };
    }
    // `generation` is what rebuilds after a StrictMode cleanup; `revision`
    // re-reads the surfaces after an update added or removed one.
  }, [enabled, catalog, messages, listener, generation, revision]);
  useLayoutEffect(() => {
    for (const processor of retired.current.splice(0)) processor.dispose();
    const current = live.current;
    if (!enabled || current === null || current.applied === messages) return;
    if (current.catalog !== catalog || current.listener !== listener) return;
    current.applied = messages;
    const before = Array.from(current.processor.model.surfacesMap.keys()).join("\n");
    try {
      const held = current.processor.model.surfacesMap;
      const update = messages.filter((message) => {
        const created = (message as { createSurface?: { surfaceId?: unknown } })
          .createSurface;
        return !(
          created &&
          typeof created.surfaceId === "string" &&
          held.has(created.surfaceId)
        );
      });
      current.processor.processMessages([...update]);
      setUpdateError(null);
    } catch (cause) {
      setUpdateError(
        cause instanceof Error ? cause.message : "Could not read the composed result.",
      );
    }
    const after = Array.from(current.processor.model.surfacesMap.keys()).join("\n");
    if (after !== before) setRevision((value) => value + 1);
  }, [enabled, catalog, messages, listener, generation]);
  useEffect(() => {
    if (live.current === null && enabled && messages.length > 0) {
      setGeneration((current) => current + 1);
    }
    return () => {
      for (const processor of retired.current.splice(0)) processor.dispose();
      live.current?.processor.dispose();
      live.current = null;
    };
    // Mount and unmount only; a remount after a StrictMode cleanup is what
    // the body detects.
  }, []);
  // A later set that could not be read is reported as a first one is: the
  // error in place of the view, until a set that reads replaces it.
  if (updateError !== null && result.processError === null && enabled) {
    return { surfaces: [], processError: updateError };
  }
  return result;
}

/**
 * Renders a composed view from the message stream the service returned.
 *
 * The host never constructs a MessageProcessor or reasons about A2UI surfaces;
 * it hands over messages and gets a rendered view built entirely from its own
 * registered components.
 */
export interface ViewSurfaceProps {
  /**
   * The messages to render. Defaults to the surrounding session's, so a host
   * composing their own layout does not have to thread them through — the
   * session already holds the view on screen.
   *
   * Still accepted explicitly, because a host rendering a surface from
   * something other than the live session (a stored plan, a test fixture) is a
   * real case and the primitive should stay usable for it.
   */
  messages?: readonly A2uiMessage[];
  /**
   * Renders each top-level panel in its own wrapper, with a pin and a drag
   * grip, when the view's shape and the host's chrome options support it.
   *
   * This was an `if/else` at the call site between `SurfacePanels` and this
   * component, so pinning was a feature a host got only by knowing that the
   * other component existed. Now it is one prop on the component they already
   * render, and the conditions for it — a plan to refine, at least one panel,
   * saved views enabled — are decided here rather than restated by every
   * caller.
   *
   * Off by default, so that mounting a bare `ViewSurface` renders exactly what
   * it always has. The packaged chrome passes `true`.
   */
  panels?: boolean;
  /**
   * Receives every action a component in this surface raises, before the
   * provider's `onAction`. For a host that keeps several surfaces on screen —
   * one per turn — and wants to know which one the press came from without
   * reading `surfaceId` off the action.
   */
  onAction?: ViewActionListener;
}

/**
 * Renders a composed view.
 *
 * The panelled and plain forms are one component on purpose. They were
 * siblings, chosen between by whoever rendered them, which meant the decision
 * lived in every call site and pinning was available only from the one that
 * knew to ask.
 */
export function ViewSurface({
  messages: given,
  panels = false,
  onAction,
}: ViewSurfaceProps) {
  const session = useViewCompose();
  const messages = given ?? session.messages;
  const { catalog, config } = useView();
  const onViewAction = useActionListener(onAction);
  const { surfaces, processError } = useLiveSurfaces(catalog, messages, onViewAction);

  if (processError !== null) {
    return (
      <RenderBoundary mode={config.renderMode ?? "isolated"} styles={config.styles}>
        <p role="alert" style={ERROR_STYLE}>
          {processError}
        </p>
      </RenderBoundary>
    );
  }
  if (surfaces.length === 0) return null;
  // Honours `renderMode` here rather than only in `ViewLauncher`/`ViewWorkspace`.
  // This is the primitive a host uses when building its own native UI — the
  // a host page composes with `useViewCompose` + `ViewSurface` and
  // nothing else — so leaving the boundary to the packaged chrome meant a host
  // that configured `renderMode: "isolated"` and rendered a surface directly
  // silently got no isolation at all.
  return (
    <RenderBoundary mode={config.renderMode ?? "isolated"} styles={config.styles}>
      <SurfaceErrorBoundary>
        {panels ? (
          <PanelledSurface messages={messages} />
        ) : (
          // Each surface tells the components inside it which surface they
          // are in and whose listeners to reach — see `SurfaceActionContext`.
          surfaces.map((surface) => (
            <SurfaceActionContext.Provider
              key={surface.id}
              value={{ surfaceId: surface.id, listener: onViewAction }}
            >
              <A2uiSurface surface={surface} />
            </SurfaceActionContext.Provider>
          ))
        )}
      </SurfaceErrorBoundary>
    </RenderBoundary>
  );
}

/**
 * The panelled form: one wrapper per top-level panel, each with its controls.
 *
 * Its own component so the hooks it needs — the session, the chrome state —
 * are not paid for by every plain `ViewSurface`, and so `panels={false}` is
 * genuinely the same work it was before this existed.
 */
function PanelledSurface({ messages }: { messages: readonly A2uiMessage[] }) {
  const { busy, planId, refine } = useViewCompose();
  const { pin } = useSavedViews();
  const { reorderPanels } = usePanelOrder();
  const { savedViewsEnabled, rearrangeEnabled, removeEnabled } = useChromeOptions();
  const { confirmPinned } = useChromeState();
  const panelIds = useMemo(() => topLevelPanelIds(messages), [messages]);

  // Pinning needs a plan to pin and something to pin. Deliberately NOT gated on
  // having several panels: pinning the only one produces the same view Save
  // would, but hiding the control there teaches that pinning is unavailable
  // rather than redundant — the first reader of a one-panel view went looking
  // for the button and concluded the feature was missing.
  const pinnable = savedViewsEnabled && planId !== null && panelIds.length > 0;
  // Rearranging needs the same plan (the write is a refinement of it) and the
  // "more than one panel" bar: one panel has exactly one arrangement.
  const rearrangeable = rearrangeEnabled && planId !== null && panelIds.length > 1;
  // Removing is the same kind of write as rearranging — one refinement of the
  // plan on screen — under the same "more than one panel" bar: the server
  // refuses to empty a view.
  const removable = removeEnabled && planId !== null && panelIds.length > 1;

  // Nothing to offer: render exactly what the plain path renders, rather than a
  // panel wrapper with an empty control row.
  if (!pinnable && !rearrangeable && !removable)
    return <ViewSurface messages={messages} />;
  return (
    <SurfacePanels
      messages={messages}
      busy={busy}
      pinnable={pinnable}
      onPin={(nodeId: string) => {
        void pin(nodeId, panelHeading(messages, nodeId)).then((result) => {
          if (result.ok) confirmPinned();
        });
      }}
      rearrangeable={rearrangeable}
      onReorder={(order: readonly string[]) => void reorderPanels(order)}
      removable={removable}
      onRemove={(nodeId: string) => void refine([{ kind: "removeNode", nodeId }])}
    />
  );
}
