import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolResultBindingsSchema, ToolResultListSchema, ToolResultOverviewSchema } from "@parallax/shared";
import * as v from "valibot";
import { expect, it, vi } from "vitest";
import { output, setup } from "../../../test/mcp-action-fixture.ts";
import { closeDatabase, openDatabase } from "../../db/database.ts";
import { MIGRATIONS, runMigrations } from "../../db/migrations.ts";
import { createId } from "../../lib/ids.ts";
import { createServer } from "../mcp/servers.ts";
import { appendAssistantNode, appendUserNode, createSession, getSessionDetail } from "../sessions/service.ts";
import { publishWorkspaceCitation } from "../workspace/citations.ts";
import { commitReplyScope } from "./branch-references.ts";
import { publicationAccess } from "./policy.ts";
import { publishResult } from "./results.ts";

it.each([false, true])("migrates a populated 0021 idempotently without losing pins or bindings (file=%s)", file => {
  const dir = file ? mkdtempSync(join(tmpdir(), "retained-upgrade-")) : null;
  const db = openDatabase(dir ? join(dir, "old.db") : ":memory:");
  try {
    runMigrations(db, MIGRATIONS.filter(m => m.version <= 21));
    const { session } = createSession(db, { assistantProfile: "general" });
    const user = appendUserNode(db, session.id, null, "question");
    const reply = appendAssistantNode(db, session.id, user.id, "answer");
    const server = createServer(db, { transport: "http", name: "Demo", url: "https://example.test/mcp", useOutboundProxy: false });
    db.prepare(`INSERT INTO tool_executions (execution_id,session_id,turn_id,call_id,tool_id,tool_display_name,
      fingerprint,grant_version,action_digest,branch_revision,effects_json,target_summary,approval_mode,decision_method,
      status,version,reason,summary,created_at_ms,updated_at_ms) VALUES ('old',?,'t','c','old','Old',
      'fp','v','hash',0,'[]','target','ask','user','succeeded',3,'ask','summary',1,1)`).run(session.id);
    const body = JSON.stringify({ kind: "text", text: output });
    db.prepare("INSERT INTO tool_results VALUES('old',?,?,?,?,?,123)")
      .run(session.id, reply.id, server.id, "a".repeat(64), body);
    runMigrations(db, MIGRATIONS.filter(m => m.version <= 22));
    const update = db.prepare("UPDATE tool_results SET content_json=?");
    const expanded = JSON.stringify({ kind: "text", text: '"'.repeat(32768) });
    expect(() => update.run(expanded)).toThrow();
    runMigrations(db, MIGRATIONS.filter(m => m.version <= 25));
    db.prepare("UPDATE tool_results SET ref_number=1,ref_end=6").run();
    db.prepare("INSERT INTO workspaces VALUES ('ws','Novel','root','key',1,1,1,1,1)").run();
    db.prepare(`INSERT INTO tool_executions
      (execution_id,session_id,turn_id,call_id,tool_id,tool_display_name,fingerprint,grant_version,action_digest,
       branch_revision,effects_json,target_summary,approval_mode,decision_method,status,version,reason,created_at_ms,updated_at_ms)
      SELECT 'file',session_id,'t','f','workspace.read_file','file','fp','v','hash',0,'[]','target','ask','user',
        'succeeded',3,'ask',1,1 FROM tool_executions WHERE execution_id='old'`).run();
    db.prepare(`INSERT INTO workspace_file_citations VALUES
      ('file',?,?,'ws',1,'notes.md',1,1,1,?,10,1,0,2,6,?,1)`).run(session.id,reply.id,"b".repeat(64),"c".repeat(64));
    expect(() => db.exec("UPDATE tool_results SET ref_number=13")).toThrow();
    runMigrations(db);
    runMigrations(db);
    expect(db.prepare("SELECT max(version) FROM schema_migrations").pluck().get()).toBe(MIGRATIONS.at(-1)!.version);
    update.run(expanded);
    expect(() => update.run(JSON.stringify("x".repeat(131073)))).toThrow();
    update.run(body);
    expect(db.prepare("SELECT * FROM tool_results").all()).toMatchObject([{
      execution_id: "old", ref_number: 1, ref_end: 6, saved_at_ms: 123, pinned_at_ms: 123, access_digest: "a".repeat(64), content_json: body,
    }]);
    expect(db.prepare("SELECT ref_number,ref_end,access_digest FROM workspace_file_citations").get()).toEqual({
      ref_number: 2, ref_end: 6, access_digest: "c".repeat(64),
    });
    for (const table of ["tool_results", "workspace_file_citations"]) {
      db.exec(`UPDATE ${table} SET ref_number=13`);
      for (const bad of ["0", "-1", "1.5", "NULL"]) expect(() => db.exec(`UPDATE ${table} SET ref_number=${bad}`)).toThrow();
    }
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    if (dir) {
      const pre26 = readdirSync(dir).find(name => name.includes(".pre-m26-"))!;
      const previous = openDatabase(join(dir, pre26));
      try {
        expect(previous.prepare("SELECT max(version) FROM schema_migrations").pluck().get()).toBe(25);
        expect(previous.prepare("SELECT ref_number FROM workspace_file_citations").pluck().get()).toBe(2);
      } finally { closeDatabase(previous); }
      const copies = readdirSync(dir).filter(name => name.includes(".pre-m22-"));
      expect(copies).toHaveLength(1);
      const backup = openDatabase(join(dir, copies[0]!));
      try {
        expect(backup.prepare("SELECT max(version) FROM schema_migrations").pluck().get()).toBe(21);
        expect(backup.prepare("SELECT content_json FROM tool_results").pluck().get()).toBe(body);
      } finally { closeDatabase(backup); }
    }
  } finally {
    closeDatabase(db);
    if (dir) {
      for (const item of readdirSync(dir)) unlinkSync(join(dir, item));
      rmdirSync(dir);
    }
  }
});

