import * as v from "valibot";
import {
  DocumentCitationRefSchema,
  DocumentCitationUnavailableReasonSchema,
  DocumentSegmentDtoSchema,
} from "./document-contracts.ts";
import { MCP_LIMITS } from "./mcp-contracts.ts";
import {
  PROGRAM_LIMITS,
  ProgramRunRefSchema,
  ProgramRunUnavailableReasonSchema,
} from "./program-contracts.ts";
import { ListToolExecutionsQuerySchema } from "./tool-execution-contracts.ts";
import {
  WORKSPACE_LIMITS,
  WorkspaceDiffRefSchema,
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
  v.strictObject({
    kind: v.literal("workspace_diff"),
    diffRef: WorkspaceDiffRefSchema,
    diffText: v.optional(v.pipe(v.string(), v.maxLength(WORKSPACE_LIMITS.maxDiffBytes))),
    versionChanged: v.boolean(),
    unavailableReason: v.optional(WorkspaceFileUnavailableReasonSchema),
  }),
  v.strictObject({
    kind: v.literal("program_run"),
    runRef: ProgramRunRefSchema,
    outputText: v.optional(v.pipe(v.string(), v.maxLength(PROGRAM_LIMITS.maxOutputBytes + 128))),
    unavailableReason: v.optional(ProgramRunUnavailableReasonSchema),
  }),
  v.strictObject({
    kind: v.literal("document_excerpt"),
    docRef: DocumentCitationRefSchema,
    segments: v.optional(v.array(DocumentSegmentDtoSchema)),
    versionChanged: v.boolean(),
    unavailableReason: v.optional(DocumentCitationUnavailableReasonSchema),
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
  // Human-readable title is independent of the authoritative tool and service identity.
  title: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(96), v.regex(/^[^\p{Cc}\p{Cf}]+$/u))),
  // Present only together, on a source actually projected to this reply.
  // refEnd is the original UTF-16 length, excluding any later continuations.
  refNumber: v.optional(v.pipe(number, v.minValue(1))),
  refEnd: v.optional(v.pipe(number, v.minValue(0))),
  kind: v.picklist(["text", "json", "dice", "unavailable", "workspace_file", "workspace_diff", "program_run", "document_excerpt"]),
  fileRef: v.optional(WorkspaceFileRefSchema),
  diffRef: v.optional(WorkspaceDiffRefSchema),
  runRef: v.optional(ProgramRunRefSchema),
  docRef: v.optional(DocumentCitationRefSchema),
  createdAtMs: number,
  // `saved` indicates a pin, not durability. Retained rows never expire by time.
  saved: v.boolean(), expiresAtMs: v.nullable(number),
});
function isSourceCitationKind(kind: v.InferOutput<typeof ToolResultSummarySchema>["kind"]) {
  return kind === "workspace_file" || kind === "workspace_diff" || kind === "program_run" || kind === "document_excerpt";
}
function validReference(item: v.InferOutput<typeof ToolResultSummarySchema>) {
  const refOk = item.refNumber === undefined ? item.refEnd === undefined :
    item.refEnd !== undefined && item.kind !== "unavailable";
  const fileOk = item.kind === "workspace_file"
    ? item.fileRef !== undefined && item.diffRef === undefined && item.runRef === undefined && item.docRef === undefined && !item.saved
    : item.kind === "workspace_diff"
      ? item.diffRef !== undefined && item.fileRef === undefined && item.runRef === undefined && item.docRef === undefined && !item.saved
      : item.kind === "program_run"
        ? item.runRef !== undefined && item.fileRef === undefined && item.diffRef === undefined && item.docRef === undefined && !item.saved
        : item.kind === "document_excerpt"
          ? item.docRef !== undefined && item.fileRef === undefined && item.diffRef === undefined && item.runRef === undefined && !item.saved
          : item.fileRef === undefined && item.diffRef === undefined && item.runRef === undefined && item.docRef === undefined;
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
export const MAX_OVERVIEW_FILE_CITATIONS = 128;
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
  references.filter(ref => isSourceCitationKind(ref.kind)).length ===
    Math.min(MAX_OVERVIEW_FILE_CITATIONS, visibleResultCount - references.filter(ref => !isSourceCitationKind(ref.kind)).length) &&
  visibleResultCount + attentionCount <= recordCount &&
  pinnedCount === references.filter(ref => ref.saved).length && pinnedCount <= PINNED_TOOL_RESULT_LIMIT &&
  references.filter(ref => !isSourceCitationKind(ref.kind) && !ref.saved).length <= ORDINARY_TOOL_RESULT_LIMIT,
));
export type ToolResultOverview = v.InferOutput<typeof ToolResultOverviewSchema>;
export type ToolResultSummary = v.InferOutput<typeof ToolResultSummarySchema>;
export type ToolResultDetail = v.InferOutput<typeof ToolResultDetailSchema>;
export type ToolResultList = v.InferOutput<typeof ToolResultListSchema>;

export const MAX_BINDING_MESSAGES = 32;
export const MAX_BINDING_PAIRS = 128;
const nodeId = v.pipe(v.string(), v.minLength(1), v.maxLength(128));
const positiveRef = v.pipe(number, v.minValue(1));
export const ResolveToolBindingsInputSchema = v.strictObject({
  messages: v.pipe(v.array(v.strictObject({
    nodeId,
    refNumbers: v.pipe(v.array(positiveRef), v.minLength(1), v.maxLength(MAX_BINDING_PAIRS),
      v.check(ids => new Set(ids).size === ids.length)),
  })), v.minLength(1), v.maxLength(MAX_BINDING_MESSAGES),
    v.check(items => new Set(items.map(item => item.nodeId)).size === items.length &&
      items.reduce((sum, item) => sum + item.refNumbers.length, 0) <= MAX_BINDING_PAIRS)),
});
export type ResolveToolBindingsInput = v.InferOutput<typeof ResolveToolBindingsInputSchema>;

export const ToolResultBindingsSchema = v.pipe(v.strictObject({
  sessionId: v.string(),
  serverNowMs: number,
  bindings: v.pipe(v.array(v.strictObject({
    nodeId,
    // UTF-16 offsets in the citing reply, never in the source reply or expanded markup.
    refEnd: count,
    offsets: v.pipe(v.array(count), v.minLength(1)),
    source: ToolResultSummarySchema,
  })), v.maxLength(MAX_BINDING_PAIRS)),
}), v.check(({ sessionId, bindings }) =>
  new Set(bindings.map(b => JSON.stringify([b.nodeId, b.source.refNumber]))).size === bindings.length &&
  bindings.every(({ source, offsets, refEnd }) => source.sessionId === sessionId &&
    validReference(source) && source.refNumber !== undefined && source.expiresAtMs === null &&
    offsets.every((offset, i) => offset < refEnd && (!i || offset > offsets[i - 1]!))),
));
export type ToolResultBindings = v.InferOutput<typeof ToolResultBindingsSchema>;
