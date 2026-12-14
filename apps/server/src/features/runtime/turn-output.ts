import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { type Api, contentText } from "@earendil-works/pi-ai";
import {
  type EmptyCompletionReason,
  type MessageNodeMetadata,
  type PersistedToolExchange,
  type RetrievedTraceItem,
  SKILL_LIMITS,
  type SkillTraceItem,
  type SseFrame,
} from "@parallax/shared";
import { normalizeStepOutputTokens, readReasoningTokens } from "./pi-client.ts";
import { type ThinkSplitChunk, ThinkStreamSplitter } from "./think-splitter.ts";
import { checkReasoningAccounting } from "./turn-diagnostics.ts";
import type { CompiledTurnPrompt } from "./turn-input.ts";

function safeSerializeArgs(args: unknown): string {
  try {
    return JSON.stringify(args ?? {});
  } catch {
    return "{}";
  }
}

function summarizeToolResult(result: unknown): string {
  if (result && typeof result === "object" && "details" in result) {
    const details = (result as { details?: unknown }).details;
    if (
      details &&
      typeof details === "object" &&
      "summary" in details &&
      typeof (details as { summary?: unknown }).summary === "string"
    ) {
      const clean = (details as { summary: string }).summary.trim();
      if (clean.length > 0) {
        return clean.length > 200 ? `${clean.slice(0, 200)}…` : clean;
      }
    }
  }
  if (result && typeof result === "object" && "content" in result) {
    const maybeContent = (result as { content?: unknown }).content;
    if (Array.isArray(maybeContent)) {
      const text = contentText(
        maybeContent as Array<{ type: "text"; text: string }>,
      ).trim();
      if (text.length > 0) {
        return text.length > 400 ? `${text.slice(0, 400)}…` : text;
      }
    }
  }
  try {
    const serialized = JSON.stringify(result);
    if (serialized) {
      return serialized.length > 400 ? `${serialized.slice(0, 400)}…` : serialized;
    }
  } catch {
    // Fallback below
  }
  return "completed";
}

export interface LoopExecutionSummary {
  readonly visibleText: string;
  readonly thinkingText: string;
  readonly promptTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly wirePrefixHash: string | null;
  readonly firstStepPromptTokens: number | null;
  readonly llmStepCount: number;
  readonly completionTokens: number | null;
  readonly finishReason: string;
  readonly aborted: boolean;
  readonly errorMessage: string | null;
  readonly diagnostic?: string;
  readonly httpStatus: number | null;
  readonly toolPolicyChanged?: true;
  readonly timeoutKind: "connect" | "idle" | "deadline" | null;
  readonly toolExchanges?: readonly PersistedToolExchange[];
  readonly retrievedTrace?: readonly RetrievedTraceItem[];
  readonly skillTrace?: readonly SkillTraceItem[];
}

function buildCacheUsageMetadata(
  summary: Pick<
    LoopExecutionSummary,
    "cacheReadTokens" | "cacheWriteTokens" | "reasoningTokens" | "wirePrefixHash"
  >,
): Partial<MessageNodeMetadata> {
  return {
    ...(summary.cacheReadTokens !== null
      ? { cacheReadTokens: summary.cacheReadTokens }
      : {}),
    ...(summary.cacheWriteTokens !== null
      ? { cacheWriteTokens: summary.cacheWriteTokens }
      : {}),
    ...(summary.reasoningTokens !== null
      ? { reasoningTokens: summary.reasoningTokens }
      : {}),
    ...(summary.wirePrefixHash !== null
      ? { wirePrefixHash: summary.wirePrefixHash }
      : {}),
  };
}

