import * as v from "valibot";

export const ArchivistSourceSlotSchema = v.picklist([
  "director",
  "memory",
  "chat",
]);

export const ToolRetrievalArmSchema = v.picklist([
  "st_keyword",
  "catalog_read",
  "rewritten_hybrid",
  "catalog_plus_search",
]);

export const EpistemicTypeSchema = v.picklist(["fact", "belief", "lie"]);

export const RetrievedTraceRefKindSchema = v.picklist([
  "lorebook",
  "memory",
  "past_turn",
]);

export const RetrievedTraceRefSchema = v.object({
  kind: RetrievedTraceRefKindSchema,
  id: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
  title: v.pipe(v.string(), v.maxLength(160)),
  snippet: v.optional(v.pipe(v.string(), v.maxLength(240))),
  sourceNodeId: v.optional(v.nullable(v.string())),
  epistemicType: v.optional(EpistemicTypeSchema),
  lorebookId: v.optional(v.string()),
});

export const RetrievedNestedToolSchema = v.object({
  toolName: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  query: v.pipe(v.string(), v.maxLength(240)),
  hitCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

export const RetrievalDegradedReasonSchema = v.picklist([
  "no_embedding_slot", "embedding_timeout", "no_indexed_entries",
  "vector_dim_mismatch", "sqlite_vec_unavailable", "sqlite_vec_query_error",
]);
export type RetrievalDegradedReason = v.InferOutput<typeof RetrievalDegradedReasonSchema>;

export const SearchDegradationSchema = v.object({
  memory: v.optional(RetrievalDegradedReasonSchema),
  lorebook: v.optional(RetrievalDegradedReasonSchema),
});
export type SearchDegradation = v.InferOutput<typeof SearchDegradationSchema>;

export const RetrievedTraceItemSchema = v.object({
  degradation: v.optional(SearchDegradationSchema),
  toolName: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  query: v.pipe(v.string(), v.maxLength(240)),
  hitCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  round: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(10)),
  nestedTools: v.optional(
    v.pipe(v.array(RetrievedNestedToolSchema), v.maxLength(8)),
  ),
  refs: v.pipe(v.array(RetrievedTraceRefSchema), v.maxLength(16)),
});

export const ArchivistLookupReasonSchema = v.picklist([
  "ok",
  "skipped_gate",
  "partial_round1",
  "truncated_length",
  "tools_unsupported",
  "timeout",
  "upstream_error",
  "aborted",
]);

export const ArchivistSkipCodeSchema = v.picklist([
  "mode_not_singularity",
  "unsupported_turn_mode",
  "no_remote_provider",
  "no_incremental_assets",
  "short_cold_start",
  "short_reaction_turn",
  "continuation_micro_action",
]);

export const ArchivistDiagSchema = v.object({
  reason: ArchivistLookupReasonSchema,
  skipCode: v.optional(ArchivistSkipCodeSchema),
  sourceSlot: v.optional(ArchivistSourceSlotSchema),
  rounds: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(10)),
  toolCalls: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(64)),
  dossierTokens: v.pipe(v.number(), v.integer(), v.minValue(0)),
  latencyMs: v.pipe(v.number(), v.integer(), v.minValue(0)),
  cacheHit: v.optional(v.boolean()),
});

export const PersistedToolCallSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  arguments: v.record(v.string(), v.unknown()),
  thoughtSignature: v.optional(v.string()),
});

export const PersistedToolResultSchema = v.object({
  toolCallId: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  toolName: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  text: v.string(),
  isError: v.optional(v.boolean()),
  entryIds: v.optional(v.array(v.string())),
  timestamp: v.number(),
});

export const PersistedToolExchangeSchema = v.object({
  api: v.string(),
  provider: v.string(),
  model: v.string(),
  timestamp: v.number(),
  toolCalls: v.pipe(v.array(PersistedToolCallSchema), v.maxLength(16)),
  toolResults: v.pipe(v.array(PersistedToolResultSchema), v.maxLength(16)),
});

export type ToolRetrievalArm = v.InferOutput<typeof ToolRetrievalArmSchema>;
export type PersistedToolCall = v.InferOutput<typeof PersistedToolCallSchema>;
export type PersistedToolResult = v.InferOutput<typeof PersistedToolResultSchema>;
export type PersistedToolExchange = v.InferOutput<
  typeof PersistedToolExchangeSchema
>;
export type ArchivistSourceSlot = v.InferOutput<
  typeof ArchivistSourceSlotSchema
>;
export type ArchivistLookupReason = v.InferOutput<
  typeof ArchivistLookupReasonSchema
>;
export type ArchivistSkipCode = v.InferOutput<typeof ArchivistSkipCodeSchema>;
export type ArchivistDiag = v.InferOutput<typeof ArchivistDiagSchema>;
export type RetrievedTraceRefKind = v.InferOutput<
  typeof RetrievedTraceRefKindSchema
>;
export type RetrievedTraceRef = v.InferOutput<typeof RetrievedTraceRefSchema>;
export type RetrievedNestedTool = v.InferOutput<
  typeof RetrievedNestedToolSchema
>;
export type RetrievedTraceItem = v.InferOutput<typeof RetrievedTraceItemSchema>;
export type EpistemicType = v.InferOutput<typeof EpistemicTypeSchema>;
