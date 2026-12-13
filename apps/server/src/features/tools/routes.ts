import { ApplyMcpGrantsInputSchema, ListToolExecutionsQuerySchema, ResolveToolApprovalInputSchema, TestDateTimeInputSchema, UpdateSessionToolPolicyInputSchema, UpdateToolPolicyInputSchema } from "@parallax/shared";
import { Hono } from "hono";
import type { SqliteDb } from "../../db/database.ts";
import { jsonValidator } from "../../lib/validate.ts";
import { offlineTools } from "../mcp/catalog.ts";
import { applyMcpGrants } from "./mcp-grants.ts";
import type { McpConnections } from "../mcp/connections.ts";
import { catalog } from "./catalog.ts";
import { getToolPolicy, testDateTime, updateToolPolicy } from "./policy.ts";
import * as v from "valibot";
import { AppError } from "../../lib/errors.ts";
import { type ExecutionService, listToolExecutions } from "./executions.ts";

export function createToolRoutes(db: SqliteDb, executions: ExecutionService, mcp: Pick<McpConnections, "definitions">) {
  const external = () => mcp.definitions();
  const managementCatalog = db.transaction(() => {
    const mcpTools = external();
    return { tools: catalog, mcpTools, offlineMcpTools: offlineTools(db, mcpTools), serverNowMs: Date.now() };
  });
  const policy = (target: Parameters<typeof getToolPolicy>[1]) => getToolPolicy(db, target, external);
  const update = (target: Parameters<typeof updateToolPolicy>[1], input: Parameters<typeof updateToolPolicy>[2]) => {
    updateToolPolicy(db, target, input, external);
    executions.recheckPending();
    return policy(target);
  };
  const patch = jsonValidator(UpdateToolPolicyInputSchema);
  return new Hono()
    .get("/tools", (c) => c.json(managementCatalog(), 200))
    .post("/tools/mcp-grants", jsonValidator(ApplyMcpGrantsInputSchema, { sensitive: true }), c => {
      applyMcpGrants(db, c.req.valid("json"), external);
      executions.recheckPending();
      return c.body(null, 204);
    })
    .get("/tools/policy", (c) => c.json(policy({ scope: "global" }), 200))
    .patch("/tools/policy", patch, (c) =>
      c.json(update({ scope: "global" }, c.req.valid("json")), 200))
    .get("/characters/:id/tool-policy", (c) =>
      c.json(policy({ scope: "character", id: c.req.param("id") }), 200))
    .patch("/characters/:id/tool-policy", patch, (c) =>
      c.json(update({ scope: "character", id: c.req.param("id") }, c.req.valid("json")), 200))
    .get("/sessions/:id/tool-policy", (c) =>
      c.json(policy({ scope: "session", id: c.req.param("id") }), 200))
    .patch("/sessions/:id/tool-policy", jsonValidator(UpdateSessionToolPolicyInputSchema), (c) =>
      c.json(update({ scope: "session", id: c.req.param("id") }, c.req.valid("json")), 200))
    .post("/sessions/:id/tools/datetime/test", jsonValidator(TestDateTimeInputSchema), (c) =>
      c.json(testDateTime(db, c.req.param("id")), 200))
    .get("/sessions/:id/tool-executions", (c) => {
      const query = c.req.query();
      const parsed = v.safeParse(ListToolExecutionsQuerySchema, query);
      if (!parsed.success) throw new AppError(400, "VALIDATION_FAILED", "Invalid execution query.");
      return c.json(listToolExecutions(db, c.req.param("id"), parsed.output), 200);
    })
    .post("/tool-approvals/:id/resolve", jsonValidator(ResolveToolApprovalInputSchema), (c) => {
      return c.json(executions.resolve(c.req.param("id"), c.req.valid("json")), 200);
    });
}
