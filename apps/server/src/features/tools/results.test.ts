import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiErrorEnvelopeSchema, CreateCharacterInputSchema, ToolPolicyResponseSchema, ToolResultDetailSchema, ToolResultListSchema } from "@parallax/shared";
import * as v from "valibot";
import { afterEach, expect, it, vi } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { output, setup, token } from "../../../test/mcp-action-fixture.ts";
import { closeDatabase, openDatabase } from "../../db/database.ts";
import { MIGRATIONS, runMigrations } from "../../db/migrations.ts";
import { parseSseTranscript } from "../runtime/sse-test-helpers.ts";
import { createCharacter } from "../characters/service.ts";
import { appendAssistantNode, createSession, getSessionDetail, selectBranch } from "../sessions/service.ts";

const runtimes: ReturnType<typeof createServerRuntime>[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.shutdown();
});

it("lists the current session result workspace without exposing execution facts", async () => {
  const runtime = createServerRuntime({ devMode: true });
  runtimes.push(runtime);
  const { session } = createSession(runtime.db, { assistantProfile: "general" });
  const response = await runtime.app.request(`/api/sessions/${session.id}/tool-results`);
  expect(response.status).toBe(200);
  expect(v.parse(ToolResultListSchema, await response.json())).toMatchObject({
    items: [], nextCursor: null,
  });
});

const root = (id: string) => `/api/sessions/${id}/tool-results`;
const dice = { type: "dice", expression: "2d6+1", rolls: [3, 4], total: 8, verdict: "成功" };
async function play(result: unknown = { content: [{ type: "text", text: output }] }, dbPath?: string, stdio = false) {
  const h = await setup(stdio, dbPath);
  await h.allow();
  h.state.result = result;
  const sse = await h.send();
  const row = (await h.list())[0]!;
  const url = root(h.id);
  const detail = `${url}/${row.executionId}`;
  const get = (path = detail) => h.app.request(path);
  const save = () => h.request(`${detail}/save`, {});
  const list = async (suffix = "") => {
    const res = await get(url + suffix);
    expect(res.status).toBe(200);
    return v.parse(ToolResultListSchema, await res.json()).items;
  };
  return { ...h, sse, row, url, detail, get, save, results: list };
}

