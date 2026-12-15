import type { AgentTurnContext } from "@earendil-works/pi-agent-core";
import type { ReasoningEffort, SkillTraceItem } from "@parallax/shared";
import type { ProviderSecretRecord } from "../providers/service.ts";
import { isThinkingBudgetRejectionError } from "./pi-client.ts";
import { isToolsUnsupportedError } from "./tool-compatibility.ts";
import type { buildPersistedToolArtifacts } from "./tool-history.ts";
import { PostMcpFailure, logEmptyProseRetryFallback } from "./turn-diagnostics.ts";
import type { TurnMode } from "./turn-input.ts";
import type { LoopExecutionSummary, createTurnOutput } from "./turn-output.ts";
import type { TurnTimeoutKind } from "./turn-watchdog.ts";

export type TurnOutputSnapshot = ReturnType<ReturnType<typeof createTurnOutput>["snapshot"]>;
export type TurnToolArtifacts = ReturnType<typeof buildPersistedToolArtifacts>;

export type FailOpenRetryDecision =
  | { readonly kind: "tools" }
  | { readonly kind: "thinking_budget"; readonly appliedField: string; readonly requestedBudget: number }
  | null;

export interface TurnRetryPolicy {
  readonly toolsDowngradeUsed: () => boolean;
  readonly budgetDowngradeUsed: () => boolean;
  readonly emptyProseRetryUsed: () => boolean;
  readonly markToolCallEmitted: () => void;
  readonly markToolsDowngradeUsed: () => void;
  readonly markBudgetDowngradeUsed: () => void;
  readonly tryScheduleEmptyProseRetry: (args: {
    readonly turn: AgentTurnContext;
    readonly visibleText: string;
    readonly thinkingText: string;
    readonly actionAttempted: boolean;
    readonly aborted: boolean;
    readonly reasoningEffort: ReasoningEffort | undefined;
  }) => boolean;
  readonly consumePendingEmptyProseRetry: (turn: AgentTurnContext) => {
    readonly context: AgentTurnContext["context"];
    readonly thinkingLevel: "off";
  } | null;
  readonly decideFailOpenRetry: (args: {
    readonly forceDetached: boolean;
    readonly clientAborted: boolean;
    readonly watchdogAborted: boolean;
    readonly timeoutKind: TurnTimeoutKind | null;
    readonly actionAttempted: boolean;
    readonly snapshot: Pick<TurnOutputSnapshot, "visibleText" | "thinkingText" | "finishReason" | "errorMessage">;
    readonly hasToolsRuntime: boolean;
    readonly lastHttpStatus: number | null;
    readonly appliedThinkingBudgetField: string | null;
    readonly requestedThinkingBudget: number | undefined;
  }) => FailOpenRetryDecision;
  readonly finalizeStreamOutcome: (args: {
    readonly result: TurnOutputSnapshot;
    readonly wirePrefixHash: string | null;
    readonly timeoutKind: TurnTimeoutKind | null;
    readonly timeoutMessages: Readonly<Record<TurnTimeoutKind, string>>;
    readonly clientAborted: boolean;
    readonly lastHttpStatus: number | null;
    readonly provider: ProviderSecretRecord;
    readonly modelId: string;
    readonly externalAttempted: boolean;
    readonly toolArtifacts: TurnToolArtifacts | null;
    readonly skillTrace: readonly SkillTraceItem[] | null;
    readonly toolPolicyChanged: boolean;
  }) => LoopExecutionSummary;
}

/**
 * Side-effect-aware retry and finalization policy (P6 R-B).
 *
 * Once any action tool has been attempted (clock, MCP, workspace read/write, or
 * registered program), both empty-prose retries and fail-open compatibility
 * retries are permanently blocked so real-world side effects are never replayed.
 */
