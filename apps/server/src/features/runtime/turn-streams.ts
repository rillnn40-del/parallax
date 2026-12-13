import type { SseFrame } from "@parallax/shared";
import { AppError } from "../../lib/errors.ts";
import { createId } from "../../lib/ids.ts";
import type { TurnMode } from "./turn-input.ts";

export interface PreparedStreamHandle {
  readonly turnId: string;
  readonly execute: (
    emit: (frame: SseFrame) => void,
    signal?: AbortSignal,
    requestId?: string,
  ) => Promise<void>;
  readonly release: () => void;
}

interface ActiveSessionStream {
  readonly turnId: string;
  readonly controller: AbortController;
}

interface TurnStream {
  readonly turnId: string;
  readonly signal: AbortSignal;
  readonly emit: (frame: SseFrame) => void;
  /** Ownership permits rollback; starting more work additionally requires a live signal. */
  readonly isCurrent: () => boolean;
  readonly canProceed: () => boolean;
  readonly release: () => void;
}

/** One generation per session. Replacement aborts the old work without transferring ownership. */
export class TurnStreams {
  private readonly activeStreams = new Map<string, ActiveSessionStream>();

  isSessionActive(sessionId: string): boolean {
    return this.activeStreams.has(sessionId);
  }

  abortSession(sessionId: string, expectedTurnId?: string): boolean {
    const active = this.activeStreams.get(sessionId);
    if (!active) {
      return false;
    }
    if (expectedTurnId !== undefined && active.turnId !== expectedTurnId) {
      return false;
    }
    active.controller.abort(new Error("Session generation stopped by user."));
    return true;
  }

  abortAll(): void {
    for (const active of this.activeStreams.values()) {
      active.controller.abort(new Error("Server shutting down."));
    }
  }

  prepare(
    sessionId: string,
    mode: TurnMode,
    work: (stream: TurnStream) => Promise<void>,
  ): PreparedStreamHandle {
    const existing = this.activeStreams.get(sessionId);
    if (existing) {
      if (mode !== "swipe") {
        throw new AppError(
          409,
          "SESSION_STREAM_ACTIVE",
          "A generation stream is already active for this session.",
        );
      }
      existing.controller.abort(
        new Error("Session generation superseded by swipe."),
      );
    }
    const active: ActiveSessionStream = {
      turnId: createId("turn"),
      controller: new AbortController(),
    };
    this.activeStreams.set(sessionId, active);
    const isCurrent = () => this.activeStreams.get(sessionId) === active;
    let released = false;
    const release = () => {
      if (released) {
        return;
      }
      released = true;
      if (isCurrent()) {
        this.activeStreams.delete(sessionId);
      }
    };
    return {
      turnId: active.turnId,
      release,
      execute: async (emit, clientSignal, requestId) => {
        const emitWithRequestId =
          requestId !== undefined
            ? (frame: SseFrame) =>
                emit(frame.type === "error" ? { ...frame, requestId } : frame)
            : emit;
        const onClientAbort = () => {
          active.controller.abort(clientSignal?.reason);
        };
        if (clientSignal) {
          if (clientSignal.aborted) {
            onClientAbort();
          } else {
            clientSignal.addEventListener("abort", onClientAbort, {
              once: true,
            });
          }
        }
        try {
          await work({
            turnId: active.turnId,
            signal: active.controller.signal,
            emit: emitWithRequestId,
            isCurrent,
            canProceed: () => !active.controller.signal.aborted && isCurrent(),
            release,
          });
        } finally {
          clientSignal?.removeEventListener("abort", onClientAbort);
          release();
        }
      },
    };
  }
}
