import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { lstat, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DOCUMENT_LIMITS,
  type DocumentAttachment,
  type DocumentErrorCode,
  type DocumentFormat,
  type DocumentMode,
  type DocumentSegmentDto,
  type DocumentSegmentsResponse,
  type DocumentStatus,
  type DocumentUnitKind,
  type MessageNodeDto,
  type SessionDocumentItem,
  type SessionDocumentsResponse,
} from "@parallax/shared";
import { type SqliteDb, runImmediateTransaction } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { ACTIVE_PATH_CTE } from "../sessions/branches.ts";
import {
  DocumentParseError,
  type ParseDocumentOptions,
  parseDocumentBytes,
} from "./parser.ts";

const SAFE_DOC_ID = /^doc_[a-f0-9]{32}$/;
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

export const newDocumentId = () => `doc_${randomBytes(16).toString("hex")}`;
export const documentDraftExpiry = () => Date.now() + DOCUMENT_LIMITS.draftTtlMs;
export const documentNotFound = () =>
  new AppError(
    404,
    "DOCUMENT_NOT_FOUND",
    "文档已过期、已移除或不属于当前分支，请重新添加或选择。",
  );
const documentUnavailable = () =>
  new AppError(410, "DOCUMENT_UNAVAILABLE", "文档源文件已丢失或校验失败。");
const storageUnavailable = () =>
  new AppError(500, "DOCUMENT_STORAGE_FAILED", "无法访问本地文档存储目录。");

function mapParseErrorCode(code: DocumentErrorCode): string {
  switch (code) {
    case "unsupported_format":
      return "DOCUMENT_UNSUPPORTED_FORMAT";
    case "oversized":
      return "DOCUMENT_OVERSIZED";
    case "corrupted":
      return "DOCUMENT_CORRUPTED";
    case "encrypted":
      return "DOCUMENT_ENCRYPTED";
    case "macro_blocked":
      return "DOCUMENT_MACRO_BLOCKED";
    case "scanned_pdf":
      return "DOCUMENT_SCANNED_PDF";
    case "empty_document":
      return "DOCUMENT_EMPTY";
    case "zip_bomb":
      return "DOCUMENT_ZIP_BOMB";
    case "too_many_pages":
      return "DOCUMENT_TOO_MANY_PAGES";
    case "parse_timeout":
      return "DOCUMENT_PARSE_TIMEOUT";
    default:
      return "DOCUMENT_PARSE_FAILED";
  }
}

export function activeSessionLeaf(db: SqliteDb, sessionId: string): string | null {
  const row = db
    .prepare("SELECT active_leaf_id FROM sessions WHERE id = ?")
    .get(sessionId) as { active_leaf_id: string | null } | undefined;
  if (!row) throw documentNotFound();
  return row.active_leaf_id;
}

interface DocumentRow {
  readonly id: string;
  readonly asset_id: string;
  readonly filename: string;
  readonly format: DocumentFormat;
  readonly bytes: number;
  readonly sha256: string;
  readonly version: number;
  readonly status: DocumentStatus;
  readonly mode: DocumentMode | null;
  readonly unit_kind: DocumentUnitKind;
  readonly total_units: number;
  readonly extracted_units: number;
  readonly extracted_chars: number;
  readonly estimated_tokens: number;
  readonly truncated: number;
  readonly error_code: DocumentErrorCode | null;
  readonly error_message: string | null;
  readonly reused?: number;
  readonly source_node_id?: string | null;
  readonly created_at_ms: number;
}

function rowToDocumentAttachment(row: DocumentRow): DocumentAttachment {
  return {
    id: row.id,
    assetId: row.asset_id,
    filename: row.filename,
    format: row.format,
    bytes: row.bytes,
    sha256: row.sha256,
    version: row.version,
    status: row.status,
    mode: row.mode,
    unitKind: row.unit_kind,
    totalUnits: row.total_units,
    extractedUnits: row.extracted_units,
    extractedChars: row.extracted_chars,
    estimatedTokens: row.estimated_tokens,
    truncated: row.truncated === 1,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    ...(row.reused !== undefined ? { reused: row.reused === 1 } : {}),
    ...(row.source_node_id !== undefined
      ? { sourceNodeId: row.source_node_id }
      : {}),
    createdAtMs: row.created_at_ms,
  };
}