export function createTurnRetryPolicy(mode: TurnMode): TurnRetryPolicy {
  let emptyProseRetryUsed = false;
  let emptyProseRetryInitialStopReason: "length" | "stop" = "length";
  let pendingEmptyProseRetry = false;
  let toolsDowngradeUsed = false;
  let budgetDowngradeUsed = false;
  let anyToolCallEmitted = false;

  return {
    toolsDowngradeUsed: () => toolsDowngradeUsed,
    budgetDowngradeUsed: () => budgetDowngradeUsed,
    emptyProseRetryUsed: () => emptyProseRetryUsed,
    markToolCallEmitted: () => {
      anyToolCallEmitted = true;
    },
    markToolsDowngradeUsed: () => {
      toolsDowngradeUsed = true;
    },
    markBudgetDowngradeUsed: () => {
      budgetDowngradeUsed = true;
    },

    tryScheduleEmptyProseRetry(args) {
      const eligible =
        (mode === "turn" || mode === "swipe") &&
        !args.actionAttempted &&
        !emptyProseRetryUsed &&
        !args.aborted &&
        (args.turn.message.stopReason === "length" ||
          (args.turn.message.stopReason === "stop" &&
            args.thinkingText.trim().length > 0)) &&
        args.turn.toolResults.length === 0 &&
        args.visibleText.length === 0 &&
        args.reasoningEffort !== "off";
      if (!eligible) {
        return false;
      }
      emptyProseRetryUsed = true;
      emptyProseRetryInitialStopReason =
        args.turn.message.stopReason === "stop" ? "stop" : "length";
      pendingEmptyProseRetry = true;
      return true;
    },

    consumePendingEmptyProseRetry(turn) {
      if (!pendingEmptyProseRetry) {
        return null;
      }
      pendingEmptyProseRetry = false;
      const lastMsg = turn.context.messages.at(-1);
      const trimmedMessages =
        lastMsg === turn.message || lastMsg?.role === "assistant"
          ? turn.context.messages.slice(0, -1)
          : [...turn.context.messages];
      return {
        context: {
          ...turn.context,
          messages: trimmedMessages,
        },
        thinkingLevel: "off" as const,
      };
    },

    decideFailOpenRetry(args) {
      const canFailOpenRetry =
        !args.forceDetached &&
        !args.clientAborted &&
        !args.watchdogAborted &&
        args.timeoutKind === null &&
        !emptyProseRetryUsed &&
        !anyToolCallEmitted &&
        !args.actionAttempted &&
        args.snapshot.visibleText.length === 0 &&
        args.snapshot.thinkingText.length === 0 &&
        args.snapshot.finishReason === "error";
      if (!canFailOpenRetry) {
        return null;
      }
      if (
        args.hasToolsRuntime &&
        !toolsDowngradeUsed &&
        isToolsUnsupportedError(args.lastHttpStatus, args.snapshot.errorMessage)
      ) {
        return { kind: "tools" };
      }
      if (
        !budgetDowngradeUsed &&
        args.appliedThinkingBudgetField !== null &&
        args.requestedThinkingBudget !== undefined &&
        isThinkingBudgetRejectionError(args.lastHttpStatus, args.snapshot.errorMessage)
      ) {
        return {
          kind: "thinking_budget",
          appliedField: args.appliedThinkingBudgetField,
          requestedBudget: args.requestedThinkingBudget,
        };
      }
      return null;
    },

    finalizeStreamOutcome(args) {
      const { result, wirePrefixHash, timeoutKind, clientAborted, lastHttpStatus } = args;
      const { visibleText, finishReason, errorMessage } = result;

      if (timeoutKind !== null && !clientAborted) {
        if (emptyProseRetryUsed && visibleText.length === 0) {
          logEmptyProseRetryFallback(args.provider, args.modelId, "timeout");
          return {
            ...result,
            wirePrefixHash,
            finishReason: emptyProseRetryInitialStopReason,
            aborted: false,
            errorMessage: null,
            httpStatus: lastHttpStatus,
            timeoutKind,
          };
        }
        return {
          ...result,
          wirePrefixHash,
          finishReason: "error",
          aborted: false,
          errorMessage: args.timeoutMessages[timeoutKind],
          httpStatus: lastHttpStatus,
          timeoutKind,
        };
      }

      const aborted = clientAborted || finishReason === "aborted";
      if (!aborted && emptyProseRetryUsed && visibleText.length === 0 && errorMessage !== null) {
        logEmptyProseRetryFallback(args.provider, args.modelId, "upstream_error");
        return {
          ...result,
          wirePrefixHash,
          finishReason: emptyProseRetryInitialStopReason,
          aborted: false,
          errorMessage: null,
          httpStatus: lastHttpStatus,
          timeoutKind: null,
        };
      }

      const postMcp =
        !aborted && errorMessage && args.externalAttempted
          ? new PostMcpFailure(errorMessage, lastHttpStatus)
          : undefined;
      const toolArtifacts = toolsDowngradeUsed ? null : args.toolArtifacts;
      return {
        ...result,
        wirePrefixHash,
        finishReason: aborted ? "aborted" : finishReason,
        aborted,
        errorMessage: aborted ? null : (postMcp?.message ?? errorMessage),
        diagnostic: postMcp?.diagnostic,
        httpStatus: lastHttpStatus,
        timeoutKind: null,
        ...(toolArtifacts && toolArtifacts.toolExchanges.length > 0
          ? { toolExchanges: toolArtifacts.toolExchanges }
          : {}),
        ...(toolArtifacts && toolArtifacts.retrievedTrace.length > 0
          ? { retrievedTrace: toolArtifacts.retrievedTrace }
          : {}),
        ...(args.skillTrace && args.skillTrace.length > 0
          ? { skillTrace: args.skillTrace }
          : {}),
        ...(args.toolPolicyChanged ? { toolPolicyChanged: true as const } : {}),
      };
    },
  };
}
