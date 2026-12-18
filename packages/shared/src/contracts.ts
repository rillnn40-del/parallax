import * as v from "valibot";
import { ImageDescriptionSchema } from "./media-contracts.ts";
export * from "./media-contracts.ts";
export * from "./document-contracts.ts";
export * from "./image-job-contracts.ts";
export * from "./speech-contracts.ts";
import { GenerationUsageSchema } from "./usage-contracts.ts";
import {
  MessageNodeDtoSchema,
  MessageNodeMetadataSchema,
  MessageRoleSchema,
  Sha256HexSchema,
} from "./message-contracts.ts";
import { SessionSamplingParamsPatchSchema, SessionSamplingParamsSchema } from "./runtime-contracts.ts";
import { ArchivistSourceSlotSchema, EpistemicTypeSchema, RetrievedTraceRefSchema, RetrievalDegradedReasonSchema, SearchDegradationSchema } from "./tool-contracts.ts";

export * from "./runtime-contracts.ts";
export * from "./tool-contracts.ts";
export * from "./tool-policy-contracts.ts";
export * from "./tool-execution-contracts.ts";
export * from "./tool-result-contracts.ts";
export * from "./mcp-contracts.ts";
export * from "./workspace-contracts.ts";
export * from "./skill-contracts.ts";
export {
  type MessageNodeDto,
  type MessageNodeMetadata,
  type MessageRole,
  MessageNodeDtoSchema,
  MessageNodeMetadataSchema,
  MessageRoleSchema,
} from "./message-contracts.ts";

export const MAX_CHARACTER_CARD_BYTES = 20 * 1024 * 1024;
export const MAX_LOREBOOK_IMPORT_BYTES = 5 * 1024 * 1024;

const FiniteCoordSchema = v.pipe(
  v.number(),
  v.finite("3D coordinate must be a finite number"),
  v.minValue(-1),
  v.maxValue(1),
);

export const Position3dSchema = v.tuple([
  FiniteCoordSchema,
  FiniteCoordSchema,
  FiniteCoordSchema,
]);

export const ApiErrorEnvelopeSchema = v.object({
  error: v.object({
    code: v.string(),
    message: v.string(),
    requestId: v.string(),
  }),
  serverNowMs: v.number(),
});

export const HealthResponseSchema = v.object({
  status: v.literal("ok"),
  version: v.string(),
  devMode: v.boolean(),
  serverNowMs: v.number(),
});

export const ModelSlotSchema = v.picklist([
  "chat",
  "director",
  "memory",
  "embedding",
  "rerank",
  "image",
  "tts",
]);

export const ProviderKindSchema = v.picklist([
  "openai-compatible",
  "anthropic",
  "google",
  "faux",
]);

export const ProbeKindSchema = v.picklist(["auto", "chat", "embedding", "image", "tts"]);

export const PROVIDER_SLOT_CAPABILITIES: Readonly<
  Record<ProviderKind, readonly ModelSlot[]>
> = {
  "openai-compatible": ["chat", "director", "memory", "embedding", "rerank", "image", "tts"],
  anthropic: ["chat", "director", "memory"],
  google: ["chat", "director", "memory", "embedding"],
  faux: ["chat", "director", "memory", "embedding", "rerank"],
};

export function isProviderKindSupportedForSlot(
  kind: ProviderKind,
  slot: ModelSlot,
): boolean {
  return PROVIDER_SLOT_CAPABILITIES[kind].includes(slot);
}

export function getSlotUnsupportedReason(
  kind: ProviderKind,
  slot: ModelSlot,
): string | null {
  if (isProviderKindSupportedForSlot(kind, slot)) {
    return null;
  }
  if (kind === "anthropic" && slot === "embedding") {
    return "Anthropic 协议暂不支持语义向量接口";
  }
  if (slot === "tts") return "语音合成仅支持 OpenAI 兼容语音接口";
  if (slot === "image") {
    return "场景插画仅支持 OpenAI 兼容图片接口";
  }
  if (slot === "rerank") {
    return "仅 OpenAI 兼容或本地调试端点支持重排接口";
  }
  return "当前协议暂不支持该功能槽位";
}

export const ProviderProfileDtoSchema = v.object({
  id: v.string(),
  name: v.string(),
  kind: ProviderKindSchema,
  baseUrl: v.string(),
  apiKeyMask: v.string(),
  hasApiKey: v.boolean(),
  defaultModel: v.string(),
  useOutboundProxy: v.boolean(),
  isBuiltin: v.boolean(),
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  createdAtMs: v.number(),
  updatedAtMs: v.number(),
});

export const CreateProviderInputSchema = v.object({
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
  kind: ProviderKindSchema,
  baseUrl: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(512)),
  apiKey: v.optional(v.pipe(v.string(), v.maxLength(4096)), ""),
  defaultModel: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(160)), ""),
  useOutboundProxy: v.optional(v.boolean(), false),
});

export const UpdateProviderInputSchema = v.pipe(
  v.strictObject({
    name: v.optional(
      v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
    ),
    kind: v.optional(ProviderKindSchema),
    baseUrl: v.optional(
      v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(512)),
    ),
    apiKey: v.optional(v.pipe(v.string(), v.maxLength(4096))),
    defaultModel: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(160))),
    useOutboundProxy: v.optional(v.boolean()),
    expectedVersion: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  }),
  v.check(
    (val) =>
      Object.entries(val).some(
        ([k, value]) => k !== "expectedVersion" && value !== undefined,
      ),
    "At least one updatable field must be provided.",
  ),
);

export const EffectiveArchivistSlotSchema = v.object({
  sourceSlot: ArchivistSourceSlotSchema,
  providerId: v.string(),
  modelId: v.string(),
  isFallback: v.boolean(),
});

export const ModelSlotBindingDtoSchema = v.object({
  slot: ModelSlotSchema,
  providerId: v.nullable(v.string()),
  modelId: v.string(),
  updatedAtMs: v.number(),
  effectiveArchivistSlot: v.optional(v.nullable(EffectiveArchivistSlotSchema)),
});

