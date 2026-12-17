import { IMAGE_LIMITS, ImageMimeSchema } from "@parallax/shared";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import * as v from "valibot";
import { AppError } from "../../lib/errors.ts";
import type { TaskTracker } from "../../lib/task-tracker.ts";
import type { ImageStore } from "./store.ts";

const tooLarge = () => new AppError(413, "IMAGE_SIZE", "每张图片最多 8 MiB。");

export function mediaRoutes(store: ImageStore, tasks: TaskTracker) {
  return new Hono()
    .post("/", bodyLimit({ maxSize: IMAGE_LIMITS.bytes, onError: () => { throw tooLarge(); } }), async c => {
      const mime = v.safeParse(ImageMimeSchema, c.req.header("content-type"));
      if (!mime.success) throw new AppError(415, "IMAGE_TYPE", "请选择 PNG、JPEG 或 WebP 图片。");
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      if (bytes.length > IMAGE_LIMITS.bytes) throw tooLarge();
      const item = await tasks.track("image-upload", store.upload(c.req.query("sessionId") ?? "", mime.output, bytes, c.req.raw.signal));
      return c.json(item, 201);
    })
    .get("/:id", async c => {
      const image = await tasks.track("image-read", store.read(c.req.query("sessionId") ?? "", c.req.param("id"), true));
      return new Response(new Uint8Array(image.data), { headers: {
        "Content-Type": image.mime, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
      } });
    })
    .delete("/:id", c => {
      store.cancel(c.req.query("sessionId") ?? "", c.req.param("id"));
      return c.body(null, 204);
    });
}
