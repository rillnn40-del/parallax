import { mkdtempSync, readdirSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApiErrorEnvelopeSchema, CharacterDtoSchema, CreateCharacterInputSchema, SessionDetailDtoSchema,
  TestDateTimeResponseSchema, ToolCatalogResponseSchema, ToolPolicyResponseSchema,
} from "@parallax/shared";
import * as v from "valibot";
import { afterEach, expect, it } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { closeDatabase, openDatabase } from "../../db/database.ts";
import { MIGRATIONS, runMigrations } from "../../db/migrations.ts";
import { createCharacter } from "../characters/service.ts";
import { ensureProviderBaseline } from "../providers/service.ts";
import { ensureDefaultPromptPreset } from "../prompts/service.ts";
import { loopForkSessionFromNode } from "../sessions/loop-fork.ts";
import { createSession, forkSessionFromNode, getSessionDetail } from "../sessions/service.ts";
import { getToolPolicy, updateToolPolicy } from "./policy.ts";

const read = "knowledge.read_entry";
const search = "knowledge.search_archive";
const clock = "builtin.datetime";
const globalPath = "/api/tools/policy";
const runtimes: ReturnType<typeof createServerRuntime>[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.shutdown();
});

function seed(db: ReturnType<typeof openDatabase>) {
  const character = createCharacter({ db }, v.parse(CreateCharacterInputSchema, {
    name: "Mira", firstMes: "Welcome.",
  }));
  return createSession(db, { title: "Test", characterId: character.id, assistantProfile: "character_assistant", greetingIndex: 0,
    samplingParams: { toolRetrievalArm: "catalog_plus_search" } });
}

// Seed the historical schema directly: current session services require the latest migration.
function seed0012(db: ReturnType<typeof openDatabase>) {
  db.exec(`
    INSERT INTO characters(id,name,raw_card_json,created_at_ms,updated_at_ms) VALUES ('c','Mira','{}',1,1);
    INSERT INTO sessions(id,character_id,title,active_leaf_id,created_at_ms,updated_at_ms)
      VALUES ('s','c','Test','n',1,1);
    INSERT INTO message_nodes(id,session_id,role,content,created_at_ms,updated_at_ms)
      VALUES ('n','s','assistant','Welcome.',1,1);
  `);
  return { session: { id: "s", characterId: "c", title: "Test", activeLeafId: "n" },
    ancestry: [{ id: "n", content: "Welcome." }] };
}

function setup() {
  const runtime = createServerRuntime({ devMode: true });
  runtimes.push(runtime);
  const { app, db } = runtime;
  const { session } = seed(db);
  const sessionPath = `/api/sessions/${session.id}`;
  const local = `${sessionPath}/tool-policy`;
  const char = `/api/characters/${session.characterId}/tool-policy`;
  async function request(path: string, method = "GET", body?: unknown, status = 200) {
    const res = await app.request(path, { method, headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body) });
    const result = await res.json();
    expect(res.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(status);
    if (status >= 400) v.parse(ApiErrorEnvelopeSchema, result);
    return result;
  }
  const policy = async (path: string) => v.parse(ToolPolicyResponseSchema, await request(path));
  const patch = (path: string, expectedVersion: number, changes: unknown[], status = 200) =>
    request(path, "PATCH", { expectedVersion, changes }, status);
  return { request, policy, patch, char, local, sessionPath, session, db };
}

it("upgrades populated 0012 without changing sessions, bindings or presets", () => {
  const db = openDatabase(":memory:");
  try {
    runMigrations(db, MIGRATIONS.filter((m) => m.version <= 12));
    ensureProviderBaseline(db, true);
    ensureDefaultPromptPreset(db);
    const { session, ancestry } = seed0012(db);
    const before = () => ["model_slot_bindings", "prompt_presets", "prompt_blocks"].map(
      (table) => db.prepare(`SELECT * FROM ${table}`).all(),
    );
    const saved = before();
    runMigrations(db, MIGRATIONS.filter(m => m.version <= 13));
    expect(db.prepare("SELECT MAX(version) FROM schema_migrations").pluck().get()).toBe(13);
    runMigrations(db);
    runMigrations(db);
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(before()).toEqual(saved);
    expect(getSessionDetail(db, session.id)).toMatchObject({ session, ancestry });
    expect(db.prepare("SELECT * FROM tool_policies").all()).toEqual([]);
  } finally { closeDatabase(db); }
});

