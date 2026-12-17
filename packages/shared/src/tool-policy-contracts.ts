import * as v from "valibot";
import { McpToolNameSchema } from "./mcp-contracts.ts";
import { Sha256HexSchema as FingerprintSchema } from "./message-contracts.ts";
import { ToolEffectSchema, ApprovalModeSchema } from "./tool-execution-contracts.ts";

const ToolIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(128));
const VersionSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
export const ToolChoiceSchema = v.picklist(["inherit", "enabled", "disabled"]);
export const ToolScopeSchema = v.picklist(["global", "character", "session"]);
export const ToolPolicyReasonSchema = v.picklist([
  "global_disabled", "character_disabled", "session_disabled", "definition_changed",
  "retrieval_arm", "manual_only",
]);

export const ToolDefinitionSchema = v.strictObject({
  toolId: ToolIdSchema,
  source: v.literal("builtin"),
  serviceId: v.nullable(v.string()),
  remoteName: v.nullable(v.string()),
  alias: v.string(),
  displayName: v.string(),
  description: v.string(),
  category: v.picklist(["knowledge", "action"]),
  resource: v.picklist(["archive", "clock", "workspace"]),
  parameters: v.record(v.string(), v.unknown()),
  fingerprint: FingerprintSchema,
  effects: v.pipe(v.array(ToolEffectSchema), v.minLength(1)),
  trusted: v.boolean(),
  budget: v.strictObject({ maxCalls: VersionSchema, maxRounds: VersionSchema }),
  modelAvailable: v.boolean(),
});
export const McpUnsupportedReasonSchema = v.picklist([
  "task_required",
  "definition_too_large",
  "external_ref",
  "cyclic_ref",
  "unsafe_schema",
]);
export type McpUnsupportedReason = v.InferOutput<typeof McpUnsupportedReasonSchema>;

// External tools carry their own compatibility state. A rejected schema is never an empty callable schema.
const mcpDefinition = {
  ...ToolDefinitionSchema.entries,
  source: v.literal("mcp"), serviceId: v.string(), remoteName: v.string(),
  category: v.literal("action"), resource: v.literal("mcp"),
  trusted: v.literal(true),
};
export const McpToolDefinitionSchema = v.variant("status", [
  v.strictObject({ ...mcpDefinition, status: v.literal("ready"), modelAvailable: v.literal(true) }),
  v.strictObject({
    ...mcpDefinition,
    status: v.literal("unsupported_schema"),
    modelAvailable: v.literal(false),
    parameters: v.null_(),
    unsupportedReason: v.optional(McpUnsupportedReasonSchema),
  }),
]);
export type McpToolDefinition = v.InferOutput<typeof McpToolDefinitionSchema>;
export type CatalogTool = ToolDefinition | McpToolDefinition;
// Deliberately not a CatalogTool: a disconnected preview has no schema, alias or grant token.
export const OfflineMcpToolSchema = v.strictObject({
  serviceId: v.string(), toolId: v.pipe(v.string(), v.regex(/^mcp\.[a-f0-9]{64}$/)),
  remoteName: McpToolNameSchema,
  status: v.literal("offline"), modelAvailable: v.literal(false),
});
export type OfflineMcpTool = v.InferOutput<typeof OfflineMcpToolSchema>;
export const ToolCatalogResponseSchema = v.strictObject({
  tools: v.array(ToolDefinitionSchema),
  mcpTools: v.optional(v.array(McpToolDefinitionSchema)),
  offlineMcpTools: v.optional(v.array(OfflineMcpToolSchema)),
  serverNowMs: v.number(),
});
const ChangeSchema = v.strictObject({
  toolId: ToolIdSchema,
  choice: ToolChoiceSchema,
  fingerprint: v.optional(FingerprintSchema),
  readOnly: v.optional(v.boolean()),
});
export const UpdateToolPolicyInputSchema = v.strictObject({
  expectedVersion: VersionSchema,
  changes: v.pipe(v.array(ChangeSchema), v.minLength(1), v.maxLength(100),
    v.check((items) => new Set(items.map((item) => item.toolId)).size === items.length,
      "Duplicate tool policy change.")),
});
// No approval-mode mutation or implicit parent grants in a shortcut.
const scopeId = v.pipe(v.string(), v.minLength(1), v.maxLength(128));
const scopedChanges = v.strictObject({ id: scopeId, ...UpdateToolPolicyInputSchema.entries });
export const ApplyMcpGrantsInputSchema = v.pipe(v.strictObject({
  serviceId: scopeId,
  global: v.optional(UpdateToolPolicyInputSchema),
  session: v.optional(scopedChanges),
}), v.check(input => {
  const count = (input.global?.changes.length ?? 0) + (input.session?.changes.length ?? 0);
  return count > 0 && count <= 100;
}));
export type ApplyMcpGrantsInput = v.InferOutput<typeof ApplyMcpGrantsInputSchema>;
export type ApprovalMode = v.InferOutput<typeof ApprovalModeSchema>;