it("upgrades 0020 without synthesizing results from execution summaries", () => {
  const db = openDatabase(":memory:");
  try {
    runMigrations(db, MIGRATIONS.filter(m => m.version <= 20));
    db.exec(`INSERT INTO tool_executions (execution_id,session_id,turn_id,call_id,tool_id,tool_display_name,
      fingerprint,grant_version,action_digest,branch_revision,effects_json,target_summary,approval_mode,decision_method,
      status,version,reason,summary,created_at_ms,updated_at_ms) VALUES ('old','s','t','c','mcp.old','Old',
      'fp','v','hash',0,'[]','target','ask','user','succeeded',3,'ask','summary',1,1)`);
    runMigrations(db);
    expect(db.prepare("SELECT count(*) FROM tool_results").pluck().get()).toBe(0);
    expect(db.prepare("SELECT summary FROM tool_executions").pluck().get()).toBe("summary");
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally { closeDatabase(db); }
});

it.each([false, true])("exposes only the actual source on explicit reads, saves once and deletes without replay (stdio=%s)", async stdio => {
  const h = await play(undefined, undefined, stdio);
  const source = getSessionDetail(h.db, h.id).ancestry.at(-1)!;
  const entries = await h.results("?q=PRIVATE-RESULT&limit=1");
  expect(entries).toMatchObject([{ executionId: h.row.executionId, sessionId: h.id, turnId: h.row.turnId,
    sourceNodeId: source.id, saved: false, kind: "text", expiresAtMs: null }]);
  expect(JSON.stringify(entries) + h.sse + h.stored()).not.toContain(output);
  expect(await h.results("?q=missing")).toEqual([]);
  expect(await h.results(`?cursor=${h.row.executionId}`)).toEqual([]);
  for (const q of ["?limit=0", "?limit=51", "?q=" + "x".repeat(121), "?cursor=bad"]) {
    expect((await h.get(h.url + q)).status).toBe(400);
  }
  const response = await h.get();
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(v.parse(ToolResultDetailSchema, await response.json())).toMatchObject({ content: { kind: "text", text: output } });
  expect(h.db.prepare("SELECT count(*) FROM tool_results").pluck().get()).toBe(1);
  expect(h.sse).not.toContain("toolResultWarning");
  expect((await h.request(`${h.detail}/save`, { text: "injected" })).status).toBe(400);
  expect((await Promise.all([h.save(), h.save()])).map(r => r.status)).toEqual([204, 204]);
  expect(h.db.prepare("SELECT count(*) FROM tool_results").pluck().get()).toBe(1);
  expect(await h.results("?saved=true")).toMatchObject([{ saved: true, expiresAtMs: null }]);
  for (const suffix of ["", "/export", "/export?format=jsonl", "/tool-executions"]) {
    expect(await (await h.get(`/api/sessions/${h.id}${suffix}`)).text()).not.toContain(output);
  }
  expect((await h.app.request(h.detail, { method: "DELETE" })).status).toBe(204);
  expect((await h.get()).status).toBe(404);
  expect((await h.save()).status).toBe(404);
  expect(await h.list()).toEqual([h.row]);
  expect(await (await h.get(`${h.url}/overview`)).json()).toMatchObject({
    recordCount: 1, visibleResultCount: 0, pinnedCount: 0, references: [],
  });
  expect(h.requests).toHaveLength(2);
  if (!stdio) expect(h.calls).toHaveLength(1);
});

it("binds a result to the actual assistant sibling, not just its shared user parent or a cloned path", async () => {
  const h = await play();
  expect((await h.save()).status).toBe(204);
  const source = getSessionDetail(h.db, h.id).ancestry.at(-1)!;
  for (const fork of ["fork", "loop-fork"]) {
    const res = await h.request(`/api/sessions/${h.id}/${fork}`, { fromNodeId: source.id });
    expect(res.status).toBe(201);
    const child = await res.json() as { session: { id: string } };
    const childUrl = root(child.session.id);
    expect(await (await h.get(childUrl)).json()).toMatchObject({ items: [] });
    expect((await h.get(`${childUrl}/${h.row.executionId}`)).status).toBe(404);
    expect(await (await h.get(`${childUrl}/overview`)).json()).toMatchObject({ recordCount: 0, references: [] });
  }
  appendAssistantNode(h.db, h.id, source.parentId, "alternative");
  expect(await h.results("?q=private")).toEqual([]);
  expect(await (await h.get(`${h.url}/overview`)).json()).toMatchObject({
    recordCount: 1, visibleResultCount: 0, pinnedCount: 0, references: [],
  });
  expect((await h.request(`${h.detail}/unpin`, {})).status).toBe(404);
  expect((await h.get()).status).toBe(404);
  expect((await h.save()).status).toBe(404);
  expect((await h.app.request(h.detail, { method: "DELETE" })).status).toBe(404);
  selectBranch(h.db, h.id, source.id);
  expect((await h.get()).status).toBe(200);
  expect((await h.app.request(`/api/sessions/${h.id}/messages/${source.id}`, { method: "DELETE" })).ok).toBe(true);
  expect((await h.get()).status).toBe(404);
  expect(h.db.prepare("SELECT count(*) FROM tool_results").pluck().get()).toBe(0);
  expect(await h.list()).toEqual([h.row]);
});

it.each(["trust", "global", "session", "destination", "edited", "invalid chain"])("checks saved content by active ancestry after %s changes", async op => {
  const h = await play();
  expect((await h.save()).status).toBe(204);
  if (op === "trust") await h.service("trust", 2, { trusted: false });
  if (op === "global") {
    await h.patch(1, { changes: [{ toolId: h.def.toolId, choice: "disabled" }] }, h.global);
    await h.patch(2, { changes: h.changes }, h.global);
  }
  if (op === "session") await h.patch(1, { changes: [{ toolId: h.def.toolId, choice: "disabled" }] });
  if (op === "destination") h.bind("replacement");
  const source = getSessionDetail(h.db, h.id).ancestry.at(-1)!;
  if (op !== "edited" && op !== "invalid chain") {
    expect(await h.results("?q=private")).toHaveLength(1);
    expect((await h.get()).status).toBe(200);
    expect((await h.request(`${h.detail}/unpin`, {})).status).toBe(204);
    return;
  }
  if (op === "edited") await h.request(`/api/sessions/${h.id}/messages/${source.id}`, { content: "edited" }, "PATCH");
  if (op === "invalid chain") h.db.prepare("UPDATE message_nodes SET parent_id=id WHERE id=?").run(source.parentId);
  expect(await h.results()).toEqual([]);
  expect(await h.results("?q=private")).toEqual([]);
  expect(await (await h.get(`${h.url}/overview`)).json()).toMatchObject({
    recordCount: 1, visibleResultCount: 0, pinnedCount: 0, references: [],
  });
  expect((await h.request(`${h.detail}/unpin`, {})).status).toBe(404);
  const response = await h.get();
  expect(response.status).toBe(404);
  expect(v.parse(ApiErrorEnvelopeSchema, await response.json()).error.code).toBe("TOOL_RESULT_NOT_FOUND");
  expect((await h.save()).status).toBe(404);
});

it("keeps pinned and ordinary logs readable offline across WAL restarts and deletes session data but not execution facts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "results-"));
  const path = join(dir, "runtime.db");
  const h = await play(undefined, path);
  try {
    expect((await h.save()).status).toBe(204);
    h.requests.length = 0;
    await h.send();
    expect(await h.results()).toHaveLength(2);
    expect(h.requests[0]).not.toContain(output);
    const ordinary = (await h.results("?saved=false"))[0]!;
    await h.runtime.shutdown();
    const rt = createServerRuntime({ dbPath: path });
    try {
      expect(await (await rt.app.request(h.url)).json()).toMatchObject({ items: [
        { saved: false, expiresAtMs: null }, { saved: true, expiresAtMs: null },
      ] });
      expect(await (await rt.app.request(`${h.url}/${ordinary.executionId}`)).json()).toMatchObject({ content: { text: output } });
      expect(await (await rt.app.request(h.detail)).json()).toMatchObject({ content: { text: output } });
      expect((await rt.app.request(`/api/sessions/${h.id}`, { method: "DELETE" })).status).toBe(204);
      expect(rt.db.prepare("SELECT count(*) FROM tool_results").pluck().get()).toBe(0);
      expect(rt.db.prepare("SELECT count(*) FROM tool_executions").pluck().get()).toBe(2);
      expect(rt.db.pragma("foreign_key_check")).toEqual([]);
    } finally { await rt.shutdown(); }
  } finally {
    if (h.db.open) await h.runtime.shutdown();
    for (const item of readdirSync(dir)) unlinkSync(join(dir, item));
    rmdirSync(dir);
  }
});