it("returns stable definitions, rejects unknown, forged, stale and duplicate changes atomically", async () => {
  const { request, policy, patch, local } = setup();
  const { tools } = v.parse(ToolCatalogResponseSchema, await request("/api/tools"));
  expect(tools.map((t) => t.toolId)).toEqual([clock, read, search]);
  expect(v.parse(ToolCatalogResponseSchema, await request("/api/tools")).tools).toEqual(tools);
  expect(tools[0]).toMatchObject({ effects: ["read"], category: "action", modelAvailable: true });
  const off = { toolId: read, choice: "disabled" };
  await patch(local, 0, [off, { ...off, toolId: "unregistered" }], 400);
  await patch(local, 0, [{ ...off, effects: ["write"] }], 400);
  await patch(local, 0, [off, off], 400);
  await patch(local, 0, [{ toolId: read, choice: "enabled", fingerprint: "0".repeat(64) }], 412);
  expect(v.parse(ToolPolicyResponseSchema, await patch(local, 0, [off])).version).toBe(1);
  await patch(local, 0, [{ ...off, choice: "inherit" }], 412);
  expect((await policy(local)).tools[1]).toMatchObject({ choice: "disabled", effective: false });
  await request("/api/characters/missing/tool-policy", "GET", undefined, 404);
  await request("/api/sessions/missing/tool-policy", "GET", undefined, 404);
});

it("enforces parent ceilings, inheritance and session arm without copying policy into card or session", async () => {
  const { request, policy, patch, local, char, db, session } = setup();
  const { tools } = v.parse(ToolCatalogResponseSchema, await request("/api/tools"));
  const on = { toolId: search, choice: "enabled", fingerprint: tools[2]!.fingerprint };
  const off = { toolId: search, choice: "disabled" };
  expect((await policy(local)).tools[2]).toMatchObject({ choice: "inherit", effective: true });
  await patch(char, 0, [off]);
  await patch(local, 0, [on], 403);
  await patch(char, 1, [{ ...off, choice: "inherit" }]);
  await patch(local, 0, [on]);
  await patch(globalPath, 0, [off]);
  await patch(char, 2, [on], 403);
  expect((await policy(local)).tools[2]).toMatchObject({ choice: "enabled", effective: false, reason: "global_disabled" });
  await patch(globalPath, 1, [on]);
  const other = createSession(db, { characterId: session.characterId, greetingIndex: 0, title: "Default" });
  const otherPath = `/api/sessions/${other.session.id}/tool-policy`;
  expect((await policy(otherPath)).tools[2]).toMatchObject({ effective: false, reason: "retrieval_arm" });
  await patch(otherPath, 0, [on], 403);
  expect((await policy(local)).tools[2]!.effective).toBe(true);
  expect(JSON.stringify(getSessionDetail(db, session.id))).not.toContain(search);
  db.prepare("DELETE FROM sessions WHERE id = ?").run(session.id);
  expect(db.prepare("SELECT 1 FROM tool_policies WHERE session_id = ?").get(session.id)).toBeUndefined();
});

it("only exposes time when permitted, requires local grants, resets both forks and rejects forged test bodies", async () => {
  const { request, policy, patch, local, char, sessionPath, session } = setup();
  const { tools } = v.parse(ToolCatalogResponseSchema, await request("/api/tools"));
  const on = { toolId: clock, choice: "enabled", fingerprint: tools[0]!.fingerprint };
  const test = `${sessionPath}/tools/datetime/test`;
  await request(test, "POST", {}, 403);
  await patch(globalPath, 0, [on]);
  await request(test, "POST", {}, 403);
  await patch(local, 0, [on], 403);
  await patch(char, 0, [on]);
  expect((await policy(local)).tools[0]).toMatchObject({ effective: true, modelAvailable: true, reason: null });
  const result = v.parse(TestDateTimeResponseSchema, await request(test, "POST", {}));
  expect(Date.parse(result.iso)).toBe(result.serverNowMs);
  await request(test, "POST", { toolId: read }, 400);
  for (const route of ["fork", "loop-fork"]) {
    const child = v.parse(SessionDetailDtoSchema, await request(`${sessionPath}/${route}`, "POST", { fromNodeId: session.activeLeafId }, 201));
    const path = `/api/sessions/${child.session.id}`;
    expect((await policy(`${path}/tool-policy`)).tools[0]).toMatchObject({ choice: "disabled", effective: false });
    await request(`${path}/tools/datetime/test`, "POST", {}, 403);
  }
  await patch(globalPath, 1, [{ toolId: clock, choice: "disabled" }]);
  await request(test, "POST", {}, 403);
});

