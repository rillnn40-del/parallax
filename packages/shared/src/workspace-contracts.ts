import * as v from "valibot";
import { Sha256HexSchema } from "./message-contracts.ts";

export const WORKSPACE_LIMITS = {
  maxWorkspaces: 32,
  maxCalls: 8,
  maxReadLines: 200,
  maxReadBytes: 16_384,
  maxFileBytes: 2 * 1024 * 1024,
  maxListEntries: 100,
  maxSearchMatches: 30,
  maxSearchFiles: 500,
  maxSearchEntries: 4096,
  maxSearchDepth: 8,
  maxSearchFileBytes: 512 * 1024,
  executionMs: 5_000,
  approvalMs: 60_000,
  maxReplyRefs: 12,
} as const;

const SafeIntSchema = v.pipe(v.number(), v.safeInteger());
const NonNegIntSchema = v.pipe(SafeIntSchema, v.minValue(0));
const VersionSchema = v.pipe(SafeIntSchema, v.minValue(0));
const WorkspaceIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(128));
const WorkspaceAliasSchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(80),
  v.regex(/^[^\p{Cc}]+$/u),
);
const WorkspacePathInputSchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(1024),
  v.regex(/^[^\p{Cc}]+$/u),
);

export const WorkspaceDtoSchema = v.strictObject({
  id: WorkspaceIdSchema,
  alias: WorkspaceAliasSchema,
  rootPath: v.string(),
  enabled: v.boolean(),
  exists: v.boolean(),
  version: v.pipe(SafeIntSchema, v.minValue(1)),
  securityVersion: v.pipe(SafeIntSchema, v.minValue(1)),
  createdAtMs: SafeIntSchema,
  updatedAtMs: SafeIntSchema,
});

export const WorkspaceListResponseSchema = v.strictObject({
  workspaces: v.array(WorkspaceDtoSchema),
  serverNowMs: SafeIntSchema,
});

export const ValidateWorkspacePathInputSchema = v.strictObject({
  path: WorkspacePathInputSchema,
});

export const ValidateWorkspacePathResponseSchema = v.strictObject({
  valid: v.literal(true),
  normalizedPath: v.string(),
  suggestedAlias: v.string(),
  entryCountPreview: NonNegIntSchema,
  truncated: v.boolean(),
  serverNowMs: SafeIntSchema,
});

export const CreateWorkspaceInputSchema = v.strictObject({
  alias: WorkspaceAliasSchema,
  path: WorkspacePathInputSchema,
  enabled: v.optional(v.boolean(), true),
  confirmDataDisclosure: v.literal(true),
});

export const UpdateWorkspaceInputSchema = v.pipe(
  v.strictObject({
    expectedVersion: v.pipe(SafeIntSchema, v.minValue(1)),
    alias: v.optional(WorkspaceAliasSchema),
    path: v.optional(WorkspacePathInputSchema),
    enabled: v.optional(v.boolean()),
  }),
  v.check(
    (input) =>
      input.alias !== undefined ||
      input.path !== undefined ||
      input.enabled !== undefined,
    "At least one updatable workspace field must be provided.",
  ),
);

export const WorkspacePreviewEntrySchema = v.strictObject({
  name: v.string(),
  relativePath: v.string(),
  kind: v.picklist(["file", "dir"]),
  sizeBytes: v.optional(NonNegIntSchema),
});

export const WorkspacePreviewResponseSchema = v.strictObject({
  workspaceId: WorkspaceIdSchema,
  alias: WorkspaceAliasSchema,
  relativePath: v.string(),
  entries: v.array(WorkspacePreviewEntrySchema),
  truncated: v.boolean(),
  serverNowMs: SafeIntSchema,
});

export const SessionWorkspaceChoiceSchema = v.picklist([
  "inherit",
  "enabled",
  "disabled",
]);

export const SessionWorkspaceReasonSchema = v.picklist([
  "global_disabled",
  "session_disabled",
  "fork_default_off",
]);

