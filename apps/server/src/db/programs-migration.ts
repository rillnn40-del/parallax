import type { Migration } from "./migrations.ts";

export const programsMigration: Migration = {
  version: 29,
  name: "0029_registered_programs",
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS registered_programs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        executable_path TEXT NOT NULL,
        working_dir TEXT NOT NULL,
        args_json TEXT NOT NULL DEFAULT '[]',
        mode TEXT NOT NULL DEFAULT 'managed' CHECK (mode IN ('managed', 'launch')),
        timeout_ms INTEGER NOT NULL DEFAULT 15000,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        trusted INTEGER NOT NULL DEFAULT 0 CHECK (trusted IN (0, 1)),
        version INTEGER NOT NULL DEFAULT 1,
        security_version INTEGER NOT NULL DEFAULT 1,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_program_grants (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        program_id TEXT NOT NULL REFERENCES registered_programs(id) ON DELETE CASCADE,
        choice TEXT NOT NULL CHECK (choice IN ('enabled', 'disabled')),
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (session_id, program_id)
      );

      CREATE INDEX IF NOT EXISTS idx_session_program_grants_program
        ON session_program_grants(program_id);

      CREATE TABLE IF NOT EXISTS program_run_records (
        execution_id TEXT PRIMARY KEY REFERENCES tool_executions(execution_id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        source_node_id TEXT NOT NULL REFERENCES message_nodes(id) ON DELETE CASCADE,
        program_id TEXT NOT NULL,
        program_name TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('managed', 'launch')),
        outcome TEXT NOT NULL CHECK (outcome IN ('exited', 'launched', 'timed_out', 'unknown')),
        exit_code INTEGER,
        duration_ms INTEGER NOT NULL,
        output_text TEXT,
        truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1)),
        title TEXT,
        ref_number INTEGER,
        ref_end INTEGER,
        access_digest TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_program_run_records_session_node
        ON program_run_records(session_id, source_node_id, execution_id);

      CREATE INDEX IF NOT EXISTS idx_program_run_records_session_ref
        ON program_run_records(session_id, ref_number);
    `);
  },
};
