import type { SseFrame } from "@parallax/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_SSE_WATCHDOG_MS, consumeSseStream } from "../../../lib/sse.ts";
import {
  type SessionStreamEntry,
  type StartAssistStreamResult,
  type StartSessionStreamOptions,
  type StartSessionStreamResult,
  type StreamExecutionPatch,
  type StreamInterpreterState,
  applyExecutionPatchToInterpreter,
  applyStopRequestedState,
  createInitialStreamInterpreterState,
  finalizeAbortedStreamEntry,
  flushPendingStreamText,
  hasPendingApprovalExecution,
  interpretAssistCatchError,
  interpretAssistSseFrame,
  interpretSessionSseFrame,
  interpretStreamCatchError,
  interpretStreamErrorFrame,
  isAbortLikeError,
} from "./streamEventInterpreter.ts";

export {
  getLookupToolCategoryLabel,
  getLookupToolStreamingLabel,
  hasPendingApprovalExecution,
  isTerminalExecutionStatus,
  selectOrderedExecutions,
  toolExecutionToStreamPatch,
  toolExecutionToStreamRecord,
  type SessionStreamEntry,
  type SessionTurnExecutionBucket,
  type StartAssistStreamResult,
  type StartSessionStreamOptions,
  type StartSessionStreamResult,
  type StreamExecutionPatch,
  type StreamExecutionRecord,
  type StreamExecutionStatus,
  type StreamKind,
  type StreamingLookupStep,
} from "./streamEventInterpreter.ts";

const STOP_GRACE_MS = 1_200;

interface MutableStreamState {
  readonly token: number;
  readonly interpreter: StreamInterpreterState;
  stopGraceTimer: ReturnType<typeof setTimeout> | null;
}

function clearStopGraceTimer(state: MutableStreamState): void {
  if (state.stopGraceTimer !== null) {
    clearTimeout(state.stopGraceTimer);
    state.stopGraceTimer = null;
  }
}

function scheduleFrame(cb: () => void): { cancel: () => void } {
  if (
    typeof window !== "undefined" &&
    typeof window.requestAnimationFrame === "function"
  ) {
    const id = window.requestAnimationFrame(cb);
    return {
      cancel: () => {
        window.cancelAnimationFrame(id);
      },
    };
  }
  const timer = setTimeout(cb, 16);
  return {
    cancel: () => {
      clearTimeout(timer);
    },
  };
}

/**
 * Manages concurrent SSE streams isolated strictly by `sessionId`.
 * Coalesces high-frequency token/thinking deltas via `requestAnimationFrame`
 * so Markdown rendering stays capped at display refresh cadence.
 */