export const UpdateModelSlotInputSchema = v.strictObject({
  providerId: v.nullable(v.string()),
  modelId: v.pipe(v.string(), v.trim(), v.maxLength(160)),
});

export const ProbeProviderInputSchema = v.object({
  providerId: v.optional(v.string()),
  kind: v.optional(ProviderKindSchema),
  baseUrl: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(512))),
  apiKey: v.optional(v.pipe(v.string(), v.maxLength(4096))),
  modelId: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(160))),
  probeKind: v.optional(ProbeKindSchema),
  useOutboundProxy: v.optional(v.boolean()),
});

export const ProbeProviderResponseSchema = v.object({
  ok: v.boolean(),
  latencyMs: v.number(),
  statusCode: v.nullable(v.number()),
  models: v.array(v.string()),
  detail: v.string(),
  serverNowMs: v.number(),
});

export const DEFAULT_CONTEXT_BUDGET_TOKENS = 65_536;
export const DEFAULT_MAX_TOKENS = 12_288;

export function expandNameMacros(
  text: string,
  charName: string,
  userName: string,
): string {
  if (text.length === 0 || (!text.includes("{{") && !text.includes("<"))) {
    return text;
  }
  return text.replace(
    /\{\{(char|user)\}\}|<(char|user)>/gi,
    (
      _match,
      braceToken: string | undefined,
      angleToken: string | undefined,
    ) => {
      const token = (braceToken ?? angleToken ?? "").toLowerCase();
      return token === "char" ? charName : userName;
    },
  );
}

export const SelectiveLogicSchema = v.picklist([0, 1, 2, 3]);

export const LorebookEntryDepthSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(0),
  v.maxValue(999),
);

const MAX_IGNORED_PHRASES = 64;
const IgnoredPhrasesSchema = v.pipe(
  v.array(v.pipe(v.string(), v.regex(/^\p{Script=Han}{2,16}$/u))),
  v.maxLength(MAX_IGNORED_PHRASES),
);

export function isValidIgnoredPhrases(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_IGNORED_PHRASES &&
    v.is(IgnoredPhrasesSchema, value);
}

export const EmbeddedBookEntrySchema = v.object({
  uid: v.string(),
  name: v.string(),
  keys: v.array(v.string()),
  secondaryKeys: v.array(v.string()),
  ignoredPhrases: v.optional(IgnoredPhrasesSchema),
  content: v.string(),
  enabled: v.boolean(),
  constant: v.boolean(),
  selective: v.boolean(),
  selectiveLogic: v.optional(SelectiveLogicSchema, 0),
  useRegex: v.boolean(),
  caseSensitive: v.boolean(),
  matchWholeWords: v.optional(v.boolean(), false),
  preventRecursion: v.optional(v.boolean(), false),
  excludeRecursion: v.optional(v.boolean(), false),
  insertionOrder: v.number(),
  position: v.string(),
  depth: v.optional(v.nullable(LorebookEntryDepthSchema), null),
  sticky: v.number(),
});

export const EmbeddedCharacterBookSchema = v.object({
  name: v.string(),
  description: v.string(),
  scanDepth: v.nullable(v.number()),
  tokenBudget: v.nullable(v.number()),
  recursiveScanning: v.boolean(),
  entries: v.array(EmbeddedBookEntrySchema),
});

export const CharacterSpecVersionSchema = v.picklist(["v1", "v2", "v3"]);

export const CharacterDtoSchema = v.object({
  id: v.string(),
  name: v.string(),
  description: v.string(),
  personality: v.string(),
  scenario: v.string(),
  firstMes: v.string(),
  alternateGreetings: v.array(v.string()),
  mesExample: v.string(),
  creatorNotes: v.string(),
  systemPrompt: v.string(),
  postHistoryInstructions: v.string(),
  tags: v.array(v.string()),
  creator: v.string(),
  characterVersion: v.string(),
  specVersion: CharacterSpecVersionSchema,
  hasAvatar: v.boolean(),
  avatarUrl: v.nullable(v.string()),
  embeddedBookEntryCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  embeddedBook: v.nullable(EmbeddedCharacterBookSchema),
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  createdAtMs: v.number(),
  updatedAtMs: v.number(),
});

export const CreateCharacterInputSchema = v.object({
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120)),
  description: v.optional(v.pipe(v.string(), v.maxLength(200_000)), ""),
  personality: v.optional(v.pipe(v.string(), v.maxLength(200_000)), ""),
  scenario: v.optional(v.pipe(v.string(), v.maxLength(200_000)), ""),
  firstMes: v.optional(v.pipe(v.string(), v.maxLength(200_000)), ""),
  alternateGreetings: v.optional(
    v.pipe(v.array(v.pipe(v.string(), v.maxLength(100_000))), v.maxLength(50)),
    [],
  ),
  mesExample: v.optional(v.pipe(v.string(), v.maxLength(200_000)), ""),
  creatorNotes: v.optional(v.pipe(v.string(), v.maxLength(200_000)), ""),
  systemPrompt: v.optional(v.pipe(v.string(), v.maxLength(200_000)), ""),
  postHistoryInstructions: v.optional(
    v.pipe(v.string(), v.maxLength(200_000)),
    "",
  ),
  tags: v.optional(
    v.pipe(v.array(v.pipe(v.string(), v.maxLength(120))), v.maxLength(100)),
    [],
  ),
  creator: v.optional(v.string(), ""),
  characterVersion: v.optional(v.string(), ""),
});

