import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { defineProps, field } from "@renderyes/site-sdk";
import {
  ViewProvider,
  ViewThread,
  applyThreadEvent,
  defineHostComponent,
  placeCard,
  threadEntries,
  useViewAction,
  type ThreadCard,
  type ThreadActionReport,
} from "../src/index.js";

/**
 * The thread an agent's conversation renders: one card per turn, a pinned
 * card above, and a revised card that takes its predecessor's slot without
 * remounting it. The thread fetches nothing; every card arrives from outside.
 */

const UI_CATALOG_ID = "support-assist:ui";

function TurnCard({ title, report }: { title?: string; report?: { status?: string } }) {
  const [count, setCount] = useState(0);
  const act = useViewAction();
  return (
    <div data-testid={`turn-${title}`}>
      <span>{report?.status ?? "no status"}</span>
      <button data-testid={`count-${title}`} onClick={() => setCount(count + 1)}>
        {count}
      </button>
      <button onClick={() => void act("open", { id: title })}>Open {title}</button>
    </div>
  );
}

const registered = defineHostComponent({
  id: "TurnCard",
  description: "One turn's report with a local counter.",
  dataSlots: { report: { accepts: [{ dataTypeId: "AgentReport", shapes: ["entity"] }] } },
  props: defineProps({ title: field.string() }),
  actions: { open: { description: "Open this report." } },
  component: TurnCard,
});

function messagesFor(title: string, status: string) {
  return [
    { version: "v0.9", createSurface: { surfaceId: "main", catalogId: UI_CATALOG_ID } },
    {
      version: "v0.9",
      updateComponents: {
        surfaceId: "main",
        components: [
          { id: "root", component: "Column", children: ["n1"] },
          { id: "n1", component: "TurnCard", title, report: { path: "/n1/report" } },
        ],
      },
    },
    {
      version: "v0.9",
      updateDataModel: {
        surfaceId: "main",
        path: "/",
        value: { n1: { report: { status } } },
      },
    },
  ];
}

const card = (
  id: string,
  status: string,
  extra: Partial<ThreadCard> = {},
): ThreadCard => ({
  id,
  surfaceId: "main",
  messages: messagesFor(id, status),
  ...extra,
});

function Harness({
  cards,
  onAction,
}: {
  cards: readonly ThreadCard[];
  onAction?: (report: ThreadActionReport) => void;
}) {
  return (
    <ViewProvider
      config={{
        serviceUrl: "https://intent.example",
        catalogId: "support-assist",
        components: [registered],
        renderMode: "host",
      }}
    >
      <ViewThread cards={cards} {...(onAction ? { onAction } : {})} />
    </ViewProvider>
  );
}

const renderedIds = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("[data-card-id]")).map((node) =>
    node.getAttribute("data-card-id"),
  );

afterEach(cleanup);

describe("placing cards", () => {
  it("updates a known id in place, resolves a replaces chain to its root slot, and appends an unknown reference", () => {
    let entries = threadEntries([card("a", "s"), card("x", "s")]);
    entries = placeCard(entries, card("b", "s", { replaces: "a" }));
    entries = placeCard(entries, card("c", "s", { replaces: "b" }));
    expect(entries.map((entry) => [entry.key, entry.card.id])).toEqual([
      ["a", "c"],
      ["x", "x"],
    ]);
    expect(entries[0]!.ids).toEqual(["a", "b", "c"]);

    // The same id again: its slot, no second card.
    entries = placeCard(entries, card("c", "changed"));
    expect(entries).toHaveLength(2);
    expect(entries[0]!.card.messages).toEqual(messagesFor("c", "changed"));

    // A reference the thread never held: added at the end.
    entries = placeCard(entries, card("d", "s", { replaces: "gone" }));
    expect(entries.map((entry) => entry.key)).toEqual(["a", "x", "d"]);
  });

  it("folds a stream through applyThreadEvent, ignoring every event that is not a CARD", () => {
    let cards: readonly ThreadCard[] = [];
    cards = applyThreadEvent(cards, {
      type: "RUN_STARTED",
      data: { conversationId: "c" },
    });
    cards = applyThreadEvent(cards, { event: "CARD", data: { card: card("a", "s") } });
    cards = applyThreadEvent(cards, {
      type: "TEXT_MESSAGE_CONTENT",
      data: { delta: "hi" },
    });
    cards = applyThreadEvent(cards, {
      type: "CARD",
      data: { card: card("b", "s", { replaces: "a" }) },
    });
    cards = applyThreadEvent(cards, { card: card("p", "s", { pinned: true }) });
    cards = applyThreadEvent(cards, { type: "CARD", data: { card: { id: "bad" } } });
    expect(cards.map((entry) => entry.id)).toEqual(["b", "p"]);
    expect(cards[0]!.replaces).toBe("a");
  });
});

describe("rendering the thread", () => {
  it("shows one surface per card, pinned cards above, and keeps a revised card's state in place", async () => {
    const view = render(
      <Harness
        cards={[
          card("t1", "open"),
          card("t2", "closed"),
          card("m", "step 1", { pinned: true }),
        ]}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("turn-t2")).toBeTruthy());
    expect(renderedIds(view.container)).toEqual(["m", "t1", "t2"]);
    expect(
      view.container
        .querySelector(".renderyes-thread-pinned [data-card-id]")
        ?.getAttribute("data-card-id"),
    ).toBe("m");

    fireEvent.click(screen.getByTestId("count-t1"));
    fireEvent.click(screen.getByTestId("count-t1"));
    expect(screen.getByTestId("count-t1").textContent).toBe("2");

    // The mission's pinned card is re-sent with the same id, and a revised
    // t1 arrives under a new id: both update their slot. Nothing remounts.
    view.rerender(
      <Harness
        cards={[
          card("t1", "open"),
          card("t2", "closed"),
          card("m", "step 2", { pinned: true }),
          card("t1b", "reopened", { replaces: "t1" }),
        ]}
      />,
    );
    await waitFor(() => expect(screen.getByText("reopened")).toBeTruthy());
    expect(screen.getByText("step 2")).toBeTruthy();
    expect(renderedIds(view.container)).toEqual(["m", "t1b", "t2"]);
    expect(screen.getByTestId("count-t1b").textContent).toBe("2");
  });

  it("reports a press with the card it came from and what came of it", async () => {
    const reports: ThreadActionReport[] = [];
    render(
      <Harness
        cards={[card("t1", "open")]}
        onAction={(report) => void reports.push(report)}
      />,
    );
    await waitFor(() => expect(screen.getByText("Open t1")).toBeTruthy());
    fireEvent.click(screen.getByText("Open t1"));
    await waitFor(() => expect(reports).toHaveLength(1));
    expect(reports[0]).toMatchObject({
      cardId: "t1",
      surfaceId: "main",
      componentId: "n1",
      actionName: "open",
      status: "raised",
      context: { id: "t1" },
    });
    expect(reports[0]!.action.name).toBe("open");
  });
});
