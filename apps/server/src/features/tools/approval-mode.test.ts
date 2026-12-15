import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiErrorEnvelopeSchema, CreateCharacterInputSchema, ToolPolicyResponseSchema } from "@parallax/shared";
import * as v from "valibot";
import { afterEach, expect, it } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { closeDatabase, openDatabase } from "../../db/database.ts";
import { MIGRATIONS, runMigrations } from "../../db/migrations.ts";
import { createCharacter } from "../characters/service.ts";
import { loopForkSessionFromNode } from "../sessions/loop-fork.ts";
import {
  appendAssistantNode, appendUserNode, createSession, deleteMessageNode, deleteSession,
  forkSessionFromNode, selectBranch, switchGreeting,
} from "../sessions/service.ts";
import { catalog, CLOCK_ID } from "./catalog.ts";
import { getToolPolicy, testDateTime, updateToolPolicy } from "./policy.ts";

const runtimes: ReturnType<typeof createServerRuntime>[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.shutdown();
});

function setup() {
  const runtime = createServerRuntime({ devMode: true });
  runtimes.push(runtime);
  const { db, app } = runtime;
  const { session } = createSession(db, { assistantProfile: "general" });
  const path = `/api/sessions/${session.id}/tool-policy`;
  const read = (id = session.id) => getToolPolicy(db, { scope: "session", id });
  async function request(body?: unknown, status = 200, url = path) {
    const response = await app.request(url, { method: body ? "PATCH" : "GET",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await response.json();
    expect(response.status).toBe(status);
    if (status !== 200) return v.parse(ApiErrorEnvelopeSchema, data);
    return v.parse(ToolPolicyResponseSchema, data);
  }
  return { db, session, read, request };
}

it("shares the session version across modes and grants without enabling any tools", async () => {
  const { request, read, session } = setup();
  const tools = read().tools;
  expect(await request()).toMatchObject({ version: 0, approvalMode: "ask", branchConfirmationRequired: false });
  expect(await request({ expectedVersion: 0, approvalMode: "smart" })).toMatchObject({ version: 1, approvalMode: "smart", tools });
  const changes = [{ toolId: "builtin.datetime", choice: "disabled" }];
  await request({ expectedVersion: 0, changes }, 412);
  expect(await request({ expectedVersion: 1, changes })).toMatchObject({ version: 2, approvalMode: "smart" });
  await request({ expectedVersion: 1, approvalMode: "auto", confirmAuto: true }, 412);
  const previous = read().tools;
  expect(await request({ expectedVersion: 2, approvalMode: "auto", confirmAuto: true }))
    .toMatchObject({ version: 3, approvalMode: "auto", tools: previous });
  expect(read().tools.every(t => !t.effective)).toBe(true);
  await request({ expectedVersion: 3, approvalMode: "ask" });
  await request({ expectedVersion: 4, approvalMode: "auto" }, 400);
  expect(read(session.id)).toMatchObject({ version: 4, approvalMode: "ask" });
});

it("rejects forged, mixed, incomplete and out-of-scope mode requests before any write", async () => {
  const { request, read, session } = setup();
  const auto = { expectedVersion: 0, approvalMode: "auto" };
  const confirmed = { ...auto, confirmAuto: true };
  for (const body of [auto, { ...auto, confirmAuto: false }, { ...confirmed, approvalMode: "smart" },
    { ...confirmed, changes: [{ toolId: "builtin.datetime", choice: "disabled" }] },
    { ...auto, approvalMode: "future" }, { ...confirmed, branchConfirmationRequired: false }]) {
    await request(body, 400);
  }
  await request(confirmed, 400, "/api/tools/policy");
  await request(confirmed, 400, `/api/characters/${session.characterId}/tool-policy`);
  await request(confirmed, 404, "/api/sessions/absent/tool-policy");
  expect(await request(undefined, 200, "/api/tools/policy")).not.toHaveProperty("approvalMode");
  expect(read()).toMatchObject({ version: 0, approvalMode: "ask" });
});

it("does not inherit approval or action grants across new sessions or either fork", async () => {
  const { db, session, request, read } = setup();
  const node = appendUserNode(db, session.id, null, "start");
  await request({ expectedVersion: 0, approvalMode: "auto", confirmAuto: true });
  for (const fork of [forkSessionFromNode, loopForkSessionFromNode]) {
    const child = fork(db, session.id, { fromNodeId: node.id });
    expect(read(child.session.id)).toMatchObject({ approvalMode: "ask", branchConfirmationRequired: false });
    expect(read(child.session.id).tools[0]).toMatchObject({ effective: false, choice: "disabled" });
  }
  expect(read(createSession(db, { assistantProfile: "general" }).session.id)).toMatchObject({ approvalMode: "ask" });
  expect(read()).toMatchObject({ approvalMode: "auto" });
});

it("marks historical switches, non-leaf sends and pruning but not the latest Swipe or rollback", async () => {
  const { db, session: { id }, request, read } = setup();
  const u = appendUserNode(db, id, null, "start");
  const a = appendAssistantNode(db, id, u.id, "first");
  const rollback = appendUserNode(db, id, a.id, "interrupted");
  deleteMessageNode(db, id, rollback.id, undefined, { restoreActiveLeafId: a.id });
  selectBranch(db, id, a.id);
  expect(read()).toMatchObject({ branchConfirmationRequired: false });
  const alternate = appendAssistantNode(db, id, u.id, "alternate");
  expect(read()).toMatchObject({ branchConfirmationRequired: false });
  const revision = () => db.prepare("SELECT branch_revision FROM sessions WHERE id = ?").pluck().get(id);
  expect(revision()).toBe(1);
  selectBranch(db, id, a.id);
  expect(revision()).toBe(2);
  expect(() => selectBranch(db, id, "missing")).toThrow();
  appendUserNode(db, id, a.id, "linear");
  await request({ expectedVersion: 0, approvalMode: "auto", confirmAuto: true });
  expect(read()).toMatchObject({ approvalMode: "auto", branchConfirmationRequired: true });
  expect(revision()).toBe(2);
  appendUserNode(db, id, alternate.id, "off-path");
  expect(revision()).toBe(3);
  deleteMessageNode(db, id, alternate.id);
  expect(revision()).toBe(4);
});

it("keeps old-greeting protection through authorized local reads and new greetings", () => {
  const { db, read } = setup();
  const character = createCharacter({ db }, v.parse(CreateCharacterInputSchema, {
    name: "Fixture", firstMes: "First", alternateGreetings: ["Second", "Third"],
  }));
  const { session: { id } } = createSession(db, { characterId: character.id, assistantProfile: "character_assistant", greetingIndex: 0 });
  switchGreeting(db, id, 1);
  expect(read(id).branchConfirmationRequired).toBe(false);
  switchGreeting(db, id, 0);
  expect(read(id).branchConfirmationRequired).toBe(false);
  const root = switchGreeting(db, id, 1).session.activeLeafId;
  const user = appendUserNode(db, id, root, "hello");
  appendAssistantNode(db, id, user.id, "answer");
  switchGreeting(db, id, 0);
  expect(read(id).branchConfirmationRequired).toBe(true);
  const fingerprint = catalog.find(def => def.toolId === CLOCK_ID)!.fingerprint;
  for (const target of [{ scope: "global" }, { scope: "character", id: character.id }] as const) {
    updateToolPolicy(db, target, { expectedVersion: 0, changes: [{ toolId: CLOCK_ID, choice: "enabled", fingerprint }] });
  }
  expect(testDateTime(db, id).iso).toBeTruthy();
  switchGreeting(db, id, 2);
  expect(read(id).branchConfirmationRequired).toBe(true);
  expect(read(id).tools.find(t => t.toolId === CLOCK_ID)).toMatchObject({ effective: true, modelAvailable: true });
});

it("upgrades populated 0014, keeps the WAL version fence on restart and preserves branch protection", () => {
  const dir = mkdtempSync(join(tmpdir(), "parallax-modes-"));
  const path = join(dir, "modes.db");
  const db = openDatabase(path);
  try {
    runMigrations(db, MIGRATIONS.filter(m => m.version <= 14));
    const { session: { id } } = createSession(db, { assistantProfile: "general" });
    const target = { scope: "session", id } as const;
    db.prepare(`INSERT INTO tool_policies(scope,owner_id,session_id,tool_id,choice,fingerprint,version)
      VALUES ('session',?,?,'builtin.datetime','disabled','',7)`).run(id, id);
    runMigrations(db);
    runMigrations(db);
    expect(getToolPolicy(db, target)).toMatchObject({ approvalMode: "ask", version: 7, branchConfirmationRequired: false });
    const backup = readdirSync(dir).find(name => name.startsWith("modes.db.pre-m15-"));
    expect(backup).toBeDefined();
    const restored = openDatabase(join(dir, backup!));
    try {
      expect(restored.prepare("SELECT MAX(version) FROM schema_migrations").pluck().get()).toBe(14);
      expect(restored.prepare("SELECT version FROM tool_policies WHERE session_id = ?").pluck().get(id)).toBe(7);
      expect(restored.pragma("foreign_key_check")).toEqual([]);
    } finally { closeDatabase(restored); }
    const other = openDatabase(path);
    try {
      const { version } = getToolPolicy(other, target);
      updateToolPolicy(db, target, { expectedVersion: version, approvalMode: "smart" });
      expect(() => updateToolPolicy(other, target, { expectedVersion: version, approvalMode: "ask" }))
        .toThrowError(expect.objectContaining({ status: 412 }));
    } finally { closeDatabase(other); }
    appendUserNode(db, id, null, "first");
    appendUserNode(db, id, null, "second");
    closeDatabase(db);
    const reopened = openDatabase(path);
    try {
      runMigrations(reopened);
      expect(getToolPolicy(reopened, target)).toMatchObject({ approvalMode: "smart", version: 8, branchConfirmationRequired: true });
      deleteSession(reopened, id);
      expect(reopened.prepare("SELECT COUNT(*) FROM session_approval_modes").pluck().get()).toBe(0);
      expect(reopened.pragma("foreign_key_check")).toEqual([]);
    } finally { closeDatabase(reopened); }
  } finally {
    closeDatabase(db);
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
    rmdirSync(dir);
  }
});

it("requires confirmation when replacing an older answer, and never clears it on a fresh Swipe", () => {
  const { db, session: { id }, read } = setup();
  const u = appendUserNode(db, id, null, "first");
  let leaf = appendAssistantNode(db, id, u.id, "first answer");
  for (const question of ["second", "third"]) {
    const next = appendUserNode(db, id, leaf.id, question);
    leaf = appendAssistantNode(db, id, next.id, "answer");
  }
  appendAssistantNode(db, id, leaf.parentId, "newest");
  expect(read().branchConfirmationRequired).toBe(false);
  appendAssistantNode(db, id, u.id, "alternate beginning");
  expect(read().branchConfirmationRequired).toBe(true);
  appendAssistantNode(db, id, u.id, "again");
  expect(read().branchConfirmationRequired).toBe(true);
});
