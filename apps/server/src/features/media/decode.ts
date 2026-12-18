import { IMAGE_LIMITS } from "@parallax/shared";
import { AppError } from "../../lib/errors.ts";

export async function decode(body: Uint8Array, mime?: string, avatar = false) {
  if (body.length > IMAGE_LIMITS.bytes) throw new AppError(413, "IMAGE_SIZE", "图片超过 8 MiB。");
  // Reject non-raster input before handing bytes to a decoder with SVG support.
  const header = Buffer.from(body.buffer, body.byteOffset, Math.min(12, body.length));
  const raster = header.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
    || header.subarray(0, 3).toString("hex") === "ffd8ff"
    || (header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP");
  if (!raster) throw new AppError(400, "IMAGE_INVALID", "无法识别图片格式。");
  const sharp = (await import("sharp")).default;
  try {
    const input = sharp(body, { limitInputPixels: IMAGE_LIMITS.pixels, failOn: "warning" });
    const info = await input.metadata();
    if (mime && "image/" + info.format !== mime) throw new AppError(415, "IMAGE_TYPE", "图片格式与文件类型不符。");
    if (Math.max(info.width, info.height) > IMAGE_LIMITS.edge || (info.pages ?? 1) !== 1) {
      throw new AppError(400, "IMAGE_DIMENSIONS", "仅支持单帧图片，长边不能超过 8192 像素。");
    }
    // Decode the entire input, apply EXIF orientation and strip metadata.
    const edge = avatar ? 768 : 1600;
    if (avatar) input.png();
    const output = await input.autoOrient().resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true })
      .timeout({ seconds: 8 }).toBuffer({ resolveWithObject: true });
    if (output.data.length > IMAGE_LIMITS.bytes) throw new AppError(413, "IMAGE_SIZE", "处理后的图片超过 8 MiB。");
    return output;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(400, "IMAGE_INVALID", "图片无法解码或超过 2000 万像素。");
  }
}
