import type { Migration } from "./migrations.ts";

export const usageMigration: Migration = {
  version: 30,
  name: "0030_generation_usage",
  up(db) {
    db.exec(`
      CREATE TABLE generation_usage (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        turn_id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        node_id TEXT REFERENCES message_nodes(id) ON DELETE SET NULL,
        branch_node_id TEXT,
        provider_id TEXT NOT NULL, model_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('turn','swipe','continue','impersonate')),
        status TEXT NOT NULL CHECK(status IN ('completed','aborted','failed')),
        source TEXT NOT NULL CHECK(source IN ('reported','estimated')),
        steps INTEGER NOT NULL CHECK(steps > 0),
        input INTEGER NOT NULL CHECK(input >= 0),
        cache_read INTEGER NOT NULL CHECK(cache_read >= 0),
        cache_write INTEGER NOT NULL CHECK(cache_write >= 0),
        output INTEGER NOT NULL CHECK(output >= 0),
        reasoning INTEGER NOT NULL CHECK(reasoning >= 0),
        total_tokens INTEGER NOT NULL CHECK(total_tokens >= 0),
        estimated_tokens INTEGER NOT NULL CHECK(estimated_tokens BETWEEN 0 AND total_tokens),
        created_at_ms INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX generation_usage_time ON generation_usage(created_at_ms);
      CREATE INDEX generation_usage_reply ON generation_usage(session_id, node_id, seq DESC);
      CREATE INDEX generation_usage_node ON generation_usage(node_id);
    `);
  },
};
