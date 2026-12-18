import type { Migration } from "./migrations.ts";

export const speechMigration: Migration = {
  version: 35,
  name: "0035_speech_jobs",
  requiresForeignKeysOff: true,
  up(db) {
    db.exec(`
      CREATE TABLE model_slot_bindings_new (
        slot TEXT PRIMARY KEY CHECK (slot IN ('chat','director','memory','embedding','rerank','image','tts')),
        provider_id TEXT REFERENCES provider_profiles(id) ON DELETE SET NULL,
        model_id TEXT NOT NULL DEFAULT '', updated_at_ms INTEGER NOT NULL
      );
      INSERT INTO model_slot_bindings_new SELECT slot,provider_id,model_id,updated_at_ms FROM model_slot_bindings;
      DROP TABLE model_slot_bindings;
      ALTER TABLE model_slot_bindings_new RENAME TO model_slot_bindings;

      CREATE TABLE speech_preferences (
        character_id TEXT PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
        voice TEXT NOT NULL, speed REAL NOT NULL CHECK(speed BETWEEN 0.25 AND 4),
        auto INTEGER NOT NULL CHECK(auto IN (0,1)),
        range TEXT NOT NULL CHECK(range IN ('full','dialogue')), version INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE speech_usage (
        job_id TEXT PRIMARY KEY, character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
        session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
        duration_ms INTEGER NOT NULL CHECK(duration_ms BETWEEN 1 AND 900000), created_at_ms INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX speech_usage_time ON speech_usage(created_at_ms);
      CREATE INDEX speech_usage_session ON speech_usage(session_id);
      CREATE INDEX speech_usage_character ON speech_usage(character_id);
      CREATE TABLE speech_jobs (
        id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE,
        character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
        session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
        node_id TEXT REFERENCES message_nodes(id) ON DELETE CASCADE,
        node_version INTEGER, cache_key TEXT NOT NULL, source_hash TEXT NOT NULL,
        origin TEXT NOT NULL CHECK(origin IN ('message','preview','automatic')),
        status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','cancelled','unknown')),
        mime TEXT, bytes INTEGER, sha256 TEXT, error TEXT, created_at_ms INTEGER NOT NULL,
        CHECK((origin='preview')=(node_id IS NULL AND session_id IS NULL))
      ) STRICT;
      CREATE UNIQUE INDEX speech_reusable ON speech_jobs(cache_key) WHERE status IN ('running','succeeded');
      CREATE INDEX speech_source ON speech_jobs(node_id);
      CREATE INDEX speech_character ON speech_jobs(character_id);
      CREATE INDEX speech_session ON speech_jobs(session_id);
      CREATE TRIGGER speech_invalidate_text AFTER UPDATE OF content ON message_nodes
        WHEN OLD.content IS NOT NEW.content BEGIN
        DELETE FROM speech_jobs WHERE node_id=OLD.id;
      END;
      CREATE TABLE speech_orphans (id TEXT PRIMARY KEY) STRICT;
      CREATE TRIGGER speech_gc AFTER DELETE ON speech_jobs WHEN OLD.status='succeeded' BEGIN
        INSERT OR IGNORE INTO speech_orphans VALUES(OLD.id);
      END;
    `);
  },
};
