import { createHash } from "node:crypto";
import {
  DOCUMENT_LIMITS,
  type DocumentCitationRef,
  type DocumentFormat,
  type DocumentSegmentDto,
  type DocumentUnitKind,
  type ToolResultDetail,
  type ToolResultSummary,
} from "@parallax/shared";
import { type SqliteDb, runImmediateTransaction } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { createId } from "../../lib/ids.ts";
import { activeResultSources } from "../sessions/branches.ts";
import { isAssetVisibleOnActiveBranch } from "./store.ts";

export interface StagedDocumentCitation {
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly documentId: string;
  readonly assetId: string;
  readonly filename: string;
  readonly format: DocumentFormat;
  readonly sha256: string;
  readonly version: number;
  readonly unitKind: DocumentUnitKind;
  readonly startUnit: number;
  readonly endUnit: number;
  readonly totalUnits: number;
  readonly truncated: boolean;
  readonly title?: string;
  refNumber?: number;
  refEnd?: number;
}

export function newDocumentCitationExecutionId(): string {
  return createId("docc");
}

interface DocumentCitationRow {
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly sourceNodeId: string;
  readonly documentId: string;
  readonly assetId: string;
  readonly filename: string;
  readonly format: DocumentFormat;
  readonly sha256: string;
  readonly version: number;
  readonly unitKind: DocumentUnitKind;
  readonly startUnit: number;
  readonly endUnit: number;
  readonly totalUnits: number;
  readonly truncated: number;
  readonly title: string | null;
  readonly refNumber: number | null;
  readonly refEnd: number | null;
  readonly accessDigest: string;
  readonly createdAtMs: number;
}

function formatRangeLabel(
  unitKind: DocumentUnitKind,
  startUnit: number,
  endUnit: number,
): string {
  const unit = unitKind === "page" ? "页" : "段";
  return startUnit === endUnit
    ? `第 ${startUnit} ${unit}`
    : `第 ${startUnit}-${endUnit} ${unit}`;
}

function sanitizeTitle(raw: string): string {
  const cleaned = raw.replace(/[\p{Cc}\p{Cf}]+/gu, "").trim().slice(0, 96);
  return cleaned.length > 0 ? cleaned : "引用文档";
}

function citationDigest(fields: {
  readonly sessionId: string;
  readonly executionId: string;
  readonly turnId: string;
  readonly documentId: string;
  readonly assetId: string;
  readonly version: number;
  readonly sha256: string;
  readonly sourceNodeId: string;
  readonly startUnit: number;
  readonly endUnit: number;
  readonly refNumber?: number | null;
  readonly refEnd?: number | null;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        fields.sessionId,
        fields.executionId,
        fields.turnId,
        fields.documentId,
        fields.assetId,
        fields.version,
        fields.sha256,
        fields.sourceNodeId,
        fields.startUnit,
        fields.endUnit,
        ...(fields.refNumber == null ? [] : [fields.refNumber, fields.refEnd]),
      ]),
    )
    .digest("hex");
}

function toDocRef(row: DocumentCitationRow): DocumentCitationRef {
  return {
    documentId: row.documentId,
    assetId: row.assetId,
    filename: row.filename,
    format: row.format,
    sha256: row.sha256,
    version: row.version,
    unitKind: row.unitKind,
    startUnit: row.startUnit,
    endUnit: row.endUnit,
    totalUnits: row.totalUnits,
    truncated: row.truncated === 1,
  };
}

function toSummary(row: DocumentCitationRow): ToolResultSummary {
  const docRef = toDocRef(row);
  const range = formatRangeLabel(row.unitKind, row.startUnit, row.endUnit);
  return {
    executionId: row.executionId,
    sessionId: row.sessionId,
    turnId: row.turnId,
    sourceNodeId: row.sourceNodeId,
    toolId: "document_read",
    title: sanitizeTitle(row.title ?? `${row.filename} · ${range}`),
    toolDisplayName: `${row.filename} · ${range}`,
    serviceId: row.assetId,
    ...(row.refNumber !== null && row.refEnd !== null
      ? { refNumber: row.refNumber, refEnd: row.refEnd }
      : {}),
    kind: "document_excerpt",
    docRef,
    createdAtMs: row.createdAtMs,
    saved: false,
    expiresAtMs: null,
  };
}