it("preserves the ordinary result after a failed pin and beyond the old TTL", async () => {
  const h = await play();
  h.db.exec(`CREATE TRIGGER deny_save BEFORE UPDATE ON tool_results BEGIN SELECT RAISE(ABORT, 'private-result'); END`);
  const fail = await h.save();
  expect(fail.status).toBe(500);
  expect(await fail.text()).not.toContain(output);
  expect((await h.get()).status).toBe(200);
  expect(h.calls).toHaveLength(1);
  expect(await h.list()).toEqual([h.row]);
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30 * 60_000 + 1);
  try {
    expect((await h.get()).status).toBe(200);
    expect(await h.results("?saved=false")).toHaveLength(1);
    h.db.exec("DROP TRIGGER deny_save");
    expect((await h.save()).status).toBe(204);
  } finally { now.mockRestore(); }
});

it.each([
  [{ content: [{ type: "text", text: "Authorization: Bearer private-bearer" }] }, "text", null],
  [{ content: [{ type: "text", text: '{"api_key":"private-value"}' }] }, "json", null],
  [{ content: [{ type: "text", text: "x".repeat(8192) }] }, "text", null],
  [{ content: [{ type: "text", text: "x".repeat(8193) }] }, "text", null],
  [{ content: [], structuredContent: dice }, "dice", null],
  [{ content: [], structuredContent: { unknown: true } }, "json", null],
  [{ content: [{ type: "text", text: "log" }], structuredContent: { data: "AQID", mimeType: "image/png" } }, "unavailable", "unsupported"],
  [{ content: [{ type: "text", text: "data:image/png;base64,AQID" }] }, "text", null],
  [{ content: [{ type: "text", text: "fixture" }] }, "unavailable", "hidden"],
  [{ content: [{ type: "text", text: "log" }], structuredContent: { apiKey: "not-for-display" } }, "json", null],
  [{ content: [{ type: "text", text: "roll" }], structuredContent: dice }, "dice", null],
  [{ content: [{ type: "text", text: JSON.stringify(dice) }] }, "dice", null],
  [{ content: [{ type: "text", text: JSON.stringify({ ...dice, rolls: ["oops"] }) }] }, "json", null],
  [{ content: [{ type: "text", text: "# <script>test</script>" }] }, "text", null],
  [{ content: [{ type: "text", text: output.repeat(900) }] }, "text", null],
  [{ content: [{ type: "text", text: token }] }, "unavailable", "hidden"],
  [{ content: [{ type: "text", text: "roll" }], structuredContent: { secret: token } }, "unavailable", "hidden"],
  [{ content: [{ type: "image", mimeType: "image/png", data: "AQID" }] }, "unavailable", "unsupported"],
] as const)("projects validated display data separately from Pi %#", async (result, kind, reason) => {
  const h = await play(result);
  const response = await h.get();
  expect(response.status).toBe(200);
  const { content } = v.parse(ToolResultDetailSchema, await response.json());
  expect(content.kind).toBe(kind);
  if (kind === "dice") expect(content).toMatchObject({ dice });
  if ("structuredContent" in result && kind === "dice") {
    expect(h.requests[1]?.includes(dice.expression)).toBe(!result.content.length);
  }
  if (reason) {
    expect(content).toEqual({ kind, reason });
    expect(JSON.parse(String(h.db.prepare("SELECT content_json FROM tool_results").pluck().get()))).toEqual({ kind, reason });
    expect(await (await h.get(`${h.url}/overview`)).json()).toMatchObject({
      recordCount: 1, visibleResultCount: 0, pinnedCount: 0, references: [],
    });
    for (const secret of ["private-bearer", "private-value", "AQID"]) expect(h.requests[1]).not.toContain(secret);
    expect((await h.save()).status).toBe(409);
  }
  expect(h.sse + h.stored() + JSON.stringify(content)).not.toContain(token);
});

