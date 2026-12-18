import { ToolApprovalRequiredFrameSchema, ToolApprovalResolvedFrameSchema, ToolExecutionUpdateFrameSchema } from "./tool-execution-contracts.ts";
import * as v from "valibot";
import { estimateTokens } from "./tokens.ts";
import { DocumentIdsSchema } from "./document-contracts.ts";
import { AttachmentIdsSchema } from "./media-contracts.ts";
import { TurnSkillIdListSchema } from "./skill-contracts.ts";
import { ToolRetrievalArmSchema } from "./tool-contracts.ts";

export const ExecutionModeSchema = v.picklist(["classic", "singularity"]);

export const ReasoningEffortSchema = v.picklist([
  "auto",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

export const EmptyCompletionReasonSchema = v.picklist([
  "reasoning_exhausted",
  "empty_completion",
]);

const SamplingTemperatureSchema = v.pipe(
  v.number(),
  v.finite(),
  v.minValue(0),
  v.maxValue(2),
);
const SamplingTopPSchema = v.pipe(
  v.number(),
  v.finite(),
  v.minValue(0),
  v.maxValue(1),
);
const SamplingMaxTokensSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(64),
  v.maxValue(32_768),
);
const SamplingPenaltySchema = v.pipe(
  v.number(),
  v.finite(),
  v.minValue(-2),
  v.maxValue(2),
);
export const MAX_THINKING_BUDGET_TOKENS = 65_536;
export const HIGH_THINKING_RATIO_THRESHOLD = 3;
export const MIN_VISIBLE_CHARS_FOR_THINKING_RATIO = 80;
export const MIN_ESTIMATED_HIDDEN_REASONING_TOKENS = 200;
export const MIN_ESTIMATED_HIDDEN_REASONING_RATIO = 1.0;

const SamplingContextBudgetTokensSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1024),
  v.maxValue(131_072),
);
const SamplingThinkingBudgetTokensSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(0),
  v.maxValue(MAX_THINKING_BUDGET_TOKENS),
);

/**
 * Maps an explicit numeric thinking token budget to the closest discrete
 * `ReasoningEffort` tier for level-only models (e.g. Google Gemini 3/4,
 * Anthropic adaptive thinking, or relays lacking a numeric budget field).
 */
export function mapThinkingBudgetToReasoningEffort(
  budgetTokens: number,
): Exclude<ReasoningEffort, "auto"> {
  if (!Number.isFinite(budgetTokens) || budgetTokens <= 0) {
    return "off";
  }
  if (budgetTokens <= 512) {
    return "minimal";
  }
  if (budgetTokens <= 2_048) {
    return "low";
  }
  if (budgetTokens <= 8_192) {
    return "medium";
  }
  if (budgetTokens <= 16_384) {
    return "high";
  }
  return "xhigh";
}

export type ThinkingOverheadTier =
  | "exact"
  | "visible_chars"
  | "estimated_hidden";

export interface ThinkingOverheadSample {
  readonly visibleChars: number;
  readonly thinkingChars: number;
  readonly reasoningTokens?: number | null;
  readonly completionTokens?: number | null;
  readonly visibleText?: string;
  readonly estimatedVisibleTokens?: number | null;
}

export interface ThinkingOverheadEstimate {
  readonly tier: ThinkingOverheadTier;
  readonly ratio: number;
  readonly thinkingAmount: number;
  readonly visibleAmount: number;
  readonly unit: "tokens" | "chars";
}

export interface ResolveThinkingOverheadOptions {
  readonly minVisibleChars?: number;
  readonly minEstimatedReasoningTokens?: number;
  readonly minEstimatedReasoningRatio?: number;
}

/**
 * Resolves single-turn thinking-to-prose overhead using a 3-tier fallback:
 * 1. `exact`: upstream reported `reasoningTokens > 0` (deducted from `completionTokens`
 *    because `pi-ai`'s `Usage.output` already includes `Usage.reasoning`).
 * 2. `visible_chars`: visible reasoning characters divided by visible prose characters.
 * 3. `estimated_hidden`: when `reasoningTokens` is missing or `0` and no visible thought
 *    text exists, infers `max(0, completionTokens - estimateTokens(visibleText))` and
 *    reports a ratio only when the unaccounted gap is significant (never `0.00×`).
 */
