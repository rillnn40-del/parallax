import * as v from "valibot";

export const SKILL_LIMITS = {
  maxFileBytes: 65_536,
  maxReadChars: 12_000,
  maxPreviewChars: 32_000,
  maxCatalogSkills: 32,
  maxCatalogChars: 2_400,
  maxTurnReadCalls: 3,
  maxExplicitPerTurn: 2,
  maxExplicitTotalChars: 16_000,
  maxExtraDirs: 8,
  maxReferences: 24,
  maxNameChars: 80,
  maxTitleChars: 80,
  maxDescriptionChars: 200,
  maxTags: 8,
  maxTagChars: 32,
  maxIdChars: 160,
  maxRefPathChars: 240,
  maxTraceItems: 6,
} as const;

export const SkillIdSchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(SKILL_LIMITS.maxIdChars),
);

export const SkillSourceSchema = v.picklist(["builtin", "local"]);

export const SkillSessionChoiceSchema = v.picklist([
  "inherit",
  "enabled",
  "disabled",
]);

export const SkillEffectiveReasonSchema = v.picklist([
  "enabled",
  "global_disabled",
  "session_disabled",
  "profile_default_off",
]);

const SkillAssistantProfileSchema = v.picklist([
  "rp",
  "character_assistant",
  "general",
]);

export const SkillReferenceSummarySchema = v.strictObject({
  path: v.pipe(v.string(), v.minLength(1), v.maxLength(SKILL_LIMITS.maxRefPathChars)),
  sizeBytes: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

export const SkillSummaryDtoSchema = v.strictObject({
  id: SkillIdSchema,
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(SKILL_LIMITS.maxNameChars)),
  title: v.pipe(v.string(), v.minLength(1), v.maxLength(SKILL_LIMITS.maxTitleChars)),
  description: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(SKILL_LIMITS.maxDescriptionChars),
  ),
  tags: v.pipe(
    v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(SKILL_LIMITS.maxTagChars))),
    v.maxLength(SKILL_LIMITS.maxTags),
  ),
  source: SkillSourceSchema,
  sourceLabel: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
  sourceDir: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(512))),
  readOnly: v.boolean(),
  globalEnabled: v.boolean(),
  referenceCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  references: v.pipe(v.array(SkillReferenceSummarySchema), v.maxLength(SKILL_LIMITS.maxReferences)),
  sizeBytes: v.pipe(v.number(), v.integer(), v.minValue(0)),
  updatedAtMs: v.number(),
});

export const SkillScanIssueDtoSchema = v.strictObject({
  source: SkillSourceSchema,
  entryName: v.pipe(v.string(), v.minLength(1), v.maxLength(160)),
  reason: v.pipe(v.string(), v.minLength(1), v.maxLength(240)),
});

export const SkillListResponseSchema = v.strictObject({
  skills: v.array(SkillSummaryDtoSchema),
  issues: v.array(SkillScanIssueDtoSchema),
  defaultLocalDir: v.string(),
  extraDirs: v.pipe(
    v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(512))),
    v.maxLength(SKILL_LIMITS.maxExtraDirs),
  ),
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  serverNowMs: v.number(),
});

export const SkillDetailResponseSchema = v.strictObject({
  skill: SkillSummaryDtoSchema,
  activePath: v.pipe(v.string(), v.minLength(1), v.maxLength(SKILL_LIMITS.maxRefPathChars)),
  content: v.string(),
  truncated: v.boolean(),
  serverNowMs: v.number(),
});

export const UpdateSkillGlobalInputSchema = v.strictObject({
  enabled: v.boolean(),
});

export const UpdateSkillSettingsInputSchema = v.strictObject({
  extraDirs: v.pipe(
    v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(512))),
    v.maxLength(SKILL_LIMITS.maxExtraDirs),
  ),
  expectedVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
});

export const SessionSkillDtoSchema = v.strictObject({
  id: SkillIdSchema,
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(SKILL_LIMITS.maxNameChars)),
  title: v.pipe(v.string(), v.minLength(1), v.maxLength(SKILL_LIMITS.maxTitleChars)),
  description: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(SKILL_LIMITS.maxDescriptionChars),
  ),
  tags: v.pipe(
    v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(SKILL_LIMITS.maxTagChars))),
    v.maxLength(SKILL_LIMITS.maxTags),
  ),
  source: SkillSourceSchema,
  readOnly: v.boolean(),
  globalEnabled: v.boolean(),
  choice: SkillSessionChoiceSchema,
  effectiveEnabled: v.boolean(),
  reason: SkillEffectiveReasonSchema,
  referenceCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

export const SessionSkillsResponseSchema = v.strictObject({
  sessionId: v.string(),
  assistantProfile: SkillAssistantProfileSchema,
  skills: v.array(SessionSkillDtoSchema),
  serverNowMs: v.number(),
});

export const UpdateSessionSkillsInputSchema = v.strictObject({
  choices: v.pipe(
    v.array(
      v.strictObject({
        skillId: SkillIdSchema,
        choice: SkillSessionChoiceSchema,
      }),
    ),
    v.minLength(1),
    v.maxLength(64),
  ),
});

export const SkillTraceItemSchema = v.strictObject({
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(SKILL_LIMITS.maxNameChars)),
  title: v.pipe(v.string(), v.minLength(1), v.maxLength(SKILL_LIMITS.maxTitleChars)),
  source: SkillSourceSchema,
  mode: v.picklist(["auto", "explicit"]),
  reference: v.optional(
    v.pipe(v.string(), v.minLength(1), v.maxLength(SKILL_LIMITS.maxRefPathChars)),
  ),
});

export const TurnSkillIdListSchema = v.pipe(
  v.array(SkillIdSchema),
  v.maxLength(SKILL_LIMITS.maxExplicitPerTurn),
  v.transform((items): string[] => Array.from(new Set(items))),
);

export type SkillSource = v.InferOutput<typeof SkillSourceSchema>;
export type SkillSessionChoice = v.InferOutput<typeof SkillSessionChoiceSchema>;
export type SkillEffectiveReason = v.InferOutput<typeof SkillEffectiveReasonSchema>;
export type SkillReferenceSummary = v.InferOutput<typeof SkillReferenceSummarySchema>;
export type SkillSummaryDto = v.InferOutput<typeof SkillSummaryDtoSchema>;
export type SkillScanIssueDto = v.InferOutput<typeof SkillScanIssueDtoSchema>;
export type SkillListResponse = v.InferOutput<typeof SkillListResponseSchema>;
export type SkillDetailResponse = v.InferOutput<typeof SkillDetailResponseSchema>;
export type UpdateSkillGlobalInput = v.InferOutput<typeof UpdateSkillGlobalInputSchema>;
export type UpdateSkillSettingsInput = v.InferOutput<typeof UpdateSkillSettingsInputSchema>;
export type SessionSkillDto = v.InferOutput<typeof SessionSkillDtoSchema>;
export type SessionSkillsResponse = v.InferOutput<typeof SessionSkillsResponseSchema>;
export type UpdateSessionSkillsInput = v.InferOutput<typeof UpdateSessionSkillsInputSchema>;
export type SkillTraceItem = v.InferOutput<typeof SkillTraceItemSchema>;
