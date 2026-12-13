import * as v from "valibot";
import { MCP_LIMITS } from "./mcp-contracts.ts";
import { ListToolExecutionsQuerySchema } from "./tool-execution-contracts.ts";
import {
  WORKSPACE_LIMITS,
  WorkspaceFileRefSchema,
  WorkspaceFileUnavailableReasonSchema,
} from "./workspace-contracts.ts";

const number = v.pipe(v.number(), v.safeInteger());
const label = v.pipe(v.string(), v.minLength(1), v.maxLength(128), v.regex(/^[^\p{Cc}]+$/u));
export const DiceResultSchema = v.strictObject({
  type: v.literal("dice"), expression: label,
  rolls: v.pipe(v.array(number), v.minLength(1), v.maxLength(100)),
  total: v.optional(number), verdict: v.optional(label),
});
const text = v.pipe(v.string(), v.minLength(1), v.maxLength(MCP_LIMITS.resultBytes));
export const ToolResultContentSchema = v.variant("kind", [
  v.strictObject({ kind: v.literal("text"), text }),
  v.strictObject({ kind: v.literal("json"), text }),
  v.strictObject({ kind: v.literal("dice"), text, dice: DiceResultSchema }),
  v.strictObject({ kind: v.literal("unavailable"), reason: v.picklist(["limit", "unsupported", "hidden"]) }),
  v.strictObject({
    kind: v.literal("workspace_file"),
    fileRef: WorkspaceFileRefSchema,
    text: v.optional(v.pipe(v.string(), v.maxLength(WORKSPACE_LIMITS.maxReadBytes))),
    currentStartLine: v.optional(v.pipe(number, v.minValue(1))),
    currentEndLine: v.optional(v.pipe(number, v.minValue(1))),
    currentTotalLines: v.optional(v.pipe(number, v.minValue(0))),
    versionChanged: v.boolean(),
    unavailableReason: v.optional(WorkspaceFileUnavailableReasonSchema),
  }),
]);
export type ToolResultContent = v.InferOutput<typeof ToolResultContentSchema>;
export const ListToolResultsQuerySchema = v.strictObject({
  cursor: ListToolExecutionsQuerySchema.entries.cursor,
  limit: v.optional(v.pipe(v.string(), v.regex(/^(?:[1-9]|[1-4][0-9]|50)$/), v.toNumber()), "20"),
  q: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(120))),
  saved: v.optional(v.picklist(["true", "false"])),
});
export type ListToolResultsQuery = v.InferInput<typeof ListToolResultsQuerySchema>;
export const SaveToolResultInputSchema = v.strictObject({});
export const ToolResultSummarySchema = v.strictObject({
  executionId: v.string(), sessionId: v.string(), turnId: v.string(), sourceNodeId: v.string(),
  toolId: v.string(), toolDisplayName: v.string(), serviceId: v.string(),
  // Present only together, on a source actually projected to this reply.
  // refEnd is the original UTF-16 length, excluding any later continuations.
  refNumber: v.optional(v.pipe(number, v.minValue(1), v.maxValue(WORKSPACE_LIMITS.maxReplyRefs))),
  refEnd: v.optional(v.pipe(number, v.minValue(0))),
  kind: v.picklist(["text", "json", "dice", "unavailable", "workspace_file"]),
  fileRef: v.optional(WorkspaceFileRefSchema),
  createdAtMs: number,
  // `saved` indicates a pin, not durability. Retained rows never expire by time.
  saved: v.boolean(), expiresAtMs: v.nullable(number),
});
function validReference(item: v.InferOutput<typeof ToolResultSummarySchema>) {
  const refOk = item.refNumber === undefined ? item.refEnd === undefined :
    item.refEnd !== undefined && item.kind !== "unavailable";
  const fileOk = item.kind === "workspace_file"
    ? item.fileRef !== undefined && !item.saved
    : item.fileRef === undefined;
  return refOk && fileOk;
}
export const ToolResultDetailSchema = v.pipe(v.strictObject({
  ...ToolResultSummarySchema.entries, content: ToolResultContentSchema,
}), v.check(item => item.kind === item.content.kind && validReference(item)));
export const ToolResultListSchema = v.strictObject({
  items: v.pipe(v.array(ToolResultSummarySchema), v.maxLength(50), v.check(items => items.every(validReference))),
  nextCursor: v.nullable(v.string()), serverNowMs: number,
});
export const ORDINARY_TOOL_RESULT_LIMIT = 64;
export const PINNED_TOOL_RESULT_LIMIT = 128;
const MAX_OVERVIEW_FILE_CITATIONS = 128;
const count = v.pipe(number, v.minValue(0));
export const ToolResultOverviewSchema = v.pipe(v.strictObject({
  sessionId: v.string(), serverNowMs: number,
  recordCount: count, attentionCount: count, visibleResultCount: count, pinnedCount: count,
  references: v.pipe(
    v.array(ToolResultSummarySchema),
    v.maxLength(ORDINARY_TOOL_RESULT_LIMIT + PINNED_TOOL_RESULT_LIMIT + MAX_OVERVIEW_FILE_CITATIONS),
  ),
}), v.check(({ references, sessionId, visibleResultCount, recordCount, attentionCount, pinnedCount }) =>
  references.every(validReference) &&
  new Set(references.filter(ref => ref.refNumber !== undefined).map(ref => JSON.stringify([ref.sourceNodeId, ref.refNumber]))).size ===
    references.filter(ref => ref.refNumber !== undefined).length &&
  references.every(ref => ref.sessionId === sessionId && ref.kind !== "unavailable" && ref.expiresAtMs === null) &&
  new Set(references.map(ref => ref.executionId)).size === references.length &&
  visibleResultCount === references.length && visibleResultCount + attentionCount <= recordCount &&
  pinnedCount === references.filter(ref => ref.saved).length && pinnedCount <= PINNED_TOOL_RESULT_LIMIT &&
  references.filter(ref => ref.kind !== "workspace_file" && !ref.saved).length <= ORDINARY_TOOL_RESULT_LIMIT,
));
export type ToolResultOverview = v.InferOutput<typeof ToolResultOverviewSchema>;
export type ToolResultSummary = v.InferOutput<typeof ToolResultSummarySchema>;
export type ToolResultDetail = v.InferOutput<typeof ToolResultDetailSchema>;
export type ToolResultList = v.InferOutput<typeof ToolResultListSchema>;