it("keeps both fork services closed even without optional memory hooks", () => {
  const { db, session } = setup();
  for (const fork of [forkSessionFromNode, loopForkSessionFromNode]) {
    const child = fork(db, session.id, { fromNodeId: session.activeLeafId! });
    const target = { scope: "session", id: child.session.id } as const;
    expect(getToolPolicy(db, target).tools[0]?.choice).toBe("disabled");
  }
});

it("restores the pre-0013 file and rejects a stale writer on a second WAL connection", () => {
  const dir = mkdtempSync(join(tmpdir(), "parallax-policy-"));
  const path = join(dir, "policy.db");
  const db = openDatabase(path);
  try {
    runMigrations(db, MIGRATIONS.filter((m) => m.version <= 12));
    const { session, ancestry } = seed0012(db);
    runMigrations(db);
    const backup = readdirSync(dir).find((name) => name.startsWith("policy.db.pre-m13-"));
    expect(backup).toBeDefined();
    const restored = openDatabase(join(dir, backup!));
    try {
      expect(restored.prepare("SELECT MAX(version) FROM schema_migrations").pluck().get()).toBe(12);
      expect(restored.prepare("SELECT id, character_id AS characterId, title, active_leaf_id AS activeLeafId FROM sessions").get()).toEqual(session);
      expect(restored.prepare("SELECT id, content FROM message_nodes WHERE session_id = ?").all(session.id)).toEqual(ancestry);
      expect(restored.pragma("foreign_key_check")).toEqual([]);
    } finally { closeDatabase(restored); }
    const target = { scope: "character", id: session.characterId } as const;
    const other = openDatabase(path);
    try {
      expect(other.pragma("journal_mode", { simple: true })).toBe("wal");
      const { version } = getToolPolicy(other, target);
      updateToolPolicy(db, target, { expectedVersion: version, changes: [{ toolId: read, choice: "disabled" }] });
      expect(() => updateToolPolicy(other, target, {
        expectedVersion: version, changes: [{ toolId: read, choice: "inherit" }],
      })).toThrowError(expect.objectContaining({ status: 412 }));
    } finally { closeDatabase(other); }
    closeDatabase(db);
    const restarted = openDatabase(path);
    try {
      runMigrations(restarted);
      expect(getToolPolicy(restarted, target).tools[1]).toMatchObject({ effective: false, choice: "disabled" });
    } finally { closeDatabase(restarted); }
  } finally {
    closeDatabase(db);
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
    rmdirSync(dir);
  }
});

it("rejects stale stored definitions and treats alias strings as unknown IDs", async () => {
  const { request, patch, local, policy, db } = setup();
  const { tools } = v.parse(ToolCatalogResponseSchema, await request("/api/tools"));
  const grant = { toolId: read, choice: "enabled", fingerprint: tools[1]!.fingerprint };
  await patch(local, 0, [{ ...grant, toolId: "read_entry" }], 400);
  await patch(local, 0, [{ toolId: read, choice: "enabled" }], 412);
  await patch(local, 0, [grant]);
  db.prepare("UPDATE tool_policies SET fingerprint = ? WHERE tool_id = ?").run("f".repeat(64), read);
  expect((await policy(local)).tools[1]).toMatchObject({ effective: false, reason: "definition_changed" });
  expect(await patch(local, 1, [grant])).toMatchObject({ version: 2 });
});

it("does not derive character grants from imported card extensions", async () => {
  const { request, patch, policy } = setup();
  const { tools } = v.parse(ToolCatalogResponseSchema, await request("/api/tools"));
  const grant = { toolId: clock, choice: "enabled", fingerprint: tools[0]!.fingerprint };
  await patch(globalPath, 0, [grant]);
  const imported = v.parse(CharacterDtoSchema, await request("/api/characters/import", "POST", {
    name: "Synthetic", first_mes: "Hello.", description: "Fixture", personality: "", scenario: "", mes_example: "",
    extensions: { toolPolicy: [grant], approvalMode: "auto" },
  }, 201));
  const result = await policy(`/api/characters/${imported.id}/tool-policy`);
  expect(result.tools[0]).toMatchObject({ choice: "inherit", effective: false, reason: "character_disabled" });
});
