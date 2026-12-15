import { useMemo, type ReactNode } from "react";
import type { ViewAction } from "./actions.js";
import { SHARED_CHROME_STYLES } from "./chrome.js";
import { RenderBoundary } from "./isolated-view.js";
import { useView } from "./provider.js";
import { ViewSurface } from "./surface.js";

/**
 * A thread of cards: one composed view per turn, fed from outside.
 *
 * An agent's conversation shows a view each time the agent calls compose,
 * keeps one pinned while a mission runs, and revises a view in place when
 * the visitor asks for a change. This module renders that list and nothing
 * more: it fetches nothing, holds no conversation, and takes its cards from
 * whoever has them — a host's `useConversation`, a stream reducer, a test.
 *
 * Each card is one surface. A card re-sent with a known id, or one that
 * `replaces` another, takes that card's slot rather than adding a second,
 * and the slot keeps its React identity, so the view updates in place and a
 * panel's local state survives the revision (`useLiveSurfaces` does the
 * same below the surface). That holds whether the host keeps every card it
 * was sent or folds its stream through `applyThreadEvent`, which keeps the
 * newest card of each slot and the slot's history on it (`slotIds`).
 */
export interface ThreadCard {
  id: string;
  surfaceId: string;
  /** The compose stream's messages for this view, as `ViewSurface` takes them. */
  messages: readonly unknown[];
  /** Kept in the pinned slot, above the thread, while true. */
  pinned?: boolean;
  /** The id of the card this one takes the slot of: a revised view. */
  replaces?: string;
  /**
   * Every id this card's slot has held, the first card's id first. Written by
   * `applyThreadEvent`, never read from a stream: a list folded through it
   * holds only the newest card of each slot, and without this the slot would
   * be known by that newest id — a new React key, so the revised view would
   * remount and lose its state. A host that keeps every card it was sent has
   * no need to set it.
   */
  slotIds?: readonly string[];
}

/** One slot of the thread: the card it shows now, and every id the slot has held. */
export interface ThreadEntry {
  /** Stable across revisions: the id of the first card the slot held. */
  key: string;
  card: ThreadCard;
  /** Every id this slot has held, oldest first, the current one last. */
  ids: readonly string[];
}

/**
 * Places a card in the thread. A known id updates its slot in place; a
 * `replaces` naming a card the thread holds, or ever held in a slot, takes
 * that slot (so C replacing B, which replaced A, lands in A's slot); any
 * other card is added at the end.
 */
export function placeCard(
  entries: readonly ThreadEntry[],
  card: ThreadCard,
): ThreadEntry[] {
  const index = entries.findIndex(
    (entry) =>
      entry.ids.includes(card.id) ||
      (card.replaces !== undefined && entry.ids.includes(card.replaces)) ||
      (card.slotIds?.some((id) => entry.ids.includes(id)) ?? false),
  );
  if (index === -1) {
    // A card that carries its slot's history opens the slot under the first
    // id it held, not its own.
    const held = card.slotIds?.length ? card.slotIds : [card.id];
    const ids = held.includes(card.id) ? held : [...held, card.id];
    return [...entries, { key: ids[0]!, card, ids }];
  }
  const slot = entries[index]!;
  const ids = slot.ids.includes(card.id) ? slot.ids : [...slot.ids, card.id];
  const next = [...entries];
  next[index] = { key: slot.key, card, ids };
  return next;
}

/** The thread's slots from a list of cards, placed in order. */
export function threadEntries(cards: readonly ThreadCard[]): ThreadEntry[] {
  return cards.reduce<ThreadEntry[]>((entries, card) => placeCard(entries, card), []);
}

/**
 * Applies one event of an agent's stream to the thread's cards. `CARD`
 * places its card; every other event leaves the list as it was, so a
 * consumer can fold its whole stream through this without filtering first.
 * The event's `data` may be the frame's payload or the frame itself.
 */
export function applyThreadEvent(
  cards: readonly ThreadCard[],
  event: unknown,
): readonly ThreadCard[] {
  const card = cardOf(event);
  if (!card) return cards;
  const entries = placeCard(threadEntries(cards), card);
  // The list keeps one card per slot. The placed card takes its slot's
  // history with it, so the next fold, and `useViewThread`, still know the
  // slot by its first id. Every other card is returned as the object it was:
  // an untouched card's `messages` reference must not change, or its surface
  // would process them again.
  return entries.map((entry) =>
    entry.card === card && entry.ids.length > 1
      ? { ...entry.card, slotIds: entry.ids }
      : entry.card,
  );
}

