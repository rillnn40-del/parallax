import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { createSafePiFetch, type SafePiFetchOptions } from "./pi-client.ts";

const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_TURN_DURATION_MS = 10 * 60_000;
const DEFAULT_ABORT_FORCE_DETACH_MS = 5_000;

export type TurnTimeoutKind = "connect" | "deadline" | "idle";

export interface TurnTimeouts {
  readonly connectTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
  readonly maxTurnDurationMs?: number;
  readonly abortForceDetachMs?: number;
}

/** One deadline across Pi attempts. Header waits and tool work suspend only the idle timer. */
export function createTurnWatchdog(
  signal: AbortSignal,
  limits: TurnTimeouts,
  outbound: Pick<SafePiFetchOptions, "fetchImpl" | "lookupFn" | "useOutboundProxy">,
) {
  const connectTimeoutMs = Math.max(
    1,
    Math.floor(limits.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS),
  );
  const streamIdleTimeoutMs = Math.max(
    1,
    Math.floor(limits.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS),
  );
  const maxTurnDurationMs = Math.max(
    1,
    Math.floor(limits.maxTurnDurationMs ?? DEFAULT_MAX_TURN_DURATION_MS),
  );
  const abortForceDetachMs = Math.max(
    1,
    Math.floor(limits.abortForceDetachMs ?? DEFAULT_ABORT_FORCE_DETACH_MS),
  );

  const timeoutMessages = {
    connect: `Upstream model provider timed out after ${String(connectTimeoutMs)}ms before returning response headers.`,
    deadline: `Turn execution exceeded maximum duration of ${String(maxTurnDurationMs)}ms.`,
    idle: `Upstream model stream timed out after ${String(streamIdleTimeoutMs)}ms of inactivity.`,
  };
  let timeoutKind: keyof typeof timeoutMessages | null = null;
  const watchdogController = new AbortController();
  const onExternalAbort = () => {
    watchdogController.abort(signal.reason);
  };
  if (signal.aborted) {
    onExternalAbort();
  } else {
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let activeToolCount = 0;
  let awaitingHeaders = false;
  let settled = false;

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const armIdleTimer = () => {
    clearIdleTimer();
    if (
      settled ||
      activeToolCount > 0 ||
      awaitingHeaders ||
      watchdogController.signal.aborted
    ) {
      return;
    }
    idleTimer = setTimeout(() => {
      if (!signal.aborted && timeoutKind === null) {
        timeoutKind = "idle";
      }
      watchdogController.abort(new Error(timeoutMessages.idle));
    }, streamIdleTimeoutMs);
    idleTimer.unref();
  };

  const safeFetch = createSafePiFetch({
    ...outbound,
    connectTimeoutMs,
    onFetchStart: () => {
      awaitingHeaders = true;
      clearIdleTimer();
    },
    onFetchHeaders: () => {
      awaitingHeaders = false;
      armIdleTimer();
    },
    onConnectTimeout: () => {
      if (!signal.aborted && timeoutKind === null) {
        timeoutKind = "connect";
      }
    },
  });

  const deadlineAtMs = Date.now() + maxTurnDurationMs;
  const hardDeadlineTimer = setTimeout(() => {
    if (!signal.aborted && timeoutKind === null) {
      timeoutKind = "deadline";
    }
    watchdogController.abort(new Error(timeoutMessages.deadline));
  }, maxTurnDurationMs);
  hardDeadlineTimer.unref();

  let abortForceDetachTimer: ReturnType<typeof setTimeout> | undefined;
  let forceDetached = false;
  let onWatchdogAbort: (() => void) | undefined;

  const detachPromise = new Promise<"detached">((resolve) => {
    const scheduleForceDetach = () => {
      if (abortForceDetachTimer !== undefined) {
        return;
      }
      abortForceDetachTimer = setTimeout(() => {
        forceDetached = true;
        settled = true;
        resolve("detached");
      }, abortForceDetachMs);
      abortForceDetachTimer.unref();
    };
    onWatchdogAbort = scheduleForceDetach;
    if (watchdogController.signal.aborted) {
      scheduleForceDetach();
    } else {
      watchdogController.signal.addEventListener("abort", scheduleForceDetach, {
        once: true,
      });
    }
  });

  return {
    signal: watchdogController.signal,
    deadlineAtMs,
    safeFetch,
    armIdleTimer,
    detachPromise,
    get settled() { return settled; },
    get timeoutKind() { return timeoutKind; },
    get forceDetached() { return forceDetached; },
    timeoutMessages,
    observe(type: AgentEvent["type"]) {
      if (type === "tool_execution_start") {
        activeToolCount += 1;
        clearIdleTimer();
      } else {
        if (type === "tool_execution_end") {
          activeToolCount = Math.max(0, activeToolCount - 1);
        }
        armIdleTimer();
      }
    },
    resetAttempt() {
      awaitingHeaders = false;
      activeToolCount = 0;
      clearIdleTimer();
    },
    dispose() {
      settled = true;
      clearIdleTimer();
      clearTimeout(hardDeadlineTimer);
      if (abortForceDetachTimer !== undefined) {
        clearTimeout(abortForceDetachTimer);
        abortForceDetachTimer = undefined;
      }
      if (onWatchdogAbort) {
        watchdogController.signal.removeEventListener("abort", onWatchdogAbort);
      }
      signal.removeEventListener("abort", onExternalAbort);
    },
  };
}
