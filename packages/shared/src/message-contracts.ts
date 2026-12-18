import * as v from "valibot";
import { DocumentAttachmentSchema } from "./document-contracts.ts";
import { ImageAttachmentSchema, ImageSourcesSchema } from "./media-contracts.ts";
import { EmptyCompletionReasonSchema, ExecutionModeSchema } from "./runtime-contracts.ts";
import { SKILL_LIMITS, SkillTraceItemSchema } from "./skill-contracts.ts";
import {
  ArchivistDiagSchema,
  PersistedToolExchangeSchema,
  RetrievedTraceItemSchema,
} from "./tool-contracts.ts";

export const MessageRoleSchema = v.picklist(["system", "user", "assistant"]);

export const Sha256HexSchema = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/));

export const MessageNodeMetadataSchema = v.object({
  imageSources: v.optional(ImageSourcesSchema),
  thinking: v.optional(v.string()),
  modelId: v.optional(v.string()),
  providerId: v.optional(v.string()),
  promptTokens: v.optional(v.nullable(v.number())),
  cacheReadTokens: v.optional(v.nullable(v.number())),
  cacheWriteTokens: v.optional(v.nullable(v.number())),
  reasoningTokens: v.optional(
    v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
  ),
  wirePrefixHash: v.optional(Sha256HexSchema),
  estimatedPromptTokens: v.optional(v.nullable(v.number())),
  completionTokens: v.optional(v.nullable(v.number())),
  finishReason: v.optional(v.string()),
  emptyReason: v.optional(EmptyCompletionReasonSchema),
  executionMode: v.optional(ExecutionModeSchema),
  sceneBrief: v.optional(v.string()),
  usedPrewarmedBrief: v.optional(v.boolean()),
  retrievedTrace: v.optional(
    v.pipe(v.array(RetrievedTraceItemSchema), v.maxLength(10)),
  ),
  toolExchanges: v.optional(
    v.pipe(v.array(PersistedToolExchangeSchema), v.maxLength(4)),
  ),
  archivistDiag: v.optional(ArchivistDiagSchema),
  skillTrace: v.optional(
    v.pipe(v.array(SkillTraceItemSchema), v.maxLength(SKILL_LIMITS.maxTraceItems)),
  ),
});

export const MessageNodeDtoSchema = v.object({
  id: v.string(),
  sessionId: v.string(),
  parentId: v.nullable(v.string()),
  role: MessageRoleSchema,
  content: v.string(),
  attachments: v.optional(v.array(ImageAttachmentSchema)),
  documents: v.optional(v.array(DocumentAttachmentSchema)),
  siblingIndex: v.pipe(v.number(), v.integer(), v.minValue(0)),
  siblingCount: v.pipe(v.number(), v.integer(), v.minValue(1)),
  siblingIds: v.array(v.string()),
  greetingIndex: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
  starred: v.boolean(),
  metadata: MessageNodeMetadataSchema,
  episodeSummary: v.nullable(v.string()),
  memoryExtractedAt: v.nullable(v.number()),
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  createdAtMs: v.number(),
  updatedAtMs: v.number(),
});

export type MessageRole = v.InferOutput<typeof MessageRoleSchema>;
export type MessageNodeMetadata = v.InferOutput<
  typeof MessageNodeMetadataSchema
>;
export type MessageNodeDto = v.InferOutput<typeof MessageNodeDtoSchema>;
