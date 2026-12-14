import type { Migration } from "./migrations.ts";

export const skillsMigration: Migration = {
  version: 27,
  name: "0027_skills",
  up(db) {
    db.exec(`
      CREATE TABLE skill_settings (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        extra_dirs_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(extra_dirs_json)),
        version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE skill_global_overrides (
        skill_id TEXT PRIMARY KEY NOT NULL CHECK(length(skill_id) BETWEEN 1 AND 160),
        enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE session_skill_overrides (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        skill_id TEXT NOT NULL CHECK(length(skill_id) BETWEEN 1 AND 160),
        choice TEXT NOT NULL CHECK(choice IN ('inherit', 'enabled', 'disabled')),
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (session_id, skill_id)
      );
      CREATE INDEX session_skill_overrides_skill ON session_skill_overrides(skill_id);
    `);
  },
};