export const UpdateCharacterInputSchema = v.pipe(
  v.strictObject({
    name: v.optional(
      v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120)),
    ),
    description: v.optional(v.pipe(v.string(), v.maxLength(200_000))),
    personality: v.optional(v.pipe(v.string(), v.maxLength(200_000))),
    scenario: v.optional(v.pipe(v.string(), v.maxLength(200_000))),
    firstMes: v.optional(v.pipe(v.string(), v.maxLength(200_000))),
    alternateGreetings: v.optional(
      v.pipe(v.array(v.pipe(v.string(), v.maxLength(100_000))), v.maxLength(50)),
    ),
    mesExample: v.optional(v.pipe(v.string(), v.maxLength(200_000))),
    creatorNotes: v.optional(v.pipe(v.string(), v.maxLength(200_000))),
    systemPrompt: v.optional(v.pipe(v.string(), v.maxLength(200_000))),
    postHistoryInstructions: v.optional(
      v.pipe(v.string(), v.maxLength(200_000)),
    ),
    tags: v.optional(
      v.pipe(v.array(v.pipe(v.string(), v.maxLength(120))), v.maxLength(100)),
    ),
    creator: v.optional(v.string()),
    characterVersion: v.optional(v.string()),
    expectedVersion: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  }),
  v.check(
    (val) =>
      Object.entries(val).some(
        ([k, value]) => k !== "expectedVersion" && value !== undefined,
      ),
    "At least one updatable field must be provided.",
  ),
);

export const UserPersonaDtoSchema = v.object({
  id: v.string(),
  name: v.string(),
  description: v.string(),
  isDefault: v.boolean(),
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  createdAtMs: v.number(),
  updatedAtMs: v.number(),
});

export const CreatePersonaInputSchema = v.object({
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
  description: v.optional(v.pipe(v.string(), v.maxLength(16_000)), ""),
  isDefault: v.optional(v.boolean(), false),
});

export const UpdatePersonaInputSchema = v.pipe(
  v.strictObject({
    name: v.optional(
      v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
    ),
    description: v.optional(v.pipe(v.string(), v.maxLength(16_000))),
    isDefault: v.optional(v.boolean()),
    expectedVersion: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  }),
  v.check(
    (val) =>
      Object.entries(val).some(
        ([k, value]) => k !== "expectedVersion" && value !== undefined,
      ),
    "At least one updatable field must be provided.",
  ),
);

export const ChekhovStageSchema = v.picklist([
  "planted",
  "simmering",
  "primed",
  "fired",
]);

export const ChekhovGunSchema = v.object({
  id: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
  title: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(160)),
  description: v.optional(v.pipe(v.string(), v.maxLength(500)), ""),
  stage: ChekhovStageSchema,
  plantedAtNodeId: v.optional(v.nullable(v.string()), null),
  updatedAtMs: v.optional(v.pipe(v.number(), v.finite())),
});

export const WorldStateSnapshotSchema = v.object({
  worldTick: v.pipe(v.string(), v.maxLength(1000)),
  tension: v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1)),
  chekhovGuns: v.pipe(v.array(ChekhovGunSchema), v.maxLength(8)),
  prewarmedBrief: v.nullable(v.pipe(v.string(), v.maxLength(8000))),
  updatedAtMs: v.pipe(v.number(), v.finite()),
});

const characterProfiles = ["rp", "character_assistant"] as const;
export const AssistantProfileSchema = v.picklist([...characterProfiles, "general"]);
export type AssistantProfile = v.InferOutput<typeof AssistantProfileSchema>;

export const SessionSummaryDtoSchema = v.object({
  // Missing only on pre-0014 exports and older clients. Live sessions always emit a profile.
  assistantProfile: v.optional(AssistantProfileSchema),
  id: v.string(),
  characterId: v.string(),
  personaId: v.nullable(v.string()),
  title: v.string(),
  activeLeafId: v.nullable(v.string()),
  samplingParams: SessionSamplingParamsSchema,
  loopCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  messageCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  createdAtMs: v.number(),
  updatedAtMs: v.number(),
});

export const SessionDetailDtoSchema = v.object({
  hasImageJobs: v.optional(v.boolean()),
  session: SessionSummaryDtoSchema,
  ancestry: v.array(MessageNodeDtoSchema),
  latestUsage: v.optional(v.record(v.string(), GenerationUsageSchema)),
  activeLeafHasChildren: v.optional(v.boolean()),
  activeWorldSnapshot: v.nullable(WorldStateSnapshotSchema),
  sleepPending: v.boolean(),
  serverNowMs: v.number(),
});

export const DeleteMessageNodeResponseSchema = v.object({
  session: SessionSummaryDtoSchema,
  ancestry: v.array(MessageNodeDtoSchema),
  deletedNodeIds: v.array(v.string()),
  serverNowMs: v.number(),
});

const sessionCreationFields = {
  title: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(160))),
  samplingParams: v.optional(SessionSamplingParamsSchema),
};
const sessionCharacterId = v.pipe(v.string(), v.minLength(1));

export const CreateSessionInputSchema = v.union([
  v.object({
    ...sessionCreationFields,
    assistantProfile: v.optional(v.picklist(characterProfiles)),
    characterId: sessionCharacterId,
    personaId: v.optional(v.nullable(v.string())),
    greetingIndex: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 0),
  }),
  v.object({
    ...sessionCreationFields,
    assistantProfile: v.literal("general"),
    characterId: v.optional(sessionCharacterId), // Ignored: the server owns the neutral identity.
    personaId: v.optional(v.null()),
    greetingIndex: v.optional(v.literal(0)),
  }),
]);

export const UpdateSessionInputSchema = v.pipe(
  v.strictObject({
    title: v.optional(
      v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(160)),
    ),
    personaId: v.optional(v.nullable(v.string())),
    samplingParams: v.optional(SessionSamplingParamsPatchSchema),
    expectedVersion: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  }),
  v.check(
    (val) =>
      Object.entries(val).some(
        ([k, value]) => k !== "expectedVersion" && value !== undefined,
      ),
    "At least one updatable field must be provided.",
  ),
);

export const SelectBranchInputSchema = v.object({
  nodeId: v.pipe(v.string(), v.minLength(1)),
});

