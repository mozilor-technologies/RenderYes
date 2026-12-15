import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { defineProps, field } from "@renderyes/site-sdk";
import { ViewProvider, ViewSurface, defineHostComponent } from "../src/index.js";

/**
 * Taking a view off the screen — the visitor starts over, so the message set
 * becomes empty — must not dispose its processor while React is rendering:
 * the components on screen are still subscribed to it, and React reports that
 * as updating one component while rendering another.
 *
 * In its own file because React reports that warning once per rendering
 * component: after any other test had drawn it, this one would pass on a
 * warning already spent.
 */

const UI_CATALOG_ID = "notes:ui";

const Note = defineHostComponent({
  id: "Note",
  description: "One line of text.",
  props: defineProps({ text: field.string() }),
  component: ({ text }: { text?: string }) => <p>{text}</p>,
});

const messagesFor = (text: string) => [
  { version: "v0.9", createSurface: { surfaceId: "main", catalogId: UI_CATALOG_ID } },
  {
    version: "v0.9",
    updateComponents: {
      surfaceId: "main",
      components: [
        { id: "root", component: "Column", children: ["n1"] },
        { id: "n1", component: "Note", text },
      ],
    },
  },
];

function Harness({ messages }: { messages: readonly unknown[] }) {
  return (
    <ViewProvider
      config={{
        serviceUrl: "https://intent.example",
        catalogId: "notes",
        components: [Note],
        renderMode: "host",
      }}
    >
      <ViewSurface messages={messages as never} />
    </ViewProvider>
  );
}

afterEach(cleanup);

it("takes a view off the screen, and puts another up, without an update during render", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const view = render(<Harness messages={messagesFor("first")} />);
    await waitFor(() => expect(screen.getByText("first")).toBeTruthy());

    view.rerender(<Harness messages={[]} />);
    await waitFor(() => expect(screen.queryByText("first")).toBeNull());

    view.rerender(<Harness messages={messagesFor("second")} />);
    await waitFor(() => expect(screen.getByText("second")).toBeTruthy());

    expect(errors.mock.calls.map((call) => String(call[0]))).toEqual([]);
  } finally {
    errors.mockRestore();
  }
});
