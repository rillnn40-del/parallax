import { CreateCharacterInputSchema, CreateLorebookEntryInputSchema, UpdateLorebookEntryInputSchema } from "@parallax/shared";
import * as v from "valibot";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openDatabase, type SqliteDb } from "../../db/database.ts";
import { MIGRATIONS, runMigrations } from "../../db/migrations.ts";
import { normalizeCharacterBook, serializeCharacterBookV2 } from "../../lib/st-book-codec.ts";
import { createCharacter } from "../characters/service.ts";
import { buildGoldenPrompt } from "../prompts/golden-prompt.ts";
import {
  appendAssistantNode, appendUserNode, createSession, forkSessionFromNode,
  getSessionDetail, selectBranch,
} from "../sessions/service.ts";
import { createLorebookRoutes } from "./routes.ts";
import { evaluateLorebooks } from "./evaluator.ts";
import {
  createLorebookEntry, exportLorebookJson, getLorebookById, importLorebookBuffer,
  syncEmbeddedCharacterBook, updateLorebook, updateLorebookEntry, deleteLorebookEntry,
} from "./service.ts";

let db: SqliteDb;
beforeEach(() => {
  db = openDatabase(":memory:");
  runMigrations(db);
});
afterEach(() => db.close());

const ignoredPhrases = ["黑色", "漆黑", "黑白", "黑黑"];
function seed() {
  return importLorebookBuffer(db, {
    buffer: Buffer.from(JSON.stringify({ entries: [{
      uid: 1, key: ["黑", "夜巡", "/雪狐/"], content: "巡港人", use_regex: true,
    }] })),
  });
}

it("skips only covered single-character occurrences, including overlaps, without suppressing another hit", () => {
  const book = seed();
  const entry = { ...book.entries[0]!, ignoredPhrases };
  function match(ancestryContents: string[], pinned = false) {
    return evaluateLorebooks({
      books: [{ ...book, entries: [entry] }], ancestryContents, tokenEstimator: () => 1,
      latestUserIndex: ancestryContents.length - 1, pinnedEntryIds: pinned ? [entry.id] : [],
    }).triggered[0];
  }
  expect(match(["漆黑色的黑白照片，黑黑黑"])).toBeUndefined();
  expect(match(["黑色的船上，黑在等你。"])?.hitRecencyTier).toBe(0);
  expect(match(["黑发来一封信"])).toBeDefined();
  expect(match(["黑来过", "黑色的船"])?.hitRecencyTier).toBe(1);
  expect(match(["黑色的船", "夜巡"])?.triggerReason).toBeDefined();
  expect(match(["雪狐", "黑色的船"])?.triggerReason).toBe("regex");
  expect(match(["黑色"], true)?.triggerReason).toBe("pinned");
  expect(match(["黑来了" + "。".repeat(9000) + "漆黑"])).toBeDefined();
});

it("migrates populated books without changing legacy triggers and round-trips updates and clearing", () => {
  db.close();
  db = openDatabase(":memory:");
  runMigrations(db, MIGRATIONS.filter((m) => m.version <= 30));
  db.exec(`
    INSERT INTO lorebooks (id, name, source_kind, created_at_ms, updated_at_ms)
      VALUES ('book', '海港', 'imported', 1, 1);
    INSERT INTO lorebook_entries (id, lorebook_id, uid, keys_json, content, created_at_ms, updated_at_ms)
      VALUES ('entry', 'book', '1', '["黑"]', '夜巡', 1, 1);
  `);
  runMigrations(db);
  const book = getLorebookById(db, "book")!;
  const id = book.entries[0]!.id;
  const read = () => getLorebookById(db, book.id)!;
  const hit = () => evaluateLorebooks({
    books: [read()], ancestryContents: ["黑色"], tokenEstimator: () => 1,
  }).triggered.length;
  expect(hit()).toBe(1);
  db.prepare(`
    INSERT INTO lorebook_entry_embeddings (entry_id, lorebook_id, content_hash, updated_at_ms)
      VALUES (?, ?, 'original', 1)
  `).run(id, book.id);
  updateLorebookEntry(db, id, { ignoredPhrases });
  updateLorebookEntry(db, id, { depth: 3, position: "at_depth" });
  expect(hit()).toBe(0);
  expect(read().entries[0]?.keys).toEqual(["黑"]);
  expect(db.prepare("SELECT content_hash FROM lorebook_entry_embeddings WHERE entry_id = ?").get(id))
    .toEqual({ content_hash: "original" });
  const copy = importLorebookBuffer(db, { buffer: Buffer.from(exportLorebookJson(db, book.id).json) });
  expect(copy.entries[0]).toMatchObject({ ignoredPhrases, depth: 3, position: "at_depth" });
  const raw = serializeCharacterBookV2(read());
  const char = createCharacter({ db }, v.parse(CreateCharacterInputSchema, { name: "巡港人" }));
  const embedded = syncEmbeddedCharacterBook(db, char.id, normalizeCharacterBook(raw)!);
  expect(embedded.entries[0]?.ignoredPhrases).toEqual(ignoredPhrases);
  updateLorebookEntry(db, id, { ignoredPhrases: [] });
  expect(hit()).toBe(1);
  const cleared = serializeCharacterBookV2(read(), raw);
  const synced = syncEmbeddedCharacterBook(db, char.id, normalizeCharacterBook(cleared)!);
  expect(synced.entries[0]?.ignoredPhrases ?? []).toEqual([]);
  expect(db.pragma("foreign_key_check")).toEqual([]);
});