// Use an actual authorized MCP turn as the seed. Additional ledger rows avoid
// dozens of network calls while still exercising the production publisher.
async function seed(dbPath?: string) {
  const h = await setup(false, dbPath);
  await h.allow();
  await h.send();
  const original = (await h.list())[0]!;
  const access = publicationAccess(h.db, h.id, h.def.toolId, h.def.fingerprint)!;
  const insert = h.db.prepare(`INSERT INTO tool_executions
    (execution_id,session_id,turn_id,call_id,tool_id,tool_display_name,fingerprint,grant_version,action_digest,
      leaf_id,branch_revision,effects_json,target_summary,approval_mode,decision_method,status,version,reason,summary,created_at_ms,updated_at_ms)
    SELECT ?,session_id,?,call_id,tool_id,tool_display_name,fingerprint,grant_version,action_digest,
      ?,(SELECT branch_revision FROM sessions WHERE id=session_id),effects_json,target_summary,approval_mode,decision_method,?,version,reason,summary,created_at_ms,updated_at_ms
    FROM tool_executions WHERE execution_id=?`);
  let leaf = getSessionDetail(h.db, h.id).ancestry.at(-1)!.id;
  const stage = (status = "succeeded", replyText = "OK") => {
    const user = appendUserNode(h.db, h.id, leaf, "q");
    const executionId = createId("exec");
    const turnId = createId("turn");
    insert.run(executionId, turnId, user.id, status, original.executionId);
    leaf = appendAssistantNode(h.db, h.id, user.id, replyText).id;
    const result = { sessionId: h.id, executionId, turnId, serviceId: h.serverId, access,
      content: { kind: "text" as const, text: output } };
    return { result, source: leaf, user: user.id };
  };
  const syncLeaf = (nodeId: string) => { leaf = nodeId; };
  const root = `/api/sessions/${h.id}/tool-results`;
  return { ...h, original, stage, syncLeaf, root };
}

