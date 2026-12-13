import {
  CreateWorkspaceInputSchema,
  UpdateSessionWorkspacesInputSchema,
  UpdateWorkspaceInputSchema,
  ValidateWorkspacePathInputSchema,
} from "@parallax/shared";
import { Hono } from "hono";
import type { SqliteDb } from "../../db/database.ts";
import { jsonValidator } from "../../lib/validate.ts";
import type { ExecutionService } from "../tools/executions.ts";
import {
  createWorkspace,
  deleteWorkspace,
  getSessionWorkspaces,
  listWorkspaces,
  previewWorkspaceDirectory,
  updateSessionWorkspaces,
  updateWorkspace,
  validateWorkspacePathOnHost,
} from "./store.ts";

export interface WorkspaceRoutesDeps {
  readonly db: SqliteDb;
  readonly executions: Pick<ExecutionService, "recheckPending">;
  readonly protectedDbPath?: string;
}

export function createWorkspaceRoutes({
  db,
  executions,
  protectedDbPath,
}: WorkspaceRoutesDeps) {
  return new Hono()
    .get("/workspaces", (c) => {
      c.header("Cache-Control", "private, no-store");
      return c.json(
        { workspaces: listWorkspaces(db), serverNowMs: Date.now() },
        200,
      );
    })
    .post(
      "/workspaces/validate",
      jsonValidator(ValidateWorkspacePathInputSchema),
      (c) => {
        c.header("Cache-Control", "private, no-store");
        const { path } = c.req.valid("json");
        return c.json(validateWorkspacePathOnHost(path, protectedDbPath), 200);
      },
    )
    .post("/workspaces", jsonValidator(CreateWorkspaceInputSchema), (c) => {
      c.header("Cache-Control", "private, no-store");
      const created = createWorkspace(db, c.req.valid("json"), protectedDbPath);
      executions.recheckPending();
      return c.json(created, 201);
    })
    .patch(
      "/workspaces/:id",
      jsonValidator(UpdateWorkspaceInputSchema),
      (c) => {
        c.header("Cache-Control", "private, no-store");
        const updated = updateWorkspace(
          db,
          c.req.param("id"),
          c.req.valid("json"),
          protectedDbPath,
        );
        executions.recheckPending();
        return c.json(updated, 200);
      },
    )
    .delete("/workspaces/:id", (c) => {
      c.header("Cache-Control", "private, no-store");
      deleteWorkspace(db, c.req.param("id"));
      executions.recheckPending();
      return c.body(null, 204);
    })
    .get("/workspaces/:id/preview", (c) => {
      c.header("Cache-Control", "private, no-store");
      const relativePath = c.req.query("path") ?? "";
      return c.json(
        previewWorkspaceDirectory(db, c.req.param("id"), relativePath),
        200,
      );
    })
    .get("/sessions/:id/workspaces", (c) => {
      c.header("Cache-Control", "private, no-store");
      return c.json(getSessionWorkspaces(db, c.req.param("id")), 200);
    })
    .patch(
      "/sessions/:id/workspaces",
      jsonValidator(UpdateSessionWorkspacesInputSchema),
      (c) => {
        c.header("Cache-Control", "private, no-store");
        const updated = updateSessionWorkspaces(
          db,
          c.req.param("id"),
          c.req.valid("json"),
        );
        executions.recheckPending();
        return c.json(updated, 200);
      },
    );
}
