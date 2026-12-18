import type { Migration } from "./migrations.ts";

/**
 * Migration 0036 (`0036_p11_stability_and_cleanup`):
 * 1. Drops unused `lorebook_entries_fts` virtual table and its 5 write triggers
 *    (0 production queries; BM25F/RSF runs via `zh-bm25f-hybrid`).
 * 2. Adds `memories.embedding_pending` flag to distinguish transient embedding
 *    failures after manual memory edits from an unbound embedding slot.
 * 3. Adds defense-in-depth partial unique indexes and coupled `ref_number` /
 *    `ref_end` check triggers on `workspace_change_records` and `program_run_records`.
 */
export const p11StabilityMigration: Migration = {
  version: 36,
  name: "0036_p11_stability_and_cleanup",
  up(db) {
    db.exec(`
      DROP TRIGGER IF EXISTS trg_lorebook_entries_after_insert;
      DROP TRIGGER IF EXISTS trg_lorebook_entries_after_update;
      DROP TRIGGER IF EXISTS trg_lorebook_entries_after_delete;
      DROP TRIGGER IF EXISTS trg_lorebooks_after_delete_fts;
      DROP TRIGGER IF EXISTS trg_characters_before_delete_lore_fts;
      DROP TABLE IF EXISTS lorebook_entries_fts;

      ALTER TABLE memories
        ADD COLUMN embedding_pending INTEGER NOT NULL DEFAULT 0 CHECK (embedding_pending IN (0, 1));

      CREATE UNIQUE INDEX IF NOT EXISTS workspace_change_records_reply_ref
        ON workspace_change_records(session_id, source_node_id, ref_number)
        WHERE ref_number IS NOT NULL;

      CREATE UNIQUE INDEX IF NOT EXISTS program_run_records_reply_ref
        ON program_run_records(session_id, source_node_id, ref_number)
        WHERE ref_number IS NOT NULL;

      CREATE TRIGGER IF NOT EXISTS trg_workspace_change_records_ref_check_ins
      BEFORE INSERT ON workspace_change_records
      BEGIN
        SELECT CASE
          WHEN NOT (
            (NEW.ref_number IS NULL AND NEW.ref_end IS NULL) OR
            (typeof(NEW.ref_number) = 'integer' AND NEW.ref_number >= 1 AND typeof(NEW.ref_end) = 'integer' AND NEW.ref_end >= 0)
          )
          THEN RAISE(ABORT, 'Invalid workspace_change_records ref_number/ref_end coupling')
        END;
      END;

      CREATE TRIGGER IF NOT EXISTS trg_workspace_change_records_ref_check_upd
      BEFORE UPDATE OF ref_number, ref_end ON workspace_change_records
      BEGIN
        SELECT CASE
          WHEN NOT (
            (NEW.ref_number IS NULL AND NEW.ref_end IS NULL) OR
            (typeof(NEW.ref_number) = 'integer' AND NEW.ref_number >= 1 AND typeof(NEW.ref_end) = 'integer' AND NEW.ref_end >= 0)
          )
          THEN RAISE(ABORT, 'Invalid workspace_change_records ref_number/ref_end coupling')
        END;
      END;

      CREATE TRIGGER IF NOT EXISTS trg_program_run_records_ref_check_ins
      BEFORE INSERT ON program_run_records
      BEGIN
        SELECT CASE
          WHEN NOT (
            (NEW.ref_number IS NULL AND NEW.ref_end IS NULL) OR
            (typeof(NEW.ref_number) = 'integer' AND NEW.ref_number >= 1 AND typeof(NEW.ref_end) = 'integer' AND NEW.ref_end >= 0)
          )
          THEN RAISE(ABORT, 'Invalid program_run_records ref_number/ref_end coupling')
        END;
      END;

      CREATE TRIGGER IF NOT EXISTS trg_program_run_records_ref_check_upd
      BEFORE UPDATE OF ref_number, ref_end ON program_run_records
      BEGIN
        SELECT CASE
          WHEN NOT (
            (NEW.ref_number IS NULL AND NEW.ref_end IS NULL) OR
            (typeof(NEW.ref_number) = 'integer' AND NEW.ref_number >= 1 AND typeof(NEW.ref_end) = 'integer' AND NEW.ref_end >= 0)
          )
          THEN RAISE(ABORT, 'Invalid program_run_records ref_number/ref_end coupling')
        END;
      END;
    `);
  },
};