export const SwitchGreetingInputSchema = v.object({
  greetingIndex: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

export const EditMessageNodeInputSchema = v.object({
  content: v.pipe(v.string(), v.minLength(1), v.maxLength(100_000)),
  expectedVersion: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
});

export const StarMessageNodeInputSchema = v.object({
  starred: v.boolean(),
});

export const ForkSessionInputSchema = v.object({
  fromNodeId: v.pipe(v.string(), v.minLength(1)),
  title: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(160))),
});

export const LoopForkSessionInputSchema = v.object({
  fromNodeId: v.pipe(v.string(), v.minLength(1)),
  title: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(160))),
});

export const LorebookEntryDtoSchema = v.object({
  id: v.string(),
  lorebookId: v.string(),
  uid: v.string(),
  name: v.string(),
  keys: v.array(v.string()),
  secondaryKeys: v.array(v.string()),
  ignoredPhrases: v.optional(IgnoredPhrasesSchema),
  content: v.string(),
  enabled: v.boolean(),
  constant: v.boolean(),
  selective: v.boolean(),
  selectiveLogic: SelectiveLogicSchema,
  useRegex: v.boolean(),
  caseSensitive: v.boolean(),
  matchWholeWords: v.boolean(),
  preventRecursion: v.boolean(),
  excludeRecursion: v.boolean(),
  insertionOrder: v.number(),
  position: v.string(),
  depth: v.nullable(LorebookEntryDepthSchema),
  sticky: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(100)),
  createdAtMs: v.number(),
  updatedAtMs: v.number(),
});

export const LorebookSourceKindSchema = v.picklist([
  "manual",
  "embedded",
  "imported",
]);

export const LorebookStaticPrefixModeSchema = v.picklist([
  "auto",
  "always",
  "never",
]);

export const LorebookReindexResponseSchema = v.object({
  total: v.pipe(v.number(), v.integer(), v.minValue(0)),
  embedded: v.pipe(v.number(), v.integer(), v.minValue(0)),
  skipped: v.pipe(v.number(), v.integer(), v.minValue(0)),
  failed: v.pipe(v.number(), v.integer(), v.minValue(0)),
  model: v.nullable(v.string()),
  serverNowMs: v.number(),
});

export const LorebookIndexJobKindSchema = v.picklist(["vector", "enrich"]);
export const LorebookIndexJobTriggerSchema = v.picklist([
  "manual",
  "import",
  "background",
]);
export const LorebookIndexJobPhaseSchema = v.picklist([
  "queued",
  "enriching",
  "embedding",
  "completed",
  "failed",
]);

export const LorebookIndexJobStatusSchema = v.object({
  jobId: v.pipe(v.number(), v.integer(), v.minValue(1)),
  lorebookId: v.string(),
  bookName: v.string(),
  kind: LorebookIndexJobKindSchema,
  trigger: LorebookIndexJobTriggerSchema,
  phase: LorebookIndexJobPhaseSchema,
  done: v.pipe(v.number(), v.integer(), v.minValue(0)),
  total: v.pipe(v.number(), v.integer(), v.minValue(0)),
  currentTitle: v.nullable(v.string()),
  enriched: v.pipe(v.number(), v.integer(), v.minValue(0)),
  embedded: v.pipe(v.number(), v.integer(), v.minValue(0)),
  reused: v.pipe(v.number(), v.integer(), v.minValue(0)),
  failed: v.pipe(v.number(), v.integer(), v.minValue(0)),
  hasEmbeddingModel: v.boolean(),
  errorCode: v.nullable(v.string()),
  startedAtMs: v.number(),
  updatedAtMs: v.number(),
  finishedAtMs: v.nullable(v.number()),
});

export const LorebookIndexStatusResponseSchema = v.object({
  jobs: v.array(LorebookIndexJobStatusSchema),
  serverNowMs: v.number(),
});

export const LorebookDtoSchema = v.object({
  id: v.string(),
  name: v.string(),
  description: v.string(),
  characterId: v.nullable(v.string()),
  sourceKind: LorebookSourceKindSchema,
  scanDepth: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100)),
  tokenBudget: v.pipe(v.number(), v.integer(), v.minValue(64), v.maxValue(32_768)),
  recursiveScanning: v.boolean(),
  enabled: v.boolean(),
  staticPrefixMode: v.optional(LorebookStaticPrefixModeSchema),
  entries: v.array(LorebookEntryDtoSchema),
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  createdAtMs: v.number(),
  updatedAtMs: v.number(),
});

export const CreateLorebookInputSchema = v.object({
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120)),
  description: v.optional(v.string(), ""),
  characterId: v.optional(v.nullable(v.string()), null),
  scanDepth: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100)),
    8,
  ),
  tokenBudget: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(64), v.maxValue(32_768)),
    1024,
  ),
  recursiveScanning: v.optional(v.boolean(), true),
  enabled: v.optional(v.boolean(), true),
  staticPrefixMode: v.optional(LorebookStaticPrefixModeSchema),
});

export const UpdateLorebookInputSchema = v.pipe(
  v.strictObject({
    name: v.optional(
      v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120)),
    ),
    description: v.optional(v.string()),
    characterId: v.optional(
      v.nullable(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120))),
    ),
    scanDepth: v.optional(
      v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100)),
    ),
    tokenBudget: v.optional(
      v.pipe(v.number(), v.integer(), v.minValue(64), v.maxValue(32_768)),
    ),
    recursiveScanning: v.optional(v.boolean()),
    enabled: v.optional(v.boolean()),
    staticPrefixMode: v.optional(LorebookStaticPrefixModeSchema),
    expectedVersion: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  }),
  v.check(
    (val) =>
      Object.entries(val).some(
        ([k, value]) => k !== "expectedVersion" && value !== undefined,
      ),
    "At least one updatable field must be provided.",
  ),
);