export interface ResolvedTurnDocument {
  readonly requestedId: string;
  readonly source: "draft" | "history";
  readonly autoCarried?: boolean;
  readonly document: DocumentAttachment;
  readonly segments: readonly DocumentSegmentDto[];
}

export function resolveTurnDocumentSelections(
  db: SqliteDb,
  sessionId: string,
  parentLeaf: string | null,
  ids: readonly string[],
): ResolvedTurnDocument[] {
  if (ids.length === 0) return [];
  if (ids.length > DOCUMENT_LIMITS.maxPerTurn) {
    throw new AppError(
      400,
      "DOCUMENT_LIMIT_EXCEEDED",
      `单轮最多附加或引用 ${DOCUMENT_LIMITS.maxPerTurn} 份文档。`,
    );
  }
  if (activeSessionLeaf(db, sessionId) !== parentLeaf) {
    throw documentNotFound();
  }

  const now = Date.now();
  const findDraft = db.prepare(`
    SELECT
      id, id AS asset_id, filename, format, bytes, sha256, version, status, mode,
      unit_kind, total_units, extracted_units, extracted_chars, estimated_tokens,
      truncated, error_code, error_message, created_at_ms
    FROM document_assets
    WHERE id = ? AND draft_session = ? AND draft_leaf IS ? AND expires_at_ms > ? AND status = 'ready'
  `);

  const findVisibleHistory = db.prepare(`
    ${ACTIVE_PATH_CTE}
    SELECT
      m.id, a.id AS asset_id, a.filename, a.format, a.bytes, a.sha256, a.version, a.status, a.mode,
      a.unit_kind, a.total_units, a.extracted_units, a.extracted_chars, a.estimated_tokens,
      a.truncated, a.error_code, a.error_message, m.node_id AS source_node_id, m.created_at_ms
    FROM message_documents m
    JOIN document_assets a ON a.id = m.asset_id
    WHERE m.id = ?
      AND a.status = 'ready'
      AND m.node_id IN (SELECT id FROM path)
      AND EXISTS (SELECT 1 FROM path WHERE parent IS NULL)
    LIMIT 1
  `);

  const loadSegments = db.prepare(`
    SELECT segment_index AS "index", unit_kind AS unitKind, label, text, char_count AS charCount
    FROM document_segments
    WHERE asset_id = ?
    ORDER BY segment_index ASC
  `);

  const resolved: ResolvedTurnDocument[] = [];
  const seenAssets = new Set<string>();
  let totalBytes = 0;

  for (const id of ids) {
    if (!SAFE_DOC_ID.test(id)) throw documentNotFound();
    const draftRow = findDraft.get(id, sessionId, parentLeaf, now) as
      | DocumentRow
      | undefined;
    if (draftRow) {
      if (seenAssets.has(draftRow.asset_id)) continue;
      seenAssets.add(draftRow.asset_id);
      totalBytes += draftRow.bytes;
      const segments = loadSegments.all(draftRow.asset_id) as DocumentSegmentDto[];
      resolved.push({
        requestedId: id,
        source: "draft",
        document: rowToDocumentAttachment({ ...draftRow, reused: 0 }),
        segments,
      });
      continue;
    }

    const histRow = findVisibleHistory.get(sessionId, sessionId, id) as
      | DocumentRow
      | undefined;
    if (histRow) {
      if (seenAssets.has(histRow.asset_id)) continue;
      seenAssets.add(histRow.asset_id);
      totalBytes += histRow.bytes;
      const segments = loadSegments.all(histRow.asset_id) as DocumentSegmentDto[];
      resolved.push({
        requestedId: id,
        source: "history",
        document: rowToDocumentAttachment({ ...histRow, reused: 1 }),
        segments,
      });
      continue;
    }

    throw documentNotFound();
  }

  if (totalBytes > DOCUMENT_LIMITS.maxTotalBytesPerTurn) {
    throw new AppError(
      400,
      "DOCUMENT_LIMIT_EXCEEDED",
      `单轮文档总大小超过上限（最多 ${Math.round(DOCUMENT_LIMITS.maxTotalBytesPerTurn / (1024 * 1024))} MiB）。`,
    );
  }

  return resolved;
}

