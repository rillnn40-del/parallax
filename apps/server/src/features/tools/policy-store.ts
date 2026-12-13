import type { ApprovalMode, ToolChoice, CatalogTool } from "@parallax/shared";
import type { SqliteDb } from "../../db/database.ts";
import { catalog } from "./catalog.ts";

export type PolicyTarget = { scope: "global" } | { scope: "character" | "session"; id: string };
export type Row = { local_read_only: number; tool_id: string; choice: ToolChoice; fingerprint: string; version: number };

// Offline and retired IDs still participate in optimistic concurrency, not prompt-time policy reads.
export function policyVersion(db: SqliteDb, target: PolicyTarget) {
  return db.prepare<[string, string], { version: number }>(
    "SELECT coalesce(max(version), 0) AS version FROM tool_policies WHERE scope = ? AND owner_id = ?",
  ).get(target.scope, target.scope === "global" ? "" : target.id)!.version;
}

export function rows(db: SqliteDb, target: PolicyTarget, ids: string) {
  const records = db.prepare<[string, string, string], Row>(
    `SELECT local_read_only, tool_id, choice, fingerprint, version FROM tool_policies WHERE scope = ? AND owner_id = ?
      AND tool_id IN (SELECT value FROM json_each(?))`,
  ).all(target.scope, target.scope === "global" ? "" : target.id, ids);
  return new Map(records.map((row) => [row.tool_id, row]));
}

export function policyWriter(db: SqliteDb, target: PolicyTarget, version: number) {
  const upsert = db.prepare(`INSERT INTO tool_policies
    (scope, owner_id, character_id, session_id, tool_id, choice, fingerprint, version, local_read_only)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope, owner_id, tool_id) DO UPDATE SET
      choice = excluded.choice, fingerprint = excluded.fingerprint, version = excluded.version,
      exchange_fingerprint = NULL, local_read_only = excluded.local_read_only`);
  return (def: Pick<CatalogTool, "toolId" | "fingerprint">, choice: ToolChoice, readOnly = false) => {
    upsert.run(target.scope, target.scope === "global" ? "" : target.id,
      target.scope === "character" ? target.id : null, target.scope === "session" ? target.id : null,
      def.toolId, choice, def.fingerprint, version, Number(readOnly));
  };
}

export function readApprovalMode(db: SqliteDb, id: string) {
  return db.prepare<[string], { mode: ApprovalMode; version: number }>(
    "SELECT mode, version FROM session_approval_modes WHERE session_id = ?",
  ).get(id) ?? { mode: "ask" as const, version: 0 };
}

export function saveApprovalModeInTx(db: SqliteDb, id: string, mode: ApprovalMode, version: number) {
  db.prepare(`INSERT INTO session_approval_modes(session_id, mode, version) VALUES (?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET mode = excluded.mode, version = excluded.version`)
    .run(id, mode, version);
}

export function externalActionsOptIn(db: SqliteDb, id: string) {
  return !!db.prepare("SELECT 1 FROM tool_session_defaults WHERE session_id = ?").get(id);
}

export function resetForkActionsInTx(db: SqliteDb, id: string) {
  // Cover services that aren't connected yet, without materializing every tool in the fork transaction.
  db.prepare("INSERT INTO tool_session_defaults(session_id) VALUES (?)").run(id);
  const save = policyWriter(db, { scope: "session", id }, 1);
  for (const def of catalog) {
    if (def.category === "action") save(def, "disabled");
  }
}