export const CreateLorebookEntryInputSchema = v.object({
  name: v.optional(v.pipe(v.string(), v.maxLength(200)), ""),
  keys: v.optional(
    v.pipe(v.array(v.pipe(v.string(), v.maxLength(500))), v.maxLength(100)),
    [],
  ),
  ignoredPhrases: v.optional(IgnoredPhrasesSchema),
  secondaryKeys: v.optional(
    v.pipe(v.array(v.pipe(v.string(), v.maxLength(500))), v.maxLength(100)),
    [],
  ),
  content: v.pipe(v.string(), v.minLength(1), v.maxLength(100_000)),
  enabled: v.optional(v.boolean(), true),
  constant: v.optional(v.boolean(), false),
  selective: v.optional(v.boolean(), false),
  selectiveLogic: v.optional(SelectiveLogicSchema, 0),
  useRegex: v.optional(v.boolean(), false),
  caseSensitive: v.optional(v.boolean(), false),
  matchWholeWords: v.optional(v.boolean(), false),
  preventRecursion: v.optional(v.boolean(), false),
  excludeRecursion: v.optional(v.boolean(), false),
  insertionOrder: v.optional(v.number(), 100),
  position: v.optional(v.string(), "before_char"),
  depth: v.optional(v.nullable(LorebookEntryDepthSchema), null),
  sticky: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(100)),
    0,
  ),
});

export const UpdateLorebookEntryInputSchema = v.pipe(
  v.strictObject({
    name: v.optional(v.pipe(v.string(), v.maxLength(200))),
    keys: v.optional(
      v.pipe(v.array(v.pipe(v.string(), v.maxLength(500))), v.maxLength(100)),
    ),
    ignoredPhrases: v.optional(IgnoredPhrasesSchema),
    secondaryKeys: v.optional(
      v.pipe(v.array(v.pipe(v.string(), v.maxLength(500))), v.maxLength(100)),
    ),
    content: v.optional(
      v.pipe(v.string(), v.minLength(1), v.maxLength(100_000)),
    ),
    enabled: v.optional(v.boolean()),
    constant: v.optional(v.boolean()),
    selective: v.optional(v.boolean()),
    selectiveLogic: v.optional(SelectiveLogicSchema),
    useRegex: v.optional(v.boolean()),
    caseSensitive: v.optional(v.boolean()),
    matchWholeWords: v.optional(v.boolean()),
    preventRecursion: v.optional(v.boolean()),
    excludeRecursion: v.optional(v.boolean()),
    insertionOrder: v.optional(v.number()),
    position: v.optional(v.string()),
    depth: v.optional(v.nullable(LorebookEntryDepthSchema)),
    sticky: v.optional(
      v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(100)),
    ),
  }),
  v.check(
    (val) => Object.values(val).some((value) => value !== undefined),
    "At least one updatable field must be provided.",
  ),
);

export const MemoryCategorySchema = v.picklist([
  "episodic",
  "fact",
  "relationship",
  "world_state",
]);

export const MemoryHolderSchema = v.picklist(["*", "user", "char"]);

export const MemoryHoldersSchema = v.pipe(
  v.array(MemoryHolderSchema),
  v.minLength(1),
  v.maxLength(3),
  v.transform(
    (items): Array<v.InferOutput<typeof MemoryHolderSchema>> =>
      Array.from(new Set(items)),
  ),
);

function createDefaultMemoryHolders(): Array<
  v.InferOutput<typeof MemoryHolderSchema>
> {
  return ["*"];
}

export const MemoryItemDtoSchema = v.object({
  id: v.string(),
  sessionId: v.nullable(v.string()),
  characterId: v.string(),
  sourceNodeId: v.nullable(v.string()),
  isGlobal: v.boolean(),
  category: MemoryCategorySchema,
  content: v.string(),
  salience: v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1)),
  epistemicType: v.optional(EpistemicTypeSchema, "fact"),
  holders: v.optional(MemoryHoldersSchema, createDefaultMemoryHolders),
  isLoopCarryover: v.optional(v.boolean(), false),
  isSuperseded: v.optional(v.boolean()),
  embeddingModel: v.nullable(v.string()),
  embeddingDim: v.nullable(v.number()),
  embeddingPending: v.optional(v.boolean()),
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  createdAtMs: v.number(),
  updatedAtMs: v.number(),
});

export const CreateMemoryInputSchema = v.object({
  content: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2000)),
  category: v.optional(MemoryCategorySchema, "fact"),
  salience: v.optional(
    v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1)),
    0.7,
  ),
  sourceNodeId: v.optional(v.nullable(v.string())),
  isGlobal: v.optional(v.boolean(), false),
  epistemicType: v.optional(EpistemicTypeSchema, "fact"),
  holders: v.optional(MemoryHoldersSchema, createDefaultMemoryHolders),
  isLoopCarryover: v.optional(v.boolean(), false),
});

export const UpdateMemoryInputSchema = v.pipe(
  v.strictObject({
    content: v.optional(
      v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2000)),
    ),
    category: v.optional(MemoryCategorySchema),
    salience: v.optional(
      v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1)),
    ),
    isGlobal: v.optional(v.boolean()),
    epistemicType: v.optional(EpistemicTypeSchema),
    holders: v.optional(MemoryHoldersSchema),
    isLoopCarryover: v.optional(v.boolean()),
    expectedVersion: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  }),
  v.check(
    (val) =>
      Object.entries(val).some(
        ([k, value]) => k !== "expectedVersion" && value !== undefined,
      ),
    "At least one updatable field must be provided.",
  ),
);

export const SessionMemoriesResponseSchema = v.object({
  memories: v.array(MemoryItemDtoSchema),
  pendingExtractionCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  serverNowMs: v.number(),
});

export const MemoryReindexResponseSchema = v.object({
  reindexedCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  totalCount: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  batchCount: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  retriedBatches: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  embeddingModel: v.nullable(v.string()),
  embeddingDim: v.nullable(v.number()),
  vectorBackend: v.picklist(["sqlite-vec", "fts5-fallback"]),
  serverNowMs: v.number(),
});