export function resolveBranchCarryDocuments(
  db: SqliteDb,
  sessionId: string,
  parentLeaf: string | null,
  excludeAssetIds: ReadonlySet<string>,
  limit: number,
): ResolvedTurnDocument[] {
  if (limit <= 0 || !parentLeaf) return [];
  if (activeSessionLeaf(db, sessionId) !== parentLeaf) return [];

  const rows = db
    .prepare(`
      ${ACTIVE_PATH_CTE}
      SELECT
        m.id, a.id AS asset_id, a.filename, a.format, a.bytes, a.sha256, a.version, a.status, a.mode,
        a.unit_kind, a.total_units, a.extracted_units, a.extracted_chars, a.estimated_tokens,
        a.truncated, a.error_code, a.error_message, m.node_id AS source_node_id, m.created_at_ms
      FROM message_documents m
      JOIN document_assets a ON a.id = m.asset_id
      WHERE a.status = 'ready'
        AND m.node_id IN (SELECT id FROM path)
        AND EXISTS (SELECT 1 FROM path WHERE parent IS NULL)
      ORDER BY m.created_at_ms DESC, m.position ASC, m.id ASC
    `)
    .all(sessionId, sessionId) as DocumentRow[];

  if (rows.length === 0) return [];

  const loadSegments = db.prepare(`
    SELECT segment_index AS "index", unit_kind AS unitKind, label, text, char_count AS charCount
    FROM document_segments
    WHERE asset_id = ?
    ORDER BY segment_index ASC
  `);

  const seenAssets = new Set<string>(excludeAssetIds);
  const carried: ResolvedTurnDocument[] = [];
  for (const row of rows) {
    if (carried.length >= limit) break;
    if (seenAssets.has(row.asset_id)) continue;
    seenAssets.add(row.asset_id);
    const segments = loadSegments.all(row.asset_id) as DocumentSegmentDto[];
    if (segments.length === 0) continue;
    carried.push({
      requestedId: row.id,
      source: "history",
      autoCarried: true,
      document: rowToDocumentAttachment({ ...row, reused: 1 }),
      segments,
    });
  }

  return carried;
}

