import type { AgentLoopConfig, StreamFn } from "@earendil-works/pi-agent-core";

export const DEFAULT_MAX_TOOL_ROUNDS = 2;
export const DEFAULT_MAX_SEARCH_CALLS = 4;
export const DEFAULT_MAX_READ_CALLS = 6;
export const DEFAULT_MAX_TOTAL_TOOL_CALLS =
  DEFAULT_MAX_SEARCH_CALLS + DEFAULT_MAX_READ_CALLS;

export interface ToolBudgetGuards {
  readonly beforeToolCall: NonNullable<AgentLoopConfig["beforeToolCall"]>;
  readonly onTurnComplete: (hasToolResults: boolean) => boolean;
  readonly isBudgetExhausted: () => boolean;
  readonly shouldStripTools: () => boolean;
  readonly reset: () => void;
}

export function createToolBudgetGuards(options?: {
  readonly maxRounds?: number;
  readonly maxSearchCalls?: number;
  readonly maxReadCalls?: number;
  readonly maxTotalCalls?: number;
}): ToolBudgetGuards {
  const maxRounds = options?.maxRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
  const maxSearchCalls = options?.maxSearchCalls ?? DEFAULT_MAX_SEARCH_CALLS;
  const maxReadCalls = options?.maxReadCalls ?? DEFAULT_MAX_READ_CALLS;
  const explicitMaxTotal = options?.maxTotalCalls;
  let completedRounds = 0;
  let executedCalls = 0;
  let searchCalls = 0;
  let readCalls = 0;

  return {
    beforeToolCall: async (ctx) => {
      if (completedRounds >= maxRounds) {
        return {
          block: true,
          reason: `已达本轮查档轮次上限（${String(maxRounds)} 轮），请立即基于已有信息撰写正文。`,
        };
      }
      if (explicitMaxTotal !== undefined) {
        if (executedCalls >= explicitMaxTotal) {
          return {
            block: true,
            reason: `已达本轮查档次数上限（${String(explicitMaxTotal)} 次），请立即基于已有信息撰写正文。`,
          };
        }
        executedCalls += 1;
        return undefined;
      }
      const toolName = ctx.toolCall.name;
      if (toolName === "search_archive") {
        if (searchCalls >= maxSearchCalls) {
          return {
            block: true,
            reason: maxReadCalls === 0
              ? `已达本轮搜索上限（${String(maxSearchCalls)} 次），请依据已有信息撰写正文。`
              : `已达本轮搜索上限（${String(maxSearchCalls)} 次），请直接精读已有候选或撰写正文。`,
          };
        }
        searchCalls += 1;
        executedCalls += 1;
        return undefined;
      }
      if (toolName === "read_entry") {
        if (readCalls >= maxReadCalls) {
          return {
            block: true,
            reason: `已达本轮精读上限（${String(maxReadCalls)} 次），请立即基于已有信息撰写正文。`,
          };
        }
        readCalls += 1;
        executedCalls += 1;
        return undefined;
      }
      if (executedCalls >= maxSearchCalls + maxReadCalls) {
        return {
          block: true,
          reason: "已达本轮查档次数上限，请立即基于已有信息撰写正文。",
        };
      }
      executedCalls += 1;
      return undefined;
    },
    onTurnComplete: (hasToolResults) => {
      if (!hasToolResults) {
        return false;
      }
      completedRounds += 1;
      // Leave room for a prose-only final turn (toolChoice: "none", then tools: [] fallback)
      // before cutting the loop unconditionally.
      return completedRounds > maxRounds + 1;
    },
    isBudgetExhausted: () =>
      completedRounds >= maxRounds ||
      (explicitMaxTotal !== undefined
        ? executedCalls >= explicitMaxTotal
        : searchCalls >= maxSearchCalls && readCalls >= maxReadCalls),
    shouldStripTools: () => completedRounds > maxRounds,
    reset: () => {
      completedRounds = 0;
      executedCalls = 0;
      searchCalls = 0;
      readCalls = 0;
    },
  };
}

/**
 * Forces `toolChoice: "none"` once retrieval budget is exhausted so the model
 * finishes with narrative prose while keeping tool declarations intact for KV caching.
 */
export function wrapStreamFnForToolBudget(
  streamFn: StreamFn,
  guards: ToolBudgetGuards | null,
): StreamFn {
  if (!guards) {
    return streamFn;
  }
  return (model, context, options) =>
    streamFn(
      model,
      context,
      guards.isBudgetExhausted() ? { ...options, toolChoice: "none" } : options,
    );
}
