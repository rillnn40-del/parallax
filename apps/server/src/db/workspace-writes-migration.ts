import type { Migration } from "./migrations.ts";

export const workspaceWritesMigration: Migration = {
  version: 28,
  name: "0028_workspace_text_writes",
  up(db) {
    db.exec(`
      ALTER TABLE workspaces
        ADD COLUMN allow_write INTEGER NOT NULL DEFAULT 0 CHECK(allow_write IN (0, 1));

      ALTER TABLE session_workspace_grants
        ADD COLUMN write_choice TEXT NOT NULL DEFAULT 'inherit'
        CHECK(write_choice IN ('inherit', 'enabled', 'disabled'));

      ALTER TABLE tool_executions
        ADD COLUMN preview_json TEXT DEFAULT NULL;

      CREATE TABLE workspace_change_records (
        execution_id TEXT PRIMARY KEY NOT NULL REFERENCES tool_executions(execution_id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        source_node_id TEXT NOT NULL REFERENCES message_nodes(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        workspace_alias TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        operation TEXT NOT NULL CHECK(operation IN ('create', 'modify', 'replace')),
        base_sha256 TEXT DEFAULT NULL,
        after_sha256 TEXT NOT NULL,
        added_lines INTEGER NOT NULL CHECK(added_lines >= 0),
        removed_lines INTEGER NOT NULL CHECK(removed_lines >= 0),
        diff_text TEXT NOT NULL,
        truncated INTEGER NOT NULL DEFAULT 0 CHECK(truncated IN (0, 1)),
        ref_number INTEGER DEFAULT NULL,
        ref_end INTEGER DEFAULT NULL,
        title TEXT DEFAULT NULL,
        access_digest TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX workspace_change_records_session_node
        ON workspace_change_records(session_id, source_node_id);
      CREATE INDEX workspace_change_records_session_ref
        ON workspace_change_records(session_id, ref_number);
    `);
  },
};