function hasUniqueBlockIdentifiers(
  blocks: ReadonlyArray<{ readonly identifier: string }>,
): boolean {
  const seen = new Set<string>();
  for (const block of blocks) {
    if (seen.has(block.identifier)) {
      return false;
    }
    seen.add(block.identifier);
  }
  return true;
}

export const PromptBlockDtoSchema = v.object({
  id: v.string(),
  presetId: v.string(),
  identifier: v.string(),
  name: v.string(),
  role: MessageRoleSchema,
  content: v.string(),
  enabled: v.boolean(),
  sortOrder: v.pipe(v.number(), v.integer()),
});

export const PromptPresetDtoSchema = v.object({
  id: v.string(),
  name: v.string(),
  isDefault: v.boolean(),
  antiGodmoddingDefault: v.boolean(),
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  createdAtMs: v.number(),
  updatedAtMs: v.number(),
  blocks: v.array(PromptBlockDtoSchema),
});

export const PromptPresetsResponseSchema = v.object({
  presets: v.array(PromptPresetDtoSchema),
  serverNowMs: v.number(),
});

export const PromptBlockInputSchema = v.strictObject({
  id: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80))),
  identifier: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120)),
  role: v.optional(MessageRoleSchema, "system"),
  content: v.optional(v.pipe(v.string(), v.maxLength(100_000)), ""),
  enabled: v.optional(v.boolean(), true),
  sortOrder: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(-10_000),
    v.maxValue(100_000),
  ),
});

export const CreatePromptPresetInputSchema = v.object({
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120)),
  isDefault: v.optional(v.boolean(), false),
  antiGodmoddingDefault: v.optional(v.boolean(), true),
  blocks: v.optional(
    v.pipe(
      v.array(PromptBlockInputSchema),
      v.minLength(1),
      v.maxLength(64),
      v.check(
        (blocks) => hasUniqueBlockIdentifiers(blocks),
        "Prompt block identifiers must be unique within a preset.",
      ),
    ),
  ),
});

export const UpdatePromptPresetInputSchema = v.pipe(
  v.strictObject({
    name: v.optional(
      v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120)),
    ),
    isDefault: v.optional(v.boolean()),
    antiGodmoddingDefault: v.optional(v.boolean()),
    expectedVersion: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  }),
  v.check(
    (val) =>
      Object.entries(val).some(
        ([k, value]) => k !== "expectedVersion" && value !== undefined,
      ),
    "At least one updatable field must be provided.",
  ),
);

export const ReplacePromptBlocksInputSchema = v.strictObject({
  blocks: v.pipe(
    v.array(PromptBlockInputSchema),
    v.minLength(1),
    v.maxLength(64),
    v.check(
      (blocks) => hasUniqueBlockIdentifiers(blocks),
      "Prompt block identifiers must be unique within a preset.",
    ),
  ),
  expectedVersion: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
});

export const SessionExportFormatSchema = v.picklist(["json", "jsonl"]);

export const SessionExportJsonSchema = v.object({
  format: v.literal("parallax-session-tree-v1"),
  exportedAtMs: v.number(),
  session: SessionSummaryDtoSchema,
  character: v.nullable(
    v.object({
      id: v.string(),
      name: v.string(),
    }),
  ),
  persona: v.nullable(
    v.object({
      id: v.string(),
      name: v.string(),
    }),
  ),
  activeAncestryIds: v.array(v.string()),
  nodes: v.array(v.object({ ...MessageNodeDtoSchema.entries, attachments: v.optional(v.array(ImageDescriptionSchema)) })),
});

