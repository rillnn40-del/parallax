import * as v from "valibot";

const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const tokens = {
  input: count, cacheRead: count, cacheWrite: count, output: count, reasoning: count,
  totalTokens: count, estimatedTokens: count,
};
export const UsageRangeSchema = v.picklist(["today", "7d", "30d"]);
export const UsageQuerySchema = v.strictObject({ range: v.optional(UsageRangeSchema, "7d") });
export const GenerationUsageSchema = v.object({
  ...tokens,
  turnId: v.string(), modelId: v.string(), providerId: v.string(),
  mode: v.picklist(["turn", "swipe", "continue", "impersonate"]),
  status: v.picklist(["completed", "aborted", "failed"]),
  source: v.picklist(["reported", "estimated"]),
  steps: count, createdAtMs: count,
});
export const ReplyUsageSchema = v.object({
  items: v.array(GenerationUsageSchema), nextCursor: v.nullable(count),
});
const aggregate = { ...tokens, generations: count };
const breakdown = { ...aggregate, id: v.string(), name: v.string() };
export const UsageSummarySchema = v.object({
  range: UsageRangeSchema, serverNowMs: count, nextChangeMs: count,
  total: v.object(aggregate),
  speech: v.object({ jobs: count, seconds: v.pipe(v.number(), v.finite(), v.minValue(0)) }),
  buckets: v.array(v.object({ ...aggregate, label: v.string(), current: v.boolean(), future: v.boolean() })),
  models: v.array(v.object({ ...breakdown, providerId: v.string(), providerName: v.nullable(v.string()) })),
  sessions: v.array(v.object({ ...breakdown, models: v.array(v.string()) })),
});
export type GenerationUsage = v.InferOutput<typeof GenerationUsageSchema>;
export type UsageRange = v.InferOutput<typeof UsageRangeSchema>;
export type ReplyUsage = v.InferOutput<typeof ReplyUsageSchema>;
export type UsageSummary = v.InferOutput<typeof UsageSummarySchema>;
export type UsageTotals = UsageSummary["total"];