export function resolveThinkingOverhead(
  sample: ThinkingOverheadSample,
  options?: ResolveThinkingOverheadOptions,
): ThinkingOverheadEstimate | null {
  if (!Number.isFinite(sample.visibleChars) || sample.visibleChars <= 0) {
    return null;
  }
  const minVisible =
    options?.minVisibleChars ?? MIN_VISIBLE_CHARS_FOR_THINKING_RATIO;
  const reasoningTokens =
    typeof sample.reasoningTokens === "number" &&
    Number.isFinite(sample.reasoningTokens)
      ? sample.reasoningTokens
      : null;
  const completionTokens =
    typeof sample.completionTokens === "number" &&
    Number.isFinite(sample.completionTokens)
      ? sample.completionTokens
      : null;

  if (
    reasoningTokens !== null &&
    reasoningTokens > 0 &&
    completionTokens !== null &&
    completionTokens > 0
  ) {
    const visibleTokens = Math.max(1, completionTokens - reasoningTokens);
    return {
      tier: "exact",
      ratio: reasoningTokens / visibleTokens,
      thinkingAmount: reasoningTokens,
      visibleAmount: visibleTokens,
      unit: "tokens",
    };
  }

  const thinkingChars = Number.isFinite(sample.thinkingChars)
    ? sample.thinkingChars
    : 0;
  if (thinkingChars > 0) {
    if (sample.visibleChars < minVisible) {
      return null;
    }
    return {
      tier: "visible_chars",
      ratio: thinkingChars / sample.visibleChars,
      thinkingAmount: thinkingChars,
      visibleAmount: sample.visibleChars,
      unit: "chars",
    };
  }

  if (completionTokens === null || completionTokens <= 0) {
    return null;
  }
  if (sample.visibleChars < minVisible) {
    return null;
  }

  const rawEstimated =
    typeof sample.estimatedVisibleTokens === "number" &&
    Number.isFinite(sample.estimatedVisibleTokens) &&
    sample.estimatedVisibleTokens > 0
      ? sample.estimatedVisibleTokens
      : typeof sample.visibleText === "string" &&
          sample.visibleText.trim().length > 0
        ? estimateTokens(sample.visibleText.trim(), 1.0)
        : null;
  if (rawEstimated === null) {
    return null;
  }
  const estimatedVisible = Math.max(1, rawEstimated);
  const inferredReasoning = Math.max(0, completionTokens - estimatedVisible);
  const minEstimatedTokens =
    options?.minEstimatedReasoningTokens ??
    MIN_ESTIMATED_HIDDEN_REASONING_TOKENS;
  const minEstimatedRatio =
    options?.minEstimatedReasoningRatio ?? MIN_ESTIMATED_HIDDEN_REASONING_RATIO;
  const ratio = inferredReasoning / estimatedVisible;
  if (inferredReasoning < minEstimatedTokens || ratio < minEstimatedRatio) {
    return null;
  }
  return {
    tier: "estimated_hidden",
    ratio,
    thinkingAmount: inferredReasoning,
    visibleAmount: estimatedVisible,
    unit: "tokens",
  };
}

export function formatThinkingOverheadLabel(
  estimate: Pick<ThinkingOverheadEstimate, "tier" | "ratio">,
): string {
  const formatted = estimate.ratio.toFixed(1);
  if (estimate.tier === "exact") {
    return `思考 ${formatted}×`;
  }
  if (estimate.tier === "visible_chars") {
    return `思考约 ${formatted}×`;
  }
  return `思考约 ~${formatted}×`;
}

export interface ThinkingOverheadSummary {
  readonly sampledTurns: number;
  readonly highRatioTurns: number;
  readonly ratio: number | null;
  readonly tier: ThinkingOverheadTier | null;
  readonly isSustainedHigh: boolean;
}

/**
 * Summarizes recent assistant thinking-to-prose overhead across completed turns
 * using `resolveThinkingOverhead`. Flags sustained high overhead when
 * at least 2 recent qualifying turns average `> 3x` thinking relative to visible prose.
 */
