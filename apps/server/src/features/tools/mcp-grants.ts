import type { ApplyMcpGrantsInput, McpToolDefinition, UpdateToolPolicyInput } from "@parallax/shared";
import { runImmediateTransaction, type SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { applyPolicyInTx } from "./policy.ts";
import type { PolicyTarget } from "./policy-store.ts";

/** One reviewed service, explicit scope changes only. */
export function applyMcpGrants(db: SqliteDb, input: ApplyMcpGrantsInput, external: () => readonly McpToolDefinition[]) {
  const { global, session, serviceId } = input;
  runImmediateTransaction(db, conn => {
    const tools = new Map(external().filter(t => t.serviceId === serviceId).map(t => [t.toolId, t]));
    const selected = session && new Set(session.changes.map(c => c.toolId));
    const apply = (target: PolicyTarget, patch: UpdateToolPolicyInput) => {
      const definitions = patch.changes.map(change => {
        const tool = tools.get(change.toolId);
        if (!tool) throw new AppError(400, "UNKNOWN_TOOL", "Select a live tool from this service.");
        if (selected && !selected.has(change.toolId)) {
          throw new AppError(403, "TOOL_NOT_ALLOWED", "Only selected session tools may be changed here.");
        }
        return tool;
      });
      applyPolicyInTx(conn, target, patch, definitions);
    };
    if (global) apply({ scope: "global" }, global);
    if (session) apply({ scope: "session", id: session.id }, session);
  });
}
