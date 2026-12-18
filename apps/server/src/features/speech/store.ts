import { unlinkSync } from "node:fs";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { digest, mediaFiles } from "../media/files.ts";
import { SPEECH_LIMITS } from "@parallax/shared";
import type { SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";

export const unavailable = () => new AppError(410, "SPEECH_UNAVAILABLE", "本地音频已丢失或损坏，请重新合成。");

export function createSpeechStore(db: SqliteDb) {
  const { file, list, persistent, closeTemporary } = mediaFiles(db, "aud", unavailable);
  function remove(id: string) {
    try { unlinkSync(file(id)); } catch { /* Missing files are harmless. Retry busy files at startup. */ }
  }
  function sweep(startup = false) {
    if (!db.open) return;
    const orphans = db.prepare("DELETE FROM speech_orphans RETURNING id").all() as { id: string }[];
    for (const row of orphans) remove(row.id);
    if (startup) {
      const known = db.prepare("SELECT 1 FROM speech_jobs WHERE id=? AND status='succeeded'");
      for (const id of list()) if (!known.get(id)) remove(id);
    }
  }
  return {
    sweep, remove,
    async save(id: string, bytes: Uint8Array) {
      await writeFile(file(id), bytes, { flag: "wx", mode: 0o600 });
    },
    async read(id: string, size: number, hash: string) {
      try {
        const path = file(id);
        const info = await lstat(path);
        if (!info.isFile() || info.size !== size || size > SPEECH_LIMITS.maxBytes) throw unavailable();
        const data = await readFile(path);
        if (digest(data) !== hash) throw unavailable();
        return data;
      } catch { throw unavailable(); }
    },
    close() {
      if (persistent) sweep();
      else closeTemporary();
    },
  };
}