export const SessionWorkspaceEntrySchema = v.strictObject({
  workspaceId: WorkspaceIdSchema,
  alias: WorkspaceAliasSchema,
  globalEnabled: v.boolean(),
  exists: v.boolean(),
  choice: SessionWorkspaceChoiceSchema,
  effective: v.boolean(),
  reason: v.nullable(SessionWorkspaceReasonSchema),
});

export const SessionWorkspacesResponseSchema = v.strictObject({
  sessionId: v.string(),
  version: VersionSchema,
  forkOptIn: v.boolean(),
  workspaces: v.array(SessionWorkspaceEntrySchema),
  serverNowMs: SafeIntSchema,
});

export const UpdateSessionWorkspacesInputSchema = v.strictObject({
  expectedVersion: VersionSchema,
  changes: v.pipe(
    v.array(
      v.strictObject({
        workspaceId: WorkspaceIdSchema,
        choice: SessionWorkspaceChoiceSchema,
      }),
    ),
    v.minLength(1),
    v.maxLength(WORKSPACE_LIMITS.maxWorkspaces),
    v.check(
      (items) => new Set(items.map((item) => item.workspaceId)).size === items.length,
      "Duplicate workspace grant change.",
    ),
  ),
});

export const WorkspaceFileUnavailableReasonSchema = v.picklist([
  "workspace_revoked",
  "workspace_disabled",
  "path_denied",
  "file_missing",
  "file_unreadable",
  "binary_file",
]);

export const WorkspaceFileRefSchema = v.pipe(
  v.strictObject({
    workspaceId: WorkspaceIdSchema,
    workspaceAlias: WorkspaceAliasSchema,
    relativePath: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
    startLine: v.pipe(SafeIntSchema, v.minValue(1)),
    endLine: v.pipe(SafeIntSchema, v.minValue(1)),
    totalLines: v.pipe(SafeIntSchema, v.minValue(1)),
    truncated: v.boolean(),
    versionFingerprint: Sha256HexSchema,
  }),
  v.check((ref) => ref.endLine >= ref.startLine),
);

export type WorkspaceDto = v.InferOutput<typeof WorkspaceDtoSchema>;
export type WorkspaceListResponse = v.InferOutput<
  typeof WorkspaceListResponseSchema
>;
export type ValidateWorkspacePathInput = v.InferOutput<
  typeof ValidateWorkspacePathInputSchema
>;
export type ValidateWorkspacePathResponse = v.InferOutput<
  typeof ValidateWorkspacePathResponseSchema
>;
export type CreateWorkspaceInput = v.InferOutput<
  typeof CreateWorkspaceInputSchema
>;
export type UpdateWorkspaceInput = v.InferOutput<
  typeof UpdateWorkspaceInputSchema
>;
export type WorkspacePreviewEntry = v.InferOutput<
  typeof WorkspacePreviewEntrySchema
>;
export type WorkspacePreviewResponse = v.InferOutput<
  typeof WorkspacePreviewResponseSchema
>;
export type SessionWorkspaceChoice = v.InferOutput<
  typeof SessionWorkspaceChoiceSchema
>;
export type SessionWorkspaceReason = v.InferOutput<
  typeof SessionWorkspaceReasonSchema
>;
export type SessionWorkspaceEntry = v.InferOutput<
  typeof SessionWorkspaceEntrySchema
>;
export type SessionWorkspacesResponse = v.InferOutput<
  typeof SessionWorkspacesResponseSchema
>;
export type UpdateSessionWorkspacesInput = v.InferOutput<
  typeof UpdateSessionWorkspacesInputSchema
>;
export type WorkspaceFileUnavailableReason = v.InferOutput<
  typeof WorkspaceFileUnavailableReasonSchema
>;
export type WorkspaceFileRef = v.InferOutput<typeof WorkspaceFileRefSchema>;
