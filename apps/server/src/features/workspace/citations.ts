import { posix } from "node:path";
import { createHash } from "node:crypto";
import type {
  ToolResultDetail,
  ToolResultSummary,
  WorkspaceFileRef,
  WorkspaceFileUnavailableReason,
} from "@parallax/shared";
import { runImmediateTransaction, type SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { activeResultSources } from "../sessions/branches.ts";
import { readContainedTextSegment } from "./paths.ts";
import { getAuthorizedWorkspaceForSession, snapshotSessionWorkspaces } from "./store.ts";

export interface StagedWorkspaceCitation {
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly workspaceId: string;
  readonly workspaceSecurityVersion: number;
  readonly relativePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly contentSha256: string;
  readonly fileSizeBytes: number;
  readonly fileMtimeMs: number;
  readonly truncated: boolean;
  refNumber?: number;
  refEnd?: number;
}

interface CitationRow {
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly sourceNodeId: string;
  readonly workspaceId: string;
  readonly workspaceAlias: string;
  readonly workspaceSecurityVersion: number;
  readonly relativePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly contentSha256: string;
  readonly fileSizeBytes: number;
  readonly fileMtimeMs: number;
  readonly truncated: number;
  readonly refNumber: number | null;
  readonly refEnd: number | null;
  readonly accessDigest: string;
  readonly createdAtMs: number;
  readonly leaf: string | null;
  readonly toolId: string;
  readonly toolDisplayName: string;
}

function citationDigest(fields: {
  readonly sessionId: string;
  readonly executionId: string;
  readonly turnId: string;
  readonly workspaceId: string;
  readonly workspaceSecurityVersion: number;
  readonly sourceNodeId: string;
  readonly relativePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly contentSha256: string;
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
        fields.workspaceSecurityVersion,
        fields.sourceNodeId,
        fields.relativePath,
        fields.startLine,
        fields.endLine,
        fields.contentSha256,
        ...(fields.refNumber == null ? [] : [fields.refNumber, fields.refEnd]),
      ]),
    )
    .digest("hex");
}

function toFileRef(row: CitationRow): WorkspaceFileRef {
  return {
    workspaceId: row.workspaceId,
    workspaceAlias: row.workspaceAlias,
    relativePath: row.relativePath,
    startLine: row.startLine,
    endLine: row.endLine,
    totalLines: row.totalLines,
    truncated: row.truncated === 1,
    versionFingerprint: row.contentSha256,
  };
}

function toSummary(row: CitationRow): ToolResultSummary {
  const fileRef = toFileRef(row);
  return {
    executionId: row.executionId,
    sessionId: row.sessionId,
    turnId: row.turnId,
    sourceNodeId: row.sourceNodeId,
    toolId: row.toolId,
    title: posix.basename(row.relativePath).replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 96) || "本地文件",
    toolDisplayName: `${row.workspaceAlias} · ${row.relativePath}`,
    serviceId: row.workspaceId,
    ...(row.refNumber !== null && row.refEnd !== null
      ? { refNumber: row.refNumber, refEnd: row.refEnd }
      : {}),
    kind: "workspace_file",
    fileRef,
    createdAtMs: row.createdAtMs,
    saved: false,
    expiresAtMs: null,
  };
}

/**
 * Persists metadata-only file citation binding (never file content or host
 * absolute path) once the assistant reply commits on the active branch.
 */