export function attachDocumentsInTx(
  conn: SqliteDb,
  sessionId: string,
  parentLeaf: string | null,
  nodeId: string,
  ids: readonly string[],
): void {
  if (ids.length === 0) return;
  const selections = resolveTurnDocumentSelections(
    conn,
    sessionId,
    parentLeaf,
    ids,
  );
  const consumeDraft = conn.prepare(
    "UPDATE document_assets SET draft_session = NULL, draft_leaf = NULL, expires_at_ms = 0, updated_at_ms = ? WHERE id = ? AND draft_session = ?",
  );
  const insertLink = conn.prepare(
    "INSERT INTO message_documents (id, node_id, position, asset_id, reused, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const now = Date.now();
  selections.forEach((selection, position) => {
    if (selection.source === "draft") {
      if (!consumeDraft.run(now, selection.document.assetId, sessionId).changes) {
        throw documentNotFound();
      }
      insertLink.run(
        selection.document.assetId,
        nodeId,
        position,
        selection.document.assetId,
        0,
        now,
      );
    } else {
      insertLink.run(
        newDocumentId(),
        nodeId,
        position,
        selection.document.assetId,
        1,
        now,
      );
    }
  });
}

export function restoreDocumentDraftsInTx(
  conn: SqliteDb,
  sessionId: string,
  nodeId: string,
  leaf: string | null,
): void {
  const now = Date.now();
  conn
    .prepare(
      `UPDATE document_assets
       SET draft_session = ?, draft_leaf = ?, expires_at_ms = ?, updated_at_ms = ?
       WHERE id IN (
         SELECT asset_id FROM message_documents
         WHERE node_id = ? AND id = asset_id AND reused = 0
       )`,
    )
    .run(sessionId, leaf, documentDraftExpiry(), now, nodeId);
}

export function withDocuments(
  db: SqliteDb,
  nodes: MessageNodeDto[],
): MessageNodeDto[] {
  if (nodes.length === 0) return nodes;
  const grouped = new Map<string, DocumentAttachment[]>();
  const rows = db
    .prepare(
      `SELECT
         m.node_id, m.id, a.id AS asset_id, a.filename, a.format, a.bytes, a.sha256,
         a.version, a.status, a.mode, a.unit_kind, a.total_units, a.extracted_units,
         a.extracted_chars, a.estimated_tokens, a.truncated, a.error_code, a.error_message,
         m.reused, m.node_id AS source_node_id, m.created_at_ms
       FROM message_documents m
       JOIN document_assets a ON a.id = m.asset_id
       JOIN message_nodes n ON n.id = m.node_id
       WHERE n.session_id = ?
       ORDER BY m.position ASC`,
    )
    .all(nodes[0]!.sessionId) as Array<DocumentRow & { readonly node_id: string }>;

  for (const row of rows) {
    const list = grouped.get(row.node_id) ?? [];
    list.push(rowToDocumentAttachment(row));
    grouped.set(row.node_id, list);
  }
  for (const node of nodes) {
    const docs = grouped.get(node.id);
    if (docs && docs.length > 0) {
      node.documents = docs;
    }
  }
  return nodes;
}

export function forkDocumentLinks(db: SqliteDb) {
  const lookup = db.prepare(
    "SELECT position, asset_id, reused, created_at_ms FROM message_documents WHERE node_id = ? ORDER BY position ASC",
  );
  const insert = db.prepare(
    "INSERT INTO message_documents (id, node_id, position, asset_id, reused, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
  );
  return (oldNodeId: string, newNodeId: string) => {
    const rows = lookup.all(oldNodeId) as Array<{
      readonly position: number;
      readonly asset_id: string;
      readonly reused: number;
      readonly created_at_ms: number;
    }>;
    for (const row of rows) {
      insert.run(
        newDocumentId(),
        newNodeId,
        row.position,
        row.asset_id,
        row.reused,
        row.created_at_ms,
      );
    }
  };
}

export function isAssetVisibleOnActiveBranch(
  db: SqliteDb,
  sessionId: string,
  assetId: string,
): boolean {
  const row = db
    .prepare(
      `${ACTIVE_PATH_CTE}
       SELECT 1 FROM message_documents m
       WHERE m.asset_id = ?
         AND m.node_id IN (SELECT id FROM path)
         AND EXISTS (SELECT 1 FROM path WHERE parent IS NULL)
       LIMIT 1`,
    )
    .get(sessionId, sessionId, assetId);
  return Boolean(row);
}

export function createDocumentStore(db: SqliteDb) {
  const persistent = Boolean(db.name && db.name !== ":memory:");
  let root = persistent ? join(dirname(db.name), "media", "docs") : "";
  const pending = new Set<string>();

  function directory(): string {
    if (!root) {
      root = mkdtempSync(join(tmpdir(), "parallax-docs-"));
    }
    if (!existsSync(root)) {
      mkdirSync(root, { recursive: true });
    }
    const stat = lstatSync(root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw storageUnavailable();
    }
    return root;
  }

  function filePath(assetId: string): string {
    if (!SAFE_DOC_ID.test(assetId)) throw documentUnavailable();
    return join(directory(), assetId);
  }

  function sweep(startup = false): void {
    if (!root || !db.open) return;
    const removed = db
      .prepare(
        `DELETE FROM document_assets
         WHERE (draft_session IS NULL OR expires_at_ms <= ?)
           AND NOT EXISTS (SELECT 1 FROM message_documents WHERE asset_id = document_assets.id)
         RETURNING id`,
      )
      .all(Date.now()) as Array<{ readonly id: string }>;
    const garbage = new Set(removed.map((row) => row.id));
    if (startup && existsSync(root)) {
      const known = db.prepare("SELECT 1 FROM document_assets WHERE id = ?");
      for (const name of readdirSync(directory())) {
        if (SAFE_DOC_ID.test(name) && !known.get(name) && !pending.has(name)) {
          garbage.add(name);
        }
      }
    }
    for (const id of garbage) {
      try {
        unlinkSync(filePath(id));
      } catch {
        // Best-effort orphan file cleanup; retried on next startup sweep.
      }
    }
  }

  if (persistent) sweep(true);
  const timer = setInterval(() => {
    if (db.open && root) sweep();
  }, 15 * 60_000);
  timer.unref();

  async function verifyAssetIntegrity(
    assetId: string,
    expectedBytes: number,
    expectedSha256: string,
  ): Promise<boolean> {
    try {
      const target = filePath(assetId);
      const stat = await lstat(target);
      if (
        stat.isSymbolicLink() ||
        !stat.isFile() ||
        stat.size !== expectedBytes ||
        stat.size > DOCUMENT_LIMITS.maxBytes
      ) {
        return false;
      }
      const raw = await readFile(target);
      return digest(raw) === expectedSha256;
    } catch {
      return false;
    }
  }

  return {
    sweep,
    verifyAssetIntegrity,
    close(): void {
      clearInterval(timer);
      if (!root) return;
      if (persistent) {
        sweep();
        return;
      }
      if (!existsSync(root)) return;
      for (const name of readdirSync(directory())) {
        if (SAFE_DOC_ID.test(name)) {
          try {
            unlinkSync(filePath(name));
          } catch {
            // Ignore temp cleanup races on close.
          }
        }
      }
      try {
        rmdirSync(root);
      } catch {
        // Ignore non-empty temp dir on close.
      }
    },

    async upload(
      sessionId: string,
      filename: string,
      data: Uint8Array,
      signal?: AbortSignal,
      options?: ParseDocumentOptions,
    ): Promise<DocumentAttachment> {
      const leaf = activeSessionLeaf(db, sessionId);
      const id = newDocumentId();
      if (pending.size >= 4) {
        throw new AppError(
          429,
          "DOCUMENT_BUSY",
          "正在解析其他文档，请稍后再试。",
        );
      }
      pending.add(id);
      let written = false;

      try {
        const parsed = await parseDocumentBytes(filename, data, {
          ...options,
          signal,
        });
        if (signal?.aborted) throw documentNotFound();

        const hash = digest(data);
        const now = Date.now();
        await writeFile(filePath(id), data, { flag: "wx", mode: 0o600 });
        written = true;

        runImmediateTransaction(db, (conn) => {
          if (signal?.aborted || activeSessionLeaf(conn, sessionId) !== leaf) {
            throw documentNotFound();
          }
          const draftCount = conn
            .prepare(
              "SELECT COUNT(*) FROM document_assets WHERE draft_session IS NOT NULL AND expires_at_ms > ?",
            )
            .pluck()
            .get(now) as number;
          if (draftCount >= 32) {
            throw new AppError(
              429,
              "DOCUMENT_QUOTA",
              "临时文档草稿过多，请先移除不用的文档。",
            );
          }

          conn
            .prepare(
              `INSERT INTO document_assets (
                 id, filename, format, bytes, sha256, version, status, mode, unit_kind,
                 total_units, extracted_units, extracted_chars, estimated_tokens,
                 truncated, error_code, error_message, draft_session, draft_leaf,
                 expires_at_ms, created_at_ms, updated_at_ms
               ) VALUES (?, ?, ?, ?, ?, 1, 'ready', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
            )
            .run(
              id,
              parsed.filename,
              parsed.format,
              data.length,
              hash,
              parsed.mode,
              parsed.unitKind,
              parsed.totalUnits,
              parsed.extractedUnits,
              parsed.extractedChars,
              parsed.estimatedTokens,
              parsed.truncated ? 1 : 0,
              sessionId,
              leaf,
              documentDraftExpiry(),
              now,
              now,
            );

          const insertSegment = conn.prepare(
            `INSERT INTO document_segments (asset_id, segment_index, unit_kind, label, text, char_count)
             VALUES (?, ?, ?, ?, ?, ?)`,
          );
          for (const segment of parsed.segments) {
            insertSegment.run(
              id,
              segment.index,
              segment.unitKind,
              segment.label,
              segment.text,
              segment.charCount,
            );
          }
        });

        return {
          id,
          assetId: id,
          filename: parsed.filename,
          format: parsed.format,
          bytes: data.length,
          sha256: hash,
          version: 1,
          status: "ready",
          mode: parsed.mode,
          unitKind: parsed.unitKind,
          totalUnits: parsed.totalUnits,
          extractedUnits: parsed.extractedUnits,
          extractedChars: parsed.extractedChars,
          estimatedTokens: parsed.estimatedTokens,
          truncated: parsed.truncated,
          errorCode: null,
          errorMessage: null,
          reused: false,
          sourceNodeId: null,
          createdAtMs: now,
        };
      } catch (err) {
        if (written) {
          await unlink(filePath(id)).catch(() => undefined);
        }
        if (err instanceof AppError) throw err;
        if (err instanceof DocumentParseError) {
          throw new AppError(
            err.httpStatus,
            mapParseErrorCode(err.errorCode),
            err.message,
          );
        }
        throw storageUnavailable();
      } finally {
        pending.delete(id);
      }
    },

    cancel(sessionId: string, id: string): void {
      if (!SAFE_DOC_ID.test(id)) throw documentNotFound();
      const result = db
        .prepare(
          "UPDATE document_assets SET draft_session = NULL, draft_leaf = NULL, expires_at_ms = 0, updated_at_ms = ? WHERE id = ? AND draft_session = ?",
        )
        .run(Date.now(), id, sessionId);
      if (!result.changes) throw documentNotFound();
      sweep();
    },

    listVisibleDocuments(sessionId: string): SessionDocumentsResponse {
      activeSessionLeaf(db, sessionId);
      const rows = db
        .prepare(
          `${ACTIVE_PATH_CTE}
           SELECT
             m.id, a.id AS asset_id, a.filename, a.format, a.bytes, a.sha256, a.version,
             a.status, a.mode, a.unit_kind, a.total_units, a.extracted_units,
             a.extracted_chars, a.estimated_tokens, a.truncated, a.error_code,
             a.error_message, m.reused, m.node_id AS source_node_id, m.created_at_ms
           FROM message_documents m
           JOIN document_assets a ON a.id = m.asset_id
           WHERE a.status = 'ready'
             AND m.node_id IN (SELECT id FROM path)
             AND EXISTS (SELECT 1 FROM path WHERE parent IS NULL)
           ORDER BY m.created_at_ms DESC, m.position ASC`,
        )
        .all(sessionId, sessionId) as DocumentRow[];

      const deduped = new Map<string, SessionDocumentItem>();
      for (const row of rows) {
        if (deduped.has(row.asset_id)) continue;
        deduped.set(row.asset_id, {
          document: rowToDocumentAttachment(row),
          sourceNodeId: row.source_node_id ?? "",
          attachedAtMs: row.created_at_ms,
        });
      }

      return {
        sessionId,
        documents: [...deduped.values()],
        serverNowMs: Date.now(),
      };
    },

    async readSegments(
      sessionId: string,
      docId: string,
      options?: {
        readonly startUnit?: number;
        readonly endUnit?: number;
        readonly allowDraft?: boolean;
      },
    ): Promise<DocumentSegmentsResponse> {
      if (!SAFE_DOC_ID.test(docId)) throw documentNotFound();
      const allowDraft = options?.allowDraft ?? true;
      const now = Date.now();
      const row = db
        .prepare(
          `${ACTIVE_PATH_CTE}
           SELECT
             m.id, a.id AS asset_id, a.filename, a.format, a.bytes, a.sha256, a.version,
             a.status, a.mode, a.unit_kind, a.total_units, a.extracted_units,
             a.extracted_chars, a.estimated_tokens, a.truncated, a.error_code,
             a.error_message, m.reused, m.node_id AS source_node_id, m.created_at_ms
           FROM message_documents m
           JOIN document_assets a ON a.id = m.asset_id
           WHERE (m.id = ? OR a.id = ?)
             AND a.status = 'ready'
             AND m.node_id IN (SELECT id FROM path)
             AND EXISTS (SELECT 1 FROM path WHERE parent IS NULL)
           UNION ALL
           SELECT
             a.id, a.id AS asset_id, a.filename, a.format, a.bytes, a.sha256, a.version,
             a.status, a.mode, a.unit_kind, a.total_units, a.extracted_units,
             a.extracted_chars, a.estimated_tokens, a.truncated, a.error_code,
             a.error_message, 0 AS reused, NULL AS source_node_id, a.created_at_ms
           FROM document_assets a
           JOIN sessions s ON a.draft_session = s.id
           WHERE ? = 1
             AND a.id = ?
             AND s.id = ?
             AND a.status = 'ready'
             AND a.expires_at_ms > ?
             AND a.draft_leaf IS s.active_leaf_id
           LIMIT 1`,
        )
        .get(
          sessionId,
          sessionId,
          docId,
          docId,
          allowDraft ? 1 : 0,
          docId,
          sessionId,
          now,
        ) as DocumentRow | undefined;

      if (!row) throw documentNotFound();

      const intact = await verifyAssetIntegrity(row.asset_id, row.bytes, row.sha256);
      if (!intact) throw documentUnavailable();

      const maxUnit = Math.max(1, row.extracted_units);
      const startUnit = Math.max(
        1,
        Math.min(maxUnit, Math.floor(options?.startUnit ?? 1)),
      );
      const requestedEnd =
        options?.endUnit !== undefined
          ? Math.floor(options.endUnit)
          : startUnit + DOCUMENT_LIMITS.maxReadRangeUnits - 1;
      const endUnit = Math.max(
        startUnit,
        Math.min(
          maxUnit,
          startUnit + DOCUMENT_LIMITS.maxReadRangeUnits - 1,
          requestedEnd,
        ),
      );

      const rawSegments = db
        .prepare(
          `SELECT segment_index AS "index", unit_kind AS unitKind, label, text, char_count AS charCount
           FROM document_segments
           WHERE asset_id = ? AND segment_index BETWEEN ? AND ?
           ORDER BY segment_index ASC`,
        )
        .all(row.asset_id, startUnit, endUnit) as DocumentSegmentDto[];

      const bounded: DocumentSegmentDto[] = [];
      let totalChars = 0;
      let rangeTruncated = false;
      for (const seg of rawSegments) {
        const remaining = DOCUMENT_LIMITS.maxReadChars - totalChars;
        if (remaining <= 0) {
          rangeTruncated = true;
          break;
        }
        if (seg.text.length > remaining) {
          const slice = seg.text.slice(0, remaining);
          bounded.push({ ...seg, text: slice, charCount: slice.length });
          totalChars += slice.length;
          rangeTruncated = true;
          break;
        }
        bounded.push(seg);
        totalChars += seg.text.length;
      }

      return {
        document: rowToDocumentAttachment(row),
        startUnit,
        endUnit: bounded.at(-1)?.index ?? endUnit,
        totalUnits: row.total_units,
        truncated: row.truncated === 1 || rangeTruncated,
        segments: bounded,
        serverNowMs: Date.now(),
      };
    },
  };
}

export type DocumentStore = ReturnType<typeof createDocumentStore>;
