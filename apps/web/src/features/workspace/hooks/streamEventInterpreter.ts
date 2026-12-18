import type {
  CatalogTool,
  DocumentAttachment,
  ImageAttachment,
  SseFrame,
  ToolExecution,
} from "@parallax/shared";
import { SseStreamError } from "../../../lib/sse.ts";
import {
  getLookupToolCategoryLabel,
  getLookupToolStreamingLabel,
} from "../tools/toolPresentation.ts";
import {
  type SessionTurnExecutionBucket,
  type StreamExecutionPatch,
  bindTurnBucketTurnId,
  buildTurnKey,
  createEmptyTurnExecutionBucket,
  isTerminalExecutionStatus,
  mergeExecutionRecord,
  settleActiveExecutionsOnDisconnect,
  toolExecutionToStreamPatch,
} from "./streamExecutionState.ts";

export {
  getLookupToolCategoryLabel,
  getLookupToolStreamingLabel,
} from "../tools/toolPresentation.ts";
export {
  type SessionTurnExecutionBucket,
  type StreamExecutionPatch,
  type StreamExecutionRecord,
  type StreamExecutionStatus,
  hasPendingApprovalExecution,
  isTerminalExecutionStatus,
  selectOrderedExecutions,
  toolExecutionToStreamPatch,
  toolExecutionToStreamRecord,
} from "./streamExecutionState.ts";

export type StreamKind = "turn" | "swipe" | "continue";

export interface StreamingLookupStep {
  readonly callId: string;
  readonly categoryLabel: string;
  readonly streamingLabel: string;
  readonly query: string;
  readonly summary: string | null;
  readonly done: boolean;
}

export interface SessionStreamEntry {
  readonly sessionId: string;
  readonly kind: StreamKind;
  readonly status: "streaming" | "aborted";
  readonly turnKey?: string;
  readonly turnId: string | null;
  readonly userNodeId: string | null;
  readonly assistantNodeId: string | null;
  readonly targetNodeId: string | null;
  readonly baseTargetVersion?: number | null;
  readonly optimisticUserText: string | null;
  readonly optimisticUserAttachments?: readonly ImageAttachment[];
  readonly optimisticUserDocuments?: readonly DocumentAttachment[];
  readonly thinking: string;
  readonly content: string;
  readonly sceneBrief: string | null;
  readonly usedPrewarmedBrief: boolean;
  readonly activeToolLabel: string | null;
  readonly liveLookupSteps?: readonly StreamingLookupStep[];
  readonly executions?: SessionTurnExecutionBucket;
  readonly startedAtMs: number;
}

export interface StartSessionStreamOptions {
  readonly sessionId: string;
  readonly kind: StreamKind;
  readonly url: string;
  readonly body: unknown;
  readonly targetNodeId?: string | null;
  readonly baseTargetVersion?: number | null;
  readonly optimisticUserText?: string | null;
  readonly optimisticUserAttachments?: readonly ImageAttachment[];
  readonly optimisticUserDocuments?: readonly DocumentAttachment[];
  readonly watchdogMs?: number;
  readonly onDone?: (
    frame: Extract<SseFrame, { readonly type: "done" }>,
    entry: SessionStreamEntry,
  ) => Promise<void> | void;
  readonly onAborted?: (
    entry: SessionStreamEntry,
    info?: { readonly userNodeRolledBack?: boolean },
  ) => Promise<void> | void;
  readonly onExecutionUpdate?: (execution: ToolExecution) => void;
}

export type StartSessionStreamResult =
  | {
      readonly ok: true;
      readonly aborted: false;
      readonly frame: Extract<SseFrame, { readonly type: "done" }> | null;
    }
  | {
      readonly ok: true;
      readonly aborted: true;
      readonly entry: SessionStreamEntry;
      readonly userNodeRolledBack?: boolean;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly status?: number;
      readonly userNodeRolledBack?: boolean;
    };

export interface StartAssistStreamResult {
  readonly ok: boolean;
  readonly aborted?: boolean;
  readonly text: string;
  readonly code?: string;
  readonly message?: string;
}

export interface StreamInterpreterState {
  entry: SessionStreamEntry;
  pendingDelta: string;
  pendingThinking: string;
  activeToolLabels: Map<string, string>;
  stopRequested: boolean;
  receivedMetaUserNode: boolean;
  terminalDone: Extract<SseFrame, { readonly type: "done" }> | null;
  terminalError: Extract<SseFrame, { readonly type: "error" }> | null;
}

export interface SessionSseFrameEffect {
  readonly flushMode: "none" | "raf" | "immediate";
  readonly executionUpdate?: ToolExecution;
}

export type AssistSseFrameInterpretation =
  | { readonly kind: "delta"; readonly delta: string }
  | { readonly kind: "done" }
  | {
      readonly kind: "error";
      readonly frame: Extract<SseFrame, { readonly type: "error" }>;
    }
  | { readonly kind: "ignore" };