export function summarizeThinkingOverhead(
  turns: readonly ThinkingOverheadSample[],
  options?: {
    readonly ratioThreshold?: number;
    readonly minVisibleChars?: number;
    readonly maxRecentTurns?: number;
  },
): ThinkingOverheadSummary {
  const threshold = options?.ratioThreshold ?? HIGH_THINKING_RATIO_THRESHOLD;
  const minVisible =
    options?.minVisibleChars ?? MIN_VISIBLE_CHARS_FOR_THINKING_RATIO;
  const maxRecent = Math.max(1, Math.floor(options?.maxRecentTurns ?? 8));

  const qualifying: ThinkingOverheadEstimate[] = [];
  for (let i = turns.length - 1; i >= 0 && qualifying.length < maxRecent; i -= 1) {
    const item = turns[i];
    if (!item) {
      continue;
    }
    const resolved = resolveThinkingOverhead(item, {
      minVisibleChars: minVisible,
    });
    if (resolved !== null) {
      qualifying.push(resolved);
    }
  }
  if (qualifying.length === 0) {
    return {
      sampledTurns: 0,
      highRatioTurns: 0,
      ratio: null,
      tier: null,
      isSustainedHigh: false,
    };
  }

  let highRatioTurns = 0;
  let allSameUnit = true;
  const firstUnit = qualifying[0]!.unit;
  let totalVisible = 0;
  let totalThinking = 0;
  let ratioSum = 0;
  let hasVisibleChars = false;
  let hasEstimatedHidden = false;

  for (const item of qualifying) {
    if (item.unit !== firstUnit) {
      allSameUnit = false;
    }
    if (item.tier === "visible_chars") {
      hasVisibleChars = true;
    } else if (item.tier === "estimated_hidden") {
      hasEstimatedHidden = true;
    }
    totalVisible += item.visibleAmount;
    totalThinking += item.thinkingAmount;
    ratioSum += item.ratio;
    if (item.ratio > threshold) {
      highRatioTurns += 1;
    }
  }

  const ratio = allSameUnit
    ? totalVisible > 0
      ? totalThinking / totalVisible
      : null
    : ratioSum / qualifying.length;
  const tier: ThinkingOverheadTier = hasEstimatedHidden
    ? "estimated_hidden"
    : hasVisibleChars
      ? "visible_chars"
      : "exact";

  return {
    sampledTurns: qualifying.length,
    highRatioTurns,
    ratio,
    tier,
    isSustainedHigh:
      qualifying.length >= 2 && ratio !== null && ratio > threshold,
  };
}

const LoreEntryIdSchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(120),
);
const LoreEntryIdListSchema = v.pipe(
  v.array(LoreEntryIdSchema),
  v.maxLength(24),
  v.transform((items): string[] => Array.from(new Set(items))),
);

export const SessionSamplingParamsSchema = v.strictObject({
  temperature: v.optional(SamplingTemperatureSchema),
  topP: v.optional(SamplingTopPSchema),
  maxTokens: v.optional(SamplingMaxTokensSchema),
  presencePenalty: v.optional(SamplingPenaltySchema),
  frequencyPenalty: v.optional(SamplingPenaltySchema),
  contextBudgetTokens: v.optional(SamplingContextBudgetTokensSchema),
  reasoningEffort: v.optional(ReasoningEffortSchema),
  thinkingBudgetTokens: v.optional(SamplingThinkingBudgetTokensSchema),
  executionMode: v.optional(ExecutionModeSchema),
  /** Experimental lorebook/memory retrieval arm (`st_keyword` default). */
  toolRetrievalArm: v.optional(ToolRetrievalArmSchema),
  /** Orthogonal flag keeping deterministic ST dynamic keyword injection active during tool arms. */
  toolIncludeStKeywords: v.optional(v.boolean()),
  /** Set `false` to skip automatic post-turn background memory extraction & summary distillation. */
  memoryExtractionEnabled: v.optional(v.boolean()),
  /** Legacy read-only compatibility fields kept so stored DB rows still parse cleanly. */
  semanticLoreEnabled: v.optional(v.boolean()),
  disableSemanticLore: v.optional(v.boolean()),
  antiGodmodding: v.optional(v.boolean()),
  directorsNote: v.optional(v.pipe(v.string(), v.maxLength(2000))),
  pinnedLoreEntryIds: v.optional(LoreEntryIdListSchema),
  mutedLoreEntryIds: v.optional(LoreEntryIdListSchema),
});

export const SessionSamplingParamsPatchSchema = v.strictObject({
  temperature: v.optional(v.nullable(SamplingTemperatureSchema)),
  topP: v.optional(v.nullable(SamplingTopPSchema)),
  maxTokens: v.optional(v.nullable(SamplingMaxTokensSchema)),
  presencePenalty: v.optional(v.nullable(SamplingPenaltySchema)),
  frequencyPenalty: v.optional(v.nullable(SamplingPenaltySchema)),
  contextBudgetTokens: v.optional(
    v.nullable(SamplingContextBudgetTokensSchema),
  ),
  reasoningEffort: v.optional(v.nullable(ReasoningEffortSchema)),
  thinkingBudgetTokens: v.optional(
    v.nullable(SamplingThinkingBudgetTokensSchema),
  ),
  executionMode: v.optional(v.nullable(ExecutionModeSchema)),
  toolRetrievalArm: v.optional(v.nullable(ToolRetrievalArmSchema)),
  toolIncludeStKeywords: v.optional(v.nullable(v.boolean())),
  memoryExtractionEnabled: v.optional(v.boolean()),
  antiGodmodding: v.optional(v.boolean()),
  directorsNote: v.optional(v.pipe(v.string(), v.maxLength(2000))),
  pinnedLoreEntryIds: v.optional(v.nullable(LoreEntryIdListSchema)),
  mutedLoreEntryIds: v.optional(v.nullable(LoreEntryIdListSchema)),
});

