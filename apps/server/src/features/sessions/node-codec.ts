import { type MessageNodeDto, type MessageNodeMetadata, MessageNodeMetadataSchema,
  type MessageRole, type WorldStateSnapshot, WorldStateSnapshotSchema } from "@parallax/shared";
import * as v from "valibot";

export interface MessageNodeRow {
  id: string;
  session_id: string;
  parent_id: string | null;
  role: MessageRole;
  content: string;
  sibling_index: number;
  greeting_index: number | null;
  starred: number;
  metadata_json: string;
  state_snapshot_json: string | null;
  episode_summary: string | null;
  memory_extracted_at: number | null;
  version: number;
  created_at_ms: number;
  updated_at_ms: number;
}

export function parseMessageNodeMetadataJson(raw: string): MessageNodeMetadata {
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = v.safeParse(MessageNodeMetadataSchema, parsed);
    return result.success ? result.output : {};
  } catch {
    return {};
  }
}

export function parseWorldStateSnapshotJson(
  raw: string | null | undefined,
): WorldStateSnapshot | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = v.safeParse(WorldStateSnapshotSchema, parsed);
    return result.success ? result.output : null;
  } catch {
    return null;
  }
}

export function mergeMessageNodeMetadata(
  existing: MessageNodeMetadata,
  patch?: Partial<MessageNodeMetadata>,
): MessageNodeMetadata {
  if (!patch) {
    return existing;
  }
  const merged: MessageNodeMetadata = { ...existing };
  if (patch.imageSources) merged.imageSources = patch.imageSources;
  if (patch.thinking !== undefined) {
    merged.thinking = patch.thinking;
  }
  if (patch.modelId !== undefined) {
    merged.modelId = patch.modelId;
  }
  if (patch.providerId !== undefined) {
    merged.providerId = patch.providerId;
  }
  if (patch.promptTokens !== undefined) {
    merged.promptTokens = patch.promptTokens;
  }
  if (patch.cacheReadTokens !== undefined) {
    merged.cacheReadTokens = patch.cacheReadTokens;
  }
  if (patch.cacheWriteTokens !== undefined) {
    merged.cacheWriteTokens = patch.cacheWriteTokens;
  }
  if (patch.reasoningTokens !== undefined) {
    merged.reasoningTokens = patch.reasoningTokens;
  }
  if (patch.wirePrefixHash !== undefined) {
    merged.wirePrefixHash = patch.wirePrefixHash;
  }
  if (patch.estimatedPromptTokens !== undefined) {
    merged.estimatedPromptTokens = patch.estimatedPromptTokens;
  }
  if (patch.completionTokens !== undefined) {
    merged.completionTokens = patch.completionTokens;
  }
  if (patch.finishReason !== undefined) {
    merged.finishReason = patch.finishReason;
  }
  if ("emptyReason" in patch) {
    if (patch.emptyReason === undefined) {
      delete merged.emptyReason;
    } else {
      merged.emptyReason = patch.emptyReason;
    }
  }
  if (patch.executionMode !== undefined) {
    merged.executionMode = patch.executionMode;
  }
  if (patch.sceneBrief !== undefined) {
    merged.sceneBrief = patch.sceneBrief;
  }
  if (patch.usedPrewarmedBrief !== undefined) {
    merged.usedPrewarmedBrief = patch.usedPrewarmedBrief;
  }
  if (patch.retrievedTrace !== undefined) {
    merged.retrievedTrace = patch.retrievedTrace;
  }
  return merged;
}

export function messageNodeRowToDto(
  row: MessageNodeRow,
  siblingIds: string[],
): MessageNodeDto {
  const normalizedSiblings = siblingIds.length > 0 ? siblingIds : [row.id];
  const foundIndex = normalizedSiblings.indexOf(row.id);
  return {
    id: row.id,
    sessionId: row.session_id,
    parentId: row.parent_id,
    role: row.role,
    content: row.content,
    siblingIndex: foundIndex >= 0 ? foundIndex : 0,
    siblingCount: normalizedSiblings.length,
    siblingIds: normalizedSiblings,
    greetingIndex: row.greeting_index,
    starred: row.starred === 1,
    metadata: parseMessageNodeMetadataJson(row.metadata_json),
    episodeSummary: row.episode_summary,
    memoryExtractedAt: row.memory_extracted_at,
    version: row.version,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}
