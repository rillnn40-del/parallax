import { MCP_LIMITS } from "@parallax/shared";
import type { Migration } from "./migrations.ts";

export const branchReferencesMigration: Migration = {
  version: 26,
  name: "0026_branch_scoped_references",
  requiresForeignKeysOff: true,
  up(db) {
    db.exec(`
      CREATE TABLE tool_results_next (
        execution_id TEXT PRIMARY KEY NOT NULL REFERENCES tool_executions(execution_id),
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        source_node_id TEXT NOT NULL REFERENCES message_nodes(id) ON DELETE CASCADE,
        server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
        access_digest TEXT NOT NULL CHECK(length(access_digest)=64),
        content_json TEXT NOT NULL CHECK(json_valid(content_json) AND length(CAST(content_json AS BLOB)) <= ${MCP_LIMITS.storageBytes}),
        saved_at_ms INTEGER NOT NULL,
        pinned_at_ms INTEGER,
        ref_number INTEGER,
        ref_end INTEGER CHECK (
          (ref_number IS NULL AND ref_end IS NULL) OR
          (typeof(ref_number)='integer' AND ref_number >= 1 AND typeof(ref_end)='integer' AND ref_end>=0)
        )
      );
      INSERT INTO tool_results_next SELECT execution_id,session_id,source_node_id,server_id,access_digest,
        content_json,saved_at_ms,pinned_at_ms,ref_number,ref_end FROM tool_results;
      DROP TABLE tool_results;
      ALTER TABLE tool_results_next RENAME TO tool_results;
      ALTER TABLE tool_results ADD COLUMN title TEXT CHECK(title IS NULL OR length(title) BETWEEN 1 AND 96);
      CREATE INDEX tool_results_session ON tool_results(session_id, execution_id DESC);
      CREATE INDEX tool_results_source ON tool_results(source_node_id);
      CREATE INDEX tool_results_server ON tool_results(server_id);
      CREATE INDEX tool_results_retention ON tool_results(session_id, saved_at_ms, execution_id) WHERE pinned_at_ms IS NULL;
      CREATE UNIQUE INDEX tool_results_reply_ref ON tool_results(session_id, source_node_id, ref_number)
        WHERE ref_number IS NOT NULL;

      CREATE TABLE workspace_file_citations_next (
        execution_id TEXT PRIMARY KEY NOT NULL REFERENCES tool_executions(execution_id),
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        source_node_id TEXT NOT NULL REFERENCES message_nodes(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        workspace_security_version INTEGER NOT NULL CHECK(workspace_security_version >= 1),
        relative_path TEXT NOT NULL CHECK(length(relative_path) BETWEEN 1 AND 512),
        start_line INTEGER NOT NULL CHECK(start_line >= 1),
        end_line INTEGER NOT NULL CHECK(end_line >= start_line),
        total_lines INTEGER NOT NULL CHECK(total_lines >= 1),
        content_sha256 TEXT NOT NULL CHECK(length(content_sha256) = 64),
        file_size_bytes INTEGER NOT NULL CHECK(file_size_bytes >= 0),
        file_mtime_ms INTEGER NOT NULL,
        truncated INTEGER NOT NULL DEFAULT 0 CHECK(truncated IN (0, 1)),
        ref_number INTEGER,
        ref_end INTEGER CHECK (
          (ref_number IS NULL AND ref_end IS NULL) OR
          (typeof(ref_number)='integer' AND ref_number >= 1 AND typeof(ref_end)='integer' AND ref_end>=0)
        ),
        access_digest TEXT NOT NULL CHECK(length(access_digest) = 64),
        created_at_ms INTEGER NOT NULL
      );
      INSERT INTO workspace_file_citations_next SELECT * FROM workspace_file_citations;
      DROP TABLE workspace_file_citations;
      ALTER TABLE workspace_file_citations_next RENAME TO workspace_file_citations;
      CREATE INDEX workspace_file_citations_session ON workspace_file_citations(session_id, execution_id DESC);
      CREATE INDEX workspace_file_citations_source ON workspace_file_citations(source_node_id);
      CREATE INDEX workspace_file_citations_ws ON workspace_file_citations(workspace_id);
      CREATE UNIQUE INDEX workspace_file_citations_reply_ref
        ON workspace_file_citations(session_id, source_node_id, ref_number)
        WHERE ref_number IS NOT NULL;

      CREATE INDEX workspace_file_citations_number ON workspace_file_citations(session_id,ref_number)
        WHERE ref_number IS NOT NULL;

      -- Keep reservations independent of result retention. Editing clears eligibility,
      -- not the allocated range. A copied branch never inherits these rows.
      CREATE TABLE reply_reference_scopes (
        node_id TEXT PRIMARY KEY NOT NULL REFERENCES message_nodes(id) ON DELETE CASCADE,
        ref_end INTEGER CHECK(ref_end IS NULL OR (typeof(ref_end)='integer' AND ref_end>=0)),
        first_ref INTEGER NOT NULL CHECK(first_ref>=1),
        last_ref INTEGER NOT NULL CHECK(last_ref>=first_ref-1),
        legacy INTEGER NOT NULL DEFAULT 0 CHECK(legacy IN (0,1))
      );
      INSERT INTO reply_reference_scopes(node_id,ref_end,first_ref,last_ref,legacy)
      SELECT source_node_id, min(ref_end), 1, max(ref_number), 1 FROM (
        SELECT source_node_id,ref_end,ref_number FROM tool_results WHERE ref_number IS NOT NULL
        UNION ALL
        SELECT source_node_id,ref_end,ref_number FROM workspace_file_citations WHERE ref_number IS NOT NULL
      ) GROUP BY source_node_id;
    `);
  },
};