it("orders eviction by retention time then ID, protects favorites and the newly unpinned item, and counts beyond pagination", async () => {
  const h = await seed();
  const first = `${h.root}/${h.original.executionId}`;
  expect((await h.request(`${first}/save`, {})).status).toBe(204);
  const ids: string[] = [];
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
  try {
    for (let i = 0; i < 65; i++) {
      const { result, source } = h.stage();
      publishResult(h.db, result, source);
      ids.push(result.executionId);
    }
  } finally { now.mockRestore(); }
  expect((await h.app.request(first)).status).toBe(200);
  expect((await h.app.request(`${h.root}/${ids[0]}`)).status).toBe(404);
  expect((await h.app.request(`${h.root}/${ids[1]}`)).status).toBe(200);
  h.stage("pending_approval");
  h.stage("unknown");
  h.stage("denied");
  for (const limit of [20, 30, 50]) {
    const page = v.parse(ToolResultListSchema, await (await h.app.request(`${h.root}?limit=${limit}`)).json());
    expect(page.items).toHaveLength(limit);
    expect(page.items.some(item => item.executionId === h.original.executionId)).toBe(false);
  }
  const res = await h.app.request(`${h.root}/overview`);
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toContain("no-store");
  const overview = v.parse(ToolResultOverviewSchema, await res.json());
  expect(overview).toMatchObject({ sessionId: h.id, recordCount: 69, visibleResultCount: 65, pinnedCount: 1, attentionCount: 2 });
  expect(JSON.stringify(overview)).not.toContain(output);
  expect(overview.references).toHaveLength(65);
  expect(overview.references.at(-1)).toMatchObject({ executionId: h.original.executionId, saved: true });
  // A failed eviction must roll back the pin change as well.
  h.db.exec(`CREATE TRIGGER deny_evict BEFORE DELETE ON tool_results BEGIN SELECT RAISE(ABORT, 'private-result'); END`);
  const failed = await h.request(`${first}/unpin`, {});
  expect(failed.status).toBe(500);
  expect(await failed.text()).not.toContain(output);
  expect(await (await h.app.request(first)).json()).toMatchObject({ saved: true });
  expect((await h.app.request(`${h.root}/${ids[1]}`)).status).toBe(200);
  h.db.exec("DROP TRIGGER deny_evict");
  expect((await h.request(`${first}/unpin`, {})).status).toBe(204);
  expect((await h.app.request(first)).status).toBe(200);
  expect((await h.app.request(`${h.root}/${ids[1]}`)).status).toBe(404);
  expect(await (await h.app.request(`${h.root}/overview`)).json()).toMatchObject({
    recordCount: 69, visibleResultCount: 64, pinnedCount: 0, attentionCount: 2,
  });
  expect(h.calls).toHaveLength(1);
});

it.each(["revoked", "wrong reply", "wrong turn", "denied", "unknown", "failed"])(
  "refuses publication before any durable write: %s", async scenario => {
    const h = await seed();
    const { result, source } = h.stage(["denied", "unknown", "failed"].includes(scenario) ? scenario : "succeeded");
    if (scenario === "revoked") h.bind("other-model");
    if (scenario === "wrong turn") result.turnId = "another-turn";
    const reply = scenario === "wrong reply" ? appendAssistantNode(h.db, h.id, null, "elsewhere").id : source;
    expect(() => publishResult(h.db, result, reply)).toThrowError(expect.objectContaining({ code: "TOOL_RESULT_NOT_FOUND" }));
    expect(h.db.prepare("SELECT 1 FROM tool_results WHERE execution_id=?").get(result.executionId)).toBeUndefined();
  },
);

it("validates summary ownership, counts and readability without treating a reason as a reference", async () => {
  const h = await seed();
  const data = v.parse(ToolResultOverviewSchema, await (await h.app.request(`${h.root}/overview`)).json());
  const ref = data.references[0]!;
  for (const invalid of [
    { ...data, references: [{ ...ref, refNumber: 0 }] },
    { ...data, references: [{ ...ref, refEnd: undefined, refNumber: 1 }] },
    { ...data, recordCount: 2, visibleResultCount: 2, references: [ref, { ...ref, executionId: "second" }] },
    { ...data, references: [{ ...ref, sessionId: "other-session" }] },
    { ...data, references: [{ ...ref, kind: "unavailable" }] },
    { ...data, references: [{ ...ref, expiresAtMs: 1 }] },
    { ...data, references: [{ ...ref, content: output }] },
    { ...data, visibleResultCount: 0 },
    { ...data, recordCount: 0 },
    { ...data, pinnedCount: 1 },
    { ...data, attentionCount: 2 },
    { ...data, references: [ref, ref], recordCount: 2, visibleResultCount: 2 },
  ]) expect(v.safeParse(ToolResultOverviewSchema, invalid).success).toBe(false);
});

it("rejects non-JSON favorite writes rather than treating their bodies as empty objects", async () => {
  const h = await seed();
  for (const op of ["pin", "save", "unpin"]) {
    const res = await h.app.request(`${h.root}/${h.original.executionId}/${op}`, {
      method: "POST", headers: { "Content-Type": "text/plain" }, body: "not-json",
    });
    expect(res.status).toBe(400);
  }
  expect(h.db.prepare("SELECT pinned_at_ms FROM tool_results").pluck().get()).toBeNull();
});

