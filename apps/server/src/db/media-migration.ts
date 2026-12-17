import type { Migration } from "./migrations.ts";

export const mediaMigration: Migration = {
  version: 32,
  name: "0032_image_attachments",
  up(db) {
    db.exec(`
      CREATE TABLE image_assets (
        id TEXT PRIMARY KEY, mime TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
        bytes INTEGER NOT NULL, sha256 TEXT NOT NULL,
        draft_session TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        draft_leaf TEXT, expires INTEGER NOT NULL
      );
      CREATE INDEX image_drafts ON image_assets(draft_session, expires);
      CREATE TABLE message_images (
        id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES message_nodes(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, asset_id TEXT NOT NULL REFERENCES image_assets(id),
        UNIQUE(node_id, position)
      );
      CREATE INDEX image_references ON message_images(asset_id);
    `);
  },
};
