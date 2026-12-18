import { type MessageNodeDto } from "@parallax/shared";
import { stripThinkTags } from "../runtime/think-splitter.ts";
import { MESSAGE_OVERHEAD_TOKENS, type MacroExpander, type PresetRoleMessageBlock, SEPARATOR_OVERHEAD_TOKENS } from "./compiler-core-tail.ts";
import { estimateTokens, truncateTextToTokenBudget } from "./token-budget.ts";

export interface DialogTurn {
  readonly ancestryIndex: number;
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly tokens: number;
}

export interface SummaryCandidate {
  readonly ancestryIndex: number;
  readonly nodeId: string;
  readonly summary: string;
}

export interface CompiledHistoryMessage {
  role: "user" | "assistant";
  content: string;
  tokens: number;
  sourceNodeIds?: string[];
}

export interface HistoryAllocationResult {
  readonly baseMessages: CompiledHistoryMessage[];
  readonly includedSummaries: SummaryCandidate[];
  readonly summaryBlockText: string;
  readonly summaryBlockTokens: number;
  readonly includedVerbatimTurns: number;
  readonly droppedVerbatimTurns: number;
  readonly rawExampleBlocks: readonly string[];
  readonly includedExampleBlocks: string[];
  readonly remainingBudget: number;
}


export const EXAMPLE_HEADER = "# Example Dialogue";

/** Periodic hard-cut stride in turns (aligned with `episode_summary` `chunkSize = 8` messages). */
export const HISTORY_HARD_CUT_STRIDE_TURNS = 4;
/** Periodic hard-cut stride in dialog messages (`4` turns × `2` messages). */
export const HISTORY_HARD_CUT_STRIDE_MESSAGES =
  HISTORY_HARD_CUT_STRIDE_TURNS * 2;
/** Minimum recent dialog messages retained whenever extra chunk-aligned shedding runs. */
export const HISTORY_HARD_CUT_MIN_RETAINED_MESSAGES = 6;
/** Half-chunk fallback stride (`2` turns × `2` messages) used under tight small-window budgets. */
export const HISTORY_HARD_CUT_SMALL_WINDOW_STRIDE_MESSAGES = 4;
/** Minimum retained messages when small-window adaptive chunking runs (`K >= 6`). */
export const HISTORY_HARD_CUT_SMALL_WINDOW_MIN_RETAINED_MESSAGES = 4;

/**
 * Pure root-anchored periodic hard-cut helper.
 * When verbatim history overflows (`minDropToFit > 0`), first rounds the drop count UP
 * to a whole multiple of `strideMessages` (default `8`) while retaining at least
 * `minRetainedMessages` (default `6`), so normal/large windows swap out in lockstep
 * with `episode_summary` chunks and keep byte-identical prefixes for KV caching.
 * Under tight small windows (`K <= 12`, default args only), falls back to half-chunk
 * alignment (`stride = 4`, keeping `>= 4` messages when `K >= 6` or `>= 2` otherwise;
 * or full `stride = 8` with `>= 4` retained when `K >= 10`) before falling back to
 * exact `minDropToFit`. NEVER drops the trailing latest message (`dropCount <= totalMessages - 1`).
 */
