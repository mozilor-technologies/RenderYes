import {
  createBinderlessComponentImplementation,
  useSignalValue,
  type NodeViewProps,
  type ReactComponentImplementation,
} from "@a2ui/react/v0_9";
import {
  ColumnApi,
  ResolvedBinding,
  isComponentNode,
  type Catalog,
  type ComponentNode,
} from "@a2ui/web_core/v0_9";
import {
  Fragment,
  createContext,
  createElement,
  useContext,
  type CSSProperties,
  type ReactNode,
} from "react";

/**
 * RenderYes's own `Column`, registered over the basic catalog's so the view's
 * root can carry panel chrome.
 *
 * Since A2UI 0.11 the React renderer no longer exports a way to render one
 * child of a surface on its own (`DeferredChild` is gone): every node renders
 * through its catalog entry's `view`, from the root down. So the panel
 * controls — grip, pin, × — cannot be wrapped around each top-level panel
 * from outside the surface any more. They are drawn from inside instead: the
 * compiled root is always a `Column` (`compileSurfaceMessages` wraps every
 * plan in one), and this entry's `view` hands the root's children to whatever
 * `PanelChromeContext` provides, in whatever order and wrapping it wants.
 * With no chrome in context, or for any Column that is not the root, it is a
 * plain flex column.
 *
 * The schema is the basic catalog's `ColumnApi` unchanged, so a payload
 * validates exactly as before; only rendering differs. A host that registers
 * its own `Column` still wins (provider.tsx keeps the last entry per name),
 * and `SurfacePanels` then keeps its gripless per-panel path.
 */

/** What `SurfacePanels` provides: how to lay out the root's children. */
export interface PanelChrome {
  /**
   * Renders the root's resolved children. `renderPanel` renders one of them
   * keeping its React identity across surface replacements (see
   * `renderPanel` below), so wrappers keyed by `componentId` keep a moved or
   * refreshed panel's local state.
   */
  render: (
    children: readonly ComponentNode[],
    renderPanel: (child: ComponentNode) => ReactNode,
  ) => ReactNode;
}

export const PanelChromeContext = createContext<PanelChrome | null>(null);

function unwrap(value: unknown): unknown {
  let current = value;
  while (current instanceof ResolvedBinding) current = current.value;
  return current;
}

/** The resolved child nodes of a container's `children` prop, in payload order. */
export function childNodes(props: Record<string, unknown>): ComponentNode[] {
  const children = unwrap(props.children);
  if (!Array.isArray(children)) return [];
  return children.map(unwrap).filter(isComponentNode);
}

/** A2UI `justify` values mapped to CSS, matching the basic catalog's Column. */
export function mapJustify(value: string): CSSProperties["justifyContent"] {
  switch (value) {
    case "center":
      return "center";
    case "end":
      return "flex-end";
    case "spaceAround":
      return "space-around";
    case "spaceBetween":
      return "space-between";
    case "spaceEvenly":
      return "space-evenly";
    case "stretch":
      return "stretch";
    default:
      return "flex-start";
  }
}

export function mapAlign(value: string): CSSProperties["alignItems"] {
  switch (value) {
    case "start":
      return "flex-start";
    case "center":
      return "center";
    case "end":
      return "flex-end";
    default:
      return "stretch";
  }
}

function columnStyle(props: Record<string, unknown>): CSSProperties {
  const style: CSSProperties = { display: "flex", flexDirection: "column", gap: 8 };
  const justify = unwrap(props.justify);
  const align = unwrap(props.align);
  if (typeof justify === "string") style.justifyContent = mapJustify(justify);
  if (typeof align === "string") style.alignItems = mapAlign(align);
  return style;
}

/**
 * Renders one panel so its React subtree survives a surface replacement.
 *
 * `buildChild` keys what it renders by the node's instance id, which a new
 * surface — every `/api/compose` or `/api/refine` response is one, see
 * `ViewSurface` — assigns afresh, so a refreshed panel would remount and lose
 * its local state (a table's sort, a counter). A host component's entry
 * carries its `view` as one stable React component type, so rendering that
 * directly, under the caller's `componentId` key, keeps the subtree: React
 * sees the same type at the same place and only the props changed. Entries
 * without a `view` (the basic catalog's custom elements, placeholders) have
 * no React state to keep and go through `buildChild` as usual.
 */
function renderPanelWith(
  buildChild: NodeViewProps["buildChild"],
): (child: ComponentNode) => ReactNode {
  return (child) => {
    const impl = child.impl as { view?: unknown } | undefined;
    if (impl && typeof impl.view === "function" && !child.isPlaceholder) {
      const View = impl.view as React.FC<NodeViewProps>;
      return createElement(View, {
        node: child as NodeViewProps["node"],
        buildChild,
      });
    }
    return buildChild(child as NodeViewProps["node"]);
  };
}

function RootColumnView({ node, buildChild }: NodeViewProps) {
  const chrome = useContext(PanelChromeContext);
  const props = useSignalValue(node.props) as Record<string, unknown>;
  const children = childNodes(props);
  if (chrome && node.componentId === "root") {
    return createElement(
      Fragment,
      null,
      chrome.render(children, renderPanelWith(buildChild)),
    );
  }
  return createElement(
    "div",
    { style: columnStyle(props) },
    children.map((child) =>
      createElement(
        Fragment,
        { key: child.id },
        buildChild(child as NodeViewProps["node"]),
      ),
    ),
  );
}
RootColumnView.displayName = "RenderYesColumn";

/** The catalog entry: the basic Column's schema with RenderYes's rendering. */
export const renderYesColumn: ReactComponentImplementation = {
  // `render` is the pre-0.16 entry point the renderer falls back to only when
  // `view` is absent; it is never reached here, but its presence is what tells
  // the renderer this is a React entry rather than a custom element.
  ...createBinderlessComponentImplementation(ColumnApi, () => null),
  view: RootColumnView,
};

/**
 * Whether `Column` in this catalog is RenderYes's own, i.e. the host has not
 * overridden it. Read from the entry's `view`, not its identity: when a
 * surface mounts, the renderer replaces each React entry in the catalog with
 * a custom-element wrapper that spreads the original, so the object changes
 * while the `view` it carries does not.
 */
export function usesRenderYesColumn(
  catalog: Catalog<ReactComponentImplementation>,
): boolean {
  const column = (catalog.components as ReadonlyMap<string, { view?: unknown }>).get(
    "Column",
  );
  return column?.view === RootColumnView;
}
