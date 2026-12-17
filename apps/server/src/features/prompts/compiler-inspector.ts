import { type PromptInspectorPayload, PromptInspectorPayloadSchema, type PromptInspectorSection, type RetrievedTraceRef } from "@parallax/shared";
import * as v from "valibot";
import { MESSAGE_OVERHEAD_TOKENS, type PresetRoleMessageBlock, type SystemBlock } from "./compiler-core-tail.ts";
import { type LoreBlockRecord, type MemoryBlockRecord } from "./tier2-allocator.ts";
import { estimateTokens } from "./token-budget.ts";
import { EXAMPLE_HEADER, type SummaryCandidate } from "./compiler-history.ts";
import { type AssembledPromptParts } from "./compiler-assembly.ts";

function makePreview(text: string, maxChars = 160): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) {
    return compact;
  }
  return `${compact.slice(0, maxChars - 1)}…`;
}

function toSection(block: SystemBlock): PromptInspectorSection {
  return {
    id: block.id,
    label: block.label,
    tier: block.tier,
    role: block.role ?? "system",
    tokens: block.tokens,
    included: block.included,
    truncated: block.truncated,
    reason: block.reason,
    preview: makePreview(block.content),
  };
}

function toRoleSection(
  roleBlock: PresetRoleMessageBlock,
): PromptInspectorSection {
  return {
    id: roleBlock.id,
    label: roleBlock.label,
    tier: roleBlock.tier,
    role: roleBlock.role,
    tokens: roleBlock.tokens,
    included: roleBlock.included,
    truncated: roleBlock.truncated,
    reason: roleBlock.reason,
    preview: makePreview(roleBlock.content),
  };
}