export const SessionExportJsonlMetaSchema = v.object({
  assistantProfile: v.optional(AssistantProfileSchema),
  type: v.literal("meta"),
  format: v.literal("parallax-session-branch-v1"),
  exportedAtMs: v.number(),
  sessionId: v.string(),
  title: v.string(),
  character_name: v.string(),
  user_name: v.string(),
  activeLeafId: v.nullable(v.string()),
  messageCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

export const SessionExportJsonlMessageSchema = v.object({
  attachments: v.optional(v.array(ImageDescriptionSchema)),
  type: v.literal("message"),
  id: v.string(),
  parentId: v.nullable(v.string()),
  role: MessageRoleSchema,
  name: v.string(),
  is_user: v.boolean(),
  is_system: v.boolean(),
  mes: v.string(),
  content: v.string(),
  send_date: v.number(),
  greetingIndex: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
  starred: v.boolean(),
  metadata: MessageNodeMetadataSchema,
  episodeSummary: v.nullable(v.string()),
});

export const PromptInspectorSectionSchema = v.object({
  id: v.string(),
  label: v.string(),
  tier: v.picklist(["core", "knowledge", "history", "tail"]),
  role: v.picklist(["system", "user", "assistant"]),
  tokens: v.pipe(v.number(), v.integer(), v.minValue(0)),
  included: v.boolean(),
  truncated: v.boolean(),
  reason: v.nullable(v.string()),
  preview: v.string(),
});

export const WirePrefixSnapshotSummarySchema = v.object({
  hash: Sha256HexSchema,
  charLength: v.pipe(v.number(), v.integer(), v.minValue(0)),
  truncated: v.boolean(),
  recordedAtMs: v.number(),
  mode: v.picklist(["turn", "swipe", "continue", "impersonate"]),
  modelId: v.string(),
  providerId: v.string(),
});

export const WirePrefixDiagnosticsSchema = v.object({
  latest: WirePrefixSnapshotSummarySchema,
  previous: v.nullable(WirePrefixSnapshotSummarySchema),
  matched: v.nullable(v.boolean()),
  firstDiffOffset: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
  previousExcerpt: v.nullable(v.string()),
  latestExcerpt: v.nullable(v.string()),
  comparisonTruncated: v.boolean(),
});

export const PromptInspectorPayloadSchema = v.object({
  memoryDegradedReason: v.optional(RetrievalDegradedReasonSchema),
  lastSearchDegradation: v.optional(SearchDegradationSchema),
  sessionId: v.string(),
  activeLeafId: v.nullable(v.string()),
  budgetTokens: v.pipe(v.number(), v.integer(), v.minValue(1)),
  imageReserveTokens: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  usedTokens: v.pipe(v.number(), v.integer(), v.minValue(0)),
  remainingTokens: v.pipe(v.number(), v.integer(), v.minValue(0)),
  calibrationFactor: v.pipe(v.number(), v.finite(), v.minValue(0.1)),
  antiGodmoddingEnabled: v.boolean(),
  directorsNote: v.string(),
  triggeredLorebookIds: v.array(v.string()),
  injectedMemoryIds: v.array(v.string()),
  pinnedLorebookIds: v.optional(v.array(v.string())),
  mutedLorebookIds: v.optional(v.array(v.string())),
  dossierTokens: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  dossierRefs: v.optional(v.array(RetrievedTraceRefSchema)),
  includedEpisodeSummaries: v.pipe(v.number(), v.integer(), v.minValue(0)),
  includedVerbatimTurns: v.pipe(v.number(), v.integer(), v.minValue(0)),
  droppedVerbatimTurns: v.pipe(v.number(), v.integer(), v.minValue(0)),
  mesExampleIncluded: v.boolean(),
  sections: v.array(PromptInspectorSectionSchema),
  compiledSystemPrompt: v.string(),
  staticSystemPrefix: v.optional(v.string()),
  dynamicContext: v.optional(v.string()),
  postHistoryTail: v.optional(v.string()),
  compiledMessages: v.array(
    v.object({
      role: v.picklist(["user", "assistant"]),
      content: v.string(),
      tokens: v.pipe(v.number(), v.integer(), v.minValue(0)),
    }),
  ),
  prefixDiagnostics: v.optional(v.nullable(WirePrefixDiagnosticsSchema)),
  serverNowMs: v.number(),
});

export const BootstrapResponseSchema = v.object({
  chatSupportsImages: v.optional(v.boolean()),
  version: v.string(),
  devMode: v.boolean(),
  outboundProxyConfigured: v.boolean(),
  providers: v.array(ProviderProfileDtoSchema),
  slots: v.array(ModelSlotBindingDtoSchema),
  effectiveArchivistSlot: v.optional(v.nullable(EffectiveArchivistSlotSchema)),
  characters: v.array(CharacterDtoSchema),
  personas: v.array(UserPersonaDtoSchema),
  sessions: v.array(SessionSummaryDtoSchema),
  serverNowMs: v.number(),
});



export const MemoryGraphNodeSchema = v.object({
  id: v.string(),
  content: v.string(),
  category: MemoryCategorySchema,
  salience: v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1)),
  sourceNodeId: v.nullable(v.string()),
  isGlobal: v.boolean(),
  createdAtMs: v.number(),
  position3d: Position3dSchema,
});

export const MemoryGraphEdgeSchema = v.object({
  id: v.string(),
  sourceMemoryId: v.string(),
  targetMemoryId: v.string(),
  relation: v.string(),
  weight: v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1)),
});

export const MemoryProjectionModeSchema = v.picklist([
  "semantic-pca-3d",
  "topology-3d",
]);

export const MemoryGraphPayloadSchema = v.object({
  sessionId: v.string(),
  projectionMode: MemoryProjectionModeSchema,
  nodes: v.pipe(v.array(MemoryGraphNodeSchema), v.maxLength(300)),
  edges: v.array(MemoryGraphEdgeSchema),
  serverNowMs: v.number(),
});

export type Position3d = v.InferOutput<typeof Position3dSchema>;
export type ApiErrorEnvelope = v.InferOutput<typeof ApiErrorEnvelopeSchema>;
export type HealthResponse = v.InferOutput<typeof HealthResponseSchema>;
export type ModelSlot = v.InferOutput<typeof ModelSlotSchema>;
export type EffectiveArchivistSlot = v.InferOutput<
  typeof EffectiveArchivistSlotSchema
>;
export type ProviderKind = v.InferOutput<typeof ProviderKindSchema>;
export type ProbeKind = v.InferOutput<typeof ProbeKindSchema>;
export type ProviderProfileDto = v.InferOutput<typeof ProviderProfileDtoSchema>;
export type CreateProviderInput = v.InferOutput<
  typeof CreateProviderInputSchema
>;
export type UpdateProviderInput = v.InferOutput<
  typeof UpdateProviderInputSchema
>;
export type ModelSlotBindingDto = v.InferOutput<
  typeof ModelSlotBindingDtoSchema
>;
export type UpdateModelSlotInput = v.InferOutput<
  typeof UpdateModelSlotInputSchema
>;
export type ProbeProviderInput = v.InferOutput<typeof ProbeProviderInputSchema>;
export type ProbeProviderResponse = v.InferOutput<
  typeof ProbeProviderResponseSchema
>;
export type SelectiveLogic = v.InferOutput<typeof SelectiveLogicSchema>;
export type EmbeddedBookEntry = v.InferOutput<typeof EmbeddedBookEntrySchema>;
export type EmbeddedCharacterBook = v.InferOutput<
  typeof EmbeddedCharacterBookSchema
>;
export type CharacterSpecVersion = v.InferOutput<
  typeof CharacterSpecVersionSchema
>;
export type CharacterDto = v.InferOutput<typeof CharacterDtoSchema>;
export type CreateCharacterInput = v.InferOutput<
  typeof CreateCharacterInputSchema
>;
export type UpdateCharacterInput = v.InferOutput<
  typeof UpdateCharacterInputSchema