it("validates bounded literal phrases for both create and patch", () => {
  const input = v.parse(CreateLorebookEntryInputSchema, { content: "夜巡", keys: ["黑"], ignoredPhrases });
  expect(createLorebookEntry(db, seed().id, input).ignoredPhrases).toEqual(ignoredPhrases);
  for (const invalid of [["黑"], ["黑.*"], ["黑色\n白色"], Array(65).fill("黑色")]) {
    expect(v.safeParse(CreateLorebookEntryInputSchema, { content: "夜巡", ignoredPhrases: invalid }).success).toBe(false);
    expect(v.safeParse(UpdateLorebookEntryInputSchema, { ignoredPhrases: invalid }).success).toBe(false);
  }
});

it("rejects malformed extensions and applies literal exceptions to recursive hits", () => {
  const book = normalizeCharacterBook({
    entries: [{ keys: ["黑"], content: "巡港人", extensions: { parallax_ignored_phrases: ["黑.*"] } }],
  });
  expect(book?.entries[0]?.ignoredPhrases).toBeUndefined();
  const source = seed();
  const entry = { ...source.entries[0]!, keys: ["黑"], ignoredPhrases, excludeRecursion: false };
  const recurse = (content: string) => evaluateLorebooks({
    books: [{
      ...source,
      recursiveScanning: true,
      entries: [entry, { ...entry, id: "source", keys: ["码头"], content, preventRecursion: false }],
    }],
    ancestryContents: ["码头"],
    tokenEstimator: () => 1,
  }).triggered.find(item => item.entry.id === entry.id);
  expect(recurse("黑色雨衣")).toBeUndefined();
  expect(recurse("黑穿着黑色雨衣")?.triggerReason).toBe("recursive");
});

it("preserves constant match priority, selective rules and sticky eligibility", () => {
  const book = seed();
  const base = { ...book.entries[0]!, keys: ["黑"], ignoredPhrases, sticky: 1 };
  function evaluate(texts: string[], entry = base) {
    return evaluateLorebooks({
      books: [{ ...book, scanDepth: 1, entries: [entry] }],
      ancestryContents: texts, tokenEstimator: () => 1,
    }).triggered[0];
  }
  expect(evaluate(["黑色"], { ...base, constant: true })?.matchedInWindow).toBe(true);
  expect(evaluate(["黑色", "码头"])).toBeUndefined();
  expect(evaluate(["黑走到甲板上", "黑色"])?.triggerReason).toBe("sticky");
  const selective = { ...base, selective: true, secondaryKeys: ["黑"], keys: ["港"] };
  expect(evaluate(["黑色的港湾"], selective)?.triggerReason).toBe("keyword");
  expect(evaluate(["黑色"], { ...base, keys: ["黑色"] })?.triggerReason).toBe("keyword");
});

it("recompiles only the active branch after edits, swipe, continuation and fork", async () => {
  const book = seed();
  const entry = book.entries[0]!;
  updateLorebook(db, book.id, { staticPrefixMode: "never" });
  const character = createCharacter({ db }, v.parse(CreateCharacterInputSchema, {
    name: "沈澜", firstMes: "码头到了。",
  }));
  const { session } = createSession(db, { characterId: character.id, greetingIndex: 0 });
  const user = appendUserNode(db, session.id, session.activeLeafId, "黑色的船");
  const compile = async (mode: "turn" | "swipe" | "continue", id = session.id) => {
    const detail = getSessionDetail(db, id);
    const { compiled } = await buildGoldenPrompt({ db, memoryDeps: { db } }, {
      ...detail, character, persona: null, mode,
    });
    expect(compiled.history.some(m => m.content.includes("巡港人"))).toBe(false);
    return compiled;
  };
  const initial = await compile("turn");
  expect(initial.dynamicContext).toContain("巡港人");
  const app = createLorebookRoutes({ db });
  const res = await app.request("/entries/" + entry.id, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ignoredPhrases }),
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ ignoredPhrases });
  const replay = await compile("swipe");
  expect(replay.staticSystemPrefix).toBe(initial.staticSystemPrefix);
  expect(replay.dynamicContext).not.toContain("巡港人");
  const named = appendAssistantNode(db, session.id, user.id, "黑上了船。");
  expect((await compile("continue")).dynamicContext).toContain("巡港人");
  appendAssistantNode(db, session.id, user.id, "江面漆黑。");
  expect((await compile("continue")).dynamicContext).not.toContain("巡港人");
  const fork = forkSessionFromNode(db, session.id, { fromNodeId: user.id });
  expect((await compile("swipe", fork.session.id)).dynamicContext).not.toContain("巡港人");
  selectBranch(db, session.id, named.id);
  expect((await compile("continue")).dynamicContext).toContain("巡港人");
  deleteLorebookEntry(db, entry.id);
  expect((await compile("continue")).dynamicContext).not.toContain("巡港人");
});