export function publishDocumentCitation(
  db: SqliteDb,
  staged: StagedDocumentCitation,
  sourceNodeId: string,
): void {
  const createdAtMs = Date.now();
  const title = sanitizeTitle(
    staged.title ??
      `${staged.filename} · ${formatRangeLabel(staged.unitKind, staged.startUnit, staged.endUnit)}`,
  );
  const accessDigest = citationDigest({
    sessionId: staged.sessionId,
    executionId: staged.executionId,
    turnId: staged.turnId,
    documentId: staged.documentId,
    assetId: staged.assetId,
    version: staged.version,
    sha256: staged.sha256,
    sourceNodeId,
    startUnit: staged.startUnit,
    endUnit: staged.endUnit,
    refNumber: staged.refNumber ?? null,
    refEnd: staged.refEnd ?? null,
  });

  runImmediateTransaction(db, (conn) => {
    const node = conn
      .prepare(
        "SELECT 1 FROM message_nodes WHERE id = ? AND session_id = ? AND role = 'assistant'",
      )
      .get(sourceNodeId, staged.sessionId);
    if (!node) {
      throw new AppError(
        409,
        "TOOL_RESULT_CONFLICT",
        "Target assistant message node not found for document citation.",
      );
    }

    conn
      .prepare(
        `INSERT INTO document_citations (
           execution_id, session_id, turn_id, source_node_id, document_id, asset_id,
           filename, format, document_sha256, document_version, unit_kind,
           start_unit, end_unit, total_units, truncated, title,
           ref_number, ref_end, access_digest, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        staged.executionId,
        staged.sessionId,
        staged.turnId,
        sourceNodeId,
        staged.documentId,
        staged.assetId,
        staged.filename,
        staged.format,
        staged.sha256,
        staged.version,
        staged.unitKind,
        staged.startUnit,
        staged.endUnit,
        staged.totalUnits,
        staged.truncated ? 1 : 0,
        title,
        staged.refNumber ?? null,
        staged.refEnd ?? null,
        accessDigest,
        createdAtMs,
      );
  });
}

export function invalidateEditedDocumentCitationsInTx(
  conn: SqliteDb,
  sessionId: string,
  nodeId: string,
): void {
  conn
    .prepare(
      `DELETE FROM document_citations
       WHERE session_id = ? AND (
         source_node_id = ?
         OR source_node_id IN (
           SELECT id FROM message_nodes WHERE session_id = ? AND parent_id = ? AND role = 'assistant'
         )
       )`,
    )
    .run(sessionId, nodeId, sessionId, nodeId);
}

const SELECT_DOCUMENT_CITATIONS = `
  SELECT
    execution_id AS executionId,
    session_id AS sessionId,
    turn_id AS turnId,
    source_node_id AS sourceNodeId,
    document_id AS documentId,
    asset_id AS assetId,
    filename,
    format,
    document_sha256 AS sha256,
    document_version AS version,
    unit_kind AS unitKind,
    start_unit AS startUnit,
    end_unit AS endUnit,
    total_units AS totalUnits,
    truncated,
    title,
    ref_number AS refNumber,
    ref_end AS refEnd,
    access_digest AS accessDigest,
    created_at_ms AS createdAtMs
  FROM document_citations
`;

function verifyRowDigest(row: DocumentCitationRow): boolean {
  const expected = citationDigest({
    sessionId: row.sessionId,
    executionId: row.executionId,
    turnId: row.turnId,
    documentId: row.documentId,
    assetId: row.assetId,
    version: row.version,
    sha256: row.sha256,
    sourceNodeId: row.sourceNodeId,
    startUnit: row.startUnit,
    endUnit: row.endUnit,
    refNumber: row.refNumber,
    refEnd: row.refEnd,
  });
  return row.accessDigest === expected;
}

export function visibleDocumentCitationSummaries(
  db: SqliteDb,
  sessionId: string,
  filter?: readonly number[] | { readonly cursor?: string },
): ToolResultSummary[] {
  const path = activeResultSources(db, sessionId);
  if (path.size === 0) return [];

  const refFilter = Array.isArray(filter) ? new Set<number>(filter) : null;
  const cursor =
    filter !== undefined && !Array.isArray(filter) && "cursor" in filter
      ? filter.cursor
      : undefined;

  const rows = db
    .prepare(
      `${SELECT_DOCUMENT_CITATIONS}
       WHERE session_id = ?
         ${cursor ? "AND execution_id < ?" : ""}
       ORDER BY execution_id DESC`,
    )
    .all(
      ...(cursor ? [sessionId, cursor] : [sessionId]),
    ) as DocumentCitationRow[];

  const summaries: ToolResultSummary[] = [];
  for (const row of rows) {
    if (!path.has(row.sourceNodeId)) continue;
    if (refFilter && (row.refNumber === null || !refFilter.has(row.refNumber))) {
      continue;
    }
    if (!verifyRowDigest(row)) continue;
    summaries.push(toSummary(row));
  }
  return summaries;
}

export function isDocumentCitationExecution(
  db: SqliteDb,
  sessionId: string,
  executionId: string,
): boolean {
  const row = db
    .prepare(
      "SELECT 1 FROM document_citations WHERE session_id = ? AND execution_id = ?",
    )
    .get(sessionId, executionId);
  return Boolean(row);
}

export async function readDocumentCitationDetail(
  db: SqliteDb,
  sessionId: string,
  executionId: string,
  verifyAssetIntegrity?: (
    assetId: string,
    bytes: number,
    sha256: string,
  ) => Promise<boolean>,
): Promise<ToolResultDetail> {
  const row = db
    .prepare(
      `${SELECT_DOCUMENT_CITATIONS}
       WHERE session_id = ? AND execution_id = ?`,
    )
    .get(sessionId, executionId) as DocumentCitationRow | undefined;

  if (!row || !verifyRowDigest(row)) {
    throw new AppError(404, "TOOL_RESULT_NOT_FOUND", "引用文档记录不存在或已失效。");
  }

  const path = activeResultSources(db, sessionId);
  if (!path.has(row.sourceNodeId)) {
    throw new AppError(404, "TOOL_RESULT_NOT_FOUND", "该文档引用不属于当前分支。");
  }

  const summary = toSummary(row);
  const docRef = toDocRef(row);

  const asset = db
    .prepare(
      `SELECT id, bytes, sha256, version, status
       FROM document_assets
       WHERE id = ?`,
    )
    .get(row.assetId) as
    | {
        readonly id: string;
        readonly bytes: number;
        readonly sha256: string;
        readonly version: number;
        readonly status: string;
      }
    | undefined;

  if (
    !asset ||
    asset.status !== "ready" ||
    !isAssetVisibleOnActiveBranch(db, sessionId, row.assetId)
  ) {
    return {
      ...summary,
      content: {
        kind: "document_excerpt",
        docRef,
        versionChanged: false,
        unavailableReason: "deleted",
      },
    };
  }

  if (asset.version !== row.version || asset.sha256 !== row.sha256) {
    return {
      ...summary,
      content: {
        kind: "document_excerpt",
        docRef,
        versionChanged: true,
        unavailableReason: "version_changed",
      },
    };
  }

  if (verifyAssetIntegrity) {
    const intact = await verifyAssetIntegrity(asset.id, asset.bytes, asset.sha256);
    if (!intact) {
      return {
        ...summary,
        content: {
          kind: "document_excerpt",
          docRef,
          versionChanged: false,
          unavailableReason: "unavailable",
        },
      };
    }
  }

  const rawSegments = db
    .prepare(
      `SELECT segment_index AS "index", unit_kind AS unitKind, label, text, char_count AS charCount
       FROM document_segments
       WHERE asset_id = ? AND segment_index BETWEEN ? AND ?
       ORDER BY segment_index ASC`,
    )
    .all(row.assetId, row.startUnit, row.endUnit) as DocumentSegmentDto[];

  const bounded: DocumentSegmentDto[] = [];
  let totalChars = 0;
  for (const seg of rawSegments) {
    const remaining = DOCUMENT_LIMITS.maxReadChars - totalChars;
    if (remaining <= 0) break;
    if (seg.text.length > remaining) {
      const slice = seg.text.slice(0, remaining);
      bounded.push({ ...seg, text: slice, charCount: slice.length });
      break;
    }
    bounded.push(seg);
    totalChars += seg.text.length;
  }

  return {
    ...summary,
    content: {
      kind: "document_excerpt",
      docRef,
      segments: bounded,
      versionChanged: false,
    },
  };
}