const MAX_LIVE_LOOKUP_STEPS = 10;

function parseStreamingToolQuery(argsJson: string): string {
  const trimmed = argsJson.trim();
  if (trimmed.length === 0 || !trimmed.startsWith("{")) {
    return "";
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return "";
    }
    const rec = parsed as Record<string, unknown>;
    for (const key of ["entity", "query", "keyword"]) {
      const value = rec[key];
      if (typeof value === "string" && value.trim().length > 0) {
        const clean = value.trim();
        return clean.length > 48 ? `${clean.slice(0, 48)}…` : clean;
      }
    }
  } catch {
    // Ignore malformed partial args
  }
  return "";
}

export function isAbortLikeError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.message === "流式请求已取消")
  );
}

export function createInitialStreamInterpreterState(
  options: StartSessionStreamOptions,
  startedAtMs = Date.now(),
): StreamInterpreterState {
  return {
    entry: {
      sessionId: options.sessionId,
      kind: options.kind,
      status: "streaming",
      turnKey: buildTurnKey(null, startedAtMs),
      turnId: null,
      userNodeId: null,
      assistantNodeId: null,
      targetNodeId: options.targetNodeId ?? null,
      baseTargetVersion: options.baseTargetVersion ?? null,
      optimisticUserText: options.optimisticUserText ?? null,
      ...(options.optimisticUserAttachments?.length
        ? { optimisticUserAttachments: options.optimisticUserAttachments }
        : {}),
      ...(options.optimisticUserDocuments?.length
        ? { optimisticUserDocuments: options.optimisticUserDocuments }
        : {}),
      thinking: "",
      content: "",
      sceneBrief: null,
      usedPrewarmedBrief: false,
      activeToolLabel: null,
      liveLookupSteps: [],
      executions: createEmptyTurnExecutionBucket(
        options.sessionId,
        null,
        startedAtMs,
      ),
      startedAtMs,
    },
    pendingDelta: "",
    pendingThinking: "",
    activeToolLabels: new Map(),
    stopRequested: false,
    receivedMetaUserNode: false,
    terminalDone: null,
    terminalError: null,
  };
}

export function flushPendingStreamText(state: StreamInterpreterState): boolean {
  if (state.pendingDelta.length === 0 && state.pendingThinking.length === 0) {
    return false;
  }
  state.entry = {
    ...state.entry,
    content: state.entry.content + state.pendingDelta,
    thinking: state.entry.thinking + state.pendingThinking,
  };
  state.pendingDelta = "";
  state.pendingThinking = "";
  return true;
}

export function settleIncompleteLookupSteps(
  state: StreamInterpreterState,
  fallbackSummary = "查阅已中断",
): boolean {
  const prevSteps = state.entry.liveLookupSteps ?? [];
  const hasIncompleteStep = prevSteps.some((step) => !step.done);
  if (
    state.activeToolLabels.size === 0 &&
    state.entry.activeToolLabel === null &&
    !hasIncompleteStep
  ) {
    return false;
  }
  state.activeToolLabels.clear();
  state.entry = {
    ...state.entry,
    activeToolLabel: null,
    ...(hasIncompleteStep
      ? {
          liveLookupSteps: prevSteps.map((step) =>
            step.done
              ? step
              : {
                  ...step,
                  summary: step.summary ?? fallbackSummary,
                  done: true,
                },
          ),
        }
      : {}),
  };
  return true;
}

export function applyExecutionPatchToInterpreter(
  state: StreamInterpreterState,
  patch: StreamExecutionPatch,
  nowMs = Date.now(),
): boolean {
  const currentBucket =
    state.entry.executions ??
    createEmptyTurnExecutionBucket(
      state.entry.sessionId,
      state.entry.turnId,
      state.entry.startedAtMs,
    );
  const nextBucket = mergeExecutionRecord(currentBucket, patch, nowMs);
  if (nextBucket === currentBucket) {
    return false;
  }
  state.entry = {
    ...state.entry,
    executions: nextBucket,
  };
  return true;
}

export function applyStopRequestedState(
  state: StreamInterpreterState,
  nowMs = Date.now(),
): boolean {
  if (state.entry.status !== "streaming") {
    return false;
  }
  state.stopRequested = true;
  settleIncompleteLookupSteps(state, "查阅已取消");
  const currentBucket = state.entry.executions;
  const settledBucket = currentBucket
    ? settleActiveExecutionsOnDisconnect(currentBucket, nowMs)
    : undefined;
  const mergedContent = state.entry.content + state.pendingDelta;
  const mergedThinking = state.entry.thinking + state.pendingThinking;
  state.pendingDelta = "";
  state.pendingThinking = "";
  state.entry = {
    ...state.entry,
    status: "aborted",
    content: mergedContent,
    thinking: mergedThinking,
    activeToolLabel: null,
    ...(settledBucket ? { executions: settledBucket } : {}),
  };
  return true;
}