function cardOf(event: unknown): ThreadCard | undefined {
  if (!event || typeof event !== "object") return undefined;
  const frame = event as {
    type?: unknown;
    event?: unknown;
    data?: unknown;
    card?: unknown;
  };
  const type = frame.type ?? frame.event;
  if (type !== undefined && type !== "CARD") return undefined;
  const payload = (frame.data && typeof frame.data === "object" ? frame.data : frame) as {
    card?: unknown;
  };
  const card = payload.card;
  if (!card || typeof card !== "object") return undefined;
  const candidate = card as Partial<ThreadCard>;
  if (typeof candidate.id !== "string" || typeof candidate.surfaceId !== "string") {
    return undefined;
  }
  if (!Array.isArray(candidate.messages)) return undefined;
  return {
    id: candidate.id,
    surfaceId: candidate.surfaceId,
    messages: candidate.messages,
    ...(candidate.pinned !== undefined ? { pinned: Boolean(candidate.pinned) } : {}),
    ...(typeof candidate.replaces === "string" ? { replaces: candidate.replaces } : {}),
  };
}

/** The thread as two lists: what sits pinned above it, and the turns in order. */
export interface ViewThreadState {
  entries: ThreadEntry[];
  pinned: ThreadEntry[];
}

export function useViewThread(cards: readonly ThreadCard[]): ViewThreadState {
  return useMemo(() => {
    const all = threadEntries(cards);
    return {
      entries: all.filter((entry) => !entry.card.pinned),
      pinned: all.filter((entry) => entry.card.pinned),
    };
  }, [cards]);
}

/**
 * What `ViewThread` reports after a press. The press itself went where it
 * always goes — `POST /api/actions` for an action the component `runs`,
 * confirmation included, or the host page for one it does not — and this
 * says what came of it, so a conversation can carry on.
 */
export interface ThreadActionReport {
  cardId: string;
  surfaceId: string;
  componentId: string;
  actionName: string;
  /**
   * `done`, `confirmation-required` or `refused` for an action the service
   * ran or declined; `raised` for one the host page handles, reported as it
   * happens.
   */
  status: "done" | "confirmation-required" | "refused" | "raised";
  code?: string;
  reason?: string;
  context: Record<string, unknown>;
  /** The underlying action, with its outcome, for a host that wants all of it. */
  action: ViewAction;
}

export function threadActionReport(
  cardId: string,
  action: ViewAction,
): ThreadActionReport {
  const outcome = action.outcome;
  const status: ThreadActionReport["status"] =
    outcome === undefined
      ? "raised"
      : outcome.status === "done"
        ? "done"
        : outcome.status === "confirm"
          ? "confirmation-required"
          : "refused";
  return {
    cardId,
    surfaceId: action.surfaceId,
    componentId: action.sourceComponentId,
    actionName: action.name,
    status,
    ...(outcome?.status === "refused"
      ? { code: outcome.code, reason: outcome.reason }
      : {}),
    context: action.context,
    action,
  };
}

export const THREAD_STYLES = `
.renderyes-scope .renderyes-thread { display: flex; flex-direction: column; gap: 16px; }
.renderyes-scope .renderyes-thread-pinned { position: sticky; top: 0; z-index: 1;
  display: flex; flex-direction: column; gap: 12px; }
.renderyes-scope .renderyes-thread-turns { display: flex; flex-direction: column; gap: 16px; }
.renderyes-scope .renderyes-thread-card { position: relative; }
`;

export interface ViewThreadProps {
  cards: readonly ThreadCard[];
  /** Reports each press from any card, after the service answered it. */
  onAction?: (report: ThreadActionReport) => void | Promise<void>;
  /**
   * Renders one card. Defaults to a `ViewSurface` of the card's messages;
   * a host wanting its own frame around each turn wraps `children`.
   */
  renderCard?: (entry: ThreadEntry, children: ReactNode) => ReactNode;
}

/**
 * The thread, rendered. Pinned cards sit above the turns. Every slot keeps
 * its React key across revisions, which is what keeps a revised view's panel
 * state. Must render inside a `ViewProvider`.
 */
export function ViewThread({ cards, onAction, renderCard }: ViewThreadProps) {
  const { config } = useView();
  const { entries, pinned } = useViewThread(cards);
  const card = (entry: ThreadEntry) => {
    const surface = (
      <ViewSurface
        messages={entry.card.messages as never}
        onAction={(action) => onAction?.(threadActionReport(entry.card.id, action))}
      />
    );
    return (
      <div key={entry.key} className="renderyes-thread-card" data-card-id={entry.card.id}>
        {renderCard ? renderCard(entry, surface) : surface}
      </div>
    );
  };
  return (
    <RenderBoundary
      mode={config.renderMode ?? "isolated"}
      styles={`${SHARED_CHROME_STYLES}${THREAD_STYLES}${config.styles ?? ""}`}
    >
      <div className="renderyes-scope renderyes-thread">
        {pinned.length > 0 ? (
          <div className="renderyes-thread-pinned">{pinned.map(card)}</div>
        ) : null}
        <div className="renderyes-thread-turns">{entries.map(card)}</div>
      </div>
    </RenderBoundary>
  );
}