it("does not publish unconfirmed results, orphaned executions or late replies after revocation", async () => {
  const h = await setup();
  await h.allow();
  h.state.stall = true;
  const turn = h.send();
  await vi.waitFor(() => expect(h.calls).toHaveLength(1));
  expect(await (await h.app.request(root(h.id))).json()).toMatchObject({ items: [] });
  expect((await h.patch(1, { changes: [{ toolId: h.def.toolId, choice: "disabled" }] })).ok).toBe(true);
  h.state.respond();
  await turn;
  expect(await (await h.app.request(root(h.id))).json()).toMatchObject({ items: [] });
});

it("reads a pre-simplification binding from the immutable execution even after policy and provider changes", async () => {
  const h = await play();
  const source = getSessionDetail(h.db, h.id).ancestry.at(-1)!.id;
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const oldExchange = hash(["previous-model", h.def.toolId]);
  const oldPermission = hash(["char_legacy", "4:2:5", oldExchange]);
  const body = h.db.prepare("SELECT content_json FROM tool_results").pluck().get();
  const digest = hash([h.id, h.row.executionId, h.row.turnId, h.serverId, source, oldPermission, body]);
  h.db.prepare("UPDATE tool_executions SET grant_version=?").run(`char_legacy:4:2:5:6:${oldExchange}`);
  h.db.prepare("UPDATE tool_results SET access_digest=?,ref_number=NULL,ref_end=NULL,title=NULL").run(digest);
  h.bind("another-model");
  expect((await h.patch(1, { changes: [{ toolId: h.def.toolId, choice: "disabled" }] })).ok).toBe(true);
  expect(await (await h.get()).json()).toMatchObject({ content: { text: output } });
  h.db.prepare("UPDATE tool_results SET content_json=?").run(JSON.stringify({ kind: "text", text: "changed" }));
  expect((await h.get()).status).toBe(404);
});

