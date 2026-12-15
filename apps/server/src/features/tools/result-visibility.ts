import { createHash } from "node:crypto";
import { MCP_LIMITS, ToolResultContentSchema, type ToolResultContent, type ToolResultDetail } from "@parallax/shared";
import * as v from "valibot";
import type { SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { resultIdentities } from "../mcp/catalog.ts";
import { activeResultSources } from "../sessions/branches.ts";
import { resultTitle } from "./result-title.ts";
import { boundProviderSecretMatcher } from "../providers/service.ts";
import { publicationAccess, recordedAccess } from "./policy.ts";

export interface TurnResult {
  title?: string;
  refNumber?: number;
  refEnd?: number;
  sessionId: string; executionId: string; turnId: string; serviceId: string; access: string; content: ToolResultContent;
}
type Entry = Omit<TurnResult, "content" | "refNumber" | "refEnd" | "title"> & {
  title: string | null;
  refNumber: number | null; refEnd: number | null;
  sourceNodeId: string; leaf: string | null; toolId: string;
  grantVersion: string; toolDisplayName: string; createdAtMs: number; pinnedAtMs: number | null; json: string;
};
const notFound = () => new AppError(404, "TOOL_RESULT_NOT_FOUND", "No visible tool result.");

// Preserve the legacy digest for unnumbered rows. A number and its original text boundary are immutable.
function binding(result: Pick<TurnResult, "sessionId" | "executionId" | "turnId" | "serviceId">,
  source: string, permission: string, json: string, refNumber?: number | null, refEnd?: number | null, title?: string | null) {
  return createHash("sha256").update(JSON.stringify([result.sessionId, result.executionId, result.turnId,
    result.serviceId, source, permission, json, ...(refNumber == null ? [] : [refNumber, refEnd]), ...(title == null ? [] : [title])])).digest("hex");
}

export function preparePublication(db: SqliteDb, result: TurnResult, sourceNodeId: string) {
  // The grant was captured before generation. At publication the active leaf
  // must now be this reply, directly below the user node recorded at execution.
  const execution = db.prepare<[string, string, string, string], Pick<Entry, "toolId" | "leaf" | "grantVersion"> & { fingerprint: string }>(`
    SELECT e.tool_id toolId, e.fingerprint, e.leaf_id leaf, e.grant_version grantVersion
      FROM tool_executions e JOIN sessions s ON s.id=e.session_id
      WHERE e.execution_id=? AND e.session_id=? AND e.turn_id=? AND e.status='succeeded'
        AND s.active_leaf_id=? AND s.branch_revision=e.branch_revision`)
    .get(result.executionId, result.sessionId, result.turnId, sourceNodeId);
  if (!execution?.leaf || activeResultSources(db, result.sessionId).get(sourceNodeId) !== execution.leaf) throw notFound();
  const { toolId, fingerprint, grantVersion } = execution;
  const identity = resultIdentities(db, new Set([result.serviceId])).get(toolId);
  if (identity?.serviceId !== result.serviceId || identity.fingerprint !== fingerprint) throw notFound();
  const access = publicationAccess(db, result.sessionId, toolId, fingerprint);
  if (!access || access !== result.access || recordedAccess(grantVersion) !== access) throw notFound();
  const content = v.parse(ToolResultContentSchema, result.content);
  if (content.kind === "workspace_file" || content.kind === "workspace_diff" || content.kind === "program_run") throw notFound();
  if (result.refNumber !== undefined && content.kind === "unavailable") throw notFound();
  const json = JSON.stringify(content);
  if (("text" in content && typeof content.text === "string" && Buffer.byteLength(content.text) > MCP_LIMITS.resultBytes) || Buffer.byteLength(json) > MCP_LIMITS.storageBytes) {
    throw new AppError(409, "TOOL_RESULT_UNAVAILABLE", "Result exceeds the local size limit.");
  }
  return { json, digest: binding(result, sourceNodeId, access, json, result.refNumber, result.refEnd, result.title) };
}

export function visibleResults(db: SqliteDb, sessionId: string, executionId?: string): ToolResultDetail[] {
  if (!db.prepare("SELECT 1 FROM sessions WHERE id=?").get(sessionId)) {
    throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
  }
  const filter = executionId === undefined ? "" : " AND r.execution_id=@id";
  const entries = db.prepare<[{ session: string; id: string | null }], Entry>(`
    SELECT r.execution_id executionId,r.session_id sessionId,r.source_node_id sourceNodeId,r.server_id serviceId,
      r.title, r.ref_number refNumber,r.ref_end refEnd,r.access_digest access,r.content_json json,r.pinned_at_ms pinnedAtMs,e.leaf_id leaf,e.turn_id turnId,
      e.grant_version grantVersion,e.tool_id toolId,e.tool_display_name toolDisplayName,e.updated_at_ms createdAtMs
    FROM tool_results r JOIN tool_executions e ON e.execution_id=r.execution_id AND e.session_id=r.session_id
    WHERE r.session_id=@session AND e.status='succeeded' ${filter} ORDER BY r.execution_id DESC`)
    .all({ session: sessionId, id: executionId ?? null });
  if (!entries.length) return [];
  const sources = activeResultSources(db, sessionId);
  const details: ToolResultDetail[] = [];
  const blocked = boundProviderSecretMatcher(db);
  for (const entry of entries) {
    if (!entry.leaf || sources.get(entry.sourceNodeId) !== entry.leaf) continue;
    const permission = recordedAccess(entry.grantVersion);
    if (!permission || binding(entry, entry.sourceNodeId, permission, entry.json, entry.refNumber, entry.refEnd, entry.title) !== entry.access) continue;
    const parsed = v.safeParse(ToolResultContentSchema, JSON.parse(entry.json), { abortEarly: true });
    if (!parsed.success) continue;
    const { executionId, turnId, sourceNodeId, toolId, toolDisplayName, serviceId, createdAtMs } = entry;
    const title = entry.title && !blocked(entry.title) ? entry.title : resultTitle(parsed.output, toolDisplayName, {}, blocked);
    details.push({ title, executionId, sessionId, turnId, sourceNodeId, toolId, toolDisplayName, serviceId,
      ...(entry.refNumber !== null && entry.refEnd !== null ? { refNumber: entry.refNumber, refEnd: entry.refEnd } : {}),
      createdAtMs, expiresAtMs: null, saved: entry.pinnedAtMs !== null, kind: parsed.output.kind, content: parsed.output });
  }
  return details;
}

export function requireResult(db: SqliteDb, sessionId: string, executionId: string) {
  const [detail] = visibleResults(db, sessionId, executionId);
  if (!detail) throw notFound();
  return detail;
}
