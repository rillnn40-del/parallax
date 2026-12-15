import * as v from "valibot";
import { ProgramLaunchPreviewSchema } from "./program-contracts.ts";
import { WorkspaceDiffPreviewSchema } from "./workspace-contracts.ts";

export const ToolExecutionPreviewSchema = v.variant("kind", [
  WorkspaceDiffPreviewSchema,
  ProgramLaunchPreviewSchema,
]);
export type ToolExecutionPreview = v.InferOutput<typeof ToolExecutionPreviewSchema>;

export const ToolEffectSchema = v.picklist(["read", "write", "execute", "external", "billable", "unknown"]);

export const ApprovalModeSchema = v.picklist(["ask", "smart", "auto"]);

export const ToolExecutionStatusSchema = v.picklist([
  "requested", "pending_approval", "approved", "running", "succeeded",
  "failed", "cancelled", "denied", "unknown",
]);
export type ToolExecutionStatus = v.InferOutput<typeof ToolExecutionStatusSchema>;

export const ToolExecutionSchema = v.object({
  executionId: v.string(), sessionId: v.string(), turnId: v.string(),
  callId: v.string(), toolId: v.string(), toolDisplayName: v.string(),
  targetSummary: v.nullable(v.string()), effects: v.array(ToolEffectSchema),
  approvalMode: ApprovalModeSchema, decisionMethod: v.picklist(["pending", "user", "smart", "auto"]),
  status: ToolExecutionStatusSchema, version: v.number(), approvalId: v.nullable(v.string()),
  expiresAtMs: v.nullable(v.number()), summary: v.nullable(v.string()), reason: v.nullable(v.string()),
  preview: v.optional(v.nullable(ToolExecutionPreviewSchema)),
  updatedAtMs: v.number(), createdAtMs: v.number(),
});
export type ToolExecution = v.InferOutput<typeof ToolExecutionSchema>;

export const ToolExecutionListSchema = v.object({
  items: v.array(ToolExecutionSchema), nextCursor: v.nullable(v.string()), serverNowMs: v.number(),
});
export const ListToolExecutionsQuerySchema = v.strictObject({
  cursor: v.optional(v.pipe(v.string(), v.regex(/^exec_[a-f0-9]{28}$/))),
  limit: v.optional(v.pipe(v.string(), v.regex(/^(?:[1-9][0-9]?|100)$/), v.toNumber()), "50"),
  pendingOnly: v.optional(v.picklist(["true", "false"]), "false"),
});
export const ResolveToolApprovalInputSchema = v.strictObject({
  sessionId: v.string(), turnId: v.string(),
  expectedVersion: v.pipe(v.number(), v.integer(), v.minValue(0)),
  decision: v.picklist(["approve", "deny"]),
});
export type ResolveToolApprovalInput = v.InferOutput<typeof ResolveToolApprovalInputSchema>;

export const ToolApprovalRequiredFrameSchema = v.object({
  type: v.literal("tool_approval_required"), execution: ToolExecutionSchema, serverNowMs: v.number(),
});
export const ToolApprovalResolvedFrameSchema = v.object({
  type: v.literal("tool_approval_resolved"), execution: ToolExecutionSchema, serverNowMs: v.number(),
});
export const ToolExecutionUpdateFrameSchema = v.object({
  type: v.literal("tool_execution_update"), execution: ToolExecutionSchema, serverNowMs: v.number(),
});
