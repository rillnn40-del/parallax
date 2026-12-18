import { DOCUMENT_LIMITS } from "@parallax/shared";
import type { Migration } from "./migrations.ts";

export const documentsMigration: Migration = {
  version: 34,
  name: "0034_documents",
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS document_assets (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        format TEXT NOT NULL CHECK (format IN ('txt', 'markdown', 'json', 'code', 'pdf', 'docx')),
        bytes INTEGER NOT NULL CHECK (bytes >= 1),
        sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        status TEXT NOT NULL CHECK (status IN ('parsing', 'ready', 'failed')),
        mode TEXT CHECK (mode IS NULL OR mode IN ('short', 'long')),
        unit_kind TEXT NOT NULL CHECK (unit_kind IN ('page', 'paragraph')),
        total_units INTEGER NOT NULL DEFAULT 0 CHECK (total_units >= 0),
        extracted_units INTEGER NOT NULL DEFAULT 0 CHECK (extracted_units >= 0),
        extracted_chars INTEGER NOT NULL DEFAULT 0 CHECK (extracted_chars >= 0),
        estimated_tokens INTEGER NOT NULL DEFAULT 0 CHECK (estimated_tokens >= 0),
        truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1)),
        error_code TEXT,
        error_message TEXT,
        draft_session TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        draft_leaf TEXT,
        expires_at_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_document_assets_drafts
        ON document_assets(draft_session, expires_at_ms);

      CREATE TABLE IF NOT EXISTS document_segments (
        asset_id TEXT NOT NULL REFERENCES document_assets(id) ON DELETE CASCADE,
        segment_index INTEGER NOT NULL CHECK (segment_index >= 1),
        unit_kind TEXT NOT NULL CHECK (unit_kind IN ('page', 'paragraph')),
        label TEXT NOT NULL,
        text TEXT NOT NULL,
        char_count INTEGER NOT NULL CHECK (char_count >= 0),
        PRIMARY KEY (asset_id, segment_index)
      );

      CREATE TABLE IF NOT EXISTS message_documents (
        id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL REFERENCES message_nodes(id) ON DELETE CASCADE,
        position INTEGER NOT NULL CHECK (position >= 0),
        asset_id TEXT NOT NULL REFERENCES document_assets(id),
        reused INTEGER NOT NULL DEFAULT 0 CHECK (reused IN (0, 1)),
        created_at_ms INTEGER NOT NULL,
        UNIQUE (node_id, position)
      );

      CREATE INDEX IF NOT EXISTS idx_message_documents_asset
        ON message_documents(asset_id);

      CREATE TABLE IF NOT EXISTS document_citations (
        execution_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        source_node_id TEXT NOT NULL REFERENCES message_nodes(id) ON DELETE CASCADE,
        document_id TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        format TEXT NOT NULL CHECK (format IN ('txt', 'markdown', 'json', 'code', 'pdf', 'docx')),
        document_sha256 TEXT NOT NULL CHECK (length(document_sha256) = 64),
        document_version INTEGER NOT NULL CHECK (document_version >= 1),
        unit_kind TEXT NOT NULL CHECK (unit_kind IN ('page', 'paragraph')),
        start_unit INTEGER NOT NULL CHECK (start_unit >= 1),
        end_unit INTEGER NOT NULL CHECK (end_unit >= start_unit),
        total_units INTEGER NOT NULL CHECK (total_units >= 1),
        truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1)),
        title TEXT,
        ref_number INTEGER,
        ref_end INTEGER CHECK (
          (ref_number IS NULL AND ref_end IS NULL) OR
          (typeof(ref_number) = 'integer' AND ref_number BETWEEN 1 AND ${DOCUMENT_LIMITS.maxReplyRefs} AND typeof(ref_end) = 'integer' AND ref_end >= 0)
        ),
        access_digest TEXT NOT NULL CHECK (length(access_digest) = 64),
        created_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_document_citations_session
        ON document_citations(session_id, execution_id DESC);

      CREATE INDEX IF NOT EXISTS idx_document_citations_source
        ON document_citations(source_node_id);

      CREATE INDEX IF NOT EXISTS idx_document_citations_asset
        ON document_citations(asset_id);

      CREATE UNIQUE INDEX IF NOT EXISTS idx_document_citations_reply_ref
        ON document_citations(session_id, source_node_id, ref_number)
        WHERE ref_number IS NOT NULL;
    `);
  },
};
