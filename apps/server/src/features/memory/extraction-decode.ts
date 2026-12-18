import {
  EpistemicTypeSchema,
  type MemoryCategory,
  MemoryCategorySchema,
  type MemoryHolder,
  MemoryHoldersSchema,
} from "@parallax/shared";
import * as v from "valibot";
import { stripThinkTags } from "../runtime/think-splitter.ts";
import {
  MAX_CONSOLIDATION_OPS_PER_TURN,
  MAX_EXTRA_SUPERSEDE_TARGETS,
  type StagedMemoryOp,
} from "./consolidation.ts";
import { classifyMemoryCategory } from "./extraction-heuristics.ts";
import { clampUnit, parseStrictMemoryHolders } from "./vec-store.ts";

function createDefaultHolders(): MemoryHolder[] {
  return ["*"];
}

const MemoryActionSchema = v.picklist(["add", "update", "supersede", "skip"]);

const ExtractedMemoryOpItemSchema = v.pipe(
  v.object({
    action: v.optional(MemoryActionSchema, "add"),
    targetMemoryId: v.optional(
      v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128)),
    ),
    extraTargetMemoryIds: v.optional(
      v.pipe(
        v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128))),
        v.maxLength(16),
      ),
    ),
    content: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(400)), ""),
    category: v.optional(MemoryCategorySchema, "episodic"),
    salience: v.optional(
      v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1)),
      0.65,
    ),
    epistemicType: v.optional(EpistemicTypeSchema, "fact"),
    holders: v.optional(MemoryHoldersSchema, createDefaultHolders),
  }),
  v.check(
    (item) =>
      item.action === "skip" || stripThinkTags(item.content).trim().length >= 2,
    "Non-skip memory operations require content of at least 2 characters.",
  ),
);

export const ExtractedMemoriesPayloadSchema = v.object({
  memories: v.array(ExtractedMemoryOpItemSchema),
});

export const RawMemoriesEnvelopeSchema = v.object({
  memories: v.array(v.unknown()),
});

const MEMORY_CONTENT_MAX_CHARS = 400;
const MEMORY_TARGET_ID_MAX_CHARS = 128;
const MAX_RAW_MEMORY_ITEMS_SCANNED_MULTIPLIER = 4;

export interface LenientMemoryDecodeResult {
  readonly ops: StagedMemoryOp[];
  readonly skippedMalformedCount: number;
  readonly invalidHoldersCount: number;
  readonly normalizedCategoryCount: number;
  readonly normalizedEpistemicCount: number;
}

function readOptionalMemoryId(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MEMORY_TARGET_ID_MAX_CHARS) {
    return undefined;
  }
  return trimmed;
}

/**
 * Element-by-element lenient decoder for remote consolidation ops.
 * - Unknown `category` falls back to `classifyMemoryCategory(content)` (default `"episodic"`).
 * - Unknown `epistemicType` falls back to `"fact"`.
 * - Out-of-range `salience` is clamped to `[0, 1]`.
 * - Missing/short content or invalid `action` skips only that entry.
 * - `holders` is strictly **fail-closed**: any present invalid value skips the entry
 *   without ever widening visibility to `["*"]`.
 */
export function decodeLenientMemoryOps(
  rawItems: readonly unknown[],
  maxOps = MAX_CONSOLIDATION_OPS_PER_TURN,
): LenientMemoryDecodeResult {
  const safeMaxOps = Math.max(0, Math.floor(maxOps));
  const scanCap = safeMaxOps * MAX_RAW_MEMORY_ITEMS_SCANNED_MULTIPLIER;
  const ops: StagedMemoryOp[] = [];
  let skippedMalformedCount = 0;
  let invalidHoldersCount = 0;
  let normalizedCategoryCount = 0;
  let normalizedEpistemicCount = 0;

  for (const raw of rawItems.slice(0, scanCap)) {
    if (ops.length >= safeMaxOps) {
      break;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      skippedMalformedCount += 1;
      continue;
    }
    const record = raw as Record<string, unknown>;
    let action: "add" | "update" | "supersede" | "skip" = "add";
    if (record.action !== undefined) {
      const parsedAction = v.safeParse(MemoryActionSchema, record.action);
      if (!parsedAction.success) {
        skippedMalformedCount += 1;
        continue;
      }
      action = parsedAction.output;
    }

    const rawSalience =
      typeof record.salience === "number" ? record.salience : 0.65;
    const salience = clampUnit(rawSalience, 0.65);
    const targetMemoryId = readOptionalMemoryId(record.targetMemoryId);

    if (action === "skip") {
      ops.push({
        action: "skip",
        ...(targetMemoryId ? { targetMemoryId } : {}),
        salience,
      });
      continue;
    }

    if (typeof record.content !== "string") {
      skippedMalformedCount += 1;
      continue;
    }
    const content = stripThinkTags(record.content)
      .trim()
      .slice(0, MEMORY_CONTENT_MAX_CHARS)
      .trim();
    if (content.length < 2) {
      skippedMalformedCount += 1;
      continue;
    }

    const holders = parseStrictMemoryHolders(record.holders);
    if (holders === null) {
      skippedMalformedCount += 1;
      invalidHoldersCount += 1;
      continue;
    }

    let category: MemoryCategory = "episodic";
    if (record.category !== undefined) {
      const parsedCategory = v.safeParse(MemoryCategorySchema, record.category);
      if (parsedCategory.success) {
        category = parsedCategory.output;
      } else {
        category = classifyMemoryCategory(content);
        normalizedCategoryCount += 1;
      }
    }

    let epistemicType: "fact" | "belief" | "lie" = "fact";
    if (record.epistemicType !== undefined) {
      const parsedEpistemic = v.safeParse(
        EpistemicTypeSchema,
        record.epistemicType,
      );
      if (parsedEpistemic.success) {
        epistemicType = parsedEpistemic.output;
      } else {
        epistemicType = "fact";
        normalizedEpistemicCount += 1;
      }
    }

    if (action === "update" || action === "supersede") {
      const primaryTarget = targetMemoryId ?? "";
      const extraTargets: string[] = [];
      const seenExtra = new Set<string>(primaryTarget ? [primaryTarget] : []);
      if (Array.isArray(record.extraTargetMemoryIds)) {
        for (const rawId of record.extraTargetMemoryIds.slice(0, 16)) {
          const cleanId = readOptionalMemoryId(rawId);
          if (!cleanId || seenExtra.has(cleanId)) {
            continue;
          }
          seenExtra.add(cleanId);
          extraTargets.push(cleanId);
          if (extraTargets.length >= MAX_EXTRA_SUPERSEDE_TARGETS) {
            break;
          }
        }
      }
      ops.push({
        action,
        targetMemoryId: primaryTarget,
        ...(extraTargets.length > 0 ? { extraTargetMemoryIds: extraTargets } : {}),
        content,
        category,
        salience,
        epistemicType,
        holders,
      });
    } else {
      ops.push({
        action: "add",
        content,
        category,
        salience,
        epistemicType,
        holders,
      });
    }
  }

  return {
    ops,
    skippedMalformedCount,
    invalidHoldersCount,
    normalizedCategoryCount,
    normalizedEpistemicCount,
  };
}
