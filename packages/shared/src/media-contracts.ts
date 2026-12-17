import * as v from "valibot";

export const IMAGE_LIMITS = { count: 4, bytes: 8 * 1024 * 1024, edge: 8192, pixels: 20_000_000, context: 8 } as const;
export const MediaKindSchema = v.picklist(["image", "video", "audio"]);
export type MediaKind = v.InferOutput<typeof MediaKindSchema>;
export const ImageMimeSchema = v.picklist(["image/png", "image/jpeg", "image/webp"]);
export const AttachmentIdSchema = v.pipe(v.string(), v.regex(/^img_[a-f0-9]{32}$/));
export const AttachmentIdsSchema = v.pipe(v.array(AttachmentIdSchema), v.maxLength(IMAGE_LIMITS.count),
  v.check(ids => new Set(ids).size === ids.length));
const dimension = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(IMAGE_LIMITS.edge));
export const ImageDescriptionSchema = v.object({
  kind: v.literal("image"), mime: ImageMimeSchema, width: dimension, height: dimension,
  bytes: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(IMAGE_LIMITS.bytes)),
});
export const ImageAttachmentSchema = v.object({ ...ImageDescriptionSchema.entries, id: AttachmentIdSchema });
export const parseImageAttachment = (data: unknown) => v.parse(ImageAttachmentSchema, data);
export const isImageMime = (value: string) => v.is(ImageMimeSchema, value);
export type ImageAttachment = v.InferOutput<typeof ImageAttachmentSchema>;
export const ImageSourcesSchema = v.pipe(v.array(v.object({
  id: AttachmentIdSchema, nodeId: v.string(),
})), v.maxLength(IMAGE_LIMITS.context));
export type ImageSource = v.InferOutput<typeof ImageSourcesSchema>[number];
