import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { defineProps, field } from "@renderyes/site-sdk";
import { defineHostComponent } from "../src/define-host-component.js";
import { ViewProvider } from "../src/provider.js";
import { ViewSurface } from "../src/surface.js";
import { useViewAction, type ViewAction } from "../src/actions.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/**
 * A visitor's press, carried back to the host.
 *
 * Composition is read-only; what a press does is the host's. These pin the
 * contract between the two: a component raises a declared action and the
 * host receives it stamped with the surface and the node it came from; an
 * undeclared name never leaves the component; the hook outside a registered
 * component says so instead of sending something unattributable; and a host
 * handing in a new handler on every render keeps receiving presses without
 * the processor — and the view — being rebuilt under it.
 */

function SetupPreview({ draft }: { draft?: { id?: string } }) {
  const act = useViewAction();
  return (
    <div>
      <button onClick={() => void act("confirm", { draftId: draft?.id })}>Confirm</button>
      <button onClick={() => void act("publish", {})}>Publish</button>
    </div>
  );
}

const registered = defineHostComponent({
  id: "SetupPreview",
  description: "The setup as understood, with a confirm button.",
  props: defineProps({ heading: field.string() }),
  dataSlots: { draft: { accepts: [{ shape: "entity" }] } },
  actions: { confirm: { description: "The visitor confirms this exact draft." } },
  component: SetupPreview,
});

const UI_CATALOG_ID = "support-assist:ui";

const messages = [
  { version: "v0.9", createSurface: { surfaceId: "main", catalogId: UI_CATALOG_ID } },
  {
    version: "v0.9",
    updateComponents: {
      surfaceId: "main",
      components: [
        { id: "root", component: "Column", children: ["n1"] },
        {
          id: "n1",
          component: "SetupPreview",
          heading: "Your setup",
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

function Harness({
  onAction,
  onSurfaceAction,
}: {
  onAction?: (action: ViewAction) => void;
  onSurfaceAction?: (action: ViewAction) => void;
}) {
  return (
    <ViewProvider
      config={{
        serviceUrl: "https://intent.example",
        catalogId: "support-assist",
        components: [registered],
        renderMode: "host",
        ...(onAction ? { onAction } : {}),
      }}
    >
      <ViewSurface
        messages={messages as never}
        {...(onSurfaceAction ? { onAction: onSurfaceAction } : {})}
      />
    </ViewProvider>
  );
}

describe("actions raised from a rendered component", () => {
  it("reach the provider's onAction with the surface, the node and the context", async () => {
    const onAction = vi.fn();
    render(<Harness onAction={onAction} />);

    fireEvent.click(screen.getByText("Confirm"));

    await waitFor(() => expect(onAction).toHaveBeenCalledTimes(1));
    const action = onAction.mock.calls[0]?.[0] as ViewAction;
    expect(action.name).toBe("confirm");
    expect(action.surfaceId).toBe("main");
    expect(action.sourceComponentId).toBe("n1");
    expect(action.context).toEqual({ draftId: "d1" });
    expect(typeof action.timestamp).toBe("string");
    expect(Number.isNaN(Date.parse(action.timestamp))).toBe(false);
  });

  it("run the surface's own onAction first, then the provider's", async () => {
    const order: string[] = [];
    render(
      <Harness
        onAction={() => void order.push("provider")}
        onSurfaceAction={() => void order.push("surface")}
      />,
    );

    fireEvent.click(screen.getByText("Confirm"));

    await waitFor(() => expect(order).toEqual(["surface", "provider"]));
  });

  it("drop an undeclared name with one warning, and never send it", async () => {
    const onAction = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<Harness onAction={onAction} />);

    fireEvent.click(screen.getByText("Publish"));
    fireEvent.click(screen.getByText("Publish"));
    // A declared press after the undeclared ones still arrives, so the drop
    // is per name, not a dead surface.
    fireEvent.click(screen.getByText("Confirm"));

    await waitFor(() => expect(onAction).toHaveBeenCalledTimes(1));
    expect(onAction.mock.calls[0]?.[0]).toMatchObject({ name: "confirm" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(
      /SetupPreview raised action "publish"/,
    );
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/actions/);
  });

  it("keep the latest handler without rebuilding the view under the visitor", async () => {
    // A host writing `onAction={(a) => ...}` inline hands in a new function on
    // every render. The press has to reach the newest one, and the processor
    // — whose rebuild would re-create the surface and lose any component
    // state — must not be remade for it. Both are observable from outside:
    // the second handler fires, and the button element is the same node it
    // was before the re-render.
    const first = vi.fn();
    const second = vi.fn();
    const view = render(<Harness onAction={first} />);
    const button = screen.getByText("Confirm");

    view.rerender(<Harness onAction={second} />);
    expect(screen.getByText("Confirm")).toBe(button);

    fireEvent.click(screen.getByText("Confirm"));

    await waitFor(() => expect(second).toHaveBeenCalledTimes(1));
    expect(first).not.toHaveBeenCalled();
  });

  it("are declared on the published contract, so the catalog says what the component can do", () => {
    expect(registered.definition.actions).toEqual({
      confirm: { description: "The visitor confirms this exact draft." },
    });
  });
});

describe("useViewAction outside a registered component", () => {
  it("throws when called, naming the registration that would give it a surface", async () => {
    let raise: ReturnType<typeof useViewAction> | null = null;
    function Chrome() {
      raise = useViewAction();
      return null;
    }
    render(
      <ViewProvider
        config={{
          serviceUrl: "https://intent.example",
          catalogId: "support-assist",
          components: [],
        }}
      >
        <Chrome />
      </ViewProvider>,
    );
    expect(raise).not.toBeNull();
    await expect(
      (raise as unknown as ReturnType<typeof useViewAction>)("confirm"),
    ).rejects.toThrow(/defineView or defineHostComponent/);
  });
});

describe("under React StrictMode", () => {
  it("still renders the view after the development double mount", async () => {
    // StrictMode mounts, cleans up and mounts again. The cleanup disposes the
    // view's message processor; the second mount must not keep rendering the
    // disposed one, which shows nothing and reports nothing.
    const onAction = vi.fn();
    render(
      <StrictMode>
        <Harness onAction={onAction} />
      </StrictMode>,
    );
    await waitFor(() => expect(screen.getByText("Confirm")).toBeTruthy());
    fireEvent.click(screen.getByText("Confirm"));
    await waitFor(() => expect(onAction).toHaveBeenCalledTimes(1));
  });
});
