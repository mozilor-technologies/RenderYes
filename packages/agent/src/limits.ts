/**
 * The two limits: how often one person may send a message, and how much the
 * agent may spend on the model in a day. Both are the host's to set.
 *
 * - The request limit is checked before a turn starts; a refusal is a 429 with
 *   `Retry-After`, and nothing runs. On by default; `requests: false` turns it off.
 * - The spend cap is checked before every model call, so a turn already in
 *   progress stops at its next call rather than finishing over budget. Off until
 *   set, because there is no honest default price.
 * - Open `/listen` streams are capped per conversation owner (3 by default),
 *   because each one holds a timer and a subscription for as long as it is open.
 *
 * Counts live in a `LimitStore`. The default is in memory and per process.
 */

export interface RequestLimit<Session> {
  /** Turns allowed per window. Default 20. */
  perWindow?: number;
  /** Default one minute. */
  windowMs?: number;
  /**
   * Who is counted. Default: the conversation owner (the visitor cookie or the
   * account). Return an IP, say, to count signed-out visitors together, or the
   * same value for everyone to cap the whole agent.
   */
  key?: (session: Session, request: Request) => string | undefined;
  /**
   * For a rule in a list: names it in `onLimit` and keeps its count apart from
   * the other rules'. Default: its position in the list.
   */
  name?: string;
}

/** A limit on turns that start a new conversation. The number has no default. */
export type ConversationLimit<Session> = RequestLimit<Session> & { perWindow: number };

export interface SpendCap {
  /** The day's budget, in whatever unit `cost` returns. */
  perDay: number;
  /**
   * What one model call cost. Default: input plus output tokens, so `perDay`
   * is a token budget. Return money to make it a money budget.
   */
  cost?: (call: {
    inputTokens: number;
    outputTokens: number;
    modelId?: string;
  }) => number;
}

export interface LimitsConfig<Session> {
  /**
   * One rule, or several: a turn is refused when any of them is over. Each
   * rule counts every turn, including the ones another rule refuses.
   */
  requests?: RequestLimit<Session> | readonly RequestLimit<Session>[] | false;
  /**
   * Counts only the turns that start a new conversation. Off until set. The
   * default key is the conversation owner, which a signed-out visitor renews
   * with a fresh cookie: key it by address, or the same for everyone.
   */
  conversations?: ConversationLimit<Session> | readonly ConversationLimit<Session>[];
  spend?: SpendCap;
  /**
   * Open `/listen` streams allowed per conversation owner. Default 3; `false`
   * for no cap. Counted in this process, since a stream is open on one process.
   */
  listeners?: number | false;
  store?: LimitStore;
  /** Told about every refusal, for watching abuse and budgets. */
  onLimit?: (event: LimitEvent) => void;
}

export interface LimitEvent {
  kind: "requests" | "conversations" | "spend" | "listeners";
  /**
   * The counted key for `requests` and `conversations`; `agent` for the shared
   * spend cap; the conversation owner for `listeners`.
   */
  key: string;
  /** Which rule refused, when `requests` or `conversations` is a list. */
  rule?: string;
  at: number;
}

/**
 * Fixed windows: a count belongs to the window `floor(now / windowMs)`, so a
 * day's window starts at midnight UTC.
 */
export interface LimitStore {
  /** Adds to the current window and returns its new total. */
  add(key: string, amount: number, windowMs: number): Promise<number>;
  /** The current window's total. */
  get(key: string, windowMs: number): Promise<number>;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Per-process counts. With several server processes, use `createPostgresLimitStore`. */
export function createMemoryLimitStore(options: { now?: () => number } = {}): LimitStore {
  const now = options.now ?? Date.now;
  const counts = new Map<string, { total: number; expires: number }>();
  const bucket = (key: string, windowMs: number) => {
    const window = Math.floor(now() / windowMs);
    return { id: `${key}@${windowMs}:${window}`, expires: (window + 1) * windowMs };
  };
  const sweep = () => {
    if (counts.size < 10_000) return;
    for (const [id, held] of counts) if (held.expires <= now()) counts.delete(id);
  };
  return {
    async add(key, amount, windowMs) {
      sweep();
      const { id, expires } = bucket(key, windowMs);
      const held = counts.get(id) ?? { total: 0, expires };
      held.total += amount;
      counts.set(id, held);
      return held.total;
    },
    async get(key, windowMs) {
      return counts.get(bucket(key, windowMs).id)?.total ?? 0;
    },
  };
}

/** One rule as it is counted. */
interface Rule<Session> {
  perWindow: number;
  windowMs: number;
  key?: RequestLimit<Session>["key"];
  /** What the store key starts with: one counter per rule and counted key. */
  prefix: string;
  /** Set for a rule that came from a list. */
  name?: string;
}

/**
 * A single rule keeps the store key it always had (`requests:<key>`); rules in
 * a list are told apart by name or position (`requests:<name>:<key>`).
 */
function rulesFrom<Session>(
  kind: "requests" | "conversations",
  given:
    | RequestLimit<Session>
    | readonly RequestLimit<Session>[]
    | undefined,
  defaults: { perWindow?: number },
): Rule<Session>[] {
  if (given === undefined) return [];
  const listed = Array.isArray(given);
  const list: readonly RequestLimit<Session>[] = listed
    ? (given as readonly RequestLimit<Session>[])
    : [given as RequestLimit<Session>];
  const names = new Set<string>();
  return list.map((rule, index) => {
    const perWindow = rule.perWindow ?? defaults.perWindow;
    const windowMs = rule.windowMs ?? 60_000;
    if (!(perWindow !== undefined && perWindow >= 1) || !(windowMs >= 1)) {
      throw new Error(`limits.${kind} needs a positive perWindow and windowMs`);
    }
    const name = listed ? (rule.name ?? String(index)) : undefined;
    if (name !== undefined) {
      if (!name || name.includes(":")) {
        throw new Error(`limits.${kind}: a rule's name must not be empty or contain ":"`);
      }
      if (names.has(name)) {
        throw new Error(`limits.${kind}: two rules are named "${name}"`);
      }
      names.add(name);
    }
    return {
      perWindow,
      windowMs,
      ...(rule.key ? { key: rule.key } : {}),
      prefix: name === undefined ? kind : `${kind}:${name}`,
      ...(name === undefined ? {} : { name }),
    };
  });
}

/** The limits as the handler uses them. */
export class Limits<Session> {
  private readonly store: LimitStore;
  private readonly requests: Rule<Session>[];
  private readonly conversations: Rule<Session>[];