it("rejects a mismatched saved source even when the sibling shares a parent", async () => {
  const h = await play();
  expect((await h.save()).status).toBe(204);
  const source = getSessionDetail(h.db, h.id).ancestry.at(-1)!;
  const sibling = appendAssistantNode(h.db, h.id, source.parentId, "new answer");
  h.db.prepare("UPDATE tool_results SET source_node_id=?").run(sibling.id);
  expect((await h.get()).status).toBe(404);
  expect(await h.results()).toEqual([]);
});

it("keeps results through starring, continuation and mode changes, but not editing the original user message", async () => {
  const h = await play();
  const source = getSessionDetail(h.db, h.id).ancestry.at(-1)!;
  expect((await h.request(`/api/sessions/${h.id}/messages/${source.id}/star`, { starred: true }, "PATCH")).ok).toBe(true);
  expect((await h.patch(1, { approvalMode: "ask" })).ok).toBe(true);
  await h.send("continue");
  expect((await h.get()).status).toBe(200);
  expect((await h.request(`/api/sessions/${h.id}/messages/${source.parentId}`, { content: "edited" }, "PATCH")).ok).toBe(true);
  expect((await h.get()).status).toBe(404);
});

it("does not materialize orphaned, failed or unknown execution bodies", async () => {
  const h = await setup();
  await h.allow();
  h.state.echoFailure = true;
  await h.send();
  expect(await h.list()).toMatchObject([{ status: "succeeded" }]);
  expect(await (await h.app.request(root(h.id))).json()).toMatchObject({ items: [] });
  h.requests.length = 0;
  h.state.echoFailure = false;
  h.state.result = { isError: true, content: [{ type: "text", text: output }] };
  await h.send();
  h.requests.length = 0;
  h.state.result = null;
  await h.send();
  expect((await h.list()).map(e => e.status)).toEqual(["unknown", "failed", "succeeded"]);
  expect(await (await h.app.request(root(h.id))).json()).toMatchObject({ items: [] });
});

it("paginates pinned and ordinary results together, without reading other branches into search", async () => {
  const h = await play();
  await h.save();
  h.requests.length = 0;
  h.state.batch = [{ q: "other" }];
  h.state.result = { content: [{ type: "text", text: "second" }] };
  await h.send();
  const first = v.parse(ToolResultListSchema, await (await h.get(`${h.url}?limit=1`)).json());
  expect(first.nextCursor).toBe(first.items[0]!.executionId);
  expect(first.items[0]!.saved).toBe(false);
  expect(await h.results(`?limit=1&cursor=${first.nextCursor}`)).toMatchObject([{ executionId: h.row.executionId, saved: true }]);
  expect(await h.results("?saved=false&q=private")).toEqual([]);
  expect(await h.results("?q=second")).toEqual(first.items);
  expect((await h.app.request(`${h.url}/${first.nextCursor}`, { method: "DELETE" })).status).toBe(204);
  expect(await h.results()).toHaveLength(1);
  expect(h.calls).toHaveLength(2);
});

