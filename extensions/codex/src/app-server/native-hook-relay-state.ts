import type { registerNativeHookRelayForBundledRuntime } from "openclaw/plugin-sdk/native-hook-relay-runtime";
import {
  addTimerTimeoutGraceMs,
  finiteSecondsToTimerSafeMilliseconds,
} from "openclaw/plugin-sdk/number-runtime";

const CODEX_NATIVE_HOOK_RELAY_DEFAULT_TIMEOUT_SEC = 10;
const CODEX_NATIVE_HOOK_RELAY_UNREGISTER_GRACE_MS = 10_000;
const CODEX_NATIVE_HOOK_RELAY_UNREGISTER_EXTRA_GRACE_MS = 5_000;

type PendingUnregister = {
  timeout: ReturnType<typeof setTimeout>;
  unregister: () => void;
};

const pending = new Set<PendingUnregister>();
const closing = new Set<Promise<void>>();

/** Owns delayed hook-relay cleanup across runtime scheduling and test teardown. */
export const nativeHookRelayUnregisterQueue = {
  schedule(relay: { unregister(): void; drain(): Promise<void> }, delayMs: number): void {
    const unregister = () => {
      if (!pending.delete(entry)) {
        return;
      }
      relay.unregister();
      nativeHookRelayUnregisterQueue.track(relay.drain());
    };
    const entry = { timeout: setTimeout(unregister, delayMs), unregister };
    pending.add(entry);
    entry.timeout.unref();
  },
  track(operation: Promise<void>): void {
    closing.add(operation);
    void operation.then(
      () => closing.delete(operation),
      () => closing.delete(operation),
    );
  },
  async flush(): Promise<void> {
    for (const entry of pending) {
      clearTimeout(entry.timeout);
      entry.unregister();
    }
    await nativeHookRelayUnregisterQueue.clear();
  },
  async clear(): Promise<void> {
    for (const entry of pending) {
      clearTimeout(entry.timeout);
    }
    pending.clear();
    while (closing.size > 0) {
      await Promise.allSettled(closing);
    }
  },
};

/** Defers relay unregister so late native hook subprocesses can still resolve. */
export function scheduleCodexNativeHookRelayUnregister(params: {
  relay: ReturnType<typeof registerNativeHookRelayForBundledRuntime>;
  hookTimeoutSec?: number;
}): void {
  const hookTimeoutMs =
    finiteSecondsToTimerSafeMilliseconds(normalizeHookTimeoutSec(params.hookTimeoutSec)) ?? 0;
  nativeHookRelayUnregisterQueue.schedule(
    params.relay,
    Math.max(
      CODEX_NATIVE_HOOK_RELAY_UNREGISTER_GRACE_MS,
      addTimerTimeoutGraceMs(hookTimeoutMs, CODEX_NATIVE_HOOK_RELAY_UNREGISTER_EXTRA_GRACE_MS) ?? 0,
    ),
  );
}

export function normalizeHookTimeoutSec(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.ceil(value)
    : CODEX_NATIVE_HOOK_RELAY_DEFAULT_TIMEOUT_SEC;
}
