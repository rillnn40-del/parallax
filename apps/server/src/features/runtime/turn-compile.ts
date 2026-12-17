import { AppError } from "../../lib/errors.ts";
import type { createMainTurnOutcomeLogger } from "./turn-diagnostics.ts";
import type { CompiledTurnPrompt } from "./turn-input.ts";
import type { TurnStream } from "./turn-streams.ts";

/** Only a fresh send owns a newly appended user node and its rollback. */
export async function compileOrAbort(
  stream: TurnStream,
  logOutcome: ReturnType<typeof createMainTurnOutcomeLogger>,
  compile: () => CompiledTurnPrompt | Promise<CompiledTurnPrompt>,
  rollback?: () => boolean,
): Promise<CompiledTurnPrompt | null> {
  const { canProceed, isCurrent, signal, emit, turnId } = stream;
  try {
    const compiled = await compile();
    if (canProceed()) return compiled;
  } catch (err) {
    if (canProceed()) {
      const rolledBack = rollback?.() ?? false;
      const code = err instanceof AppError ? err.code : "STREAM_EXECUTION_ERROR";
      const message = err instanceof Error ? err.message : "Prompt compilation failed.";
      logOutcome({
        outcome: "compile_error", errorCode: code, message,
        httpStatus: err instanceof AppError ? err.status : null,
        userNodeRolledBack: rolledBack,
      });
      if (!rollback) throw err;
      emit({
        type: "error", code, message, requestId: turnId,
        ...(rolledBack ? { userNodeRolledBack: true } : {}),
      });
      return null;
    }
  }

  const rolledBack = rollback?.() ?? false;
  logOutcome({
    outcome: isCurrent() ? "compile_aborted" : "superseded",
    abortedByClient: signal.aborted, userNodeRolledBack: rolledBack,
  });
  emit({
    type: "done", assistantNodeId: "", promptTokens: null, completionTokens: null,
    finishReason: "aborted", serverNowMs: Date.now(),
    ...(rolledBack ? { userNodeRolledBack: true } : {}),
  });
  return null;
}
