import { createHash } from "node:crypto";
import { posix } from "node:path";
import type {
  ToolResultDetail,
  ToolResultSummary,
  WorkspaceDiffRef,
  WorkspaceEditOperation,
  WorkspaceFileUnavailableReason,
} from "@parallax/shared";
import { runImmediateTransaction, type SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { activeResultSources } from "../sessions/branches.ts";
import { recheckWorkspaceDiffConflict } from "./writes.ts";
import { getAuthorizedWorkspaceForSession, snapshotSessionWorkspaces } from "./store.ts";

export interface StagedWorkspaceChange {
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly workspaceId: string;
  readonly workspaceAlias: string;
  readonly workspaceSecurityVersion: number;
  readonly relativePath: string;
  readonly operation: WorkspaceEditOperation;
  readonly baseSha256: string | null;
  readonly afterSha256: string;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly diffText: string;
  readonly truncated: boolean;
  refNumber?: number;
  refEnd?: number;
}

interface ChangeRecordRow {
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly sourceNodeId: string;
  readonly workspaceId: string;
  readonly workspaceAlias: string;
  readonly relativePath: string;
  readonly operation: WorkspaceEditOperation;
  readonly baseSha256: string | null;
  readonly afterSha256: string;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly diffText: string;
  readonly truncated: number;
  readonly refNumber: number | null;
  readonly refEnd: number | null;
  readonly title: string | null;
  readonly accessDigest: string;
  readonly createdAtMs: number;
  readonly leaf: string | null;
  readonly toolId: string;
}

function changeDigest(fields: {
  readonly sessionId: string;
  readonly executionId: string;
  readonly turnId: string;
  readonly workspaceId: string;
  readonly sourceNodeId: string;
  readonly relativePath: string;
  readonly operation: WorkspaceEditOperation;
  readonly baseSha256: string | null;
  readonly afterSha256: string;
  readonly diffText: string;
  readonly refNumber?: number | null;
  readonly refEnd?: number | null;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        fields.sessionId,
        fields.executionId,
        fields.turnId,
        fields.workspaceId,
        fields.sourceNodeId,
        fields.relativePath,
        fields.operation,
        fields.baseSha256,
        fields.afterSha256,
        fields.diffText,
        ...(fields.refNumber == null ? [] : [fields.refNumber, fields.refEnd]),
      ]),
    )
    .digest("hex");
}

function opVerb(op: WorkspaceEditOperation): string {
  return op === "create" ? "新建" : op === "replace" ? "替换" : "修改";
}

function buildTitle(op: WorkspaceEditOperation, relativePath: string): string {
  const base = posix.basename(relativePath).replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 80) || "文本文件";
  return `${opVerb(op)} · ${base}`.slice(0, 96);
}

function toDiffRef(row: ChangeRecordRow): WorkspaceDiffRef {
  return {
    workspaceId: row.workspaceId,
    workspaceAlias: row.workspaceAlias,
    relativePath: row.relativePath,
    operation: row.operation,
    baseSha256: row.baseSha256,
    afterSha256: row.afterSha256,
    addedLines: row.addedLines,
    removedLines: row.removedLines,
    truncated: row.truncated === 1,
  };
}

function toSummary(row: ChangeRecordRow): ToolResultSummary {
  const diffRef = toDiffRef(row);
  return {
    executionId: row.executionId,
    sessionId: row.sessionId,
    turnId: row.turnId,
    sourceNodeId: row.sourceNodeId,
    toolId: row.toolId,
    title: row.title || buildTitle(row.operation, row.relativePath),
    toolDisplayName: `${row.workspaceAlias} · ${row.relativePath}`,
    serviceId: row.workspaceId,
    ...(row.refNumber !== null && row.refEnd !== null
      ? { refNumber: row.refNumber, refEnd: row.refEnd }
      : {}),
    kind: "workspace_diff",
    diffRef,
    createdAtMs: row.createdAtMs,
    saved: false,
    expiresAtMs: null,
  };
}

