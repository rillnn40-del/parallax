import {
  CreateMcpServerInputSchema, DeleteMcpServerInputSchema, McpConnectionInputSchema, SetMcpTrustInputSchema,
  UpdateMcpPreferencesInputSchema, UpdateMcpServerInputSchema,
} from "@parallax/shared";
import { Hono } from "hono";
import type { SqliteDb } from "../../db/database.ts";
import { jsonValidator } from "../../lib/validate.ts";
import type { McpConnections } from "./connections.ts";
import { createServer, deleteServer, listServers, updateServer } from "./servers.ts";

export function createMcpRoutes(db: SqliteDb, connections: McpConnections) {
  const sensitive = { sensitive: true };
  const revision = jsonValidator(McpConnectionInputSchema, sensitive);
  return new Hono()
    .get("/", c => c.json({ servers: listServers(db), serverNowMs: Date.now() }, 200))
    .post("/", jsonValidator(CreateMcpServerInputSchema, sensitive), c =>
      c.json(createServer(db, c.req.valid("json")), 201))
    .patch("/:id", jsonValidator(UpdateMcpPreferencesInputSchema, sensitive), c =>
      c.json(updateServer(db, c.req.param("id"), c.req.valid("json")), 200))
    .put("/:id", jsonValidator(UpdateMcpServerInputSchema, sensitive), async c => {
      const result = updateServer(db, c.req.param("id"), c.req.valid("json"));
      if (!result.trusted) await connections.release(result.id);
      return c.json(result, 200);
    })
    .post("/:id/trust", jsonValidator(SetMcpTrustInputSchema, sensitive), async c => {
      const result = updateServer(db, c.req.param("id"), c.req.valid("json"));
      if (!result.trusted) await connections.release(result.id);
      return c.json(result, 200);
    })
    .delete("/:id", jsonValidator(DeleteMcpServerInputSchema, sensitive), async c => {
      const id = c.req.param("id");
      deleteServer(db, id, c.req.valid("json").expectedVersion);
      await connections.release(id);
      return c.body(null, 204);
    })
    .get("/:id/connection", c => c.json(connections.inspect(c.req.param("id")), 200))
    .post("/:id/test", revision, async c => {
      await connections.run(c.req.param("id"), c.req.valid("json").expectedVersion, "test", c.req.raw.signal);
      return c.body(null, 204);
    })
    .post("/:id/connect", revision, async c => c.json(await connections.run(
      c.req.param("id"), c.req.valid("json").expectedVersion, "connect", c.req.raw.signal), 200))
    .post("/:id/refresh", revision, async c => c.json(await connections.run(
      c.req.param("id"), c.req.valid("json").expectedVersion, "refresh", c.req.raw.signal), 200))
    .post("/:id/disconnect", revision, async c => c.json(await connections.disconnect(
      c.req.param("id"), c.req.valid("json").expectedVersion), 200));
}
