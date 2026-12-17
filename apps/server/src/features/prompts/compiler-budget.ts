import { MESSAGE_OVERHEAD_TOKENS, type PresetTopology, type SystemBlock } from "./compiler-core-tail.ts";
import { computeCurrentLoreCost, computeCurrentMemoryCost, findLastIncludedMemory, findLowestPriorityIncludedLore } from "./compiler-knowledge.ts";
import { type LoreBlockRecord, type MemoryBlockRecord } from "./tier2-allocator.ts";
import { estimateTokens, truncateTextToTokenBudget } from "./token-budget.ts";
import { type CompiledHistoryMessage, type SummaryCandidate } from "./compiler-history.ts";
import { type AssembledPromptParts, assemblePromptParts } from "./compiler-assembly.ts";

export interface BudgetSheddingResult {
  readonly assembled: AssembledPromptParts;
  readonly usedTokens: number;
  readonly includedVerbatimTurns: number;
  readonly droppedVerbatimTurns: number;
  readonly includedSummaries: readonly SummaryCandidate[];
  readonly summaryBlockText: string;
  readonly summaryBlockTokens: number;
  readonly objectiveDossierText: string;
  readonly objectiveDossierTokens: number;
  readonly objectiveDossierTruncated: boolean;
  readonly survivingNodeIds: ReadonlySet<string>;
}

const MAX_SAFETY_ITERATIONS = 512;
function computeTotalUsedTokens(
  assembled: AssembledPromptParts,
  calibrationFactor: number,
): number {
  const sysTokens = estimateTokens(
    assembled.compiledSystemPrompt,
    calibrationFactor,
  );
  const histTokens = assembled.compiledMessages.reduce(
    (sum, msg) => sum + msg.tokens + MESSAGE_OVERHEAD_TOKENS,
    0,
  );
  return sysTokens + histTokens;
}

export function enforceBudgetWithShedding(args: {
  readonly topology: PresetTopology;
  readonly coreBlocks: SystemBlock[];
  readonly tailBlocks: readonly SystemBlock[];
  readonly loreBlocks: LoreBlockRecord[];
  readonly memorySections: MemoryBlockRecord[];
  readonly loreFloor: number;
  readonly memoryFloor: number;
  readonly memoryHeaderCost: number;
  readonly baseMessages: CompiledHistoryMessage[];
  readonly includedExampleBlocks: string[];
  readonly includedSummaries: SummaryCandidate[];
  readonly summaryBlockText: string;
  readonly summaryBlockTokens: number;
  readonly objectiveDossierText?: string;
  readonly objectiveDossierTokens?: number;
  readonly objectiveDossierTruncated?: boolean;
  readonly reservedDossierCost?: number;
  readonly includedVerbatimTurns: number;
  readonly droppedVerbatimTurns: number;
  readonly effectiveBudget: number;
  readonly calibrationFactor: number;
}): BudgetSheddingResult {
  const {
    coreBlocks,
    loreBlocks,
    memorySections,
    baseMessages,
    includedExampleBlocks,
    effectiveBudget,
    calibrationFactor,
  } = args;
  const atDepthLoreBlocks = loreBlocks.filter((b) => b.position === "at_depth");

  let includedSummaries = args.includedSummaries;
  let summaryBlockText = args.summaryBlockText;
  let summaryBlockTokens = args.summaryBlockTokens;
  let objectiveDossierText = args.objectiveDossierText ?? "";
  let objectiveDossierTokens = args.objectiveDossierTokens ?? 0;
  let objectiveDossierTruncated = args.objectiveDossierTruncated ?? false;
  let effectiveReservedDossierCost =
    objectiveDossierText.length === 0
      ? Math.max(0, Math.floor(args.reservedDossierCost ?? 0))
      : 0;
  let includedVerbatimTurns = args.includedVerbatimTurns;
  let droppedVerbatimTurns = args.droppedVerbatimTurns;

  const reassemble = (): AssembledPromptParts =>
    assemblePromptParts({
      topology: args.topology,
      coreBlocks,
      tailBlocks: args.tailBlocks,
      loreBlocks,
      atDepthLoreBlocks,
      memorySections,
      baseMessages,
      includedExampleBlocks,
      summaryBlockText,
      objectiveDossierText,
      calibrationFactor,
    });

  let assembled = reassemble();
  let usedTokens = computeTotalUsedTokens(assembled, calibrationFactor);
  let safetyIterations = 0;

  while (
    usedTokens + effectiveReservedDossierCost > effectiveBudget &&
    safetyIterations < MAX_SAFETY_ITERATIONS
  ) {
    safetyIterations += 1;

    if (includedExampleBlocks.length > 0) {
      includedExampleBlocks.pop();
    } else if (baseMessages.length > 1) {
      const removed = baseMessages.shift();
      const removedTurnCount = removed?.sourceNodeIds?.length ?? 1;
      if (includedVerbatimTurns > 0) {
        const delta = Math.min(includedVerbatimTurns, removedTurnCount);
        includedVerbatimTurns -= delta;
        droppedVerbatimTurns += delta;
      }
    } else if (objectiveDossierText.length > 0) {
      objectiveDossierText = "";
      objectiveDossierTokens = 0;
      objectiveDossierTruncated = true;
    } else if (effectiveReservedDossierCost > 0) {
      effectiveReservedDossierCost = 0;
    } else {
      // Fair dual-pool shedding: trim whichever pool spilled above its floor first,
      // then lowest-priority dynamic lore, then memories, then constant lore.
      const currentLoreCost = computeCurrentLoreCost(loreBlocks);
      const currentMemoryCost = computeCurrentMemoryCost(
        memorySections,
        args.memoryHeaderCost,
      );
      const lowestDynamicLore = findLowestPriorityIncludedLore(
        loreBlocks,
        false,
      );
      const lastMemory = findLastIncludedMemory(memorySections);

      if (currentLoreCost > args.loreFloor && lowestDynamicLore) {
        lowestDynamicLore.included = false;
        lowestDynamicLore.reason = "budget_exceeded";
      } else if (currentMemoryCost > args.memoryFloor && lastMemory) {
        lastMemory.included = false;
        lastMemory.reason = "budget_exceeded";
      } else if (lowestDynamicLore) {
        lowestDynamicLore.included = false;
        lowestDynamicLore.reason = "budget_exceeded";
      } else if (lastMemory) {
        lastMemory.included = false;
        lastMemory.reason = "budget_exceeded";
      } else {
        const lowestConstantLore = findLowestPriorityIncludedLore(
          loreBlocks,
          true,
        );
        if (lowestConstantLore) {
          lowestConstantLore.included = false;
          lowestConstantLore.reason = "budget_exceeded";
        } else if (summaryBlockText.length > 0) {
          summaryBlockText = "";
          summaryBlockTokens = 0;
          includedSummaries = [];
        } else if (
          trimSingleBaseMessageIfNeeded(
            baseMessages,
            assembled.compiledSystemPrompt,
            effectiveBudget,
            calibrationFactor,
            () => {
              if (includedVerbatimTurns > 0) {
                includedVerbatimTurns -= 1;
                droppedVerbatimTurns += 1;
              }
            },
          )
        ) {
          // Single message truncated or dropped; fall through to reassemble.
        } else if (
          !shrinkFallbackCoreBlock(
            coreBlocks,
            usedTokens - effectiveBudget,
            calibrationFactor,
          )
        ) {
          break;
        }
      }
    }

    assembled = reassemble();
    usedTokens = computeTotalUsedTokens(assembled, calibrationFactor);
  }

  const survivingNodeIds = new Set<string>();
  for (const msg of baseMessages) {
    if (msg.sourceNodeIds) {
      for (const id of msg.sourceNodeIds) {
        survivingNodeIds.add(id);
      }
    }
  }

  const tier2HardCap = Math.floor(effectiveBudget * 0.35);
  const tier2UsedTokens =
    computeCurrentLoreCost(loreBlocks) +
    computeCurrentMemoryCost(memorySections, args.memoryHeaderCost);
  const finalAssembled: AssembledPromptParts = assembled.dynamicLoreAssembly
    ? {
        ...assembled,
        dynamicLoreAssembly: {
          ...assembled.dynamicLoreAssembly,
          effectiveBudget,
          calibrationFactor,
          tier2HardCap,
          tier2UsedTokens,
        },
      }
    : assembled;

  return {
    assembled: finalAssembled,
    usedTokens,
    includedVerbatimTurns,
    droppedVerbatimTurns,
    includedSummaries,
    summaryBlockText,
    summaryBlockTokens,
    objectiveDossierText,
    objectiveDossierTokens,
    objectiveDossierTruncated,
    survivingNodeIds,
  };
}