export function buildPromptInspectorPayload(args: {
  readonly sessionId: string;
  readonly activeLeafId: string | null;
  readonly effectiveBudget: number;
  readonly imageReserveTokens?: number;
  readonly usedTokens: number;
  readonly calibrationFactor: number;
  readonly antiGodmoddingEnabled: boolean;
  readonly effectiveDirectorsNote: string;
  readonly coreBlocks: readonly SystemBlock[];
  readonly tailBlocks: readonly SystemBlock[];
  readonly presetRoleBlocks: readonly PresetRoleMessageBlock[];
  readonly loreBlocks: readonly LoreBlockRecord[];
  readonly memorySections: readonly MemoryBlockRecord[];
  readonly rawExampleBlocks: readonly string[];
  readonly includedExampleBlocks: readonly string[];
  readonly includedSummaries: readonly SummaryCandidate[];
  readonly summaryBlockText: string;
  readonly summaryBlockTokens: number;
  readonly rawObjectiveDossierText?: string;
  readonly objectiveDossierText?: string;
  readonly objectiveDossierTokens?: number;
  readonly objectiveDossierTruncated?: boolean;
  readonly objectiveDossierRefs?: readonly RetrievedTraceRef[];
  readonly pinnedLorebookIds?: readonly string[];
  readonly mutedLorebookIds?: readonly string[];
  readonly includedVerbatimTurns: number;
  readonly droppedVerbatimTurns: number;
  readonly assembled: AssembledPromptParts;
}): {
  readonly inspector: PromptInspectorPayload;
  readonly rawEstimatedPromptTokens: number;
} {
  const {
    staticSystemPrefix,
    dynamicContext,
    postHistoryTail,
    compiledSystemPrompt,
    compiledMessages,
  } = args.assembled;
  const triggeredLorebookIds = args.loreBlocks
    .filter((b) => b.included)
    .map((b) => b.rawId);
  const injectedMemoryIds = args.memorySections
    .filter((m) => m.included)
    .map((m) => m.rawId);
  const remainingTokens = Math.max(0, args.effectiveBudget - args.usedTokens);
  const mesExampleIncluded = args.includedExampleBlocks.length > 0;

  const sections: PromptInspectorSection[] = [];
  for (const block of args.coreBlocks) {
    sections.push(toSection(block));
  }
  for (const roleBlock of args.presetRoleBlocks) {
    if (roleBlock.placement === "pre") {
      sections.push(toRoleSection(roleBlock));
    }
  }
  for (const block of args.loreBlocks) {
    sections.push(toSection(block));
  }
  for (const block of args.memorySections) {
    sections.push(toSection(block));
  }

  const rawDossier = args.rawObjectiveDossierText?.trim() ?? "";
  const effectiveDossier = args.objectiveDossierText?.trim() ?? "";
  const effectiveDossierTokens =
    effectiveDossier.length > 0 ? (args.objectiveDossierTokens ?? 0) : 0;
  if (rawDossier.length > 0) {
    const included = effectiveDossier.length > 0;
    const truncated = Boolean(args.objectiveDossierTruncated);
    sections.push({
      id: "reference-dossier",
      label: "按需查档资料",
      tier: "knowledge",
      role: "system",
      tokens: included
        ? effectiveDossierTokens
        : estimateTokens(rawDossier, args.calibrationFactor),
      included,
      truncated,
      reason: included
        ? truncated
          ? "truncated_to_budget"
          : null
        : "budget_exceeded",
      preview: makePreview(included ? effectiveDossier : rawDossier),
    });
  }

  if (args.rawExampleBlocks.length > 0) {
    const exampleContent = mesExampleIncluded
      ? `${EXAMPLE_HEADER}\n${args.includedExampleBlocks.join("\n\n")}`
      : `${EXAMPLE_HEADER}\n${args.rawExampleBlocks.join("\n\n")}`;
    const exampleTruncated =
      mesExampleIncluded &&
      args.includedExampleBlocks.length < args.rawExampleBlocks.length;
    sections.push({
      id: "mes-example",
      label: "对话范例",
      tier: "history",
      role: "system",
      tokens: estimateTokens(exampleContent, args.calibrationFactor),
      included: mesExampleIncluded,
      truncated: exampleTruncated,
      reason: mesExampleIncluded
        ? exampleTruncated
          ? "partially_yielded_to_history"
          : null
        : "yielded_to_history",
      preview: makePreview(exampleContent),
    });
  }

  if (args.includedSummaries.length > 0) {
    sections.push({
      id: "episode-summaries",
      label: `前情摘要（${String(args.includedSummaries.length)} 段）`,
      tier: "history",
      role: "system",
      tokens: args.summaryBlockTokens,
      included: true,
      truncated: false,
      reason: null,
      preview: makePreview(args.summaryBlockText),
    });
  }

  if (compiledMessages.length > 0) {
    const histTokens = compiledMessages.reduce((s, m) => s + m.tokens, 0);
    const latestMsg = compiledMessages[compiledMessages.length - 1]!;
    sections.push({
      id: "verbatim-history",
      label: `对话历史（${String(compiledMessages.length)} 条）`,
      tier: "history",
      role: latestMsg.role,
      tokens: histTokens,
      included: true,
      truncated: args.droppedVerbatimTurns > 0,
      reason: args.droppedVerbatimTurns > 0 ? "windowed_to_budget" : null,
      preview: makePreview(latestMsg.content),
    });
  }

  if (args.droppedVerbatimTurns > 0) {
    sections.push({
      id: "dropped-history",
      label: `已滑出窗口的历史消息（${String(args.droppedVerbatimTurns)} 条）`,
      tier: "history",
      role: "user",
      tokens: 0,
      included: false,
      truncated: false,
      reason: "slid_out_of_window",
      preview: `已滑出近期原文窗口，共 ${String(args.droppedVerbatimTurns)} 条较早消息。`,
    });
  }

  for (const block of args.tailBlocks) {
    sections.push(toSection(block));
  }
  for (const roleBlock of args.presetRoleBlocks) {
    if (roleBlock.placement === "post") {
      sections.push(toRoleSection(roleBlock));
    }
  }

  const inspector = v.parse(PromptInspectorPayloadSchema, {
    sessionId: args.sessionId,
    activeLeafId: args.activeLeafId,
    budgetTokens: args.effectiveBudget,
    ...((args.imageReserveTokens ?? 0) > 0
      ? { imageReserveTokens: args.imageReserveTokens }
      : {}),
    usedTokens: args.usedTokens,
    remainingTokens,
    calibrationFactor: args.calibrationFactor,
    antiGodmoddingEnabled: args.antiGodmoddingEnabled,
    directorsNote: args.effectiveDirectorsNote,
    triggeredLorebookIds,
    injectedMemoryIds,
    pinnedLorebookIds: [...(args.pinnedLorebookIds ?? [])],
    mutedLorebookIds: [...(args.mutedLorebookIds ?? [])],
    dossierTokens: effectiveDossierTokens,
    dossierRefs:
      effectiveDossierTokens > 0 ? [...(args.objectiveDossierRefs ?? [])] : [],
    includedEpisodeSummaries: args.includedSummaries.length,
    includedVerbatimTurns: args.includedVerbatimTurns,
    droppedVerbatimTurns: args.droppedVerbatimTurns,
    mesExampleIncluded,
    sections,
    compiledSystemPrompt,
    staticSystemPrefix,
    dynamicContext,
    postHistoryTail,
    compiledMessages: compiledMessages.map(({ role, content, tokens }) => ({
      role,
      content,
      tokens,
    })),
    serverNowMs: Date.now(),
  });

  const rawEstimatedPromptTokens =
    estimateTokens(compiledSystemPrompt, 1.0) +
    compiledMessages.reduce(
      (sum, msg) =>
        sum + estimateTokens(msg.content, 1.0) + MESSAGE_OVERHEAD_TOKENS,
      0,
    );

  return { inspector, rawEstimatedPromptTokens };
}
