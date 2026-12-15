import { createHash } from "node:crypto";
import type {
  ProgramLaunchMode,
  ProgramRunOutcome,
  ProgramRunRef,
  ToolResultDetail,
  ToolResultSummary,
} from "@parallax/shared";
import { runImmediateTransaction, type SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { activeResultSources } from "../sessions/branches.ts";

export interface StagedProgramRun {
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly programId: string;
  readonly programName: string;
  readonly mode: ProgramLaunchMode;
  readonly outcome: ProgramRunOutcome;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly outputText: string;
  readonly truncated: boolean;
  refNumber?: number;
  refEnd?: number;
}

interface ProgramRunRow {
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly sourceNodeId: string;
  readonly programId: string;
  readonly programName: string;
  readonly mode: ProgramLaunchMode;
  readonly outcome: ProgramRunOutcome;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly outputText: string | null;
  readonly truncated: number;
  readonly title: string | null;
  readonly refNumber: number | null;
  readonly refEnd: number | null;
  readonly accessDigest: string;
  readonly createdAtMs: number;
  readonly leaf: string | null;
  readonly toolId: string;
  readonly toolDisplayName: string;
}

function runDigest(fields: {
  readonly sessionId: string;
  readonly executionId: string;
  readonly turnId: string;
  readonly programId: string;
  readonly sourceNodeId: string;
  readonly outcome: ProgramRunOutcome;
  readonly exitCode: number | null;
  readonly outputText: string;
  readonly refNumber?: number | null;
  readonly refEnd?: number | null;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        fields.sessionId,
        fields.executionId,
        fields.turnId,
        fields.programId,
        fields.sourceNodeId,
        fields.outcome,
        fields.exitCode,
        fields.outputText,
        ...(fields.refNumber == null ? [] : [fields.refNumber, fields.refEnd]),
      ]),
    )
    .digest("hex");
}

function buildRunTitle(
  name: string,
  outcome: ProgramRunOutcome,
  exitCode: number | null,
): string {
  const status =
    outcome === "launched"
      ? "已启动"
      : outcome === "timed_out"
        ? "已超时"
        : outcome === "unknown"
          ? "待核实"
          : exitCode === 0
            ? "已完成"
            : `退出(${String(exitCode ?? "?")})`;
  return `程序 · ${name}（${status}）`.slice(0, 96);
}

