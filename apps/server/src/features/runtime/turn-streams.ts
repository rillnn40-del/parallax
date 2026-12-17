import type { SseFrame } from "@parallax/shared";
import { AppError } from "../../lib/errors.ts";
import { createId } from "../../lib/ids.ts";
import { GenerationMeter, type UsageWriter } from "./generation-usage.ts";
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

export interface TurnStream {
  readonly meter: GenerationMeter;
  readonly turnId: string;
  readonly signal: AbortSignal;
  readonly emit: (frame: SseFrame) => void;
  /** Ownership permits rollback; starting more work additionally requires a live signal. */
  readonly isCurrent: () => boolean;
  readonly canProceed: () => boolean;
}

/** One generation per session. Replacement aborts the old work without transferring ownership. */
export class TurnStreams {
  private readonly writeUsage?: UsageWriter;
  constructor(writeUsage?: UsageWriter) {
    this.writeUsage = writeUsage;
  }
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
        const meter = new GenerationMeter(sessionId, active.turnId, mode, this.writeUsage);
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
            meter,
            emit: (frame) => {
              if (frame.type === "done") {
                if (frame.assistantNodeId && mode !== "impersonate") meter.attach(frame.assistantNodeId);
                meter.finish(frame.finishReason === "aborted" || active.controller.signal.aborted ? "aborted" : "completed");
              } else if (frame.type === "error") {
                meter.finish(active.controller.signal.aborted ? "aborted" : "failed");
              }
              // A terminal listener may immediately start another turn.
              if (frame.type === "done" || frame.type === "error") release();
              emitWithRequestId(frame);
            },
            isCurrent,
            canProceed: () => !active.controller.signal.aborted && isCurrent(),
          });
        } finally {
          clientSignal?.removeEventListener("abort", onClientAbort);
          release();
          meter.finish(active.controller.signal.aborted ? "aborted" : "failed");
        }
      },
    };
  }
}