export function computeChunkedHistoryDropCount(params: {
  readonly totalMessages: number;
  readonly minDropToFit: number;
  readonly strideMessages?: number;
  readonly minRetainedMessages?: number;
}): number {
  const total = Number.isFinite(params.totalMessages)
    ? Math.max(0, Math.floor(params.totalMessages))
    : 0;
  if (total <= 1) {
    return 0;
  }
  const maxSafeDrop = total - 1;
  const requiredDrop = Number.isFinite(params.minDropToFit)
    ? Math.max(0, Math.min(maxSafeDrop, Math.floor(params.minDropToFit)))
    : 0;
  if (requiredDrop === 0) {
    return 0;
  }
  const hasCustomOverride =
    params.strideMessages !== undefined ||
    params.minRetainedMessages !== undefined;
  const stride =
    params.strideMessages !== undefined && Number.isFinite(params.strideMessages)
      ? Math.max(1, Math.floor(params.strideMessages))
      : HISTORY_HARD_CUT_STRIDE_MESSAGES;
  const minRetained =
    params.minRetainedMessages !== undefined &&
    Number.isFinite(params.minRetainedMessages)
      ? Math.max(1, Math.floor(params.minRetainedMessages))
      : HISTORY_HARD_CUT_MIN_RETAINED_MESSAGES;
  const chunkedDrop = Math.ceil(requiredDrop / stride) * stride;
  const maxChunkedDrop = Math.max(0, total - minRetained);
  if (chunkedDrop <= maxChunkedDrop) {
    return Math.min(maxSafeDrop, chunkedDrop);
  }
  if (!hasCustomOverride) {
    const capacityK = total - requiredDrop;
    const smallMinRetained =
      capacityK >= HISTORY_HARD_CUT_MIN_RETAINED_MESSAGES
        ? HISTORY_HARD_CUT_SMALL_WINDOW_MIN_RETAINED_MESSAGES
        : 2;
    const maxSmallDrop = Math.max(0, total - smallMinRetained);
    if (capacityK >= 10 && chunkedDrop <= maxSmallDrop) {
      return Math.min(maxSafeDrop, chunkedDrop);
    }
    const halfChunkDrop =
      Math.ceil(requiredDrop / HISTORY_HARD_CUT_SMALL_WINDOW_STRIDE_MESSAGES) *
      HISTORY_HARD_CUT_SMALL_WINDOW_STRIDE_MESSAGES;
    if (halfChunkDrop <= maxSmallDrop) {
      return Math.min(maxSafeDrop, halfChunkDrop);
    }
  }
  return requiredDrop;
}

function splitMesExamples(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return [];
  }
  return trimmed
    .split(/<START>/i)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 0);
}

function coalesceMessages(
  turns: ReadonlyArray<{
    readonly role: "user" | "assistant";
    readonly content: string;
    readonly nodeId?: string;
  }>,
  calibrationFactor: number,
): CompiledHistoryMessage[] {
  const out: CompiledHistoryMessage[] = [];
  for (const turn of turns) {
    const trimmed = turn.content.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const prev = out.at(-1);
    if (prev && prev.role === turn.role) {
      prev.content = `${prev.content}\n\n${trimmed}`;
      prev.tokens = estimateTokens(prev.content, calibrationFactor);
      if (turn.nodeId !== undefined) {
        if (prev.sourceNodeIds) {
          prev.sourceNodeIds.push(turn.nodeId);
        } else {
          prev.sourceNodeIds = [turn.nodeId];
        }
      }
    } else {
      out.push({
        role: turn.role,
        content: trimmed,
        tokens: estimateTokens(trimmed, calibrationFactor),
        ...(turn.nodeId !== undefined ? { sourceNodeIds: [turn.nodeId] } : {}),
      });
    }
  }
  return out;
}

function appendSyntheticUserDirective(
  messages: CompiledHistoryMessage[],
  directive: string,
  calibrationFactor: number,
): void {
  const prev = messages.at(-1);
  if (prev && prev.role === "user") {
    prev.content = `${prev.content}\n\n${directive}`;
    prev.tokens = estimateTokens(prev.content, calibrationFactor);
  } else {
    messages.push({
      role: "user",
      content: directive,
      tokens: estimateTokens(directive, calibrationFactor),
    });
  }
}

