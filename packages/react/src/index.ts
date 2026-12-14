/**
 * The one package a host frontend installs.
 *
 * A host should never need to know that A2UI, planner manifests, or capability
 * catalogs exist. They register their own React components, mount a provider,
 * drop in a launcher, and point it at their RenderYes service.
 *
 * Re-exports the prop helpers from site-sdk so a host installs one package
 * rather than learning our internal package layout.
 */
/**
 * The folder convention — one file per component, ingested as a folder. The
 * way a host should register components; see `define-view.tsx` for why.
 */
export { defineView, ingestViews } from "./define-view.js";
export type {
  DefineViewInput,
  ViewDataSlot,
  ViewLifecycleProps,
  ViewModule,
  ViewProps,
  ViewSpec,
} from "./define-view.js";

/**
 * The lower-level call `ingestViews` is built on. Reach for it when a component
 * can't be one file with one default export — a component built by a factory,
 * or one whose contract is computed at startup.
 */
export { defineHostComponent } from "./define-host-component.js";
export type {
  DefineHostComponentInput,
  HostDataSlot,
  RegisteredHostComponent,
} from "./define-host-component.js";

/**
 * The honest row count for a slot: `rows.length` is a page, not the set, and
 * is wrong for every truncated result. Prefer this anywhere a count renders.
 */
export { countBeyondPage } from "./slot-count.js";
export type { BeyondPageCount } from "./slot-count.js";

export { ViewProvider, useView } from "./provider.js";
export type { ViewConfig, ViewContextValue } from "./provider.js";

/**
 * Actions: what a visitor does from a rendered component, carried back to the
 * host. Declared on the component (`actions`), raised from inside it with
 * `useViewAction`, received through `onAction` on the provider or the
 * surface. A declared action that `runs` a catalog action goes to the
 * service first, which runs it or asks for a confirmation; composition
 * itself stays read-only and the planner never names an action.
 */
export { useViewAction } from "./actions.js";
export type {
  ActionConfirmation,
  ActionOutcome,
  RaiseViewAction,
  ViewAction,
  ViewActionListener,
} from "./actions.js";
export type { ActionDefinition } from "@renderyes/core";

export { ViewLauncher } from "./launcher.js";
export { ViewWorkspace } from "./workspace.js";
export type { ViewWorkspaceProps } from "./workspace.js";
export { ViewPage, ViewResult } from "./page.js";
export { ViewTrigger } from "./trigger.js";
export type { ViewTriggerProps } from "./trigger.js";
export type { ViewPageProps } from "./page.js";
export { ViewSurface } from "./surface.js";
export type { ViewSurfaceProps } from "./surface.js";
/**
 * A thread of cards, one composed view per turn, fed from outside: for an
 * agent's conversation. A card re-sent with a known id or one that `replaces`
 * another updates its slot in place, so a revised view keeps its state.
 */
export {
  ViewThread,
  applyThreadEvent,
  placeCard,
  threadActionReport,
  threadEntries,
  useViewThread,
  THREAD_STYLES,
} from "./thread.js";
export type {
  ThreadActionReport,
  ThreadCard,
  ThreadEntry,
  ViewThreadProps,
  ViewThreadState,
} from "./thread.js";
export {
  ViewNotices,
  ViewPrompt,
  ViewSavedBar,
  ViewSavedControls,
  ViewSuggestions,
} from "./parts.js";
export type { ViewNoticesProps, ViewPromptProps } from "./parts.js";
export { ViewUnderstood } from "./understood.js";
export { IsolatedView, RenderBoundary } from "./isolated-view.js";
export {
  useViewCompose,
  useSavedViews,
  usePanelOrder,
  HOST_ONLY_HOOK_FIELDS,
} from "./use-compose.js";
export type {
  ClarificationState,
  ComposeFailureKind,
  ComposeSessionState,
  ComposeState,
  PanelOrderState,
  SavedViewsState,
  SavedViewSummary,
} from "./use-compose.js";
export type { ComposeStage, ComposeStreamState } from "./compose-stream.js";
/** One capability offered by a clarification; answered with `chooseCandidate`. */
export type { ClarificationCandidate } from "@renderyes/core";
/** A missing-input question's field and held plan; answered with `answerClarification`. */
export type { ClarificationInput, UnderstoodInput } from "@renderyes/core";
export type {
  RefineCondition,
  RefineFilterGroup,
  RefineOperation,
  RefineSort,
} from "./refine-operations.js";

/** Prop declaration helpers. `field` bounds what a planner may set. */
export { defineProps, field } from "@renderyes/site-sdk";
