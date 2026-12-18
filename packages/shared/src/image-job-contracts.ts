import * as v from "valibot";
import { AttachmentIdSchema, ImageAttachmentSchema } from "./media-contracts.ts";

const identifier = v.pipe(v.string(), v.minLength(1), v.maxLength(128));
const revision = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/));
export const ImagePromptSchema = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2000));
export const ImageJobInputSchema = v.strictObject({
  sessionId: identifier, nodeId: identifier, requestId: v.pipe(v.string(), v.uuid()),
  targetVersion: revision, confirmed: v.literal(true), prompt: ImagePromptSchema,
  referenceId: v.optional(AttachmentIdSchema),
});
export const ImagePreferenceInputSchema = v.strictObject({
  sessionId: identifier, targetVersion: revision, allowModel: v.boolean(),
  style: v.pipe(v.string(), v.trim(), v.maxLength(240)),
});
export const AvatarSourceSchema = v.strictObject({ sessionId: identifier, imageId: AttachmentIdSchema });
export const ImageJobSchema = v.object({
  executionId: identifier, nodeId: identifier,
  origin: v.picklist(["manual", "model", "mcp"]),
  status: v.picklist(["queued", "running", "succeeded", "failed", "cancelled", "unknown"]),
  createdAtMs: v.number(), image: v.optional(ImageAttachmentSchema),
});
export const ImagePanelSchema = v.object({
  items: v.array(ImageJobSchema), allowModel: v.boolean(), style: v.string(),
  target: v.nullable(v.string()), targetVersion: revision, canGrant: v.boolean(),
});
export type ImagePanel = v.InferOutput<typeof ImagePanelSchema>;
export type ImageJob = v.InferOutput<typeof ImageJobSchema>;
export type ImageJobInput = v.InferOutput<typeof ImageJobInputSchema>;
export type ImagePreferenceInput = v.InferOutput<typeof ImagePreferenceInputSchema>;