export function extractAncestryDialogAndSummaries(args: {
  readonly ancestry: readonly MessageNodeDto[];
  readonly chatHistoryEnabled: boolean;
  readonly effectiveBudget: number;
  readonly expandNames: (text: string) => string;
  readonly expand: MacroExpander;
  readonly calibrationFactor: number;
}): {
  readonly dialogTurns: readonly DialogTurn[];
  readonly allSummaries: readonly SummaryCandidate[];
  readonly minLatestTurnReserve: number;
} {
  const dialogTurns: DialogTurn[] = [];
  const allSummaries: SummaryCandidate[] = [];

  if (args.chatHistoryEnabled) {
    for (let idx = 0; idx < args.ancestry.length; idx += 1) {
      const node = args.ancestry[idx];
      if (!node) {
        continue;
      }
      const rawSummary = node.episodeSummary?.trim() ?? "";
      if (rawSummary.length > 0) {
        const cleanedSummary = stripThinkTags(rawSummary);
        if (cleanedSummary.length > 0) {
          allSummaries.push({
            ancestryIndex: idx,
            nodeId: node.id,
            summary: args.expand(cleanedSummary, `summary:${node.id}`),
          });
        }
      }

      if (node.role === "user" || node.role === "assistant") {
        const cleaned =
          node.role === "assistant"
            ? stripThinkTags(node.content)
            : node.content.trim() ||
              (node.attachments?.length && node.documents?.length
                ? `【图片与附加文档：${node.documents.map((doc) => doc.filename).join("、")}】`
                : node.documents?.length
                  ? `【附加文档：${node.documents.map((doc) => doc.filename).join("、")}】`
                  : node.attachments?.length
                    ? "【图片消息】"
                    : "");
        if (cleaned.length > 0) {
          const expanded = args.expandNames(cleaned);
          dialogTurns.push({
            ancestryIndex: idx,
            id: node.id,
            role: node.role,
            content: expanded,
            tokens: estimateTokens(expanded, args.calibrationFactor),
          });
        }
      }
    }
  }

  const minLatestTurnReserve =
    dialogTurns.length > 0
      ? Math.min(
          dialogTurns[dialogTurns.length - 1]!.tokens + MESSAGE_OVERHEAD_TOKENS,
          Math.min(128, Math.floor(args.effectiveBudget * 0.15)),
        )
      : 0;

  return { dialogTurns, allSummaries, minLatestTurnReserve };
}

function fitEpisodeSummaries(
  eligibleSummaries: readonly SummaryCandidate[],
  maxSummaryBudget: number,
  calibrationFactor: number,
): {
  readonly includedSummaries: SummaryCandidate[];
  readonly summaryBlockText: string;
  readonly summaryBlockTokens: number;
} {
  if (eligibleSummaries.length === 0 || maxSummaryBudget <= 0) {
    return {
      includedSummaries: [],
      summaryBlockText: "",
      summaryBlockTokens: 0,
    };
  }

  const header = "[前情摘要]";
  const headerTokens =
    estimateTokens(header, calibrationFactor) + SEPARATOR_OVERHEAD_TOKENS;
  const selected: SummaryCandidate[] = [];
  let sumUsed = headerTokens;

  const allLinesCost = eligibleSummaries.reduce(
    (acc, s) => acc + estimateTokens(`- ${s.summary}`, calibrationFactor) + 1,
    headerTokens,
  );

  if (allLinesCost <= maxSummaryBudget) {
    selected.push(...eligibleSummaries);
    sumUsed = allLinesCost;
  } else {
    for (let i = eligibleSummaries.length - 1; i >= 0; i -= 1) {
      const item = eligibleSummaries[i]!;
      const cost = estimateTokens(`- ${item.summary}`, calibrationFactor) + 1;
      if (sumUsed + cost <= maxSummaryBudget) {
        selected.push(item);
        sumUsed += cost;
      } else {
        break;
      }
    }
    selected.reverse();
  }

  if (selected.length === 0) {
    return {
      includedSummaries: [],
      summaryBlockText: "",
      summaryBlockTokens: 0,
    };
  }

  const summaryBlockText = `${header}\n${selected
    .map((item) => `- ${item.summary}`)
    .join("\n")}`;
  return {
    includedSummaries: selected,
    summaryBlockText,
    summaryBlockTokens: estimateTokens(summaryBlockText, calibrationFactor),
  };
}