function formatActiveExecutionLabel(execution: ToolExecution): string | null {
  if (isTerminalExecutionStatus(execution.status)) {
    return null;
  }
  const name = execution.toolDisplayName.trim() || "外部操作";
  if (execution.status === "pending_approval") {
    return `等待批准「${name}」…`;
  }
  if (execution.status === "approved") {
    return `已批准「${name}」，准备执行…`;
  }
  if (execution.status === "running") {
    return `正在执行「${name}」…`;
  }
  return `正在准备「${name}」…`;
}

function resolveLatestActiveToolLabel(
  labels: ReadonlyMap<string, string>,
): string | null {
  let latest: string | null = null;
  for (const label of labels.values()) {
    latest = label;
  }
  return latest;
}

/**
 * Pure frame interpreter translating incoming SSE frames into mutable reducer
 * updates and a flush directive for the session stream map.
 */
export function interpretSessionSseFrame(
  state: StreamInterpreterState,
  frame: SseFrame,
  nowMs = Date.now(),
  catalog?: readonly CatalogTool[],
): SessionSseFrameEffect {
  if (
    state.stopRequested &&
    frame.type !== "meta" &&
    frame.type !== "done" &&
    frame.type !== "error" &&
    frame.type !== "tool_approval_resolved" &&
    frame.type !== "tool_execution_update"
  ) {
    return { flushMode: "none" };
  }

  switch (frame.type) {
    case "tool_approval_required":
    case "tool_approval_resolved":
    case "tool_execution_update": {
      const { execution } = frame;
      const changed = applyExecutionPatchToInterpreter(
        state,
        toolExecutionToStreamPatch(execution),
        frame.serverNowMs ?? nowMs,
      );
      if (changed) {
        const labelKey = `exec:${execution.executionId}`;
        const activeLabel = formatActiveExecutionLabel(execution);
        if (activeLabel !== null && !state.stopRequested) {
          state.activeToolLabels.set(labelKey, activeLabel);
        } else {
          state.activeToolLabels.delete(labelKey);
        }
        state.entry = {
          ...state.entry,
          activeToolLabel: state.stopRequested
            ? null
            : resolveLatestActiveToolLabel(state.activeToolLabels),
        };
      }
      return {
        flushMode: changed ? "immediate" : "none",
        executionUpdate: execution,
      };
    }
    case "meta": {
      if (frame.userNodeId !== null) {
        state.receivedMetaUserNode = true;
      }
      const baseBucket =
        state.entry.executions ??
        createEmptyTurnExecutionBucket(
          state.entry.sessionId,
          null,
          state.entry.startedAtMs,
        );
      state.entry = {
        ...state.entry,
        turnKey: buildTurnKey(frame.turnId, state.entry.startedAtMs),
        turnId: frame.turnId,
        userNodeId: frame.userNodeId,
        assistantNodeId: frame.assistantNodeId,
        executions: bindTurnBucketTurnId(baseBucket, frame.turnId),
      };
      return { flushMode: "immediate" };
    }
    case "scene_brief": {
      state.entry = {
        ...state.entry,
        sceneBrief: frame.brief,
        usedPrewarmedBrief: frame.prewarmed,
      };
      return { flushMode: "immediate" };
    }
    case "thinking_delta": {
      if (frame.delta.length > 0) {
        settleIncompleteLookupSteps(state);
      }
      state.pendingThinking += frame.delta;
      return { flushMode: "raf" };
    }
    case "delta": {
      if (frame.delta.length > 0) {
        settleIncompleteLookupSteps(state);
      }
      state.pendingDelta += frame.delta;
      return { flushMode: "raf" };
    }
    case "tool_call": {
      const streamingLabel = getLookupToolStreamingLabel(
        frame.toolName,
        catalog,
      );
      const categoryLabel = getLookupToolCategoryLabel(
        frame.toolName,
        catalog,
      );
      state.activeToolLabels.set(frame.callId, streamingLabel);
      const prevSteps = state.entry.liveLookupSteps ?? [];
      const nextSteps =
        prevSteps.length < MAX_LIVE_LOOKUP_STEPS &&
        !prevSteps.some((step) => step.callId === frame.callId)
          ? [
              ...prevSteps,
              {
                callId: frame.callId,
                categoryLabel,
                streamingLabel,
                query: parseStreamingToolQuery(frame.argsJson),
                summary: null,
                done: false,
              },
            ]
          : prevSteps;
      state.entry = {
        ...state.entry,
        activeToolLabel: streamingLabel,
        liveLookupSteps: nextSteps,
      };
      return { flushMode: "immediate" };
    }
    case "tool_result": {
      state.activeToolLabels.delete(frame.callId);
      const remainingLabels = Array.from(state.activeToolLabels.values());
      const nextActiveLabel =
        remainingLabels.length > 0
          ? (remainingLabels[remainingLabels.length - 1] ?? null)
          : null;
      const prevSteps = state.entry.liveLookupSteps ?? [];
      const nextSteps = prevSteps.map((step) =>
        step.callId === frame.callId
          ? {
              ...step,
              summary: frame.summary.trim() || "查阅完成",
              done: true,
            }
          : step,
      );
      state.entry = {
        ...state.entry,
        activeToolLabel: nextActiveLabel,
        liveLookupSteps: nextSteps,
      };
      return { flushMode: "immediate" };
    }
    case "done": {
      state.terminalDone = frame;
      settleIncompleteLookupSteps(state);
      state.entry = {
        ...state.entry,
        assistantNodeId: frame.assistantNodeId,
        activeToolLabel: null,
      };
      return { flushMode: "immediate" };
    }
    case "error": {
      state.terminalError = frame;
      return { flushMode: "immediate" };
    }
  }
}

