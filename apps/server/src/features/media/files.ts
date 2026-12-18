import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type { SqliteDb } from "../../db/database.ts";

export const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

// Only generated IDs in the owning store's namespace may be opened or swept.
export function mediaFiles(db: SqliteDb, namespace: "img" | "aud", unavailable: () => Error, missing = unavailable) {
  const persistent = Boolean(db.name && db.name !== ":memory:");
  const safeName = new RegExp("^" + namespace + "_[a-f0-9]{32}$");
  let root = persistent ? join(dirname(db.name), "media") : "";

  function directory() {
    if (!root) root = mkdtempSync(join(tmpdir(), "parallax-" + namespace + "-"));
    if (!existsSync(root)) mkdirSync(root, { recursive: true });
    const info = lstatSync(root);
    if (info.isSymbolicLink() || !info.isDirectory()) throw unavailable();
    return root;
  }

  function file(id: string) {
    if (!safeName.test(id)) throw missing();
    return join(directory(), id);
  }

  function list() {
    if (!root || !existsSync(root)) return [];
    return readdirSync(directory()).filter(id => safeName.test(id));
  }

  function closeTemporary() {
    if (persistent || !root || !existsSync(root)) return;
    for (const id of list()) unlinkSync(file(id));
    rmdirSync(root);
  }

  return { file, list, persistent, closeTemporary, initialized: () => !!root };
}