export function publishWorkspaceCitation(
  db: SqliteDb,
  staged: StagedWorkspaceCitation,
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

  const digest = citationDigest({
    sessionId: staged.sessionId,
    executionId: staged.executionId,
    turnId: staged.turnId,
    workspaceId: staged.workspaceId,
    workspaceSecurityVersion: staged.workspaceSecurityVersion,
    sourceNodeId,
    relativePath: staged.relativePath,
    startLine: staged.startLine,
    endLine: staged.endLine,
    contentSha256: staged.contentSha256,
    refNumber: staged.refNumber ?? null,
    refEnd: staged.refEnd ?? null,
  });

  runImmediateTransaction(db, (conn) => {
    conn
      .prepare(
        `INSERT INTO workspace_file_citations
          (execution_id, session_id, source_node_id, workspace_id, workspace_security_version,
           relative_path, start_line, end_line, total_lines, content_sha256, file_size_bytes,
           file_mtime_ms, truncated, ref_number, ref_end, access_digest, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        staged.executionId,
        staged.sessionId,
        sourceNodeId,
        staged.workspaceId,
        staged.workspaceSecurityVersion,
        staged.relativePath,
        staged.startLine,
        staged.endLine,
        staged.totalLines,
        staged.contentSha256,
        staged.fileSizeBytes,
        staged.fileMtimeMs,
        staged.truncated ? 1 : 0,
        staged.refNumber ?? null,
        staged.refEnd ?? null,
        digest,
        Date.now(),
      );
  });
}

export function invalidateEditedWorkspaceCitationsInTx(
  db: SqliteDb,
  sessionId: string,
  nodeId: string,
): void {
  db.prepare(
    `DELETE FROM workspace_file_citations
     WHERE session_id = ? AND (source_node_id = ? OR source_node_id IN
       (SELECT id FROM message_nodes WHERE session_id = ? AND parent_id = ? AND role = 'assistant'))`,
  ).run(sessionId, nodeId, sessionId, nodeId);
}

function* queryVerifiedCitations(
  db: SqliteDb,
  sessionId: string,
  executionId?: string,
  options?: { readonly numbers?: readonly number[]; readonly cursor?: string },
): Generator<CitationRow> {
  const sources = activeResultSources(db, sessionId);
  if (sources.size === 0) return;
  const grants = new Map(snapshotSessionWorkspaces(db, sessionId).map(ws => [ws.workspaceId, ws.securityVersion]));

  if (grants.size === 0) return;
  const numbers = options?.numbers;
  const cursor = options?.cursor;
  const clauses: string[] = [];
  if (executionId !== undefined) {
    clauses.push("AND c.execution_id = @id");
  } else {
    if (cursor !== undefined) {
      clauses.push("AND c.execution_id < @cursor");
    }
    if (numbers !== undefined) {
      clauses.push("AND c.ref_number IN (SELECT value FROM json_each(@numbers))");
    }
  }
  const filter = clauses.join(" ");
  const rows = db
    .prepare<
      [{ session: string; id: string | null; cursor: string | null; numbers: string | null }],
      CitationRow
    >(
      `SELECT c.execution_id executionId, c.session_id sessionId, e.turn_id turnId,
              c.source_node_id sourceNodeId, c.workspace_id workspaceId, w.alias workspaceAlias,
              c.workspace_security_version workspaceSecurityVersion, c.relative_path relativePath,
              c.start_line startLine, c.end_line endLine, c.total_lines totalLines,
              c.content_sha256 contentSha256, c.file_size_bytes fileSizeBytes,
              c.file_mtime_ms fileMtimeMs, c.truncated truncated,
              c.ref_number refNumber, c.ref_end refEnd, c.access_digest accessDigest,
              c.created_at_ms createdAtMs, e.leaf_id leaf,
              e.tool_id toolId, e.tool_display_name toolDisplayName
       FROM workspace_file_citations c
       JOIN tool_executions e ON e.execution_id = c.execution_id AND e.session_id = c.session_id
       JOIN workspaces w ON w.id = c.workspace_id
       WHERE c.session_id = @session AND e.status = 'succeeded' ${filter}
       ORDER BY c.execution_id DESC`,
    )
    .iterate({
      session: sessionId,
      id: executionId ?? null,
      cursor: cursor ?? null,
      numbers: numbers ? JSON.stringify(numbers) : null,
    });

  for (const row of rows) {
    if (!row.leaf || sources.get(row.sourceNodeId) !== row.leaf) continue;
    const expectedDigest = citationDigest({
      sessionId: row.sessionId,
      executionId: row.executionId,
      turnId: row.turnId,
      workspaceId: row.workspaceId,
      workspaceSecurityVersion: row.workspaceSecurityVersion,
      sourceNodeId: row.sourceNodeId,
      relativePath: row.relativePath,
      startLine: row.startLine,
      endLine: row.endLine,
      contentSha256: row.contentSha256,
      refNumber: row.refNumber,
      refEnd: row.refEnd,
    });
    if (expectedDigest !== row.accessDigest) continue;

    if (grants.get(row.workspaceId) !== row.workspaceSecurityVersion) continue;

    yield row;
  }
}

export function* visibleWorkspaceCitationSummaries(
  db: SqliteDb,
  sessionId: string,
  numbersOrOptions?: readonly number[] | { readonly numbers?: readonly number[]; readonly cursor?: string },
): Generator<ToolResultSummary> {
  const opts = Array.isArray(numbersOrOptions)
    ? { numbers: numbersOrOptions }
    : (numbersOrOptions as { readonly numbers?: readonly number[]; readonly cursor?: string } | undefined);
  for (const row of queryVerifiedCitations(db, sessionId, undefined, opts)) yield toSummary(row);
}

function mapReadErrorToUnavailableReason(
  err: unknown,
): WorkspaceFileUnavailableReason {
  if (err instanceof AppError) {
    if (err.code === "WORKSPACE_BINARY_FILE") return "binary_file";
    if (err.code === "WORKSPACE_PATH_DENIED") return "path_denied";
    if (
      err.code === "WORKSPACE_FILE_NOT_FOUND" ||
      err.code === "WORKSPACE_ROOT_UNAVAILABLE"
    ) {
      return "file_missing";
    }
  }
  return "file_unreadable";
}

/**
 * Re-verifies branch ancestry, digest, and live workspace authorization (without
 * model coupling or auto-forwarding to any LLM), then reads ONLY the bound
 * segment from disk and flags `versionChanged` if the file SHA-256 differs.
 */
export async function readWorkspaceCitationDetail(
  db: SqliteDb,
  sessionId: string,
  executionId: string,
  containsSecret?: (text: string) => boolean,
): Promise<ToolResultDetail | null> {
  const [row] = db.transaction(() =>
    [...queryVerifiedCitations(db, sessionId, executionId)],
  )();
  if (!row) return null;

  const authorized = getAuthorizedWorkspaceForSession(
    db,
    sessionId,
    row.workspaceId,
    row.workspaceSecurityVersion,
  );
  if (!authorized) {
    return null;
  }

  const summary = toSummary(row);
  const fileRef = toFileRef(row);
  const requestedLineCount = Math.max(1, row.endLine - row.startLine + 1);

  let content: ToolResultDetail["content"];
  try {
    const segment = await readContainedTextSegment(
      authorized.rootPath,
      authorized.canonicalKey,
      row.relativePath,
      row.startLine,
      requestedLineCount,
      containsSecret,
    );
    const versionChanged = segment.contentSha256 !== row.contentSha256;
    content = {
      kind: "workspace_file",
      fileRef,
      text: segment.text,
      currentStartLine: segment.startLine,
      currentEndLine: segment.endLine,
      currentTotalLines: segment.totalLines,
      versionChanged,
    };
  } catch (err) {
    content = {
      kind: "workspace_file",
      fileRef,
      versionChanged: true,
      unavailableReason: mapReadErrorToUnavailableReason(err),
    };
  }
  // The branch, grant or source may have changed while the file was open.
  const [current] = db.transaction(() => [...queryVerifiedCitations(db, sessionId, executionId)])();
  if (!current || current.accessDigest !== row.accessDigest) return null;
  return { ...summary, content };
}

export function isWorkspaceCitationExecution(
  db: SqliteDb,
  sessionId: string,
  executionId: string,
): boolean {
  return Boolean(
    db
      .prepare<[string, string], { ok: number }>(
        "SELECT 1 AS ok FROM workspace_file_citations WHERE session_id = ? AND execution_id = ?",
      )
      .get(sessionId, executionId),
  );
}
