import { DOCUMENT_LIMITS } from "@parallax/shared";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { AppError } from "../../lib/errors.ts";
import type { TaskTracker } from "../../lib/task-tracker.ts";
import type { DocumentStore } from "./store.ts";

const MAX_UPLOAD_BODY_BYTES = DOCUMENT_LIMITS.maxBytes + 512 * 1024;
const tooLarge = () =>
  new AppError(
    413,
    "DOCUMENT_OVERSIZED",
    `文档体积超过上限（最大支持 ${Math.round(DOCUMENT_LIMITS.maxBytes / (1024 * 1024))} MiB）。`,
  );

function decodeHeaderFilename(raw: string | undefined): string {
  if (!raw) return "";
  try {
    return decodeURIComponent(raw.trim());
  } catch {
    return raw.trim();
  }
}

function parsePositiveIntQuery(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new AppError(400, "VALIDATION_ERROR", "页码或段落范围参数必须为正整数。");
  }
  return parsed;
}

export function documentRoutes(store: DocumentStore, tasks: TaskTracker) {
  return new Hono()
    .post(
      "/",
      bodyLimit({
        maxSize: MAX_UPLOAD_BODY_BYTES,
        onError: () => {
          throw tooLarge();
        },
      }),
      async (c) => {
        const sessionId = c.req.query("sessionId") ?? "";
        if (!sessionId) {
          throw new AppError(400, "VALIDATION_ERROR", "缺少会话标识 sessionId。");
        }

        const contentType = (c.req.header("content-type") ?? "").toLowerCase();
        let filename = "";
        let bytes: Uint8Array;

        if (contentType.includes("multipart/form-data")) {
          const form = await c.req.formData();
          const entry = form.get("file");
          if (!(entry instanceof File)) {
            throw new AppError(400, "VALIDATION_ERROR", "请通过 file 字段上传文档。");
          }
          filename = entry.name || "document.txt";
          if (entry.size > DOCUMENT_LIMITS.maxBytes) {
            throw tooLarge();
          }
          bytes = new Uint8Array(await entry.arrayBuffer());
        } else {
          filename =
            decodeHeaderFilename(c.req.header("x-document-filename")) ||
            c.req.query("filename") ||
            "document.txt";
          bytes = new Uint8Array(await c.req.arrayBuffer());
        }

        if (bytes.length > DOCUMENT_LIMITS.maxBytes) {
          throw tooLarge();
        }

        const item = await tasks.track(
          "document-upload",
          store.upload(sessionId, filename, bytes, c.req.raw.signal),
        );
        return c.json(item, 201);
      },
    )
    .delete("/:id", (c) => {
      store.cancel(c.req.query("sessionId") ?? "", c.req.param("id"));
      return c.body(null, 204);
    });
}

export function sessionDocumentRoutes(
  store: DocumentStore,
  tasks: TaskTracker,
) {
  return new Hono()
    .get("/:id/documents", (c) => {
      return c.json(store.listVisibleDocuments(c.req.param("id")));
    })
    .get("/:id/documents/:docId/segments", async (c) => {
      const startUnit = parsePositiveIntQuery(c.req.query("start"));
      const endUnit = parsePositiveIntQuery(c.req.query("end"));
      const data = await tasks.track(
        "document-segments-read",
        store.readSegments(c.req.param("id"), c.req.param("docId"), {
          startUnit,
          endUnit,
          allowDraft: true,
        }),
      );
      return c.json(data);
    });
}
