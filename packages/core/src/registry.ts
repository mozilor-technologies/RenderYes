import type { JsonValue } from "./plan.js";

export interface PropsValidationIssue {
  path: Array<string | number>;
  message: string;
}

export type PropsValidationResult<Props extends Record<string, JsonValue>> =
  { success: true; data: Props } | { success: false; issues: PropsValidationIssue[] };

export interface PropsContract<
  Props extends Record<string, JsonValue> = Record<string, JsonValue>,
> {
  jsonSchema: Record<string, JsonValue>;
  safeParse(value: unknown): PropsValidationResult<Props>;
}

export interface SlotDefinition {
  description: string;
  cardinality: "one" | "many";
  accepts?: string[];
}

export interface ComponentPolicy {
  maxInstances?: number;
  weight?: number;
}

/**
 * Something a visitor can do from a rendered component: a confirm, an
 * approval, a "check again". Declared by the host on the component, raised by
 * the host's own code when the visitor acts, and received by the host. The
 * planner never sets one and never calls one — a plan names components and
 * binds data; what a press does is the host's to decide and to run.
 */
export interface ActionDefinition {
  /** What the action means, for a developer reading the catalog. */
  description: string;
  /**
   * The capability-catalog action this press runs on the server, by id.
   *
   * Absent, the press is the host page's to handle (`onAction`) and the
   * service takes no part. Present, the browser sends the press to
   * `/api/actions` and the server runs the named action — after checking
   * that the published UI catalog says this component, under this name,
   * runs it. That check is why the wiring is declared here rather than
   * sent with the press: a request cannot name an action its component was
   * not registered to run.
   */
  runs?: string;
}

export interface ComponentDefinition<
  Props extends Record<string, JsonValue> = Record<string, JsonValue>,
> {
  id: string;
  version: string;
  description: string;
  props: PropsContract<Props>;
  slots?: Record<string, SlotDefinition>;
  policy?: ComponentPolicy;
  tags?: string[];
  /** Actions the component may raise, by name. Absent means it raises none. */
  actions?: Record<string, ActionDefinition>;
}

export interface Registry {
  id: string;
  version: string;
  fingerprint: string;
  components: readonly ComponentDefinition[];
  get(componentId: string): ComponentDefinition | undefined;
}

export function defineComponent<Props extends Record<string, JsonValue>>(
  definition: ComponentDefinition<Props>,
): ComponentDefinition<Props> {
  return definition;
}

export function defineRegistry(input: {
  id: string;
  version: string;
  components: readonly ComponentDefinition[];
}): Registry {
  if (!input.id.trim()) throw new Error("Registry id is required");
  if (!input.version.trim()) throw new Error("Registry version is required");
  if (input.components.length === 0)
    throw new Error("Registry must contain at least one component");

  const byId = new Map<string, ComponentDefinition>();
  for (const component of input.components) {
    if (byId.has(component.id)) {
      throw new Error(`Duplicate component id: ${component.id}`);
    }
    byId.set(component.id, component);
  }

  for (const component of input.components) {
    for (const [slotName, slot] of Object.entries(component.slots ?? {})) {
      if (!slotName.trim())
        throw new Error(`Component ${component.id} has an empty slot name`);
      for (const acceptedId of slot.accepts ?? []) {
        if (!byId.has(acceptedId)) {
          throw new Error(
            `Component ${component.id} slot ${slotName} accepts unknown component ${acceptedId}`,
          );
        }
      }
    }
  }

  const fingerprint = fingerprintRegistry(input);

  return {
    id: input.id,
    version: input.version,
    fingerprint,
    components: [...input.components],
    get(componentId: string) {
      return byId.get(componentId);
    },
  };
}

export function fingerprintRegistry(input: {
  id: string;
  version: string;
  components: readonly ComponentDefinition[];
}): string {
  const serializable = {
    id: input.id,
    version: input.version,
    components: [...input.components]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((component) => ({
        id: component.id,
        version: component.version,
        description: component.description,
        propsSchema: component.props.jsonSchema,
        slots: component.slots ?? {},
        policy: component.policy ?? {},
        tags: [...(component.tags ?? [])].sort(),
        // Omitted, not defaulted, when a component declares none: a key that
        // appears on every component would change every fingerprint computed
        // before actions existed, and mark every saved view stale on upgrade.
        ...(component.actions ? { actions: component.actions } : {}),
      })),
  };

  return fnv1a(stableStringify(serializable));
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${stableStringify(child)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}