it("enforces byte and serialization limits before retention, never evicting an existing body on failure", async () => {
  const h = await seed();
  for (const text of ["甲".repeat(10923), "\u0001".repeat(32768)]) {
    const { result, source } = h.stage();
    result.content.text = text;
    expect(() => publishResult(h.db, result, source)).toThrowError(/exceeds/);
  }
  expect(h.db.prepare("SELECT execution_id FROM tool_results").pluck().all()).toEqual([h.original.executionId]);
});

it("removes ordinary and pinned results on service deletion without removing execution facts", async () => {
  const h = await seed();
  expect((await h.request(`${h.root}/${h.original.executionId}/pin`, {})).status).toBe(204);
  const { result, source } = h.stage();
  publishResult(h.db, result, source);
  expect((await h.request(`/api/mcp/servers/${h.serverId}`, { expectedVersion: 2 }, "DELETE")).status).toBe(204);
  expect(h.db.prepare("SELECT count(*) FROM tool_results").pluck().get()).toBe(0);
  expect(await (await h.app.request(`${h.root}/overview`)).json()).toMatchObject({ recordCount: 2, references: [] });
});

it("rejects publication when a second WAL writer revokes after validation begins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "publish-wal-"));
  const path = join(dir, "runtime.db");
  const h = await seed(path);
  const { result, source } = h.stage();
  const other = openDatabase(path);
  const prepare = h.db.prepare.bind(h.db);
  let changed = false;
  const spy = vi.spyOn(h.db, "prepare").mockImplementation((sql: string) => {
    if (!changed && sql.includes("FROM tool_policies")) {
      changed = true;
      other.prepare("UPDATE tool_policies SET choice='disabled',version=version+1 WHERE scope='global'").run();
    }
    return prepare(sql);
  });
  try {
    expect(() => publishResult(h.db, result, source)).toThrowError(expect.objectContaining({ code: "TOOL_RESULT_CONFLICT" }));
    expect(changed).toBe(true);
    expect(h.db.prepare("SELECT 1 FROM tool_results WHERE execution_id=?").get(result.executionId)).toBeUndefined();
    expect(await (await h.app.request(`${h.root}/overview`)).json()).toMatchObject({ recordCount: 2, visibleResultCount: 1 });
  } finally {
    spy.mockRestore();
    closeDatabase(other);
    await h.runtime.shutdown();
    for (const item of readdirSync(dir)) unlinkSync(join(dir, item));
    rmdirSync(dir);
  }
});

