import * as v from "valibot";

export const DOCUMENT_LIMITS = {
  maxBytes: 15 * 1024 * 1024,
  maxPerTurn: 4,
  maxTotalBytesPerTurn: 30 * 1024 * 1024,
  maxPages: 300,
  maxZipEntries: 512,
  maxUncompressedBytes: 25 * 1024 * 1024,
  maxCompressionRatio: 100,
  parseTimeoutMs: 20_000,
  maxExtractedChars: 500_000,
  shortMaxTokens: 4_500,
  shortMaxChars: 14_000,
  turnInlineBudgetTokens: 9_000,
  maxReadRangeUnits: 12,
  maxReadChars: 16_000,
  maxSearchResults: 6,
  maxSearchCallsPerTurn: 6,
  maxReadCallsPerTurn: 8,
  maxRounds: 3,
  maxReplyRefs: 64,
  draftTtlMs: 24 * 60 * 60 * 1000,
} as const;

const safeInt = v.pipe(v.number(), v.safeInteger());
const nonNegInt = v.pipe(safeInt, v.minValue(0));
const posInt = v.pipe(safeInt, v.minValue(1));
const docSha256 = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/));
const docFilename = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(255),
  v.regex(/^[^\p{Cc}]+$/u),
);

export const DocumentIdSchema = v.pipe(
  v.string(),
  v.regex(/^doc_[a-f0-9]{32}$/),
);

export const DocumentIdsSchema = v.pipe(
  v.array(DocumentIdSchema),
  v.maxLength(DOCUMENT_LIMITS.maxPerTurn),
  v.check((ids) => new Set(ids).size === ids.length),
);

export const DocumentFormatSchema = v.picklist([
  "txt",
  "markdown",
  "json",
  "code",
  "pdf",
  "docx",
]);

export const DocumentStatusSchema = v.picklist(["parsing", "ready", "failed"]);

export const DocumentModeSchema = v.picklist(["short", "long"]);

export const DocumentUnitKindSchema = v.picklist(["page", "paragraph"]);

export const DocumentErrorCodeSchema = v.picklist([
  "unsupported_format",
  "oversized",
  "corrupted",
  "encrypted",
  "macro_blocked",
  "scanned_pdf",
  "empty_document",
  "zip_bomb",
  "too_many_pages",
  "parse_timeout",
  "parse_failed",
]);

export const DocumentAttachmentSchema = v.strictObject({
  id: DocumentIdSchema,
  assetId: DocumentIdSchema,
  filename: docFilename,
  format: DocumentFormatSchema,
  bytes: v.pipe(posInt, v.maxValue(DOCUMENT_LIMITS.maxBytes)),
  sha256: docSha256,
  version: posInt,
  status: DocumentStatusSchema,
  mode: v.nullable(DocumentModeSchema),
  unitKind: DocumentUnitKindSchema,
  totalUnits: nonNegInt,
  extractedUnits: nonNegInt,
  extractedChars: nonNegInt,
  estimatedTokens: nonNegInt,
  truncated: v.boolean(),
  errorCode: v.nullable(DocumentErrorCodeSchema),
  errorMessage: v.nullable(v.pipe(v.string(), v.maxLength(300))),
  reused: v.optional(v.boolean()),
  sourceNodeId: v.optional(v.nullable(v.string())),
  createdAtMs: nonNegInt,
});

export const DocumentSegmentDtoSchema = v.strictObject({
  index: posInt,
  unitKind: DocumentUnitKindSchema,
  label: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  text: v.string(),
  charCount: nonNegInt,
});

export const DocumentSegmentsResponseSchema = v.strictObject({
  document: DocumentAttachmentSchema,
  startUnit: posInt,
  endUnit: posInt,
  totalUnits: nonNegInt,
  truncated: v.boolean(),
  segments: v.array(DocumentSegmentDtoSchema),
  serverNowMs: nonNegInt,
});

export const SessionDocumentItemSchema = v.strictObject({
  document: DocumentAttachmentSchema,
  sourceNodeId: v.string(),
  attachedAtMs: nonNegInt,
});

export const SessionDocumentsResponseSchema = v.strictObject({
  sessionId: v.string(),
  documents: v.array(SessionDocumentItemSchema),
  serverNowMs: nonNegInt,
});

export const DocumentCitationUnavailableReasonSchema = v.picklist([
  "deleted",
  "version_changed",
  "unavailable",
]);

export const DocumentCitationRefSchema = v.strictObject({
  documentId: DocumentIdSchema,
  assetId: DocumentIdSchema,
  filename: docFilename,
  format: DocumentFormatSchema,
  sha256: docSha256,
  version: posInt,
  unitKind: DocumentUnitKindSchema,
  startUnit: posInt,
  endUnit: posInt,
  totalUnits: posInt,
  truncated: v.boolean(),
});

export type DocumentId = v.InferOutput<typeof DocumentIdSchema>;
export type DocumentFormat = v.InferOutput<typeof DocumentFormatSchema>;
export type DocumentStatus = v.InferOutput<typeof DocumentStatusSchema>;
export type DocumentMode = v.InferOutput<typeof DocumentModeSchema>;
export type DocumentUnitKind = v.InferOutput<typeof DocumentUnitKindSchema>;
export type DocumentErrorCode = v.InferOutput<typeof DocumentErrorCodeSchema>;
export type DocumentAttachment = v.InferOutput<typeof DocumentAttachmentSchema>;
export type DocumentSegmentDto = v.InferOutput<typeof DocumentSegmentDtoSchema>;
export type DocumentSegmentsResponse = v.InferOutput<
  typeof DocumentSegmentsResponseSchema
>;
export type SessionDocumentItem = v.InferOutput<
  typeof SessionDocumentItemSchema
>;
export type SessionDocumentsResponse = v.InferOutput<
  typeof SessionDocumentsResponseSchema
>;
export type DocumentCitationUnavailableReason = v.InferOutput<
  typeof DocumentCitationUnavailableReasonSchema
>;
export type DocumentCitationRef = v.InferOutput<
  typeof DocumentCitationRefSchema
>;

export const parseDocumentAttachment = (data: unknown): DocumentAttachment =>
  v.parse(DocumentAttachmentSchema, data);

export const parseSessionDocumentsResponse = (
  data: unknown,
): SessionDocumentsResponse => v.parse(SessionDocumentsResponseSchema, data);