// A mode change cannot also grant a tool or approve a pending execution.
export const UpdateApprovalModeInputSchema = v.variant("approvalMode", [
  v.strictObject({ expectedVersion: VersionSchema, approvalMode: v.picklist(["ask", "smart"]) }),
  v.strictObject({ expectedVersion: VersionSchema, approvalMode: v.literal("auto"), confirmAuto: v.literal(true) }),
]);
export const UpdateSessionToolPolicyInputSchema = v.union([UpdateToolPolicyInputSchema, UpdateApprovalModeInputSchema]);
export type UpdateSessionToolPolicyInput = v.InferOutput<typeof UpdateSessionToolPolicyInputSchema>;

export const ToolPolicyEntrySchema = v.strictObject({
  toolId: ToolIdSchema,
  fingerprint: FingerprintSchema,
  choice: ToolChoiceSchema,
  effective: v.boolean(),
  readOnly: v.optional(v.boolean()),
  modelAvailable: v.boolean(),
  reason: v.nullable(ToolPolicyReasonSchema),
});
export const ToolPolicyResponseSchema = v.strictObject({
  scope: ToolScopeSchema,
  // Only returned for session policies. Older snapshots omit both fields.
  approvalMode: v.optional(ApprovalModeSchema),
  branchConfirmationRequired: v.optional(v.boolean()),
  omittedMcpTools: v.optional(v.pipe(VersionSchema, v.minValue(1))),
  ownerId: v.nullable(v.string()),
  version: VersionSchema,
  tools: v.array(ToolPolicyEntrySchema),
  offlineMcpTools: v.optional(v.array(v.strictObject({
    ...OfflineMcpToolSchema.entries, choice: ToolChoiceSchema, effective: v.literal(false),
  }))),
  serverNowMs: v.number(),
});
export const TestDateTimeInputSchema = v.strictObject({});
export const TestDateTimeResponseSchema = v.strictObject({
  iso: v.pipe(v.string(), v.isoTimestamp()),
  serverNowMs: v.number(),
});
export type ToolEffect = v.InferOutput<typeof ToolEffectSchema>;
export type ToolPolicyReason = v.InferOutput<typeof ToolPolicyReasonSchema>;
export type TestDateTimeInput = v.InferOutput<typeof TestDateTimeInputSchema>;
export type ToolDefinition = v.InferOutput<typeof ToolDefinitionSchema>;
export type ToolCatalogResponse = v.InferOutput<typeof ToolCatalogResponseSchema>;
export type ToolChoice = v.InferOutput<typeof ToolChoiceSchema>;
export type ToolScope = v.InferOutput<typeof ToolScopeSchema>;
export type ToolPolicyEntry = v.InferOutput<typeof ToolPolicyEntrySchema>;
export type ToolPolicyResponse = v.InferOutput<typeof ToolPolicyResponseSchema>;
export type UpdateToolPolicyInput = v.InferOutput<typeof UpdateToolPolicyInputSchema>;
export type TestDateTimeResponse = v.InferOutput<typeof TestDateTimeResponseSchema>;