>;
export type UserPersonaDto = v.InferOutput<typeof UserPersonaDtoSchema>;
export type CreatePersonaInput = v.InferOutput<typeof CreatePersonaInputSchema>;
export type UpdatePersonaInput = v.InferOutput<typeof UpdatePersonaInputSchema>;
export type ChekhovStage = v.InferOutput<typeof ChekhovStageSchema>;
export type ChekhovGun = v.InferOutput<typeof ChekhovGunSchema>;
export type WorldStateSnapshot = v.InferOutput<typeof WorldStateSnapshotSchema>;
export type SessionSummaryDto = v.InferOutput<typeof SessionSummaryDtoSchema>;
export type SessionDetailDto = v.InferOutput<typeof SessionDetailDtoSchema>;
export type DeleteMessageNodeResponse = v.InferOutput<
  typeof DeleteMessageNodeResponseSchema
>;
export type CreateSessionInput = v.InferOutput<typeof CreateSessionInputSchema>;
export type UpdateSessionInput = v.InferOutput<typeof UpdateSessionInputSchema>;
export type SelectBranchInput = v.InferOutput<typeof SelectBranchInputSchema>;
export type SwitchGreetingInput = v.InferOutput<
  typeof SwitchGreetingInputSchema
>;
export type EditMessageNodeInput = v.InferOutput<
  typeof EditMessageNodeInputSchema
>;
export type StarMessageNodeInput = v.InferOutput<
  typeof StarMessageNodeInputSchema
>;
export type ForkSessionInput = v.InferOutput<typeof ForkSessionInputSchema>;
export type LoopForkSessionInput = v.InferOutput<
  typeof LoopForkSessionInputSchema
>;
export type LorebookSourceKind = v.InferOutput<typeof LorebookSourceKindSchema>;
export type LorebookStaticPrefixMode = v.InferOutput<
  typeof LorebookStaticPrefixModeSchema
>;
export type LorebookReindexResponse = v.InferOutput<
  typeof LorebookReindexResponseSchema
>;
export type LorebookIndexJobKind = v.InferOutput<
  typeof LorebookIndexJobKindSchema
>;
export type LorebookIndexJobTrigger = v.InferOutput<
  typeof LorebookIndexJobTriggerSchema
>;
export type LorebookIndexJobPhase = v.InferOutput<
  typeof LorebookIndexJobPhaseSchema
>;
export type LorebookIndexJobStatus = v.InferOutput<
  typeof LorebookIndexJobStatusSchema
>;
export type LorebookIndexStatusResponse = v.InferOutput<
  typeof LorebookIndexStatusResponseSchema
>;
export type LorebookEntryDto = v.InferOutput<typeof LorebookEntryDtoSchema>;
export type LorebookDto = v.InferOutput<typeof LorebookDtoSchema>;
export type CreateLorebookInput = v.InferOutput<
  typeof CreateLorebookInputSchema
>;
export type UpdateLorebookInput = v.InferOutput<
  typeof UpdateLorebookInputSchema
>;
export type CreateLorebookEntryInput = v.InferOutput<
  typeof CreateLorebookEntryInputSchema
>;
export type UpdateLorebookEntryInput = v.InferOutput<
  typeof UpdateLorebookEntryInputSchema
>;
export type MemoryHolder = v.InferOutput<typeof MemoryHolderSchema>;
export type MemoryItemDto = v.InferOutput<typeof MemoryItemDtoSchema>;
export type CreateMemoryInput = v.InferOutput<typeof CreateMemoryInputSchema>;
export type CreateMemoryRawInput = v.InferInput<typeof CreateMemoryInputSchema>;
export type UpdateMemoryInput = v.InferOutput<typeof UpdateMemoryInputSchema>;
export type SessionMemoriesResponse = v.InferOutput<
  typeof SessionMemoriesResponseSchema
>;
export type MemoryReindexResponse = v.InferOutput<
  typeof MemoryReindexResponseSchema
>;
export type PromptBlockDto = v.InferOutput<typeof PromptBlockDtoSchema>;
export type PromptPresetDto = v.InferOutput<typeof PromptPresetDtoSchema>;
export type PromptPresetsResponse = v.InferOutput<
  typeof PromptPresetsResponseSchema
>;
export type PromptBlockInput = v.InferOutput<typeof PromptBlockInputSchema>;
export type CreatePromptPresetInput = v.InferOutput<
  typeof CreatePromptPresetInputSchema
>;
export type UpdatePromptPresetInput = v.InferOutput<
  typeof UpdatePromptPresetInputSchema
>;
export type ReplacePromptBlocksInput = v.InferOutput<
  typeof ReplacePromptBlocksInputSchema
>;
export type SessionExportFormat = v.InferOutput<
  typeof SessionExportFormatSchema
>;
export type SessionExportJson = v.InferOutput<typeof SessionExportJsonSchema>;
export type SessionExportJsonlMeta = v.InferOutput<
  typeof SessionExportJsonlMetaSchema
>;
export type SessionExportJsonlMessage = v.InferOutput<
  typeof SessionExportJsonlMessageSchema
>;
export type PromptInspectorSection = v.InferOutput<
  typeof PromptInspectorSectionSchema
>;
export type WirePrefixSnapshotSummary = v.InferOutput<
  typeof WirePrefixSnapshotSummarySchema
>;
export type WirePrefixDiagnostics = v.InferOutput<
  typeof WirePrefixDiagnosticsSchema
>;
export type PromptInspectorPayload = v.InferOutput<
  typeof PromptInspectorPayloadSchema
>;
export type BootstrapResponse = v.InferOutput<typeof BootstrapResponseSchema>;

export type MemoryCategory = v.InferOutput<typeof MemoryCategorySchema>;
export type MemoryGraphNode = v.InferOutput<typeof MemoryGraphNodeSchema>;
export type MemoryGraphEdge = v.InferOutput<typeof MemoryGraphEdgeSchema>;
export type MemoryProjectionMode = v.InferOutput<
  typeof MemoryProjectionModeSchema
>;
export type MemoryGraphPayload = v.InferOutput<typeof MemoryGraphPayloadSchema>;
