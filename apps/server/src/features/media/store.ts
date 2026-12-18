import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, unlinkSync, rmdirSync } from "node:fs";
import { lstat, readFile, writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { IMAGE_LIMITS, type ImageAttachment } from "@parallax/shared";
import { runImmediateTransaction, type SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { ACTIVE_PATH_CTE } from "../sessions/branches.ts";
import { activeLeaf, draftExpiry, imageNotFound, newImageId } from "../sessions/attachments.ts";

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const missing = () => new AppError(410, "IMAGE_UNAVAILABLE", "图片文件已丢失或损坏。");
const safeName = /^img_[a-f0-9]{32}$/;
const unavailable = () => new AppError(500, "MEDIA_STORAGE_FAILED", "无法访问本地图片目录。");
type Asset = ImageAttachment & { asset: string; sha256: string };

import { decode } from "./decode.ts";

export function createImageStore(db: SqliteDb) {
  const persistent = Boolean(db.name && db.name !== ":memory:");
  let root = persistent ? join(dirname(db.name), "media") : "";
  const pending = new Set<string>();
  function directory() {
    if (!root) root = mkdtempSync(join(tmpdir(), "parallax-images-"));
    if (!existsSync(root)) mkdirSync(root, { recursive: true });
    const stat = lstatSync(root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw unavailable();
    return root;
  }
  function file(id: string) {
    if (!safeName.test(id)) throw missing();
    return join(directory(), id);
  }

  function sweep(startup = false) {
    if (!root || !db.open) return;
    const removed = db.prepare(`DELETE FROM image_assets WHERE (draft_session IS NULL OR expires<=?)
      AND NOT EXISTS (SELECT 1 FROM message_images WHERE asset_id=image_assets.id)
      AND NOT EXISTS (SELECT 1 FROM image_jobs WHERE asset_id=image_assets.id) RETURNING id`)
      .all(Date.now()) as { id: string }[];
    const garbage = new Set(removed.map(row => row.id));
    if (startup && existsSync(root)) {
      const known = db.prepare("SELECT 1 FROM image_assets WHERE id=?");
      for (const id of readdirSync(directory())) {
        if (safeName.test(id) && !known.get(id) && !pending.has(id)) garbage.add(id);
      }
    }
    for (const id of garbage) {
      try { unlinkSync(file(id)); } catch { /* Retry unreferenced files at startup. */ }
    }
  }

  if (persistent) sweep(true);
  const timer = setInterval(() => { if (db.open && root) sweep(); }, 15 * 60_000);
  timer.unref();

  function resolve(sessionId: string, id: string, draft: boolean) {
    const asset = db.prepare(`${ACTIVE_PATH_CTE} SELECT a.id AS asset,a.mime,a.width,a.height,a.bytes,a.sha256 FROM image_assets a
      JOIN message_images i ON i.asset_id=a.id WHERE i.id=? AND i.node_id IN (SELECT id FROM path) AND EXISTS (SELECT 1 FROM path WHERE parent IS NULL)
      UNION ALL SELECT a.id AS asset,a.mime,a.width,a.height,a.bytes,a.sha256 FROM image_assets a
      JOIN image_jobs j ON j.asset_id=a.id
      WHERE j.session_id=? AND a.id=? AND j.status='succeeded'
      AND COALESCE(j.reply_id,j.source_id) IN (SELECT id FROM path) AND EXISTS (SELECT 1 FROM path WHERE parent IS NULL)
      UNION ALL SELECT a.id AS asset,a.mime,a.width,a.height,a.bytes,a.sha256 FROM image_assets a
      JOIN sessions s ON a.draft_session=s.id WHERE ? AND a.id=? AND s.id=? AND a.expires>?
      AND a.draft_leaf IS s.active_leaf_id`).get(sessionId, sessionId, id, sessionId, id, Number(draft), id, sessionId, Date.now()) as Asset | undefined;
    if (!asset) throw imageNotFound();
    return asset;
  }

  return {
    sweep,
    assertVisible(sessionId: string, imageId: string) { resolve(sessionId, imageId, false); },
    listVisibleGeneratedByNode(sessionId: string): Map<string, ImageAttachment[]> {
      const rows = db.prepare(`${ACTIVE_PATH_CTE}
        SELECT COALESCE(j.reply_id,j.source_id) AS nodeId, a.id, a.mime, a.width, a.height, a.bytes
        FROM image_jobs j JOIN image_assets a ON a.id=j.asset_id
        WHERE j.session_id=? AND j.status='succeeded'
          AND COALESCE(j.reply_id,j.source_id) IN (SELECT id FROM path)
          AND EXISTS (SELECT 1 FROM path WHERE parent IS NULL)
        ORDER BY j.created_at_ms ASC, j.execution_id ASC`)
        .all(sessionId, sessionId, sessionId) as (ImageAttachment & { nodeId: string })[];
      const grouped = new Map<string, ImageAttachment[]>();
      for (const { nodeId, ...image } of rows) {
        const list = grouped.get(nodeId) ?? [];
        list.push({ ...image, kind: "image" });
        grouped.set(nodeId, list);
      }
      return grouped;
    },
    close() {
      clearInterval(timer);
      if (!root) return;
      if (persistent) { sweep(); return; }
      if (!existsSync(root)) return;
      for (const id of readdirSync(directory())) if (safeName.test(id)) unlinkSync(file(id));
      rmdirSync(root);
    },
    async output(executionId: string, bytes: Uint8Array, mime: string | undefined, signal: AbortSignal) {
      const { data, info } = await decode(bytes, mime);
      const id = newImageId();
      const hash = digest(data);
      signal.throwIfAborted();
      await writeFile(file(id), data, { flag: "wx", mode: 0o600 });
      try {
        runImmediateTransaction(db, conn => {
          signal.throwIfAborted();
          conn.prepare(`INSERT INTO image_assets(id,mime,width,height,bytes,sha256,expires)
            VALUES(?,?,?,?,?,?,0)`).run(id, "image/" + info.format, info.width, info.height, data.length, hash);
          if (!conn.prepare(`UPDATE image_jobs SET asset_id=?,status='succeeded'
            WHERE execution_id=? AND status='running'`).run(id, executionId).changes) {
            throw imageNotFound();
          }
        });
      } catch (err) {
        await unlink(file(id)).catch(() => undefined);
        throw err;
      }
    },
    async upload(sessionId: string, mime: ImageAttachment["mime"], body: Uint8Array, signal: AbortSignal) {
      const leaf = activeLeaf(db, sessionId);
      const id = newImageId();
      if (pending.size >= 4) throw new AppError(429, "IMAGE_BUSY", "正在处理其他图片，请稍后重试。");
      pending.add(id);
      let written = false;
      try {
        const { info, data } = await decode(body, mime);
        const image: ImageAttachment = { id, kind: "image", mime, width: info.width, height: info.height, bytes: data.length };
        const hash = digest(data);
        if (signal.aborted) throw imageNotFound();
        await writeFile(file(id), data, { flag: "wx", mode: 0o600 });
        written = true;
        runImmediateTransaction(db, conn => {
          if (signal.aborted || activeLeaf(conn, sessionId) !== leaf) throw imageNotFound();
          const count = conn.prepare("SELECT COUNT(*) FROM image_assets WHERE draft_session IS NOT NULL AND expires>?")
            .pluck().get(Date.now()) as number;
          if (count >= 64) throw new AppError(429, "IMAGE_QUOTA", "临时图片过多，请先移除不用的图片。");
          conn.prepare(`INSERT INTO image_assets(id,mime,width,height,bytes,sha256,draft_session,draft_leaf,expires)
            VALUES(?,?,?,?,?,?,?,?,?)`).run(id, mime, info.width, info.height, data.length, hash, sessionId, leaf, draftExpiry());
        });
        return image;
      } catch (err) {
        if (written) await unlink(file(id)).catch(() => undefined);
        throw err instanceof AppError ? err : unavailable();
      } finally { pending.delete(id); }
    },
    cancel(sessionId: string, id: string) {
      const result = db.prepare("UPDATE image_assets SET draft_session=NULL WHERE id=? AND draft_session=?").run(id, sessionId);
      if (!result.changes) throw imageNotFound();
      sweep();
    },
    async read(sessionId: string, id: string, draft = false) {
      const asset = resolve(sessionId, id, draft);
      try {
        const path = file(asset.asset);
        const stat = await lstat(path);
        if (!stat.isFile() || stat.size !== asset.bytes || stat.size > IMAGE_LIMITS.bytes) throw missing();
        const data = await readFile(path);
        if (digest(data) !== asset.sha256) throw missing();
        resolve(sessionId, id, draft);
        return { data, mime: asset.mime };
      } catch (err) { throw err instanceof AppError ? err : missing(); }
    },
  };
}

export type ImageStore = ReturnType<typeof createImageStore>;
