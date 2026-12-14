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
  // Wake invalid approvals immediately after commit, before awaiting any filesystem probe.
  const recheck = () => executions.recheckPending();
  return new Hono()
    .get("/workspaces", async (c) => {
      c.header("Cache-Control", "private, no-store");
      return c.json(
        { workspaces: await listWorkspaces(db), serverNowMs: Date.now() },
        200,
      );
    })
    .post(
      "/workspaces/validate",
      jsonValidator(ValidateWorkspacePathInputSchema),
      async (c) => {
        c.header("Cache-Control", "private, no-store");
        const { path } = c.req.valid("json");
        return c.json(await validateWorkspacePathOnHost(path, protectedDbPath), 200);
      },
    )
    .post("/workspaces", jsonValidator(CreateWorkspaceInputSchema), async (c) => {
      c.header("Cache-Control", "private, no-store");
      const created = await createWorkspace(db, c.req.valid("json"), protectedDbPath, recheck);
      return c.json(created, 201);
    })
    .patch(
      "/workspaces/:id",
      jsonValidator(UpdateWorkspaceInputSchema),
      async (c) => {
        c.header("Cache-Control", "private, no-store");
        const updated = await updateWorkspace(
          db,
          c.req.param("id"),
          c.req.valid("json"),
          protectedDbPath,
          recheck,
        );
        return c.json(updated, 200);
      },
    )
    .delete("/workspaces/:id", (c) => {
      c.header("Cache-Control", "private, no-store");
      deleteWorkspace(db, c.req.param("id"));
      recheck();
      return c.body(null, 204);
    })
    .get("/workspaces/:id/preview", async (c) => {
      c.header("Cache-Control", "private, no-store");
      const relativePath = c.req.query("path") ?? "";
      return c.json(
        await previewWorkspaceDirectory(db, c.req.param("id"), relativePath),
        200,
      );
    })
    .get("/sessions/:id/workspaces", async (c) => {
      c.header("Cache-Control", "private, no-store");
      return c.json(await getSessionWorkspaces(db, c.req.param("id")), 200);
    })
    .patch(
      "/sessions/:id/workspaces",
      jsonValidator(UpdateSessionWorkspacesInputSchema),
      async (c) => {
        c.header("Cache-Control", "private, no-store");
        const sessionId = c.req.param("id");
        updateSessionWorkspaces(db, sessionId, c.req.valid("json"));
        recheck();
        return c.json(await getSessionWorkspaces(db, sessionId), 200);
      },
    );
}