function fillVerbatimWindow(args: {
  readonly dialogTurns: readonly DialogTurn[];
  readonly verbatimBudget: number;
  readonly lastSummarizedAncestryIdx: number;
  readonly calibrationFactor: number;
}): { readonly keptTurns: DialogTurn[]; readonly verbatimUsed: number } {
  const { dialogTurns, verbatimBudget, lastSummarizedAncestryIdx } = args;
  if (dialogTurns.length === 0) {
    return { keptTurns: [], verbatimUsed: 0 };
  }
  let verbatimUsed = 0;
  let firstFittingIdx = dialogTurns.length - 1;
  let fittedTailTurn: DialogTurn | null = null;

  for (let i = dialogTurns.length - 1; i >= 0; i -= 1) {
    const turn = dialogTurns[i]!;
    const cost = turn.tokens + MESSAGE_OVERHEAD_TOKENS;
    if (i === dialogTurns.length - 1) {
      if (cost <= verbatimBudget) {
        fittedTailTurn = turn;
        verbatimUsed += cost;
      } else {
        const fitted = truncateTextToTokenBudget(
          turn.content,
          Math.max(0, verbatimBudget - MESSAGE_OVERHEAD_TOKENS),
          args.calibrationFactor,
        );
        if (fitted.text.length > 0) {
          fittedTailTurn = {
            ...turn,
            content: fitted.text,
            tokens: fitted.tokens,
          };
          verbatimUsed += fitted.tokens + MESSAGE_OVERHEAD_TOKENS;
        }
      }
      firstFittingIdx = i;
      continue;
    }

    if (turn.ancestryIndex <= lastSummarizedAncestryIdx) {
      break;
    }

    if (verbatimUsed + cost <= verbatimBudget) {
      verbatimUsed += cost;
      firstFittingIdx = i;
    } else {
      break;
    }
  }

  const dropCount = computeChunkedHistoryDropCount({
    totalMessages: dialogTurns.length,
    minDropToFit: firstFittingIdx,
  });
  const keptTurns: DialogTurn[] = [];
  let actualUsed = 0;
  for (let i = dropCount; i < dialogTurns.length; i += 1) {
    const turn =
      i === dialogTurns.length - 1 ? fittedTailTurn : dialogTurns[i]!;
    if (!turn) {
      continue;
    }
    keptTurns.push(turn);
    actualUsed += turn.tokens + MESSAGE_OVERHEAD_TOKENS;
  }
  return { keptTurns, verbatimUsed: actualUsed };
}