export function finalizeAbortedStreamEntry(
  state: StreamInterpreterState,
  includeServerDone: boolean,
  nowMs = Date.now(),
): {
  readonly entry: SessionStreamEntry;
  readonly rolledBack: boolean | undefined;
  readonly shouldKeepEntry: boolean;
} {
  const doneFrame = includeServerDone ? state.terminalDone : null;
  const isServerAborted = doneFrame?.finishReason === "aborted";
  const rolledBack = isServerAborted
    ? doneFrame.userNodeRolledBack === true
    : undefined;
  const settledBucket = state.entry.executions
    ? settleActiveExecutionsOnDisconnect(state.entry.executions, nowMs)
    : undefined;
  const entry: SessionStreamEntry = {
    ...state.entry,
    status: "aborted",
    assistantNodeId:
      (includeServerDone ? doneFrame?.assistantNodeId : null) ||
      state.entry.assistantNodeId,
    content: state.entry.content + state.pendingDelta,
    thinking: state.entry.thinking + state.pendingThinking,
    activeToolLabel: null,
    ...(settledBucket ? { executions: settledBucket } : {}),
  };
  state.pendingDelta = "";
  state.pendingThinking = "";
  const hasExecutions = (entry.executions?.executionOrder.length ?? 0) > 0;
  const hasOutput =
    entry.content.length > 0 || entry.thinking.length > 0 || hasExecutions;
  const shouldKeepEntry = rolledBack !== true && hasOutput;
  return { entry, rolledBack, shouldKeepEntry };
}

export function interpretStreamErrorFrame(
  errFrame: Extract<SseFrame, { readonly type: "error" }>,
): Extract<StartSessionStreamResult, { readonly ok: false }> {
  return {
    ok: false,
    code: errFrame.code,
    message: errFrame.message,
    userNodeRolledBack: errFrame.userNodeRolledBack === true,
  };
}

export function interpretStreamCatchError(
  caught: unknown,
  receivedMetaUserNode: boolean,
): Extract<StartSessionStreamResult, { readonly ok: false }> {
  if (caught instanceof SseStreamError) {
    const isLock =
      caught.status === 409 || caught.code === "SESSION_STREAM_ACTIVE";
    return {
      ok: false,
      code: caught.code,
      status: caught.status,
      message: isLock ? "当前会话正在生成中，请先停止后再试" : caught.message,
      userNodeRolledBack: !receivedMetaUserNode,
    };
  }
  return {
    ok: false,
    code: "STREAM_ERROR",
    message:
      caught instanceof Error ? caught.message : "流式输出发生意外错误",
    userNodeRolledBack: !receivedMetaUserNode,
  };
}

export function interpretAssistSseFrame(
  frame: SseFrame,
): AssistSseFrameInterpretation {
  if (frame.type === "delta") {
    return { kind: "delta", delta: frame.delta };
  }
  if (frame.type === "done") {
    return { kind: "done" };
  }
  if (frame.type === "error") {
    return { kind: "error", frame };
  }
  return { kind: "ignore" };
}

export function interpretAssistCatchError(
  caught: unknown,
  accumulated: string,
): StartAssistStreamResult {
  if (caught instanceof SseStreamError) {
    return {
      ok: false,
      text: accumulated,
      code: caught.code,
      message:
        caught.status === 409 || caught.code === "SESSION_STREAM_ACTIVE"
          ? "当前会话正在生成中，请先停止后再使用帮写"
          : caught.message,
    };
  }
  return {
    ok: false,
    text: accumulated,
    code: "ASSIST_ERROR",
    message:
      caught instanceof Error ? caught.message : "帮写生成失败，请稍后重试",
  };
}