export function useSessionStreamMap() {
  const statesRef = useRef<Map<string, MutableStreamState>>(new Map());
  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  const graceControllersRef = useRef<Set<AbortController>>(new Set());
  const assistControllersRef = useRef<Map<string, AbortController>>(new Map());
  const tokenCounterRef = useRef(0);
  const rafHandleRef = useRef<{ cancel: () => void } | null>(null);
  const mountedRef = useRef(true);

  const [streamMap, setStreamMap] = useState<
    ReadonlyMap<string, SessionStreamEntry>
  >(() => new Map());
  const [assistActiveIds, setAssistActiveIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const commitSnapshotNow = useCallback(() => {
    if (rafHandleRef.current) {
      rafHandleRef.current.cancel();
      rafHandleRef.current = null;
    }
    const next = new Map<string, SessionStreamEntry>();
    for (const [sessionId, state] of statesRef.current.entries()) {
      flushPendingStreamText(state.interpreter);
      next.set(sessionId, state.interpreter.entry);
    }
    if (mountedRef.current) {
      setStreamMap(next);
    }
  }, []);

  const scheduleFlush = useCallback(() => {
    if (rafHandleRef.current !== null) {
      return;
    }
    rafHandleRef.current = scheduleFrame(() => {
      rafHandleRef.current = null;
      commitSnapshotNow();
    });
  }, [commitSnapshotNow]);

  const stopStream = useCallback(
    (sessionId: string, notifyServer = true): boolean => {
      const controller = controllersRef.current.get(sessionId);
      const state = statesRef.current.get(sessionId);
      if (!controller) {
        return false;
      }
      const activeTurnId = state?.interpreter.entry.turnId?.trim() || null;
      controllersRef.current.delete(sessionId);

      // Keep `state` in `statesRef` until `startStream` exits so `isCurrent` stays true
      // and `onAborted` still reconciles rollback / partial persistence.
      if (state && applyStopRequestedState(state.interpreter)) {
        commitSnapshotNow();
      }

      const abortNow = () => {
        if (state) {
          clearStopGraceTimer(state);
        }
        graceControllersRef.current.delete(controller);
        controller.abort(new DOMException("Aborted by user", "AbortError"));
      };

      // Only send turn-scoped /stop once `meta` supplied a turnId (N3.1), allowing a brief
      // grace window to receive the server's terminal `done { userNodeRolledBack }` frame.
      // Pre-meta cancellation relies solely on aborting this connection.
      if (notifyServer && activeTurnId !== null && state) {
        graceControllersRef.current.add(controller);
        state.stopGraceTimer = setTimeout(abortNow, STOP_GRACE_MS);
        void fetch(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ turnId: activeTurnId }),
        })
          .then(async (res) => {
            if (!res.ok) {
              abortNow();
              return;
            }
            try {
              const payload = (await res.json()) as {
                readonly stopped?: unknown;
              };
              if (payload.stopped === false) {
                abortNow();
              }
            } catch {
              // Ignore non-JSON bodies and wait for SSE done or grace timeout.
            }
          })
          .catch(abortNow);
      } else {
        abortNow();
      }
      return true;
    },
    [commitSnapshotNow],
  );

  const clearAbortedEntry = useCallback(
    (sessionId: string) => {
      const state = statesRef.current.get(sessionId);
      if (state && state.interpreter.entry.status === "aborted") {
        statesRef.current.delete(sessionId);
        commitSnapshotNow();
      }
    },
    [commitSnapshotNow],
  );

  /**
   * Reconciles a server-authoritative execution/approval update into the active
   * session turn bucket keyed by `(sessionId, turnId, executionId)`.
   * Rejects cross-session, stale-turn, or lower-version updates without overwriting newer state.
   */
  const reconcileSessionExecution = useCallback(
    (sessionId: string, patch: StreamExecutionPatch): boolean => {
      const state = statesRef.current.get(sessionId);
      if (!state) {
        return false;
      }
      const changed = applyExecutionPatchToInterpreter(
        state.interpreter,
        patch,
      );
      if (changed) {
        commitSnapshotNow();
      }
      return changed;
    },
    [commitSnapshotNow],
  );

  const startStream = useCallback(
    async (
      options: StartSessionStreamOptions,
    ): Promise<StartSessionStreamResult> => {
      const { sessionId } = options;
      const existingController = controllersRef.current.get(sessionId);
      if (existingController && options.kind !== "swipe") {
        return {
          ok: false,
          code: "SESSION_STREAM_ACTIVE",
          message: "当前会话正在生成中，请先停止后再试",
          status: 409,
        };
      }
      if (existingController && options.kind === "swipe") {
        const prevState = statesRef.current.get(sessionId);
        if (prevState) {
          clearStopGraceTimer(prevState);
        }
        controllersRef.current.delete(sessionId);
        graceControllersRef.current.delete(existingController);
        existingController.abort(
          new DOMException("Superseded by swipe", "AbortError"),
        );
      }

      const token = ++tokenCounterRef.current;
      const controller = new AbortController();
      controllersRef.current.set(sessionId, controller);

      const mutable: MutableStreamState = {
        token,
        interpreter: createInitialStreamInterpreterState(options),
        stopGraceTimer: null,
      };
      statesRef.current.set(sessionId, mutable);
      commitSnapshotNow();

      try {
        await consumeSseStream(
          options.url,
          {
            method: "POST",
            body: options.body,
            signal: controller.signal,
            watchdogMs: options.watchdogMs ?? DEFAULT_SSE_WATCHDOG_MS,
          },
          (frame) => {
            const live = statesRef.current.get(sessionId);
            if (!live || live.token !== token) {
              return;
            }
            const effect = interpretSessionSseFrame(live.interpreter, frame);
            if (effect.executionUpdate) {
              options.onExecutionUpdate?.(effect.executionUpdate);
            }
            if (effect.flushMode === "immediate") {
              commitSnapshotNow();
            } else if (effect.flushMode === "raf") {
              scheduleFlush();
            }
          },
        );

        clearStopGraceTimer(mutable);
        graceControllersRef.current.delete(controller);
        const finished = statesRef.current.get(sessionId);
        const isCurrent = finished?.token === token;
        if (controllersRef.current.get(sessionId) === controller) {
          controllersRef.current.delete(sessionId);
        }

        const activeState = isCurrent ? finished : mutable;
        const doneFrame = activeState.interpreter.terminalDone;
        const isServerAborted = doneFrame?.finishReason === "aborted";

        // `consumeSseStream` resolves cleanly on graceful aborted `done` frame or caller abort.
        if (
          isServerAborted ||
          controller.signal.aborted ||
          mutable.interpreter.stopRequested
        ) {
          const { entry, rolledBack, shouldKeepEntry } =
            finalizeAbortedStreamEntry(activeState.interpreter, true);
          if (isCurrent) {
            if (shouldKeepEntry) {
              activeState.interpreter.entry = entry;
            } else {
              statesRef.current.delete(sessionId);
            }
            commitSnapshotNow();
          }
          if (isCurrent && mountedRef.current && options.onAborted) {
            await options.onAborted(
              entry,
              rolledBack !== undefined
                ? { userNodeRolledBack: rolledBack }
                : undefined,
            );
          }
          return {
            ok: true,
            aborted: true,
            entry,
            ...(rolledBack !== undefined
              ? { userNodeRolledBack: rolledBack }
              : {}),
          };
        }

        if (activeState.interpreter.terminalError !== null) {
          const errResult = interpretStreamErrorFrame(
            activeState.interpreter.terminalError,
          );
          if (isCurrent) {
            statesRef.current.delete(sessionId);
            commitSnapshotNow();
          }
          return errResult;
        }

        const finalEntry = activeState.interpreter.entry;
        if (doneFrame !== null && options.onDone) {
          await options.onDone(doneFrame, finalEntry);
        }
        if (statesRef.current.get(sessionId)?.token === token) {
          statesRef.current.delete(sessionId);
          commitSnapshotNow();
        }
        return {
          ok: true,
          aborted: false,
          frame: doneFrame,
        };
      } catch (caught) {
        clearStopGraceTimer(mutable);
        graceControllersRef.current.delete(controller);
        if (controllersRef.current.get(sessionId) === controller) {
          controllersRef.current.delete(sessionId);
        }

        const current = statesRef.current.get(sessionId);
        const isCurrent = current?.token === token;

        if (
          controller.signal.aborted ||
          mutable.interpreter.stopRequested ||
          isAbortLikeError(caught)
        ) {
          const activeState = isCurrent ? current : mutable;
          const { entry, shouldKeepEntry } = finalizeAbortedStreamEntry(
            activeState.interpreter,
            false,
          );
          if (isCurrent) {
            if (shouldKeepEntry) {
              activeState.interpreter.entry = entry;
            } else {
              statesRef.current.delete(sessionId);
            }
            commitSnapshotNow();
          }
          if (isCurrent && mountedRef.current && options.onAborted) {
            await options.onAborted(entry);
          }
          return {
            ok: true,
            aborted: true,
            entry,
          };
        }

        if (isCurrent) {
          statesRef.current.delete(sessionId);
          commitSnapshotNow();
        }

        return interpretStreamCatchError(
          caught,
          mutable.interpreter.receivedMetaUserNode,
        );
      }
    },
    [commitSnapshotNow, scheduleFlush],
  );

  const stopAssistStream = useCallback((sessionId: string): boolean => {
    const controller = assistControllersRef.current.get(sessionId);
    if (!controller) {
      return false;
    }
    assistControllersRef.current.delete(sessionId);
    controller.abort(new DOMException("Assist aborted", "AbortError"));
    if (mountedRef.current) {
      setAssistActiveIds((prev) => {
        if (!prev.has(sessionId)) {
          return prev;
        }
        const next = new Set(prev);
        next.delete(sessionId);
        return next;
      });
    }
    return true;
  }, []);

  const startAssistStream = useCallback(
    async (
      sessionId: string,
      draftHint: string,
      onText: (accumulated: string) => void,
    ): Promise<StartAssistStreamResult> => {
      if (assistControllersRef.current.has(sessionId)) {
        stopAssistStream(sessionId);
      }
      const controller = new AbortController();
      assistControllersRef.current.set(sessionId, controller);
      if (mountedRef.current) {
        setAssistActiveIds((prev) => {
          const next = new Set(prev);
          next.add(sessionId);
          return next;
        });
      }

      let accumulated = "";
      let pending = "";
      const frameBox: { handle: { cancel: () => void } | null } = {
        handle: null,
      };
      let errFrame: Extract<SseFrame, { readonly type: "error" }> | null = null;

      const flush = () => {
        if (frameBox.handle) {
          frameBox.handle.cancel();
          frameBox.handle = null;
        }
        if (
          controller.signal.aborted ||
          assistControllersRef.current.get(sessionId) !== controller
        ) {
          pending = "";
          return;
        }
        if (pending.length > 0) {
          accumulated += pending;
          pending = "";
          onText(accumulated);
        }
      };

      try {
        await consumeSseStream(
          `/api/sessions/${encodeURIComponent(sessionId)}/impersonate`,
          {
            method: "POST",
            body: { draftHint },
            signal: controller.signal,
            watchdogMs: DEFAULT_SSE_WATCHDOG_MS,
          },
          (frame) => {
            const action = interpretAssistSseFrame(frame);
            if (action.kind === "delta") {
              pending += action.delta;
              if (!frameBox.handle) {
                frameBox.handle = scheduleFrame(() => {
                  frameBox.handle = null;
                  flush();
                });
              }
            } else if (action.kind === "done") {
              flush();
            } else if (action.kind === "error") {
              flush();
              errFrame = action.frame;
            }
          },
        );

        flush();
        if (controller.signal.aborted) {
          return { ok: true, aborted: true, text: accumulated };
        }
        if (errFrame !== null) {
          const failed: Extract<SseFrame, { readonly type: "error" }> = errFrame;
          return {
            ok: false,
            text: accumulated,
            code: failed.code,
            message: failed.message,
          };
        }
        return { ok: true, text: accumulated };
      } catch (caught) {
        flush();
        if (controller.signal.aborted || isAbortLikeError(caught)) {
          return { ok: true, aborted: true, text: accumulated };
        }
        return interpretAssistCatchError(caught, accumulated);
      } finally {
        if (frameBox.handle) {
          frameBox.handle.cancel();
          frameBox.handle = null;
        }
        if (assistControllersRef.current.get(sessionId) === controller) {
          assistControllersRef.current.delete(sessionId);
          if (mountedRef.current) {
            setAssistActiveIds((prev) => {
              if (!prev.has(sessionId)) {
                return prev;
              }
              const next = new Set(prev);
              next.delete(sessionId);
              return next;
            });
          }
        }
      }
    },
    [stopAssistStream],
  );

  useEffect(() => {
    mountedRef.current = true;
    const states = statesRef.current;
    const controllers = controllersRef.current;
    const graceControllers = graceControllersRef.current;
    const assistControllers = assistControllersRef.current;
    return () => {
      mountedRef.current = false;
      if (rafHandleRef.current) {
        rafHandleRef.current.cancel();
        rafHandleRef.current = null;
      }
      for (const st of states.values()) {
        clearStopGraceTimer(st);
      }
      for (const ctrl of controllers.values()) {
        ctrl.abort();
      }
      controllers.clear();
      for (const ctrl of graceControllers) {
        ctrl.abort();
      }
      graceControllers.clear();
      for (const ctrl of assistControllers.values()) {
        ctrl.abort();
      }
      assistControllers.clear();
    };
  }, []);

  const isSessionStreaming = useCallback(
    (sessionId: string | null | undefined): boolean => {
      if (!sessionId) {
        return false;
      }
      return streamMap.get(sessionId)?.status === "streaming";
    },
    [streamMap],
  );

  const pendingApprovalSessionIds = useMemo<ReadonlySet<string>>(() => {
    const ids = new Set<string>();
    for (const [id, entry] of streamMap.entries()) {
      if (hasPendingApprovalExecution(entry.executions)) {
        ids.add(id);
      }
    }
    return ids;
  }, [streamMap]);

  return {
    streamMap,
    assistActiveIds,
    pendingApprovalSessionIds,
    isSessionStreaming,
    startStream,
    stopStream,
    clearAbortedEntry,
    reconcileSessionExecution,
    startAssistStream,
    stopAssistStream,
  } as const;
}