/** Pi events and usage are scoped to one generation, not one model step. */
export function createTurnOutput(
  sessionId: string,
  api: Api,
  modelId: string,
  emit: (frame: SseFrame) => void,
) {
  let splitter = new ThinkStreamSplitter();
  let visibleText = "";
  let thinkingText = "";
  let promptTokens: number | null = null;
  let cacheReadTokens: number | null = null;
  let cacheWriteTokens: number | null = null;
  let reasoningTokens: number | null = null;
  let firstStepPromptTokens: number | null = null;
  let llmStepCount = 0;
  let completionTokens: number | null = null;
  let finishReason = "stop";
  let errorMessage: string | null = null;

  const emitSplitChunks = (chunks: readonly ThinkSplitChunk[]) => {
    for (const chunk of chunks) {
      if (chunk.delta.length === 0) {
        continue;
      }
      if (chunk.kind === "thinking") {
        thinkingText += chunk.delta;
        emit({ type: "thinking_delta", delta: chunk.delta });
      } else {
        visibleText += chunk.delta;
        emit({ type: "delta", delta: chunk.delta });
      }
    }
  };

  const handleEvent = (event: AgentEvent) => {
    if (event.type === "tool_execution_start") {
      emit({
        type: "tool_call",
        callId: event.toolCallId,
        toolName: event.toolName,
        argsJson: safeSerializeArgs(event.args),
      });
      return;
    }

    if (event.type === "tool_execution_end") {
      emit({
        type: "tool_result",
        callId: event.toolCallId,
        toolName: event.toolName,
        summary: summarizeToolResult(event.result),
      });
      return;
    }

    if (event.type === "message_update") {
      const sub = event.assistantMessageEvent;
      if (sub.type === "thinking_delta" && sub.delta.length > 0) {
        thinkingText += sub.delta;
        emit({ type: "thinking_delta", delta: sub.delta });
      } else if (sub.type === "text_delta" && sub.delta.length > 0) {
        emitSplitChunks(splitter.push(sub.delta));
      } else if (sub.type === "text_end") {
        emitSplitChunks(splitter.flush());
      }
      return;
    }

    if (event.type === "message_end" && event.message.role === "assistant") {
      emitSplitChunks(splitter.flush());
      const assistantMsg = event.message;
      const { usage } = assistantMsg;
      const stepPromptTokens =
        usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
      const stepReasoningTokens = readReasoningTokens(usage);
      if (
        stepPromptTokens > 0 ||
        usage.output > 0 ||
        usage.totalTokens > 0 ||
        stepReasoningTokens !== null
      ) {
        llmStepCount += 1;
        if (firstStepPromptTokens === null && stepPromptTokens > 0) {
          firstStepPromptTokens = stepPromptTokens;
        }
        promptTokens = (promptTokens ?? 0) + stepPromptTokens;
        if (
          typeof usage.cacheRead === "number" &&
          Number.isFinite(usage.cacheRead)
        ) {
          cacheReadTokens = (cacheReadTokens ?? 0) + usage.cacheRead;
        }
        if (
          typeof usage.cacheWrite === "number" &&
          Number.isFinite(usage.cacheWrite)
        ) {
          cacheWriteTokens = (cacheWriteTokens ?? 0) + usage.cacheWrite;
        }
        if (stepReasoningTokens !== null) {
          reasoningTokens = (reasoningTokens ?? 0) + stepReasoningTokens;
        }
        const stepOutputTokens = normalizeStepOutputTokens({
          stepPromptTokens,
          rawOutputTokens: usage.output,
          reasoningTokens: stepReasoningTokens,
          totalTokens: usage.totalTokens,
        });
        if (api.startsWith("google-") && stepReasoningTokens !== null) {
          checkReasoningAccounting({
            sessionId, modelId, usage, visibleText,
            stepPromptTokens, stepReasoningTokens, stepOutputTokens,
          });
        }
        completionTokens = (completionTokens ?? 0) + stepOutputTokens;
      }
      finishReason = assistantMsg.stopReason;
      if (assistantMsg.stopReason === "error") {
        errorMessage =
          assistantMsg.errorMessage || "Upstream model stream failed.";
      }
    }
  };

  return {
    handleEvent,
    flush: () => emitSplitChunks(splitter.flush()),
    // A reasoning-only retry remains part of the same Pi loop. Keep its prior
    // thinking and cumulative usage, but don't carry a partial tag across steps.
    resetForEmptyProseRetry() {
      reasoningTokens = null;
      splitter = new ThinkStreamSplitter();
    },
    // Provider compatibility retries start fresh before any output is emitted.
    resetAttempt() {
      errorMessage = null;
      finishReason = "stop";
      splitter = new ThinkStreamSplitter();
      llmStepCount = 0;
      firstStepPromptTokens = null;
      promptTokens = null;
      cacheReadTokens = null;
      cacheWriteTokens = null;
      reasoningTokens = null;
      completionTokens = null;
    },
    snapshot: () => ({
      visibleText,
      thinkingText,
      promptTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      firstStepPromptTokens,
      llmStepCount,
      completionTokens,
      finishReason,
      errorMessage,
    }),
  };
}

