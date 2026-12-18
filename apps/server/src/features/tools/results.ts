import {
  MAX_OVERVIEW_FILE_CITATIONS, ORDINARY_TOOL_RESULT_LIMIT, PINNED_TOOL_RESULT_LIMIT,
  type ListToolResultsQuerySchema, type ToolResultList, type ToolResultOverview, type ToolResultSummary,
} from "@parallax/shared";
import type * as v from "valibot";
import { runImmediateTransaction, type SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import {
  isWorkspaceCitationExecution,
  readWorkspaceCitationDetail,
  visibleWorkspaceCitationSummaries,
} from "../workspace/citations.ts";
import {
  isWorkspaceChangeExecution,
  readWorkspaceChangeDetail,
  visibleWorkspaceChangeSummaries,
} from "../workspace/change-records.ts";
import {
  isProgramRunExecution,
  readProgramRunDetail,
  visibleProgramRunSummaries,
} from "../programs/run-records.ts";
import {
  invalidateEditedDocumentCitationsInTx,
  isDocumentCitationExecution,
  readDocumentCitationDetail,
  visibleDocumentCitationSummaries,
} from "../documents/citations.ts";
import { preparePublication, requireResult, visibleResults, type TurnResult } from "./result-visibility.ts";

export type { TurnResult } from "./result-visibility.ts";

/** Explicit edits invalidate the original reply, not a star or an append-only Continue. */
export function invalidateEditedResultsInTx(db: SqliteDb, sessionId: string, nodeId: string) {
  db.prepare(`UPDATE reply_reference_scopes SET ref_end=NULL WHERE node_id IN
    (SELECT id FROM message_nodes WHERE session_id=? AND role='assistant' AND (id=? OR parent_id=?))`)
    .run(sessionId, nodeId, nodeId);
  db.prepare(`DELETE FROM tool_results WHERE session_id=? AND (source_node_id=? OR source_node_id IN
    (SELECT id FROM message_nodes WHERE session_id=? AND parent_id=? AND role='assistant'))`)
    .run(sessionId, nodeId, sessionId, nodeId);
  invalidateEditedDocumentCitationsInTx(db, sessionId, nodeId);
}

// Run traversal, permission checks, decoding and hashing outside the write lock to keep
// BEGIN IMMEDIATE < 5ms. Because another connection/process could commit between validation
// and lock acquisition, compare `PRAGMA main.data_version` inside BEGIN IMMEDIATE and fail
// closed with 409 TOOL_RESULT_CONFLICT if the database changed underneath us.
function writeChecked<T>(db: SqliteDb, validate: () => T, write: (conn: SqliteDb, checked: T) => void) {
  try {
    const version = db.pragma("main.data_version", { simple: true });
    const checked = db.transaction(validate)();
    runImmediateTransaction(db, conn => {
      if (conn.pragma("main.data_version", { simple: true }) !== version) {
        throw new AppError(409, "TOOL_RESULT_CONFLICT", "Database changed. Review the current result.");
      }
      write(conn, checked);
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    // Never serialize SQLite messages (trigger text, paths or result bodies).
    const code = error instanceof Error && "code" in error && typeof error.code === "string"
      && /^SQLITE_[A-Z_]{1,48}$/.test(error.code) ? error.code : "UNKNOWN";
    const type = error instanceof TypeError ? "TypeError" : error instanceof Error ? "Error" : "Unknown";
    process.stderr.write(`[parallax-server] warning: ${JSON.stringify({ component: "tool-results", code, type })}\n`);
    throw new AppError(500, "TOOL_RESULT_WRITE_FAILED", "Could not update this local result.");
  }
}

// Quotas include hidden branches. On unpin reserve one slot
// for the item being returned, without rewriting its original retention time.
function trimOrdinary(db: SqliteDb, sessionId: string, protect?: string) {
  db.prepare(`DELETE FROM tool_results WHERE execution_id IN (
    SELECT execution_id FROM tool_results WHERE session_id=? AND pinned_at_ms IS NULL AND execution_id IS NOT ?
    ORDER BY saved_at_ms DESC, execution_id DESC LIMIT -1 OFFSET ?
  )`).run(sessionId, protect ?? null, ORDINARY_TOOL_RESULT_LIMIT - (protect ? 1 : 0));
}

export function publishResult(db: SqliteDb, result: TurnResult, sourceNodeId: string) {
  writeChecked(db, () => preparePublication(db, result, sourceNodeId), (conn, { digest, json }) => {
    conn.prepare(`INSERT INTO tool_results
      (execution_id,session_id,source_node_id,server_id,access_digest,content_json,saved_at_ms,ref_number,ref_end,title)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(result.executionId, result.sessionId, sourceNodeId, result.serviceId,
        digest, json, Date.now(), result.refNumber ?? null, result.refEnd ?? null, result.title ?? null);
    trimOrdinary(conn, result.sessionId);
  });
}

export function listResults(db: SqliteDb, sessionId: string, query: v.InferOutput<typeof ListToolResultsQuerySchema>): ToolResultList {
  return db.transaction(() => {
    const term = query.q?.toLowerCase();
    const candidates: ToolResultSummary[] = [];
    const accepts = (summary: ToolResultSummary, text: string) =>
      (!query.cursor || summary.executionId < query.cursor) &&
      (!query.saved || String(summary.saved) === query.saved) &&
      (!term || [summary.title, summary.toolDisplayName, text].some(value => value?.toLowerCase().includes(term)));

    // MCP is retention-bounded. File citations are not: merge at most one page plus a sentinel.
    for (const { content, ...summary } of visibleResults(db, sessionId)) {
      if (accepts(summary, "text" in content ? content.text ?? "" : "")) candidates.push(summary);
    }
    if (query.saved !== "true") {
      let files = 0;
      for (const summary of visibleWorkspaceCitationSummaries(db, sessionId, { cursor: query.cursor })) {
        const file = summary.fileRef!;
        if (!accepts(summary, file.workspaceAlias + " " + file.relativePath)) continue;
        candidates.push(summary);
        if (++files > query.limit) break;
      }
      let diffs = 0;
      for (const summary of visibleWorkspaceChangeSummaries(db, sessionId, { cursor: query.cursor })) {
        const diff = summary.diffRef!;
        if (!accepts(summary, diff.workspaceAlias + " " + diff.relativePath)) continue;
        candidates.push(summary);
        if (++diffs > query.limit) break;
      }
      let runs = 0;
      for (const summary of visibleProgramRunSummaries(db, sessionId, { cursor: query.cursor })) {
        const run = summary.runRef!;
        if (!accepts(summary, run.programName)) continue;
        candidates.push(summary);
        if (++runs > query.limit) break;
      }
      let docs = 0;
      for (const summary of visibleDocumentCitationSummaries(db, sessionId, { cursor: query.cursor })) {
        const doc = summary.docRef!;
        if (!accepts(summary, doc.filename + " " + doc.format)) continue;
        candidates.push(summary);
        if (++docs > query.limit) break;
      }
    }
    candidates.sort(newestFirst);
    const items = candidates.slice(0, query.limit);
    const nextCursor = candidates.length > items.length ? items.at(-1)!.executionId : null;
    return { items, nextCursor, serverNowMs: Date.now() };
  })();
}

function newestFirst(a: ToolResultSummary, b: ToolResultSummary) {
  return a.executionId > b.executionId ? -1 : a.executionId < b.executionId ? 1 : 0;
}

export function resultOverview(db: SqliteDb, sessionId: string): ToolResultOverview {
  return db.transaction(() => {
    const details = visibleResults(db, sessionId);
    const workspaceRefs = [
      ...visibleWorkspaceCitationSummaries(db, sessionId),
      ...visibleWorkspaceChangeSummaries(db, sessionId),
      ...visibleProgramRunSummaries(db, sessionId),
      ...visibleDocumentCitationSummaries(db, sessionId),
    ].sort(newestFirst);
    const references: ToolResultSummary[] = [];
    let pinnedCount = 0;
    for (const { content, ...summary } of details) {
      if (content.kind === "unavailable") continue;
      references.push(summary);
      if (summary.saved) pinnedCount++;
    }
    const mcpIds = new Set(references.map(item => item.executionId));
    let fileCount = 0;
    for (const ref of workspaceRefs) {
      if (mcpIds.has(ref.executionId)) continue;
      if (++fileCount <= MAX_OVERVIEW_FILE_CITATIONS) references.push(ref);
    }
    references.sort(newestFirst);
    // Every result has exactly one execution. The ledger is independent of the current path.
    const counts = db.prepare<[string], Pick<ToolResultOverview, "recordCount" | "attentionCount">>(`
      SELECT count(*) recordCount, count(*) FILTER (WHERE status IN ('pending_approval','unknown')) attentionCount
      FROM tool_executions WHERE session_id=?`).get(sessionId)!;
    const docCitationCount = db.prepare<[string], { c: number }>(
      "SELECT count(*) AS c FROM document_citations WHERE session_id=?",
    ).get(sessionId)!.c;
    return {
      sessionId,
      recordCount: counts.recordCount + docCitationCount,
      attentionCount: counts.attentionCount,
      visibleResultCount: mcpIds.size + fileCount,
      pinnedCount,
      references,
      serverNowMs: Date.now(),
    };
  })();
}

export async function getResult(
  db: SqliteDb,
  sessionId: string,
  executionId: string,
  containsSecret?: (text: string) => boolean,
  verifyDocumentAsset?: (assetId: string, bytes: number, sha256: string) => Promise<boolean>,
) {
  const mcpDetail = db.transaction(() => visibleResults(db, sessionId, executionId)[0] ?? null)();
  if (mcpDetail) return mcpDetail;
  const fileDetail = await readWorkspaceCitationDetail(db, sessionId, executionId, containsSecret);
  if (fileDetail) return fileDetail;
  const diffDetail = await readWorkspaceChangeDetail(db, sessionId, executionId, containsSecret);
  if (diffDetail) return diffDetail;
  if (isProgramRunExecution(db, sessionId, executionId)) {
    return readProgramRunDetail(db, sessionId, executionId);
  }
  if (isDocumentCitationExecution(db, sessionId, executionId)) {
    return readDocumentCitationDetail(db, sessionId, executionId, verifyDocumentAsset);
  }
  throw new AppError(404, "TOOL_RESULT_NOT_FOUND", "No visible tool result.");
}

export function changeResult(db: SqliteDb, sessionId: string, executionId: string, action: "pin" | "unpin" | "delete") {
  if (
    isWorkspaceCitationExecution(db, sessionId, executionId) ||
    isWorkspaceChangeExecution(db, sessionId, executionId) ||
    isProgramRunExecution(db, sessionId, executionId) ||
    isDocumentCitationExecution(db, sessionId, executionId)
  ) {
    throw new AppError(
      409,
      "TOOL_RESULT_UNAVAILABLE",
      "该来源引用直接绑定原始文件或文档，不支持收藏或删除正文。",
    );
  }
  writeChecked(db, () => requireResult(db, sessionId, executionId), (conn, detail) => {
    if (action === "delete") {
      conn.prepare("DELETE FROM tool_results WHERE session_id=? AND execution_id=?").run(sessionId, executionId);
      return;
    }
    if (detail.kind === "unavailable") throw new AppError(409, "TOOL_RESULT_UNAVAILABLE", "No result body to pin.");
    const pin = action === "pin";
    if (pin === detail.saved) return;
    if (pin) {
      const count = conn.prepare("SELECT count(*) FROM tool_results WHERE session_id=? AND pinned_at_ms IS NOT NULL")
        .pluck().get(sessionId);
      if (Number(count) >= PINNED_TOOL_RESULT_LIMIT) throw new AppError(409, "TOOL_RESULT_LIMIT", "Session pin limit reached.");
    }
    conn.prepare("UPDATE tool_results SET pinned_at_ms=? WHERE session_id=? AND execution_id=?")
      .run(pin ? Date.now() : null, sessionId, executionId);
    if (!pin) trimOrdinary(conn, sessionId, executionId);
  });
}
