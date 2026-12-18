import type { Migration } from "./migrations.ts";

export const imageJobsMigration: Migration = {
  version: 33,
  name: "0033_image_jobs",
  up(db) {
    db.exec(`
      CREATE TABLE image_preferences (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        target TEXT, version INTEGER NOT NULL
      );
      CREATE TABLE character_image_styles (
        character_id TEXT PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
        style TEXT NOT NULL, version INTEGER NOT NULL
      );
      CREATE TABLE image_jobs (
        execution_id TEXT PRIMARY KEY REFERENCES tool_executions(execution_id),
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        source_id TEXT NOT NULL REFERENCES message_nodes(id) ON DELETE CASCADE,
        reply_id TEXT REFERENCES message_nodes(id) ON DELETE CASCADE,
        origin TEXT NOT NULL CHECK(origin IN ('manual','model','mcp')),
        status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed','cancelled','unknown')),
        asset_id TEXT UNIQUE REFERENCES image_assets(id), created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX image_jobs_session ON image_jobs(session_id,created_at_ms DESC);
      CREATE INDEX image_jobs_node ON image_jobs(source_id);
      CREATE INDEX image_jobs_reply ON image_jobs(reply_id);
    `);
  },
};