export function publishProgramRunRecord(
  db: SqliteDb,
  staged: StagedProgramRun,
  sourceNodeId: string,
): void {
  runImmediateTransaction(db, (conn) => {
    const exec = conn
      .prepare<
        [string, string, string, string],
        { leaf: string | null }
      >(
        `SELECT e.leaf_id AS leaf
         FROM tool_executions e
         JOIN sessions s ON s.id = e.session_id
         WHERE e.execution_id = ? AND e.session_id = ? AND e.turn_id = ?
           AND e.status IN ('succeeded', 'failed')
           AND s.active_leaf_id = ? AND s.branch_revision = e.branch_revision`,
      )
      .get(staged.executionId, staged.sessionId, staged.turnId, sourceNodeId);
    if (!exec?.leaf) return;
    if (activeResultSources(conn, staged.sessionId).get(sourceNodeId) !== exec.leaf) {
      return;
    }

    const title = buildRunTitle(staged.programName, staged.outcome, staged.exitCode);
    const digest = runDigest({
      sessionId: staged.sessionId,
      executionId: staged.executionId,
      turnId: staged.turnId,
      programId: staged.programId,
      sourceNodeId,
      outcome: staged.outcome,
      exitCode: staged.exitCode,
      outputText: staged.outputText,
      refNumber: staged.refNumber ?? null,
      refEnd: staged.refEnd ?? null,
    });

    conn
      .prepare(
        `INSERT OR REPLACE INTO program_run_records (
          execution_id, session_id, source_node_id, program_id, program_name,
          mode, outcome, exit_code, duration_ms, output_text, truncated,
          title, ref_number, ref_end, access_digest, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        staged.executionId,
        staged.sessionId,
        sourceNodeId,
        staged.programId,
        staged.programName,
        staged.mode,
        staged.outcome,
        staged.exitCode,
        staged.durationMs,
        staged.outputText,
        staged.truncated ? 1 : 0,
        title,
        staged.refNumber ?? null,
        staged.refEnd ?? null,
        digest,
        Date.now(),
      );
  });
}

function rowToRef(row: ProgramRunRow): ProgramRunRef {
  return {
    programId: row.programId,
    programName: row.programName,
    mode: row.mode,
    outcome: row.outcome,
    exitCode: row.exitCode,
    durationMs: row.durationMs,
    truncated: row.truncated === 1,
  };
}

function verifyRow(row: ProgramRunRow, sources: Map<string, string>): boolean {
  if (!row.leaf || sources.get(row.sourceNodeId) !== row.leaf) return false;
  const expected = runDigest({
    sessionId: row.sessionId,
    executionId: row.executionId,
    turnId: row.turnId,
    programId: row.programId,
    sourceNodeId: row.sourceNodeId,
    outcome: row.outcome,
    exitCode: row.exitCode,
    outputText: row.outputText ?? "",
    refNumber: row.refNumber,
    refEnd: row.refEnd,
  });
  return expected === row.accessDigest;
}

function rowToSummary(row: ProgramRunRow): ToolResultSummary {
  const title = row.title ?? buildRunTitle(row.programName, row.outcome, row.exitCode);
  return {
    executionId: row.executionId,
    sessionId: row.sessionId,
    turnId: row.turnId,
    sourceNodeId: row.sourceNodeId,
    toolId: row.toolId,
    toolDisplayName: row.toolDisplayName,
    serviceId: "program",
    title,
    ...(row.refNumber !== null && row.refEnd !== null
      ? { refNumber: row.refNumber, refEnd: row.refEnd }
      : {}),
    kind: "program_run",
    runRef: rowToRef(row),
    createdAtMs: row.createdAtMs,
    saved: false,
    expiresAtMs: null,
  };
}

export function visibleProgramRunSummaries(
  db: SqliteDb,
  sessionId: string,
  options?: readonly number[] | { readonly cursor?: string; readonly limit?: number },
): ToolResultSummary[] {
  const isList = Array.isArray(options);
  const refFilter = isList ? new Set<number>(options) : null;
  const optsObj = !isList ? (options as { readonly cursor?: string; readonly limit?: number } | undefined) : undefined;
  const cursor = optsObj?.cursor;
  const limit = optsObj?.limit;

  const sources = activeResultSources(db, sessionId);
  if (sources.size === 0) return [];

  const rows = db
    .prepare<[string], ProgramRunRow>(
      `SELECT r.execution_id AS executionId, r.session_id AS sessionId,
              e.turn_id AS turnId, r.source_node_id AS sourceNodeId,
              r.program_id AS programId, r.program_name AS programName,
              r.mode AS mode, r.outcome AS outcome, r.exit_code AS exitCode,
              r.duration_ms AS durationMs, r.output_text AS outputText,
              r.truncated AS truncated, r.title AS title,
              r.ref_number AS refNumber, r.ref_end AS refEnd,
              r.access_digest AS accessDigest, r.created_at_ms AS createdAtMs,
              e.leaf_id AS leaf, e.tool_id AS toolId,
              e.tool_display_name AS toolDisplayName
       FROM program_run_records r
       JOIN tool_executions e
         ON e.execution_id = r.execution_id AND e.session_id = r.session_id
       WHERE r.session_id = ? AND e.status IN ('succeeded', 'failed')
       ORDER BY r.execution_id DESC`,
    )
    .all(sessionId);

  const out: ToolResultSummary[] = [];
  for (const row of rows) {
    if (cursor && row.executionId >= cursor) continue;
    if (refFilter && (row.refNumber === null || !refFilter.has(row.refNumber))) {
      continue;
    }
    if (!verifyRow(row, sources)) continue;
    out.push(rowToSummary(row));
    if (limit !== undefined && out.length >= limit) break;
  }
  return out;
}

export function isProgramRunExecution(
  db: SqliteDb,
  sessionId: string,
  executionId: string,
): boolean {
  const row = db
    .prepare<[string, string], { ok: number }>(
      "SELECT 1 AS ok FROM program_run_records WHERE session_id = ? AND execution_id = ?",
    )
    .get(sessionId, executionId);
  return Boolean(row);
}

export function readProgramRunDetail(
  db: SqliteDb,
  sessionId: string,
  executionId: string,
): ToolResultDetail {
  const row = db
    .prepare<[string, string], ProgramRunRow>(
      `SELECT r.execution_id AS executionId, r.session_id AS sessionId,
              e.turn_id AS turnId, r.source_node_id AS sourceNodeId,
              r.program_id AS programId, r.program_name AS programName,
              r.mode AS mode, r.outcome AS outcome, r.exit_code AS exitCode,
              r.duration_ms AS durationMs, r.output_text AS outputText,
              r.truncated AS truncated, r.title AS title,
              r.ref_number AS refNumber, r.ref_end AS refEnd,
              r.access_digest AS accessDigest, r.created_at_ms AS createdAtMs,
              e.leaf_id AS leaf, e.tool_id AS toolId,
              e.tool_display_name AS toolDisplayName
       FROM program_run_records r
       JOIN tool_executions e
         ON e.execution_id = r.execution_id AND e.session_id = r.session_id
       WHERE r.session_id = ? AND r.execution_id = ? AND e.status IN ('succeeded', 'failed')`,
    )
    .get(sessionId, executionId);
  if (!row) {
    throw new AppError(404, "TOOL_RESULT_NOT_FOUND", "No visible tool result.");
  }
  const sources = activeResultSources(db, sessionId);
  if (!verifyRow(row, sources)) {
    throw new AppError(404, "TOOL_RESULT_NOT_FOUND", "No visible tool result.");
  }

  const summary = rowToSummary(row);
  return {
    ...summary,
    content: {
      kind: "program_run",
      runRef: rowToRef(row),
      outputText: row.outputText ?? "",
    },
  };
}

export function invalidateEditedProgramRunsInTx(
  db: SqliteDb,
  sessionId: string,
  nodeId: string,
): void {
  db.prepare(
    `DELETE FROM program_run_records
     WHERE session_id = ?
       AND (source_node_id = ? OR source_node_id IN (
         SELECT id FROM message_nodes WHERE session_id = ? AND parent_id = ? AND role = 'assistant'
       ))`,
  ).run(sessionId, nodeId, sessionId, nodeId);
}
