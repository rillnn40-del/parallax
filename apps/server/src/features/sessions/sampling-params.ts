import {
  type SessionSamplingParams,
  type SessionSamplingParamsPatch,
  SessionSamplingParamsSchema,
  type StaticLoreLock,
  StaticLoreLockSchema,
} from "@parallax/shared";
import * as v from "valibot";

const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

interface StoredSamplingParamsRecord {
  readonly params: SessionSamplingParams;
  readonly staticLoreLock?: StaticLoreLock;
  readonly unknownFields?: Readonly<Record<string, unknown>>;
  readonly unparseable?: boolean;
}

export function parseStoredSamplingParamsJson(raw: string): StoredSamplingParamsRecord {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { params: {}, unparseable: true };
    }
    const source = parsed as Record<string, unknown>;
    const schemaEntries: Readonly<Record<string, v.GenericSchema>> =
      SessionSamplingParamsSchema.entries;
    const validCandidates: Record<string, unknown> = {};
    const unknownFields: Record<string, unknown> = {};
    let hasUnknown = false;

    for (const [key, rawValue] of Object.entries(source)) {
      if (key === "staticLoreLock" || FORBIDDEN_JSON_KEYS.has(key)) {
        continue;
      }
      if (Object.hasOwn(schemaEntries, key)) {
        if (rawValue === null || rawValue === undefined) {
          continue;
        }
        const fieldSchema = schemaEntries[key];
        if (!fieldSchema) {
          continue;
        }
        const fieldResult = v.safeParse(fieldSchema, rawValue);
        if (fieldResult.success && fieldResult.output !== undefined) {
          validCandidates[key] = fieldResult.output;
        }
      } else {
        unknownFields[key] = rawValue;
        hasUnknown = true;
      }
    }

    const rawLock = Object.hasOwn(source, "staticLoreLock")
      ? source["staticLoreLock"]
      : undefined;
    const lockResult =
      rawLock !== undefined
        ? v.safeParse(StaticLoreLockSchema, rawLock)
        : null;
    const paramsResult = v.safeParse(SessionSamplingParamsSchema, validCandidates);
    return {
      params: paramsResult.success ? paramsResult.output : {},
      ...(lockResult?.success ? { staticLoreLock: lockResult.output } : {}),
      ...(hasUnknown ? { unknownFields } : {}),
    };
  } catch {
    return { params: {}, unparseable: true };
  }
}

export function serializeStoredSamplingParams(
  params: SessionSamplingParams,
  staticLoreLock?: StaticLoreLock,
  unknownFields?: Readonly<Record<string, unknown>>,
): string {
  const payload: Record<string, unknown> = {
    ...unknownFields,
    ...params,
    ...(staticLoreLock !== undefined ? { staticLoreLock } : {}),
  };
  return JSON.stringify(payload);
}

export function parseSamplingParamsJson(raw: string): SessionSamplingParams {
  return parseStoredSamplingParamsJson(raw).params;
}

function applyClearableNumberParam(
  target: SessionSamplingParams,
  key:
    | "temperature"
    | "topP"
    | "maxTokens"
    | "presencePenalty"
    | "frequencyPenalty"
    | "contextBudgetTokens"
    | "thinkingBudgetTokens",
  value: number | null | undefined,
): void {
  if (value === null) {
    delete target[key];
  } else if (value !== undefined) {
    target[key] = value;
  }
}

export function mergeSamplingParams(
  existing: SessionSamplingParams,
  patch: SessionSamplingParamsPatch,
): SessionSamplingParams {
  const merged: SessionSamplingParams = { ...existing };
  applyClearableNumberParam(merged, "temperature", patch.temperature);
  applyClearableNumberParam(merged, "topP", patch.topP);
  applyClearableNumberParam(merged, "maxTokens", patch.maxTokens);
  applyClearableNumberParam(merged, "presencePenalty", patch.presencePenalty);
  applyClearableNumberParam(merged, "frequencyPenalty", patch.frequencyPenalty);
  applyClearableNumberParam(
    merged,
    "contextBudgetTokens",
    patch.contextBudgetTokens,
  );
  applyClearableNumberParam(
    merged,
    "thinkingBudgetTokens",
    patch.thinkingBudgetTokens,
  );
  if (patch.reasoningEffort === null) {
    delete merged.reasoningEffort;
  } else if (patch.reasoningEffort !== undefined) {
    merged.reasoningEffort = patch.reasoningEffort;
  }
  if (patch.executionMode === null) {
    delete merged.executionMode;
  } else if (patch.executionMode !== undefined) {
    merged.executionMode = patch.executionMode;
  }
  if (patch.toolRetrievalArm === null) {
    delete merged.toolRetrievalArm;
  } else if (patch.toolRetrievalArm !== undefined) {
    merged.toolRetrievalArm = patch.toolRetrievalArm;
  }
  if (patch.toolIncludeStKeywords === null) {
    delete merged.toolIncludeStKeywords;
  } else if (patch.toolIncludeStKeywords !== undefined) {
    merged.toolIncludeStKeywords = patch.toolIncludeStKeywords;
  }
  if (patch.memoryExtractionEnabled !== undefined) {
    merged.memoryExtractionEnabled = patch.memoryExtractionEnabled;
  }
  if (patch.antiGodmodding !== undefined) {
    merged.antiGodmodding = patch.antiGodmodding;
  }
  if (patch.directorsNote !== undefined) {
    merged.directorsNote = patch.directorsNote;
  }
  if (patch.pinnedLoreEntryIds === null) {
    delete merged.pinnedLoreEntryIds;
  } else if (patch.pinnedLoreEntryIds !== undefined) {
    const deduped = Array.from(new Set(patch.pinnedLoreEntryIds));
    if (deduped.length === 0) {
      delete merged.pinnedLoreEntryIds;
    } else {
      merged.pinnedLoreEntryIds = deduped;
    }
  }
  if (patch.mutedLoreEntryIds === null) {
    delete merged.mutedLoreEntryIds;
  } else if (patch.mutedLoreEntryIds !== undefined) {
    const deduped = Array.from(new Set(patch.mutedLoreEntryIds));
    if (deduped.length === 0) {
      delete merged.mutedLoreEntryIds;
    } else {
      merged.mutedLoreEntryIds = deduped;
    }
  }
  return merged;
}