it("enforces the session save cap without evicting a saved record or consuming the new ordinary item", async () => {
  const h = await play();
  // Populate the quota using archived, inaccessible records. They must not leak into results.
  h.db.exec(`WITH RECURSIVE nums(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM nums WHERE i<128)
    INSERT INTO tool_executions (execution_id,session_id,turn_id,call_id,tool_id,tool_display_name,
      fingerprint,grant_version,action_digest,branch_revision,effects_json,target_summary,approval_mode,decision_method,
      status,version,reason,summary,created_at_ms,updated_at_ms)
      SELECT 'archived'||i,session_id,'t'||i,'c','mcp.old','Old','fp','v','hash',0,'[]','target','ask','user',
        'succeeded',3,'ask','summary',1,1 FROM nums,tool_results;
    INSERT INTO tool_results (execution_id,session_id,source_node_id,server_id,access_digest,content_json,saved_at_ms,pinned_at_ms)
      SELECT e.execution_id,p.session_id,p.source_node_id,p.server_id,p.access_digest,p.content_json,1,1
      FROM tool_results p JOIN tool_executions e ON e.session_id=p.session_id WHERE e.execution_id LIKE 'archived%';`);
  const full = await h.save();
  expect(full.status).toBe(409);
  expect(await full.json()).toMatchObject({ error: { code: "TOOL_RESULT_LIMIT" } });
  expect(await h.results()).toMatchObject([{ saved: false }]);
  expect(h.db.prepare("SELECT count(*) FROM tool_results WHERE pinned_at_ms IS NOT NULL").pluck().get()).toBe(128);
  expect(await (await h.get(`${h.url}/overview`)).json()).toMatchObject({
    recordCount: 129, visibleResultCount: 1, pinnedCount: 0,
  });
  expect(h.calls).toHaveLength(1);
});

it("treats pin, legacy save and unpin as idempotent state changes, never delete", async () => {
  const h = await play();
  const mutate = (op: string) => h.request(`${h.detail}/${op}`, {});
  for (const op of ["pin", "unpin"]) {
    expect((await h.request(`${h.detail}/${op}`, { text: "injected" })).status).toBe(400);
  }
  for (const op of ["pin", "pin", "save", "unpin", "unpin"]) {
    expect((await mutate(op)).status).toBe(204);
    const saved = op !== "unpin";
    expect(await (await h.get()).json()).toMatchObject({ saved, expiresAtMs: null, content: { text: output } });
    expect(await h.results(`?saved=${!saved}`)).toEqual([]);
    expect(await (await h.get(`${h.url}/overview`)).json()).toMatchObject({
      recordCount: 1, pinnedCount: Number(saved), visibleResultCount: 1, references: [{ saved }],
    });
  }
  expect(h.calls).toHaveLength(1);
  expect(await h.list()).toEqual([h.row]);
});

it("keeps an ordinary result when the old expiry window passes during pin validation", async () => {
  const h = await play();
  const now = Date.now();
  const time = vi.spyOn(Date, "now").mockReturnValue(now);
  const prepare = h.db.prepare.bind(h.db);
  const spy = vi.spyOn(h.db, "prepare").mockImplementation((sql: string) => {
    if (sql.includes("FROM tool_results r")) time.mockReturnValue(now + 31 * 60_000);
    return prepare(sql);
  });
  try {
    expect((await h.save()).status).toBe(204);
    expect(await h.results("?saved=true")).toHaveLength(1);
  } finally { spy.mockRestore(); time.mockRestore(); }
});

it.each(["save", "unpin", "delete"])("rejects a competing WAL write during %s", async op => {
  const dir = mkdtempSync(join(tmpdir(), "result-wal-"));
  const path = join(dir, "runtime.db");
  const h = await play(undefined, path);
  if (op === "unpin") expect((await h.save()).status).toBe(204);
  const change = () => op === "delete" ? h.app.request(h.detail, { method: "DELETE" }) : h.request(`${h.detail}/${op}`, {});
  const other = openDatabase(path);
  const prepare = h.db.prepare.bind(h.db);
  let changed = false;
  const spy = vi.spyOn(h.db, "prepare").mockImplementation((sql: string) => {
    if (!changed && sql.includes("FROM tool_results r")) {
      changed = true;
      other.prepare("UPDATE tool_policies SET choice='disabled',version=version+1 WHERE scope='global'").run();
    }
    return prepare(sql);
  });
  other.pragma("busy_timeout=20");
  try {
    const res = await change();
    expect(res.status).toBe(409);
    expect(v.parse(ApiErrorEnvelopeSchema, await res.json()).error.code).toBe("TOOL_RESULT_CONFLICT");
    expect(changed).toBe(true);
    expect((await h.get()).status).toBe(200);
    expect(h.db.prepare("SELECT pinned_at_ms IS NOT NULL FROM tool_results").pluck().get()).toBe(Number(op === "unpin"));
    expect(h.calls).toHaveLength(1);
  } finally {
    spy.mockRestore();
    closeDatabase(other);
    await h.runtime.shutdown();
    for (const item of readdirSync(dir)) unlinkSync(join(dir, item));
    rmdirSync(dir);
  }
});