export function classifyEmptyCompletionReason(
  summary: LoopExecutionSummary,
): EmptyCompletionReason | undefined {
  if (summary.aborted || summary.errorMessage !== null) {
    return undefined;
  }
  if (summary.visibleText.trim().length > 0) {
    return undefined;
  }
  return summary.finishReason === "length"
    ? "reasoning_exhausted"
    : "empty_completion";
}

/** Continue patches the existing node; turn and swipe create a new one. */
export function buildTurnMetadata(
  summary: LoopExecutionSummary,
  compiled: CompiledTurnPrompt,
  source: { readonly modelId: string; readonly provider: { readonly id: string } },
  target:
    | { readonly mode: "turn" | "swipe"; readonly isSingularity: boolean }
    | { readonly mode: "continue"; readonly previous: MessageNodeMetadata },
): MessageNodeMetadata {
  const estimatedPromptTokens =
    summary.llmStepCount === 1
      ? (compiled.rawEstimatedPromptTokens ?? null)
      : null;
  const persistedPromptTokens =
    summary.llmStepCount === 1
      ? (summary.firstStepPromptTokens ?? summary.promptTokens)
      : summary.promptTokens;

  const thinking = target.mode === "continue"
    ? [target.previous.thinking, summary.thinkingText]
        .filter((part): part is string => Boolean(part && part.length > 0))
        .join("\n\n")
    : summary.thinkingText;
  const failed = summary.errorMessage && !summary.aborted;
  const metadata: MessageNodeMetadata = {
    ...(thinking.length > 0 ? { thinking } : {}),
    modelId: source.modelId,
    providerId: source.provider.id,
    promptTokens: persistedPromptTokens,
    ...buildCacheUsageMetadata(summary),
    estimatedPromptTokens,
    completionTokens: summary.completionTokens,
    finishReason: failed ? "error" : summary.finishReason,
  };
  if (target.mode === "continue") {
    return failed ? metadata : { ...metadata, emptyReason: undefined };
  }
  const emptyReason = classifyEmptyCompletionReason(summary);
  const rawTrace =
    summary.retrievedTrace && summary.retrievedTrace.length > 0
      ? summary.retrievedTrace
      : compiled.retrievedTrace;
  const persistedTrace =
    rawTrace && rawTrace.length > 0 ? rawTrace.slice(0, 10) : undefined;
  const persistedToolExchanges =
    summary.toolExchanges && summary.toolExchanges.length > 0
      ? [...summary.toolExchanges].slice(0, 4)
      : undefined;

  return {
    ...metadata,
    ...(emptyReason ? { emptyReason } : {}),
    ...(target.isSingularity ? { executionMode: "singularity" as const } : {}),
    ...(persistedTrace ? { retrievedTrace: persistedTrace } : {}),
    ...(persistedToolExchanges
      ? { toolExchanges: persistedToolExchanges }
      : {}),
    ...(compiled.archivistDiag
      ? { archivistDiag: compiled.archivistDiag }
      : {}),
    ...(summary.skillTrace && summary.skillTrace.length > 0
      ? { skillTrace: summary.skillTrace.slice(0, SKILL_LIMITS.maxTraceItems) }
      : {}),
  };
}