/** Internal derived session-level lock stored inside `sessions.sampling_params_json`. */
export const StaticLoreLockSchema = v.strictObject({
  autoEligible: v.boolean(),
  autoLockedBookIds: v.array(
    v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
  ),
  thresholdTokens: v.pipe(v.number(), v.integer(), v.minValue(0)),
  rawTotalTokens: v.pipe(v.number(), v.integer(), v.minValue(0)),
  modeSignature: v.pipe(v.string(), v.maxLength(2_048)),
  lockedAtMs: v.number(),
});

export const SendTurnInputSchema = v.pipe(v.object({
  attachmentIds: v.optional(AttachmentIdsSchema),
  documentIds: v.optional(DocumentIdsSchema),
  content: v.pipe(v.string(), v.trim(), v.maxLength(100_000)),
  parentNodeId: v.optional(v.nullable(v.string())),
  directorsNote: v.optional(v.pipe(v.string(), v.maxLength(2000))),
  skillIds: v.optional(TurnSkillIdListSchema),
  rollbackOnPreChunkFailure: v.optional(v.boolean()),
}), v.check(input => Boolean(input.content || input.attachmentIds?.length || input.documentIds?.length)));

export const SwipeTurnInputSchema = v.object({
  targetNodeId: v.optional(v.string()),
  directorsNote: v.optional(v.pipe(v.string(), v.maxLength(2000))),
});

export const ContinueTurnInputSchema = v.object({
  targetNodeId: v.optional(v.string()),
  directorsNote: v.optional(v.pipe(v.string(), v.maxLength(2000))),
});

export const ImpersonateInputSchema = v.object({
  draftHint: v.optional(v.pipe(v.string(), v.maxLength(1000)), ""),
});

export const StopTurnInputSchema = v.strictObject({
  turnId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128)),
});

export const SseFrameSchema = v.variant("type", [
  ToolApprovalRequiredFrameSchema, ToolApprovalResolvedFrameSchema, ToolExecutionUpdateFrameSchema,
  v.object({
    type: v.literal("meta"),
    turnId: v.string(),
    userNodeId: v.nullable(v.string()),
    assistantNodeId: v.string(),
    serverNowMs: v.number(),
  }),
  v.object({
    type: v.literal("scene_brief"),
    brief: v.string(),
    prewarmed: v.boolean(),
  }),
  v.object({
    type: v.literal("thinking_delta"),
    delta: v.string(),
  }),
  v.object({
    type: v.literal("delta"),
    delta: v.string(),
  }),
  v.object({
    type: v.literal("tool_call"),
    callId: v.string(),
    toolName: v.string(),
    argsJson: v.string(),
  }),
  v.object({
    type: v.literal("tool_result"),
    callId: v.string(),
    toolName: v.string(),
    summary: v.string(),
  }),
  v.object({
    type: v.literal("done"),
    assistantNodeId: v.string(),
    promptTokens: v.nullable(v.number()),
    completionTokens: v.nullable(v.number()),
    finishReason: v.optional(v.string()),
    emptyReason: v.optional(EmptyCompletionReasonSchema),
    toolArgumentsRejected: v.optional(v.literal(true)),
    toolPolicyChanged: v.optional(v.literal(true)),
    autoSpeech: v.optional(v.literal(true)),
    toolResultWarning: v.optional(v.literal("TOOL_RESULT_WRITE_FAILED")),
    userNodeRolledBack: v.optional(v.boolean()),
    serverNowMs: v.number(),
  }),
  v.object({
    type: v.literal("error"),
    code: v.string(),
    message: v.string(),
    requestId: v.string(),
    userNodeRolledBack: v.optional(v.boolean()),
  }),
]);

export type ExecutionMode = v.InferOutput<typeof ExecutionModeSchema>;
export type ReasoningEffort = v.InferOutput<typeof ReasoningEffortSchema>;
export type EmptyCompletionReason = v.InferOutput<
  typeof EmptyCompletionReasonSchema
>;
export type SessionSamplingParams = v.InferOutput<
  typeof SessionSamplingParamsSchema
>;
export type SessionSamplingParamsPatch = v.InferOutput<
  typeof SessionSamplingParamsPatchSchema
>;
export type StaticLoreLock = v.InferOutput<typeof StaticLoreLockSchema>;
export type SendTurnInput = v.InferOutput<typeof SendTurnInputSchema>;
export type SwipeTurnInput = v.InferOutput<typeof SwipeTurnInputSchema>;
export type ContinueTurnInput = v.InferOutput<typeof ContinueTurnInputSchema>;
export type ImpersonateInput = v.InferOutput<typeof ImpersonateInputSchema>;
export type StopTurnInput = v.InferOutput<typeof StopTurnInputSchema>;
export type SseFrame = v.InferOutput<typeof SseFrameSchema>;