it("keeps local history across catalog identity changes", async () => {
  const h = await play();
  expect((await h.save()).status).toBe(204);
  h.db.prepare(`UPDATE mcp_catalogs SET digests_json=json_set(digests_json,'$[0].fingerprint',?,'$[1].fingerprint',?)`)
    .run("f".repeat(64), "e".repeat(64));
  expect((await h.get()).status).toBe(200);
  expect(await h.results()).toHaveLength(1);
});

it("reports a failed local write only in done without replaying the completed turn", async () => {
  const h = await setup();
  await h.allow();
  h.db.exec(`CREATE TRIGGER reject_preview BEFORE INSERT ON tool_results BEGIN SELECT RAISE(ABORT, 'private-result'); END`);
  const log = vi.spyOn(process.stderr, "write");
  let outputLog = "";
  const sse = await h.send().finally(() => {
    outputLog = log.mock.calls.map(([line]) => String(line)).join("");
    log.mockRestore();
  });
  expect(outputLog).toContain("SQLITE_CONSTRAINT_TRIGGER");
  expect(outputLog).not.toContain("private-result");
  const frames = parseSseTranscript(sse).frames;
  expect(frames.at(-1)).toMatchObject({ type: "done", toolResultWarning: "TOOL_RESULT_WRITE_FAILED" });
  expect(frames.filter(f => f.type === "done" || f.type === "error")).toHaveLength(1);
  expect(getSessionDetail(h.db, h.id).ancestry.at(-1)?.content).toBe("OK");
  expect(h.requests).toHaveLength(2);
  expect(sse + h.stored()).not.toContain(output);
  expect(h.calls).toHaveLength(1);
  expect(await h.list()).toMatchObject([{ status: "succeeded" }]);
  expect(await (await h.app.request(root(h.id))).json()).toMatchObject({ items: [] });
});

it("inherits global grants in character sessions and preserves local history for offline results without requiring another connection", async () => {
  const h = await setup();
  const character = createCharacter({ db: h.db }, v.parse(CreateCharacterInputSchema, { name: "Guide", firstMes: "Hi" }));
  const id = createSession(h.db, { characterId: character.id, assistantProfile: "character_assistant", greetingIndex: 0, samplingParams: { memoryExtractionEnabled: false } }).session.id;
  const path = `/api/sessions/${id}`;
  const policy = v.parse(ToolPolicyResponseSchema, await (await h.app.request(`${path}/tool-policy`)).json());
  const change = h.changes.find(c => c.toolId === h.def.toolId)!;
  expect(policy.tools.find(t => t.toolId === change.toolId)).toMatchObject({ choice: "inherit", modelAvailable: true });
  expect((await h.patch(0, { approvalMode: "auto", confirmAuto: true }, `${path}/tool-policy`)).ok).toBe(true);
  await (await h.request(`${path}/turns`, { content: "Hi" })).text();
  const read = async () => v.parse(ToolResultListSchema, await (await h.app.request(root(id))).json()).items;
  expect(await read()).toHaveLength(1);
  await h.service("disconnect");
  const methods = h.methods.length;
  expect(await read()).toHaveLength(1);
  expect((await h.patch(1, { changes: [{ toolId: change.toolId, choice: "disabled" }] }, `${path}/tool-policy`)).ok).toBe(true);
  expect(await read()).toHaveLength(1);
  expect(h.methods).toHaveLength(methods);
});

it("cleans ordinary bodies after a real session deletion, preserving its ledger", async () => {
  const h = await play();
  expect((await h.app.request(`/api/sessions/${h.id}`, { method: "DELETE" })).status).toBe(204);
  expect(h.db.prepare("SELECT count(*) FROM tool_results").pluck().get()).toBe(0);
  expect(h.db.prepare("SELECT count(*) FROM tool_executions").pluck().get()).toBe(1);
  expect((await h.get()).status).toBe(404);
});
