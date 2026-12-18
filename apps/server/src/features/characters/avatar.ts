import { AvatarSourceSchema, IMAGE_LIMITS, ImageMimeSchema } from "@parallax/shared";
import * as v from "valibot";
import { AppError } from "../../lib/errors.ts";
import { readRequestBytesWithLimit } from "../../lib/http-transfer.ts";
import { decode } from "../media/decode.ts";
import { getCharacterById, type CharacterServiceDeps } from "./service.ts";

export async function replaceAvatar(deps: CharacterServiceDeps, id: string, req: Request) {
  const card = getCharacterById(deps.db, id);
  if (!card) throw new AppError(404, "CHARACTER_NOT_FOUND", "未找到角色。");
  let png: Buffer | null = null;
  let source: v.InferOutput<typeof AvatarSourceSchema> | undefined;
  if (req.method === "PUT") {
    const type = req.headers.get("content-type")?.split(";")[0]?.trim();
    if (type === "application/json" && deps.images) {
      const parsed = v.safeParse(AvatarSourceSchema, await req.json().catch(() => null));
      if (!parsed.success) throw new AppError(400, "VALIDATION_FAILED", "请选择可用的图片。");
      source = parsed.output;
      const { data, mime } = await deps.images.read(source.sessionId, source.imageId);
      png = (await decode(data, mime, true)).data;
      deps.images.assertVisible(source.sessionId, source.imageId);
    } else {
      if (!v.is(ImageMimeSchema, type)) throw new AppError(415, "IMAGE_TYPE", "请选择 PNG、JPEG 或 WebP 图片。");
      const data = await readRequestBytesWithLimit(req, IMAGE_LIMITS.bytes, "头像不能超过 8 MiB。");
      png = (await decode(data, type, true)).data;
    }
  }
  req.signal.throwIfAborted();
  const changed = deps.db.prepare(`UPDATE characters SET avatar_png=?, version=version+1,
    updated_at_ms=MAX(updated_at_ms+1,?) WHERE id=? AND version=? AND is_neutral=0`)
    .run(png, Date.now(), id, card.version);
  if (!changed.changes) throw new AppError(412, "CONFLICT_STALE_VERSION", "角色已更新，请刷新后重试。");
  return getCharacterById(deps.db, id)!;
}
