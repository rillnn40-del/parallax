import { ImagePreferenceInputSchema, ImageJobInputSchema, IMAGE_LIMITS, ImageMimeSchema } from "@parallax/shared";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import * as v from "valibot";
import { AppError } from "../../lib/errors.ts";
import type { TaskTracker } from "../../lib/task-tracker.ts";
import { jsonValidator } from "../../lib/validate.ts";
import { activeLeaf, imageNotFound } from "../sessions/attachments.ts";
import { savePreferences } from "./policy.ts";
import type { ImageJobs } from "./jobs.ts";
import type { SqliteDb } from "../../db/database.ts";
import type { ImageStore } from "./store.ts";

const tooLarge = () => new AppError(413, "IMAGE_SIZE", "每张图片最多 8 MiB。");

export function mediaRoutes(store: ImageStore, tasks: TaskTracker, jobs: ImageJobs, db: SqliteDb) {
  return new Hono()
    .get("/jobs", c => c.json(jobs.list(c.req.query("sessionId") ?? "")))
    .post("/jobs", jsonValidator(ImageJobInputSchema), async c =>
      c.json(await jobs.manual(c.req.valid("json"), c.req.raw.signal), 202))
    .delete("/jobs/:id", c => c.json(jobs.cancel(c.req.query("sessionId") ?? "", c.req.param("id"))))
    .put("/preferences", jsonValidator(ImagePreferenceInputSchema), c => c.json(savePreferences(db, c.req.valid("json"))))
    .post("/:id/reuse", async c => {
      const sessionId = c.req.query("sessionId") ?? "";
      const image = await tasks.track("reuse-read", store.read(sessionId, c.req.param("id")));
      if (activeLeaf(db, sessionId) !== c.req.query("leaf")) throw imageNotFound();
      return c.json(await tasks.track("reuse-image", store.upload(sessionId, image.mime, image.data, c.req.raw.signal)), 201);
    })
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