export function allocateHistoryAndExamples(args: {
  readonly dialogTurns: readonly DialogTurn[];
  readonly allSummaries: readonly SummaryCandidate[];
  readonly presetRoleBlocks: readonly PresetRoleMessageBlock[];
  readonly mesExample: string;
  readonly modeDirective: string | null;
  readonly historyBudget: number;
  readonly expand: MacroExpander;
  readonly calibrationFactor: number;
}): HistoryAllocationResult {
  const { dialogTurns, allSummaries, historyBudget, calibrationFactor } = args;
  const turnCost = (t: DialogTurn): number => t.tokens + MESSAGE_OVERHEAD_TOKENS;
  const totalDialogTokens = dialogTurns.reduce((sum, t) => sum + turnCost(t), 0);

  let remainingBudget = historyBudget;
  let keptTurns: DialogTurn[] = [];
  let includedSummaries: SummaryCandidate[] = [];
  let summaryBlockText = "";
  let summaryBlockTokens = 0;

  if (dialogTurns.length > 0 && totalDialogTokens <= historyBudget) {
    keptTurns = [...dialogTurns];
    remainingBudget = Math.max(0, historyBudget - totalDialogTokens);
  } else if (dialogTurns.length > 0) {
    const maxSummaryBudget =
      allSummaries.length > 0 ? Math.floor(historyBudget * 0.22) : 0;
    const provisionalVerbatimBudget = Math.max(
      0,
      historyBudget - maxSummaryBudget,
    );

    // Pass 1: find provisional oldest verbatim turn boundary
    let provUsed = 0;
    let provFirstKeptIdx = dialogTurns.length - 1;
    for (let i = dialogTurns.length - 1; i >= 0; i -= 1) {
      const turn = dialogTurns[i]!;
      const cost = turnCost(turn);
      if (i === dialogTurns.length - 1) {
        provUsed += Math.min(cost, provisionalVerbatimBudget);
        provFirstKeptIdx = i;
        continue;
      }
      if (provUsed + cost <= provisionalVerbatimBudget) {
        provUsed += cost;
        provFirstKeptIdx = i;
      } else {
        break;
      }
    }

    const provDropCount = computeChunkedHistoryDropCount({
      totalMessages: dialogTurns.length,
      minDropToFit: provFirstKeptIdx,
    });
    const provisionalAncestryCutoff =
      dialogTurns[provDropCount]!.ancestryIndex;
    const eligibleSummaries = allSummaries.filter(
      (entry) => entry.ancestryIndex < provisionalAncestryCutoff,
    );

    const summaryFit = fitEpisodeSummaries(
      eligibleSummaries,
      maxSummaryBudget,
      calibrationFactor,
    );
    includedSummaries = summaryFit.includedSummaries;
    summaryBlockText = summaryFit.summaryBlockText;
    summaryBlockTokens = summaryFit.summaryBlockTokens;

    const summaryReservedCost =
      summaryBlockTokens > 0
        ? summaryBlockTokens + SEPARATOR_OVERHEAD_TOKENS
        : 0;
    const lastSummarizedAncestryIdx =
      includedSummaries.length > 0
        ? includedSummaries[includedSummaries.length - 1]!.ancestryIndex
        : -1;

    // Pass 2: fill verbatim turns leaf-to-root within exact remaining history budget
    const verbatim = fillVerbatimWindow({
      dialogTurns,
      verbatimBudget: Math.max(0, historyBudget - summaryReservedCost),
      lastSummarizedAncestryIdx,
      calibrationFactor,
    });
    keptTurns = verbatim.keptTurns;
    remainingBudget = Math.max(
      0,
      historyBudget - summaryReservedCost - verbatim.verbatimUsed,
    );
  }

  const includedVerbatimTurns = keptTurns.length;
  const droppedVerbatimTurns = Math.max(
    0,
    dialogTurns.length - includedVerbatimTurns,
  );

  // Elastic `mes_example` yielding: ONLY inject `<START>` blocks if there is surplus
  // budget AND zero verbatim history turns were dropped.
  const rawExampleBlocks = splitMesExamples(args.mesExample).map((block, idx) =>
    args.expand(block, `mes-example:${String(idx)}`),
  );
  const includedExampleBlocks: string[] = [];
  const exampleHeaderCost =
    estimateTokens(EXAMPLE_HEADER, calibrationFactor) +
    SEPARATOR_OVERHEAD_TOKENS;

  if (rawExampleBlocks.length > 0 && droppedVerbatimTurns === 0) {
    let surplus = remainingBudget;
    for (const block of rawExampleBlocks) {
      const blockTokens = estimateTokens(block, calibrationFactor);
      const needed =
        includedExampleBlocks.length === 0
          ? exampleHeaderCost + blockTokens + SEPARATOR_OVERHEAD_TOKENS
          : blockTokens + SEPARATOR_OVERHEAD_TOKENS;
      if (needed <= surplus) {
        includedExampleBlocks.push(block);
        surplus -= needed;
      } else {
        break;
      }
    }
    remainingBudget = surplus;
  }

  const preRoleTurns = args.presetRoleBlocks
    .filter((b) => b.included && b.placement === "pre")
    .map((b) => ({ role: b.role, content: b.content }));
  const postRoleTurns = args.presetRoleBlocks
    .filter((b) => b.included && b.placement === "post")
    .map((b) => ({ role: b.role, content: b.content }));
  const baseMessages = coalesceMessages(
    [
      ...preRoleTurns,
      ...keptTurns.map((t) => ({ role: t.role, content: t.content, nodeId: t.id })),
      ...postRoleTurns,
    ],
    calibrationFactor,
  );
  if (args.modeDirective !== null) {
    appendSyntheticUserDirective(
      baseMessages,
      args.modeDirective,
      calibrationFactor,
    );
  }

  return {
    baseMessages,
    includedSummaries,
    summaryBlockText,
    summaryBlockTokens,
    includedVerbatimTurns,
    droppedVerbatimTurns,
    rawExampleBlocks,
    includedExampleBlocks,
    remainingBudget,
  };
}
