import { ListToolResultsQuerySchema, ResolveToolBindingsInputSchema, SaveToolResultInputSchema } from "@parallax/shared";
import { Hono } from "hono";
import * as v from "valibot";
import type { SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { jsonValidator } from "../../lib/validate.ts";
import { resolveToolBindings } from "./branch-references.ts";
import { changeResult, getResult, listResults, resultOverview } from "./results.ts";

export function createResultRoutes(
  db: SqliteDb,
  containsSecret?: (text: string) => boolean,
  verifyDocumentAsset?: (assetId: string, bytes: number, sha256: string) => Promise<boolean>,
) {
  const emptyBody = jsonValidator(SaveToolResultInputSchema, { sensitive: true });
  return new Hono().basePath("/sessions/:id/tool-results")
    .use("*", async (c, next) => {
      c.header("Cache-Control", "private, no-store");
      // Hono supplies {} to a JSON validator for a non-JSON content type.
      // Here {} itself is valid, so require an actual JSON request first.
      if (c.req.method === "POST" && c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
        throw new AppError(400, "VALIDATION_FAILED", "Expected a JSON object.");
      }
      await next();
    })
    .get("/", c => {
      const query = v.safeParse(ListToolResultsQuerySchema, c.req.query());
      if (!query.success) throw new AppError(400, "VALIDATION_FAILED", "Invalid tool result query.");
      return c.json(listResults(db, c.req.param("id"), query.output), 200);
    })
    .get("/overview", c => c.json(resultOverview(db, c.req.param("id")), 200))
    .post("/bindings", jsonValidator(ResolveToolBindingsInputSchema, { sensitive: true }),
      c => c.json(resolveToolBindings(db, c.req.param("id"), c.req.valid("json")), 200))
    .get("/:executionId", async c => c.json(await getResult(db, c.req.param("id"), c.req.param("executionId"), containsSecret, verifyDocumentAsset), 200))
    .on("POST", ["/:executionId/pin", "/:executionId/save"], emptyBody, c => {
      changeResult(db, c.req.param("id"), c.req.param("executionId"), "pin");
      return c.body(null, 204);
    })
    .post("/:executionId/unpin", emptyBody, c => {
      changeResult(db, c.req.param("id"), c.req.param("executionId"), "unpin");
      return c.body(null, 204);
    })
    .delete("/:executionId", c => {
      changeResult(db, c.req.param("id"), c.req.param("executionId"), "delete");
      return c.body(null, 204);
    });
}