export function publishWorkspaceChangeRecord(
  db: SqliteDb,
  staged: StagedWorkspaceChange,
  sourceNodeId: string,
): void {
  const execution = db
    .prepare<[string, string, string, string], { leaf: string | null }>(
      `SELECT e.leaf_id AS leaf
       FROM tool_executions e
       JOIN sessions s ON s.id = e.session_id
       WHERE e.execution_id = ? AND e.session_id = ? AND e.turn_id = ?
         AND e.status = 'succeeded'
         AND s.active_leaf_id = ? AND s.branch_revision = e.branch_revision`,
    )
    .get(staged.executionId, staged.sessionId, staged.turnId, sourceNodeId);
  if (
    !execution?.leaf ||
    activeResultSources(db, staged.sessionId).get(sourceNodeId) !== execution.leaf
  ) {
    throw new AppError(404, "TOOL_RESULT_NOT_FOUND", "No visible source node.");
  }
  const authorized = getAuthorizedWorkspaceForSession(
    db,
    staged.sessionId,
    staged.workspaceId,
    staged.workspaceSecurityVersion,
  );
  if (!authorized) {
    throw new AppError(404, "TOOL_RESULT_NOT_FOUND", "Workspace no longer authorized.");
  }

  const title = buildTitle(staged.operation, staged.relativePath);
  const digest = changeDigest({
    sessionId: staged.sessionId,
    executionId: staged.executionId,
    turnId: staged.turnId,
    workspaceId: staged.workspaceId,
    sourceNodeId,
    relativePath: staged.relativePath,
    operation: staged.operation,
    baseSha256: staged.baseSha256,
    afterSha256: staged.afterSha256,
    diffText: staged.diffText,
    refNumber: staged.refNumber ?? null,
    refEnd: staged.refEnd ?? null,
  });

  runImmediateTransaction(db, (conn) => {
    conn
      .prepare(
        `INSERT INTO workspace_change_records
          (execution_id, session_id, source_node_id, workspace_id, workspace_alias,
           relative_path, operation, base_sha256, after_sha256, added_lines, removed_lines,
           diff_text, truncated, ref_number, ref_end, title, access_digest, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        staged.executionId,
        staged.sessionId,
        sourceNodeId,
        staged.workspaceId,
        staged.workspaceAlias,
        staged.relativePath,
        staged.operation,
        staged.baseSha256,
        staged.afterSha256,
        staged.addedLines,
        staged.removedLines,
        staged.diffText,
        staged.truncated ? 1 : 0,
        staged.refNumber ?? null,
        staged.refEnd ?? null,
        title,
        digest,
        Date.now(),
      );
  });
}

export function invalidateEditedWorkspaceChangesInTx(
  db: SqliteDb,
  sessionId: string,
  nodeId: string,
): void {
  db.prepare(
    `DELETE FROM workspace_change_records
     WHERE session_id = ? AND (source_node_id = ? OR source_node_id IN (
       SELECT id FROM message_nodes WHERE session_id = ? AND parent_id = ? AND role = 'assistant'
     ))`,
  ).run(sessionId, nodeId, sessionId, nodeId);
}

function queryVisibleChangeRows(
  db: SqliteDb,
  sessionId: string,
  options?: {
    readonly executionId?: string;
    readonly cursor?: string;
    readonly refNumbers?: readonly number[];
  },
): ChangeRecordRow[] {
  const clauses = ["w.session_id = @session", "e.status = 'succeeded'"];
  const params: Record<string, string | number | null> = { session: sessionId };
  if (options?.executionId !== undefined) {
    clauses.push("w.execution_id = @execId");
    params.execId = options.executionId;
  }
  if (options?.cursor !== undefined) {
    clauses.push("w.execution_id < @cursor");
    params.cursor = options.cursor;
  }
  if (options?.refNumbers && options.refNumbers.length > 0) {
    clauses.push("w.ref_number IN (SELECT value FROM json_each(@refs))");
    params.refs = JSON.stringify(options.refNumbers);
  }
  return db
    .prepare<Record<string, string | number | null>, ChangeRecordRow>(
      `SELECT w.execution_id AS executionId, w.session_id AS sessionId, e.turn_id AS turnId,
              w.source_node_id AS sourceNodeId, w.workspace_id AS workspaceId,
              w.workspace_alias AS workspaceAlias, w.relative_path AS relativePath,
              w.operation AS operation, w.base_sha256 AS baseSha256, w.after_sha256 AS afterSha256,
              w.added_lines AS addedLines, w.removed_lines AS removedLines,
              w.diff_text AS diffText, w.truncated AS truncated,
              w.ref_number AS refNumber, w.ref_end AS refEnd, w.title AS title,
              w.access_digest AS accessDigest, w.created_at_ms AS createdAtMs,
              e.leaf_id AS leaf, e.tool_id AS toolId
       FROM workspace_change_records w
       JOIN tool_executions e ON e.execution_id = w.execution_id AND e.session_id = w.session_id
       WHERE ${clauses.join(" AND ")}
       ORDER BY w.execution_id DESC`,
    )
    .all(params);
}

function isVerifiedRow(
  row: ChangeRecordRow,
  sources: ReadonlyMap<string, string | null>,
  authorizedById: ReadonlyMap<string, { readonly workspaceId: string }>,
): boolean {
  if (!row.leaf || sources.get(row.sourceNodeId) !== row.leaf) return false;
  if (!authorizedById.has(row.workspaceId)) return false;
  const expected = changeDigest({
    sessionId: row.sessionId,
    executionId: row.executionId,
    turnId: row.turnId,
    workspaceId: row.workspaceId,
    sourceNodeId: row.sourceNodeId,
    relativePath: row.relativePath,
    operation: row.operation,
    baseSha256: row.baseSha256,
    afterSha256: row.afterSha256,
    diffText: row.diffText,
    refNumber: row.refNumber,
    refEnd: row.refEnd,
  });
  return expected === row.accessDigest;
}

export function* visibleWorkspaceChangeSummaries(
  db: SqliteDb,
  sessionId: string,
  options?: readonly number[] | { readonly cursor?: string },
): Generator<ToolResultSummary> {
  const sources = activeResultSources(db, sessionId);
  const authorized = snapshotSessionWorkspaces(db, sessionId);
  if (authorized.length === 0) return;
  const byId = new Map(authorized.map((w) => [w.workspaceId, w]));
  const queryOpts = options === undefined
    ? undefined
    : Array.isArray(options)
      ? { refNumbers: options as readonly number[] }
      : (options as { readonly cursor?: string });
  const rows = queryVisibleChangeRows(db, sessionId, queryOpts);
  for (const row of rows) {
    if (isVerifiedRow(row, sources, byId)) {
      yield toSummary(row);
    }
  }
}

export async function readWorkspaceChangeDetail(
  db: SqliteDb,
  sessionId: string,
  executionId: string,
  containsSecret?: (text: string) => boolean,
): Promise<ToolResultDetail | null> {
  const verified = db.transaction(() => {
    const sources = activeResultSources(db, sessionId);
    const authorized = snapshotSessionWorkspaces(db, sessionId);
    const byId = new Map(authorized.map((w) => [w.workspaceId, w]));
    const row = queryVisibleChangeRows(db, sessionId, { executionId })[0];
    if (!row || !isVerifiedRow(row, sources, byId)) return null;
    return { row, workspace: byId.get(row.workspaceId)! };
  })();
  if (!verified) return null;

  const { row, workspace } = verified;
  const summary = toSummary(row);
  let versionChanged = false;
  let unavailableReason: WorkspaceFileUnavailableReason | undefined;

  if (containsSecret?.(row.diffText)) {
    unavailableReason = "file_unreadable";
  } else {
    const recheck = await recheckWorkspaceDiffConflict({
      rootPath: workspace.rootPath,
      canonicalKey: workspace.canonicalKey,
      relativePath: row.relativePath,
      operation: "modify",
      baseSha256: row.afterSha256,
    });
    if (!recheck.fileExists) {
      versionChanged = true;
    } else if (recheck.conflictDetected) {
      versionChanged = true;
    }
  }

  // Re-verify live workspace authorization after disk probe.
  const stillAuthorized = getAuthorizedWorkspaceForSession(db, sessionId, row.workspaceId);
  if (!stillAuthorized) return null;

  return {
    ...summary,
    content: {
      kind: "workspace_diff",
      diffRef: toDiffRef(row),
      ...(unavailableReason ? { unavailableReason } : { diffText: row.diffText }),
      versionChanged,
    },
  };
}

export function isWorkspaceChangeExecution(
  db: SqliteDb,
  sessionId: string,
  executionId: string,
): boolean {
  const hit = db
    .prepare<[string, string], { ok: number }>(
      "SELECT 1 AS ok FROM workspace_change_records WHERE session_id = ? AND execution_id = ?",
    )
    .get(sessionId, executionId);
  return Boolean(hit);
}
