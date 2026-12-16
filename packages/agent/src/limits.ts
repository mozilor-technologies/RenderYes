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
   * account). Return an IP, say, to count signed-out visitors together.
   */
  key?: (session: Session, request: Request) => string | undefined;
}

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
  requests?: RequestLimit<Session> | false;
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
  kind: "requests" | "spend" | "listeners";
  /**
   * The counted key for `requests`; `agent` for the shared spend cap; the
   * conversation owner for `listeners`.
   */
  key: string;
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

/** The limits as the handler uses them. */
export class Limits<Session> {
  private readonly store: LimitStore;
  private readonly requests:
    | (Required<Omit<RequestLimit<Session>, "key">> & {
        key?: RequestLimit<Session>["key"];
      })
    | undefined;

  constructor(
    private readonly config: LimitsConfig<Session> = {},
    private readonly now: () => number = Date.now,
  ) {
    this.store = config.store ?? createMemoryLimitStore({ now });
    this.requests =
      config.requests === false
        ? undefined
        : {
            perWindow: config.requests?.perWindow ?? 20,
            windowMs: config.requests?.windowMs ?? 60_000,
            ...(config.requests?.key ? { key: config.requests.key } : {}),
          };
    if (this.requests && (this.requests.perWindow < 1 || this.requests.windowMs < 1)) {
      throw new Error("limits.requests needs a positive perWindow and windowMs");
    }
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
  async takeRequest(
    session: Session,
    request: Request,
    owner: string,
  ): Promise<number | undefined> {
    if (!this.requests) return undefined;
    const key = this.requests.key?.(session, request) ?? owner;
    const total = await this.store.add(`requests:${key}`, 1, this.requests.windowMs);
    if (total <= this.requests.perWindow) return undefined;
    this.report("requests", key);
    const windowEnd =
      (Math.floor(this.now() / this.requests.windowMs) + 1) * this.requests.windowMs;
    return Math.max(1, Math.ceil((windowEnd - this.now()) / 1000));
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

  private report(kind: LimitEvent["kind"], key: string) {
    try {
      this.config.onLimit?.({ kind, key, at: this.now() });
    } catch {
      // a broken monitor must not change the answer
    }
  }
}
