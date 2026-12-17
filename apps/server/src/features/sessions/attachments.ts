import { randomBytes } from "node:crypto";
import type { ImageAttachment, ImageSource, MessageNodeDto } from "@parallax/shared";
import type { SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";

export const newImageId = () => "img_" + randomBytes(16).toString("hex");
export const draftExpiry = () => Date.now() + 24 * 60 * 60 * 1000;
export const imageNotFound = () => new AppError(404, "IMAGE_NOT_FOUND", "图片已过期或不属于当前分支，请重新添加。");

export function activeLeaf(db: SqliteDb, sessionId: string): string | null {
  const row = db.prepare("SELECT active_leaf_id FROM sessions WHERE id=?").get(sessionId) as
    { active_leaf_id: string | null } | undefined;
  if (!row) throw imageNotFound();
  return row.active_leaf_id;
}

export function checkDrafts(db: SqliteDb, sessionId: string, parent: string | null, ids: readonly string[]) {
  if (!ids.length) return;
  if (activeLeaf(db, sessionId) !== parent) throw imageNotFound();
  const stmt = db.prepare("SELECT 1 FROM image_assets WHERE id=? AND draft_session=? AND draft_leaf IS ? AND expires>?");
  for (const id of ids) if (!stmt.get(id, sessionId, parent, Date.now())) throw imageNotFound();
}

export function attachInTx(db: SqliteDb, sessionId: string, parent: string | null, nodeId: string, ids: readonly string[]) {
  if (!ids.length) return;
  checkDrafts(db, sessionId, parent, ids);
  const consume = db.prepare("UPDATE image_assets SET draft_session=NULL,draft_leaf=NULL,expires=0 WHERE id=? AND draft_session=?");
  const insert = db.prepare("INSERT INTO message_images (id,node_id,position,asset_id) VALUES (?,?,?,?)");
  ids.forEach((id, position) => {
    if (!consume.run(id, sessionId).changes) throw imageNotFound();
    insert.run(id, nodeId, position, id);
  });
}

// Only rollback of a newly appended send can restore ownership of a draft.
export function restoreDraftsInTx(db: SqliteDb, sessionId: string, nodeId: string, leaf: string | null) {
  db.prepare(`UPDATE image_assets SET draft_session=?,draft_leaf=?,expires=? WHERE id IN
    (SELECT asset_id FROM message_images WHERE node_id=? AND id=asset_id)`).run(sessionId, leaf, draftExpiry(), nodeId);
}

export function withImages(db: SqliteDb, nodes: MessageNodeDto[]) {
  if (!nodes.length) return nodes;
  const grouped = new Map<string, ImageAttachment[]>();
  const rows = db.prepare(`SELECT i.node_id,i.id,a.mime,a.width,a.height,a.bytes
    FROM message_images i JOIN image_assets a ON a.id=i.asset_id JOIN message_nodes n ON n.id=i.node_id
    WHERE n.session_id=? ORDER BY i.position`).all(nodes[0]!.sessionId) as (ImageAttachment & { node_id: string })[];
  for (const { node_id, ...image } of rows) {
    const list = grouped.get(node_id) ?? [];
    list.push({ ...image, kind: "image" });
    grouped.set(node_id, list);
  }
  for (const node of nodes) {
    const images = grouped.get(node.id);
    if (images) node.attachments = images;
  }
  return nodes;
}

export function forkImageLinks(db: SqliteDb) {
  const lookup = db.prepare("SELECT id, position, asset_id FROM message_images WHERE node_id=?");
  const insert = db.prepare("INSERT INTO message_images (id,node_id,position,asset_id) VALUES (?,?,?,?)");
  return (oldId: string, nodeId: string, images: Map<string, ImageSource>) => {
    for (const row of lookup.all(oldId) as { id: string; position: number; asset_id: string }[]) {
      const id = newImageId();
      insert.run(id, nodeId, row.position, row.asset_id);
      images.set(row.id, { nodeId, id });
    }
  };
}