it("counts 321 verified sources but bounds only the file overview, never history or early bindings", async () => {
  const h = await seed();
  h.db.exec("INSERT INTO workspaces (id,alias,root_path,canonical_key,enabled,version,security_version,created_at_ms,updated_at_ms,allow_write) VALUES('ws','Novel','root','key',1,1,1,1,1,0)");
  h.db.exec("INSERT INTO workspaces (id,alias,root_path,canonical_key,enabled,version,security_version,created_at_ms,updated_at_ms,allow_write) VALUES('ws_revoked','Temp','root2','key2',1,1,1,1,1,0)");
  const upload = (i: number, options?: { workspaceId?: string; refNumber?: number; replyText?: string }) => {
    const replyText = options?.replyText ?? "OK";
    const { result, source, user } = h.stage("succeeded", replyText);
    const refNumber = options?.refNumber;
    publishWorkspaceCitation(h.db, {
      executionId: result.executionId, turnId: result.turnId, sessionId: h.id,
      workspaceId: options?.workspaceId ?? "ws",
      workspaceSecurityVersion: 1, relativePath: `notes/ch-${i}.md`, startLine: 1, endLine: 1, totalLines: 1,
      contentSha256: "b".repeat(64), fileSizeBytes: 1, fileMtimeMs: 1, truncated: false,
      ...(refNumber === undefined ? {} : { refNumber, refEnd: replyText.length }),
    }, source);
    if (refNumber !== undefined) {
      commitReplyScope(h.db, h.id, user, source, replyText.length, refNumber - 1, refNumber);
    }
    return { executionId: result.executionId, source };
  };
  const firstEntry = upload(0, { refNumber: 2, replyText: "首读 [[ref:2|ch-0.md]]" });
  const first = firstEntry.executionId;
  for (let i = 1; i < 128; i++) upload(i);
  const read = async () => v.parse(ToolResultOverviewSchema, await (await h.app.request(h.root + "/overview")).json());
  const before = await read();
  expect(before.references).toHaveLength(129);
  const mainHead = upload(128).source;
  const after = await read();
  expect(after.visibleResultCount).toBe(130);
  expect(after.references).toHaveLength(129);
  expect(after.references.some(r => r.executionId === first)).toBe(false);

  // Interleave newer tampered, revoked-workspace, and sibling-branch file citations:
  // none may consume a visible overview slot or resolve via /bindings.
  const hidden = upload(129).executionId;
  h.db.prepare("UPDATE workspace_file_citations SET access_digest=? WHERE execution_id=?").run("a".repeat(64), hidden);
  const revoked = upload(130, { workspaceId: "ws_revoked", refNumber: 200, replyText: "撤权 [[ref:200]]" });
  h.db.prepare("UPDATE workspaces SET enabled=0, security_version=2 WHERE id='ws_revoked'").run();
  const branchForkPoint = revoked.source;
  const sibling = upload(131, { refNumber: 201, replyText: "兄弟 [[ref:201]]" });

  // Fork off `branchForkPoint` onto a sibling continuation so `sibling` sits strictly on a non-active branch,
  // and let this later no-tool follow-up cite the early `first` file (already evicted from overview.references).
  const followUser = appendUserNode(h.db, h.id, branchForkPoint, "追问早先文件");
  const followText = "回顾 [[ref:2|ch-0.md]]，并跳过 [[ref:200]] 与 [[ref:201]]。";
  const followNode = appendAssistantNode(h.db, h.id, followUser.id, followText);
  commitReplyScope(h.db, h.id, followUser.id, followNode.id, followText.length, 200, 200);
  h.syncLeaf(followNode.id);
  expect(mainHead).toBeTruthy();

  const afterNoise = await read();
  expect(afterNoise.visibleResultCount).toBe(after.visibleResultCount);
  expect(afterNoise.references).toEqual(after.references);

  const page = async (q: string) => v.parse(ToolResultListSchema, await (await h.app.request(h.root + q)).json());
  expect((await page("?q=ch-0.md")).items).toMatchObject([{ executionId: first, title: "ch-0.md" }]);
  const files: string[] = [];
  let cursor = "";
  do {
    const data = await page("?limit=50" + cursor);
    files.push(...data.items.filter(item => item.kind === "workspace_file").map(item => item.executionId));
    cursor = data.nextCursor ? "&cursor=" + data.nextCursor : "";
  } while (cursor);
  expect(files).toHaveLength(129);
  expect(files.at(-1)).toBe(first);
  expect(v.safeParse(ToolResultOverviewSchema, { ...after, references: [...after.references,
    before.references.find(ref => ref.executionId === first)!] }).success).toBe(false);
  h.db.prepare("UPDATE tool_results SET pinned_at_ms=1").run();
  for (let i = 1; i < 192; i++) {
    const { result, source } = h.stage();
    publishResult(h.db, result, source);
    if (i < 128) h.db.prepare("UPDATE tool_results SET pinned_at_ms=1 WHERE execution_id=?").run(result.executionId);
    if (i === 190) expect((await read()).visibleResultCount).toBe(320);
  }
  const full = await read();
  expect(full.visibleResultCount).toBe(321);
  expect(full.pinnedCount).toBe(128);
  expect(full.references).toHaveLength(320);
  expect(full.references.some(r => r.executionId === first)).toBe(false);

  // Even at 321 visible sources (with `first` outside the 320-item overview window),
  // both its origin reply and a later no-tool follow-up still resolve via /bindings,
  // while revoked-workspace and sibling-branch citations produce zero bindings.
  const bindRes = await h.request(`${h.root}/bindings`, {
    messages: [
      { nodeId: firstEntry.source, refNumbers: [2] },
      { nodeId: followNode.id, refNumbers: [2, 200, 201] },
      { nodeId: revoked.source, refNumbers: [200] },
      { nodeId: sibling.source, refNumbers: [201] },
    ],
  });
  expect(bindRes.status).toBe(200);
  const bound = v.parse(ToolResultBindingsSchema, await bindRes.json()).bindings;
  expect(bound).toMatchObject([
    {
      nodeId: firstEntry.source,
      offsets: ["首读 ".length],
      source: { executionId: first, refNumber: 2, title: "ch-0.md", sourceNodeId: firstEntry.source },
    },
    {
      nodeId: followNode.id,
      offsets: ["回顾 ".length],
      source: { executionId: first, refNumber: 2, title: "ch-0.md", sourceNodeId: firstEntry.source },
    },
  ]);
});