  constructor(
    private readonly config: LimitsConfig<Session> = {},
    private readonly now: () => number = Date.now,
  ) {
    this.store = config.store ?? createMemoryLimitStore({ now });
    this.requests =
      config.requests === false
        ? []
        : rulesFrom("requests", config.requests ?? {}, { perWindow: 20 });
    this.conversations = rulesFrom("conversations", config.conversations, {});
    if (config.spend && !(config.spend.perDay > 0)) {
      throw new Error("limits.spend.perDay must be positive");
    }
    this.maxListeners = config.listeners === false ? undefined : (config.listeners ?? 3);
    if (
      this.maxListeners !== undefined &&
      !(Number.isInteger(this.maxListeners) && this.maxListeners >= 1)
    ) {
      throw new Error("limits.listeners must be a whole number of 1 or more, or false");
    }
  }

  private readonly maxListeners: number | undefined;
  private readonly listening = new Map<string, number>();

  /**
   * Takes one of the owner's `/listen` places. Returns what gives it back
   * (safe to call more than once), or undefined when the owner has none left.
   */
  openListener(owner: string): (() => void) | undefined {
    const open = this.listening.get(owner) ?? 0;
    if (this.maxListeners !== undefined && open >= this.maxListeners) {
      this.report("listeners", owner);
      return undefined;
    }
    this.listening.set(owner, open + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const left = (this.listening.get(owner) ?? 1) - 1;
      if (left > 0) this.listening.set(owner, left);
      else this.listening.delete(owner);
    };
  }

  /** Counts one turn. Undefined when allowed, else seconds until the window resets. */
  takeRequest(
    session: Session,
    request: Request,
    owner: string,
  ): Promise<number | undefined> {
    return this.take("requests", this.requests, session, request, owner);
  }

  /** Counts one new conversation. Undefined when allowed, else seconds to wait. */
  takeConversation(
    session: Session,
    request: Request,
    owner: string,
  ): Promise<number | undefined> {
    return this.take("conversations", this.conversations, session, request, owner);
  }

  /**
   * Adds one to every rule, then refuses if any is over: a rule keeps counting
   * what another refuses, so a flood cannot hide behind the first rule it
   * trips. The wait is the longest among the rules that refused.
   */
  private async take(
    kind: "requests" | "conversations",
    rules: Rule<Session>[],
    session: Session,
    request: Request,
    owner: string,
  ): Promise<number | undefined> {
    let wait: number | undefined;
    for (const rule of rules) {
      const key = rule.key?.(session, request) ?? owner;
      const total = await this.store.add(`${rule.prefix}:${key}`, 1, rule.windowMs);
      if (total <= rule.perWindow) continue;
      this.report(kind, key, rule.name);
      const windowEnd = (Math.floor(this.now() / rule.windowMs) + 1) * rule.windowMs;
      const seconds = Math.max(1, Math.ceil((windowEnd - this.now()) / 1000));
      wait = Math.max(wait ?? 0, seconds);
    }
    return wait;
  }

  /** Whether today's budget has room for another model call. */
  async spendAllowed(): Promise<boolean> {
    if (!this.config.spend) return true;
    const spent = await this.store.get("spend:agent", DAY_MS);
    if (spent < this.config.spend.perDay) return true;
    this.report("spend", "agent");
    return false;
  }

  async chargeSpend(call: {
    inputTokens: number;
    outputTokens: number;
    modelId?: string;
  }) {
    if (!this.config.spend) return;
    const cost = this.config.spend.cost?.(call) ?? call.inputTokens + call.outputTokens;
    if (Number.isFinite(cost) && cost > 0)
      await this.store.add("spend:agent", cost, DAY_MS);
  }

  private report(kind: LimitEvent["kind"], key: string, rule?: string) {
    try {
      this.config.onLimit?.({
        kind,
        key,
        at: this.now(),
        ...(rule === undefined ? {} : { rule }),
      });
    } catch {
      // a broken monitor must not change the answer
    }
  }
}