function trimSingleBaseMessageIfNeeded(
  baseMessages: CompiledHistoryMessage[],
  compiledSystemPrompt: string,
  effectiveBudget: number,
  calibrationFactor: number,
  onDrop: () => void,
): boolean {
  if (baseMessages.length !== 1) {
    return false;
  }
  const sysTokens = estimateTokens(compiledSystemPrompt, calibrationFactor);
  const allowedForMsg = Math.max(
    0,
    effectiveBudget - sysTokens - MESSAGE_OVERHEAD_TOKENS,
  );
  const onlyMsg = baseMessages[0]!;
  if (onlyMsg.tokens <= allowedForMsg && allowedForMsg !== 0) {
    return false;
  }
  const fitted = truncateTextToTokenBudget(
    onlyMsg.content,
    allowedForMsg,
    calibrationFactor,
  );
  if (fitted.text.length > 0 && allowedForMsg > 0) {
    onlyMsg.content = fitted.text;
    onlyMsg.tokens = fitted.tokens;
    if (onlyMsg.sourceNodeIds && onlyMsg.sourceNodeIds.length > 1) {
      const latestId = onlyMsg.sourceNodeIds[onlyMsg.sourceNodeIds.length - 1];
      onlyMsg.sourceNodeIds = latestId !== undefined ? [latestId] : [];
    }
  } else {
    baseMessages.pop();
    onDrop();
  }
  return true;
}

function shrinkFallbackCoreBlock(
  coreBlocks: SystemBlock[],
  overflow: number,
  calibrationFactor: number,
): boolean {
  const shrinkableCore = [...coreBlocks]
    .reverse()
    .find((b) => b.included && b.tokens > 8);
  if (!shrinkableCore) {
    return false;
  }
  const targetTokens = Math.max(0, shrinkableCore.tokens - overflow - 2);
  const fitted = truncateTextToTokenBudget(
    shrinkableCore.content,
    targetTokens,
    calibrationFactor,
  );
  shrinkableCore.content = fitted.text;
  shrinkableCore.tokens = fitted.tokens;
  shrinkableCore.truncated = true;
  shrinkableCore.included = fitted.text.length > 0;
  shrinkableCore.reason = shrinkableCore.included
    ? "truncated_to_budget"
    : "budget_exceeded";
  return true;
}
