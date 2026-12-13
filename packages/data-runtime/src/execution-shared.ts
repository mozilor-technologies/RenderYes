/**
 * Timeout and cancellation plumbing shared by the read executor and the
 * action executor. Moved out of `index.ts` so `actions.ts` can use it without
 * the two files importing each other.
 */
import type { DataExecutorOptions } from "./index.js";

export function effectiveTimeout(
  capabilityTimeoutMs: number | undefined,
  options: DataExecutorOptions | undefined,
): number {
  const maximum = positiveInteger(options?.maximumTimeoutMs, 30_000);
  const requested = positiveInteger(
    capabilityTimeoutMs,
    positiveInteger(options?.defaultTimeoutMs, 10_000),
  );
  return Math.min(requested, maximum);
}

export function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isInteger(value) && Number(value) > 0 ? Number(value) : fallback;
}

export function createExecutionSignal(
  externalSignal: AbortSignal | undefined,
  timeoutMs: number,
): {
  signal: AbortSignal;
  timedOut(): boolean;
  cleanup(): void;
} {
  const controller = new AbortController();
  let timeoutTriggered = false;
  const abortFromExternal = () => controller.abort(externalSignal?.reason);

  if (externalSignal?.aborted) {
    abortFromExternal();
  } else {
    externalSignal?.addEventListener("abort", abortFromExternal, { once: true });
  }

  const timer = setTimeout(() => {
    timeoutTriggered = true;
    controller.abort(new Error("RenderYes capability timeout"));
  }, timeoutMs);

  return {
    signal: controller.signal,
    timedOut: () => timeoutTriggered,
    cleanup() {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", abortFromExternal);
    },
  };
}

export function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => reject(signal.reason ?? new Error("Aborted")),
        { once: true },
      );
    }),
  ]);
}
