import { UsageQuerySchema } from "@parallax/shared";
import { Hono } from "hono";
import { validator } from "hono/validator";
import * as v from "valibot";
import type { SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { replyUsage, usageSummary } from "./service.ts";

function queryValidator<T extends v.GenericSchema>(schema: T) {
  return validator("query", (value: unknown): v.InferOutput<T> => {
    const result = v.safeParse(schema, value);
    if (!result.success) throw new AppError(400, "VALIDATION_FAILED", "用量查询参数无效。");
    return result.output;
  });
}

const historyQuery = v.strictObject({ cursor: v.optional(v.pipe(v.string(), v.digits())) });

export function createUsageRoutes(db: SqliteDb) {
  return new Hono()
    .get("/usage", queryValidator(UsageQuerySchema), c => {
      c.header("Cache-Control", "private, no-store");
      return c.json(usageSummary(db, c.req.valid("query").range), 200);
    })
    .get("/sessions/:id/messages/:nodeId/usage", queryValidator(historyQuery), c => {
      c.header("Cache-Control", "private, no-store");
      const cursor = Number(c.req.valid("query").cursor ?? Number.MAX_SAFE_INTEGER);
      if (!Number.isSafeInteger(cursor) || cursor < 1) {
        throw new AppError(400, "VALIDATION_FAILED", "用量记录位置无效。");
      }
      return c.json(replyUsage(db, c.req.param("id"), c.req.param("nodeId"), cursor), 200);
    });
}
