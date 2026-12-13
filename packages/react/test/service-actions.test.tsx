import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { defineProps, field } from "@renderyes/site-sdk";
import { defineHostComponent } from "../src/define-host-component.js";
import { ViewProvider } from "../src/provider.js";
import { ViewSurface } from "../src/surface.js";
import { useViewAction, type ActionOutcome, type ViewAction } from "../src/actions.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/**
 * A press the host wired to a catalog action.
 *
 * These pin the browser's half of the server contract: what `/api/actions`
 * is sent, that the component gets the service's answer back from `act()`
 * and can press again with the confirmation token, that the host's listener
 * sees the same answer on the action, and that a refusal is an outcome the
 * component shows rather than an exception that unmounts it.
 */

function LawList({ draft }: { draft?: { id?: string } }) {
  const act = useViewAction();
  const [outcome, setOutcome] = useState<ActionOutcome | null>(null);
  const press = async (confirmation?: string) => {
    setOutcome(
      await act(
        "continue",
        { draftId: draft?.id },
        confirmation ? { confirmation } : undefined,
      ),
    );
  };
  return (
    <div>
      <button onClick={() => void press()}>Looks right, continue</button>
      <button onClick={() => void act("note", { draftId: draft?.id }).then(setOutcome)}>
        Note
      </button>
      {outcome?.status === "confirm" ? (
        <div>
          <p>{outcome.confirmation.purpose}</p>
          <button onClick={() => void press(outcome.confirmation.token)}>
            Yes, confirm
          </button>
        </div>
      ) : null}
      {outcome?.status === "done" ? <p>Done: {JSON.stringify(outcome.data)}</p> : null}
      {outcome?.status === "refused" ? <p role="alert">{outcome.reason}</p> : null}
      {outcome?.status === "handled" ? <p>Handled by the page</p> : null}
    </div>
  );
}

const registered = defineHostComponent({
  id: "LawList",
  description: "The laws that apply, with a continue button.",
  props: defineProps({ heading: field.string() }),
  dataSlots: { draft: { accepts: [{ shape: "entity" }] } },
  actions: {
    continue: {
      description: "The visitor says the laws look right.",
      runs: "draft.confirm",
    },
    note: { description: "Handled by the page." },
  },
  component: LawList,
});

const messages = [
  { version: "v0.9", createSurface: { surfaceId: "main", catalogId: "setup:ui" } },
  {
    version: "v0.9",
    updateComponents: {
      surfaceId: "main",
      components: [
        { id: "root", component: "Column", children: ["n1"] },
        {
          id: "n1",
          component: "LawList",
          heading: "Your laws",
          draft: { path: "/n1/draft" },
        },
      ],
    },
  },
  {
    version: "v0.9",
    updateDataModel: {
      surfaceId: "main",
      path: "/",
      value: { n1: { draft: { id: "d1" } } },
    },
  },
] as const;

function Harness({ onAction }: { onAction?: (action: ViewAction) => void }) {
  return (
    <ViewProvider
      config={{
        serviceUrl: "https://intent.example/",
        catalogId: "setup",
        components: [registered],
        renderMode: "host",
        getAuthHeaders: () => ({ authorization: "Bearer v1" }),
        ...(onAction ? { onAction } : {}),
      }}
    >
      <ViewSurface messages={messages as never} />
    </ViewProvider>
  );
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("a declared action that runs a catalog action", () => {
  it("is posted to /api/actions with the catalog, the action, the input and where it came from", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        jsonResponse(200, {
          ok: true,
          status: "done",
          data: { status: "confirmed" },
          completedAt: "2026-12-09T10:00:00.000Z",
          sourceIds: ["drafts"],
        }),
      );
    const onAction = vi.fn();
    render(<Harness onAction={onAction} />);

    fireEvent.click(screen.getByText("Looks right, continue"));

    await screen.findByText('Done: {"status":"confirmed"}');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://intent.example/api/actions");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("include");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer v1");
    expect(JSON.parse(String(init.body))).toEqual({
      catalogId: "setup",
      actionId: "draft.confirm",
      input: { draftId: "d1" },
      origin: {
        componentId: "LawList",
        actionName: "continue",
        surfaceId: "main",
        sourceComponentId: "n1",
      },
    });

    await waitFor(() => expect(onAction).toHaveBeenCalledTimes(1));
    expect(onAction.mock.calls[0]?.[0]).toMatchObject({
      name: "continue",
      surfaceId: "main",
      sourceComponentId: "n1",
      context: { draftId: "d1" },
      outcome: { status: "done", data: { status: "confirmed" }, sourceIds: ["drafts"] },
    });
  });

  it("shows the confirmation the service asked for, and presses again with the token", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse(200, {
          ok: true,
          status: "confirmation-required",
          confirmation: {
            token: "tok-1",
            expiresAt: "2026-12-09T10:10:00.000Z",
            purpose: "Confirm this setup for example.com?",
            input: { draftId: "d1" },
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          ok: true,
          status: "done",
          data: { status: "confirmed" },
          completedAt: "x",
          sourceIds: [],
        }),
      );
    const outcomes: string[] = [];
    render(
      <Harness
        onAction={(action) => void outcomes.push(action.outcome?.status ?? "none")}
      />,
    );

    fireEvent.click(screen.getByText("Looks right, continue"));
    await screen.findByText("Confirm this setup for example.com?");
    fireEvent.click(screen.getByText("Yes, confirm"));
    await screen.findByText('Done: {"status":"confirmed"}');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const second = JSON.parse(
      String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body),
    );
    expect(second.confirmationToken).toBe("tok-1");
    expect(second.input).toEqual({ draftId: "d1" });
    expect(outcomes).toEqual(["confirm", "done"]);
  });

  it("turns a refusal, a sign-in requirement and an unreachable service into outcomes, never throws", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse(200, {
          ok: false,
          kind: "refused",
          code: "ACTION_NOT_DECLARED",
          reason: "That action is not available from here.",
          error: "That action is not available from here.",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(401, { ok: false, error: "No session token present." }),
      )
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const codes: string[] = [];
    render(
      <Harness
        onAction={(action) => {
          if (action.outcome?.status === "refused") codes.push(action.outcome.code);
        }}
      />,
    );

    fireEvent.click(screen.getByText("Looks right, continue"));
    await screen.findByText("That action is not available from here.");
    fireEvent.click(screen.getByText("Looks right, continue"));
    await screen.findByText("Sign in to do this.");
    fireEvent.click(screen.getByText("Looks right, continue"));
    await screen.findByText("Could not reach the service (Failed to fetch).");

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(codes).toEqual(["ACTION_NOT_DECLARED", "AUTHENTICATION_REQUIRED", "NETWORK"]);
  });

  it("leaves a press with no `runs` to the page: nothing is sent and the outcome says so", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const onAction = vi.fn();
    render(<Harness onAction={onAction} />);

    fireEvent.click(screen.getByText("Note"));
    await screen.findByText("Handled by the page");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(onAction).toHaveBeenCalledTimes(1);
    expect("outcome" in (onAction.mock.calls[0]?.[0] as ViewAction)).toBe(false);
  });
});
