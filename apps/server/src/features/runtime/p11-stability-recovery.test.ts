import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CreateCharacterInputSchema } from "@parallax/shared";
import * as v from "valibot";
import { afterEach, describe, expect, it } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { closeDatabase, openDatabase, type SqliteDb } from "../../db/database.ts";
import { MIGRATIONS, runMigrations } from "../../db/migrations.ts";
import {
  createCharacter,
  ensureDefaultPersona,
} from "../characters/service.ts";
import {
  createMemory,
  reindexMemories,
  updateMemory,
  type MemoryServiceDeps,
} from "../memory/service.ts";
import { ensureProviderBaseline, resolveSlotProvider } from "../providers/service.ts";
import { publishProgramRunRecord } from "../programs/run-records.ts";
import {
  appendAssistantNode,
  appendUserNode,
  createSession,
} from "../sessions/service.ts";
import { parseSseTranscript } from "./sse-test-helpers.ts";
import { stripThinkTags, ThinkStreamSplitter } from "./think-splitter.ts";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWP4z8AARwgWOgcA9TEL9UV+YsgAAAAASUVORK5CYII=",
  "base64",
);

function runMigrationsUpTo(db: SqliteDb, maxVersion: number): void {
  const subset = MIGRATIONS.filter((m) => m.version <= maxVersion);
  runMigrations(db, subset);
}

describe("P11 · Stability, Compatibility, Upgrade & Recovery", () => {
  const tempDirs: string[] = [];
  const openDbs: SqliteDb[] = [];
  const runtimes: Array<ReturnType<typeof createServerRuntime>> = [];

  afterEach(async () => {
    while (runtimes.length > 0) {
      const rt = runtimes.pop();
      if (rt) {
        await rt.shutdown(3_000);
      }
    }
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db) {
        closeDatabase(db);
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  });

  it("upgrades pre-P11 databases (v9 -> v36 and v35 -> v36), drops lorebook_entries_fts + triggers, preserves FK integrity, and runs a pure RP turn without regression", async () => {
    // 1. Upgrade from an older v9 schema (pre-FTS lorebook / pre-agent) all the way to v36.
    const legacyV9 = openDatabase(":memory:");
    openDbs.push(legacyV9);
    runMigrationsUpTo(legacyV9, 9);
    legacyV9
      .prepare(
        `INSERT INTO characters (id, name, description, personality, scenario, first_mes, alternate_greetings_json, system_prompt, tags_json, raw_card_json, created_at_ms, updated_at_ms)
         VALUES ('char_v9', '艾莉丝', '古老观测台的守塔人', '冷静', '雨夜观测台', '夜空放晴了。', '[]', '', '[]', '{}', 1000, 1000)`,
      )
      .run();
    legacyV9
      .prepare(
        `INSERT INTO sessions (id, character_id, title, created_at_ms, updated_at_ms)
         VALUES ('sess_v9', 'char_v9', '旧档测试', 1000, 1000)`,
      )
      .run();

    runMigrations(legacyV9);
    expect(legacyV9.pragma("foreign_key_check")).toEqual([]);

    const ftsTable = legacyV9
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'lorebook_entries_fts'`,
      )
      .get();
    expect(ftsTable).toBeUndefined();

    const leftoverFtsTriggers = legacyV9
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN (
           'trg_lorebook_entries_after_insert',
           'trg_lorebook_entries_after_update',
           'trg_lorebook_entries_after_delete',
           'trg_lorebooks_after_delete_fts',
           'trg_characters_before_delete_lore_fts'
         )`,
      )
      .all();
    expect(leftoverFtsTriggers).toEqual([]);

    // 2. Upgrade from v35 with existing character, session, lorebook, and memory rows -> v36 + pure RP turn.
    const dir = mkdtempSync(join(tmpdir(), "parallax-p11-upgrade-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "parallax.db");

    const preDb = openDatabase(dbPath);
    runMigrationsUpTo(preDb, 35);
    ensureProviderBaseline(preDb, true);
    ensureDefaultPersona(preDb);
    const ch = createCharacter(
      { db: preDb },
      v.parse(CreateCharacterInputSchema, {
        name: "白石真琴",
        description: "星历档案管理员",
        firstMes: "欢迎回到观测室。",
      }),
    );
    const created = createSession(preDb, {
      characterId: ch.id,
      title: "P10 存量会话",
      greetingIndex: 0,
    });
    preDb
      .prepare(
        `INSERT INTO memories (
           id, session_id, character_id, source_node_id, is_global, category,
           content, salience, epistemic_type, holders_json, is_loop_carryover,
           version, created_at_ms, updated_at_ms
         ) VALUES ('mem_v35', ?, ?, ?, 0, 'fact', '观测室保留了旧版青铜星盘。', 0.8, 'fact', '["*"]', 0, 1, 2000, 2000)`,
      )
      .run(created.session.id, ch.id, created.ancestry[0]!.id);
    closeDatabase(preDb);

    // Boot full runtime over the v35 DB (applies migration 0036 automatically).
    const rt = createServerRuntime({ devMode: true, dbPath });
    runtimes.push(rt);
    expect(rt.db.pragma("foreign_key_check")).toEqual([]);
    const memPendingRow = rt.db
      .prepare("SELECT embedding_pending FROM memories WHERE id = 'mem_v35'")
      .get() as { embedding_pending: number } | undefined;
    expect(memPendingRow?.embedding_pending).toBe(0);

    // Run a pure RP turn on the upgraded session and verify SSE stream & headers.
    const turnRes = await rt.app.request(`/api/sessions/${created.session.id}/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "请确认观测室现状。" }),
    });
    expect(turnRes.status).toBe(200);
    expect(turnRes.headers.get("cache-control")).toBe("no-cache, no-transform");
    const { frames } = parseSseTranscript(await turnRes.text());
    expect(frames.some((ev) => ev.type === "meta")).toBe(true);
    expect(frames.some((ev) => ev.type === "done")).toBe(true);
    expect(frames.some((ev) => ev.type === "tool_call")).toBe(false);
  });

  it("survives file-backed WAL backup, restore to a fresh data directory, and interrupted running-execution recovery", async () => {
    const srcDir = mkdtempSync(join(tmpdir(), "parallax-p11-backup-src-"));
    const dstDir = mkdtempSync(join(tmpdir(), "parallax-p11-backup-dst-"));
    tempDirs.push(srcDir, dstDir);

    const srcDbPath = join(srcDir, "parallax.db");
    const rt1 = createServerRuntime({ devMode: true, dbPath: srcDbPath });
    let rt1Closed = false;
    try {
      const ch = createCharacter(
        { db: rt1.db },
        v.parse(CreateCharacterInputSchema, {
          name: "星图测试员",
          description: "备份恢复验证角色",
          firstMes: "记录已初始化。",
        }),
      );
      const created = createSession(rt1.db, {
        characterId: ch.id,
        title: "恢复演练会话",
        greetingIndex: 0,
      });
      const userNode = appendUserNode(
        rt1.db,
        created.session.id,
        created.ancestry[0]!.id,
        "保存备份前的第一条记录",
      );
      appendAssistantNode(
        rt1.db,
        created.session.id,
        userNode.id,
        "已写入本地数据库。",
      );

      // Upload a session image so data/media is populated alongside SQLite.
      const uploadRes = await rt1.app.request(
        `/api/media?sessionId=${encodeURIComponent(created.session.id)}`,
        {
          method: "POST",
          headers: { "Content-Type": "image/png" },
          body: TINY_PNG,
        },
      );
      expect(uploadRes.status).toBe(201);
      const uploaded = (await uploadRes.json()) as { id: string; bytes: number };

      // Simulate an in-flight tool execution interrupted by an abrupt crash before shutdown.
      const now = Date.now();
      rt1.db
        .prepare(
          `INSERT INTO tool_executions (
             execution_id, session_id, turn_id, call_id, tool_id, tool_display_name,
             fingerprint, grant_version, action_digest, leaf_id, branch_revision,
             effects_json, target_summary, approval_mode, decision_method,
             status, version, reason, created_at_ms, updated_at_ms
           ) VALUES (
             'exec_crashed_running', ?, 'turn_crash', 'call_crash', 'mcp.srv.write', '写入工具',
             'fp_1', 1, 'digest_1', ?, 1,
             '["write"]', 'target', 'smart', 'user',
             'running', 1, 'within_grant', ?, ?
           )`,
        )
        .run(created.session.id, userNode.id, now, now);

      await rt1.shutdown(3_000);
      rt1Closed = true;

      // Copy entire data directory (SQLite + media) into fresh restore directory.
      cpSync(srcDir, dstDir, { recursive: true });
      expect(existsSync(join(dstDir, "parallax.db"))).toBe(true);

      const rt2 = createServerRuntime({
        devMode: true,
        dbPath: join(dstDir, "parallax.db"),
      });
      runtimes.push(rt2);

      // Interrupted running execution must recover as `unknown` (never `cancelled`, never replayed).
      const recovered = rt2.db
        .prepare("SELECT status, reason FROM tool_executions WHERE execution_id = 'exec_crashed_running'")
        .get() as { status: string; reason: string | null } | undefined;
      expect(recovered?.status).toBe("unknown");

      // Session history & uploaded media must be intact after restore.
      const detailRes = await rt2.app.request(`/api/sessions/${created.session.id}`);
      expect(detailRes.status).toBe(200);
      expect(detailRes.headers.get("cache-control")).toBe("private, no-store");
      const detail = (await detailRes.json()) as {
        ancestry: Array<{ content: string }>;
      };
      expect(detail.ancestry.some((n) => n.content === "已写入本地数据库。")).toBe(true);

      const mediaRes = await rt2.app.request(
        `/api/media/${encodeURIComponent(uploaded.id)}?sessionId=${encodeURIComponent(created.session.id)}`,
      );
      expect(mediaRes.status).toBe(200);
      expect((await mediaRes.arrayBuffer()).byteLength).toBe(uploaded.bytes);
    } finally {
      if (!rt1Closed) {
        await rt1.shutdown(3_000);
      }
    }
  });

  it("marks embedding_pending on transient embedding failure during updateMemory and clears it on reindexMemories", async () => {
    const db = openDatabase(":memory:");
    openDbs.push(db);
    runMigrations(db);
    ensureProviderBaseline(db, true);
    ensureDefaultPersona(db);

    const ch = createCharacter(
      { db },
      v.parse(CreateCharacterInputSchema, {
        name: "向量恢复角色",
        description: "测试 embedding_pending 状态机",
        firstMes: "你好。",
      }),
    );
    const created = createSession(db, {
      characterId: ch.id,
      title: "向量挂起测试",
      greetingIndex: 0,
    });

    // Unbound embedding slot: editing content must NOT flag embeddingPending.
    const unboundDeps: MemoryServiceDeps = {
      db,
      resolveMemoryProvider: () => resolveSlotProvider(db, "memory"),
      resolveEmbeddingProvider: () => null,
      forceDisableVec: true,
    };
    const mUnbound = await createMemory(unboundDeps, created.session.id, {
      content: "初始记忆内容",
      category: "fact",
      salience: 0.7,
    });
    const updatedUnbound = await updateMemory(unboundDeps, mUnbound.id, {
      content: "无向量槽时更新内容",
      expectedVersion: mUnbound.version,
    });
    expect(updatedUnbound.embeddingPending).toBeUndefined();

    // Bound embedding slot with failing endpoint -> updateMemory clears stale blob & sets embeddingPending: true.
    let failEmbedding = false;
    const fakeEmbedFetch: typeof fetch = async (_url, init) => {
      if (failEmbedding) {
        return new Response("upstream unavailable", { status: 503 });
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        input?: string | string[];
      };
      const count = Array.isArray(parsed.input) ? parsed.input.length : 1;
      return new Response(
        JSON.stringify({
          data: Array.from({ length: count }, (_, index) => ({
            index,
            embedding: [0.5, 0.5, 0.5, 0.5],
          })),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const boundProvider = {
      provider: {
        id: "prov_embed_test",
        name: "Embed Test",
        kind: "openai-compatible" as const,
        baseUrl: "https://embed.example.com/v1",
        apiKey: "test-key",
        defaultModel: "text-embedding-test",
        enabled: true,
        isBuiltin: false,
        useOutboundProxy: false,
        isMock: false,
        updatedAtMs: Date.now(),
      },
      modelId: "text-embedding-test",
    };
    const boundDeps: MemoryServiceDeps = {
      db,
      resolveMemoryProvider: () => resolveSlotProvider(db, "memory"),
      resolveEmbeddingProvider: () => boundProvider,
      fetchImpl: fakeEmbedFetch,
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
      forceDisableVec: true,
    };

    const mBound = await createMemory(boundDeps, created.session.id, {
      content: "有向量槽的记忆原文",
      category: "fact",
      salience: 0.8,
    });
    expect(mBound.embeddingModel).toBe("text-embedding-test");
    expect(mBound.embeddingPending).toBeUndefined();

    // Simulate transient 503 during content update.
    failEmbedding = true;
    const afterFailedUpdate = await updateMemory(boundDeps, mBound.id, {
      content: "修改后的记忆文本，等待重算向量",
      expectedVersion: mBound.version,
    });
    expect(afterFailedUpdate.embeddingModel).toBeNull();
    expect(afterFailedUpdate.embeddingPending).toBe(true);

    // Recover upstream and run reindexMemories -> restores embedding and clears embeddingPending.
    failEmbedding = false;
    const reindex = await reindexMemories(boundDeps);
    expect(reindex.reindexedCount).toBeGreaterThanOrEqual(1);
    const rowAfterReindex = db
      .prepare("SELECT embedding_pending, embedding_dim FROM memories WHERE id = ?")
      .get(mBound.id) as { embedding_pending: number; embedding_dim: number | null };
    expect(rowAfterReindex.embedding_pending).toBe(0);
    expect(rowAfterReindex.embedding_dim).toBe(4);
  });

  it("keeps stripThinkTags 100% consistent with ThinkStreamSplitter across edge cases", () => {
    const fullChunkCases = [
      "普通文本，没有任何思考标签。",
      "<think>内部推理</think>正式回复内容。",
      "前置思考内容</think>正式回复内容。",
      "<think>内部推理</think>先输出正文一段，然后出现一个孤立的</think>闭合标签，后面的文字仍在。",
      "回复开头。<think>未闭合的尾部思考",
      "<think>第一段思考</think>中间正文<think>第二段思考</think>结尾正文",
      "   <think>仅思考无正文</think>   ",
    ];

    for (const sample of fullChunkCases) {
      const splitter = new ThinkStreamSplitter();
      let singleChunkText = "";
      for (const out of [...splitter.push(sample), ...splitter.flush()]) {
        if (out.kind === "text") {
          singleChunkText += out.delta;
        }
      }
      expect(stripThinkTags(sample)).toBe(singleChunkText.trim());
    }

    // Standard paired/unclosed blocks also match 1-character streaming chunk-for-chunk.
    for (const sample of [
      "普通文本，没有任何思考标签。",
      "<think>内部推理</think>正式回复内容。",
      "<think>内部推理</think>先输出正文一段，然后出现一个孤立的</think>闭合标签，后面的文字仍在。",
      "回复开头。<think>未闭合的尾部思考",
      "<think>第一段思考</think>中间正文<think>第二段思考</think>结尾正文",
    ]) {
      const splitter = new ThinkStreamSplitter();
      let streamedText = "";
      for (const ch of sample) {
        for (const out of splitter.push(ch)) {
          if (out.kind === "text") {
            streamedText += out.delta;
          }
        }
      }
      for (const out of splitter.flush()) {
        if (out.kind === "text") {
          streamedText += out.delta;
        }
      }
      expect(stripThinkTags(sample)).toBe(streamedText.trim());
    }

    // Explicitly verify stray mid-prose </think> after an initial block does not wipe prior prose.
    expect(
      stripThinkTags(
        "<think>内部推理</think>先输出正文一段，然后出现一个孤立的</think>闭合标签，后面的文字仍在。",
      ),
    ).toBe("先输出正文一段，然后出现一个孤立的闭合标签，后面的文字仍在。");
  });

  it("enforces ref-coupling and non-replacing INSERT invariants on program_run_records and workspace_change_records", () => {
    const db = openDatabase(":memory:");
    openDbs.push(db);
    runMigrations(db);
    ensureProviderBaseline(db, true);
    ensureDefaultPersona(db);

    const ch = createCharacter(
      { db },
      v.parse(CreateCharacterInputSchema, {
        name: "契约守卫角色",
        description: "验证 0036 约束触发器",
        firstMes: "开始。",
      }),
    );
    const created = createSession(db, {
      characterId: ch.id,
      title: "约束测试会话",
      greetingIndex: 0,
    });
    const rootNodeId = created.ancestry[0]!.id;
    const userNode = appendUserNode(db, created.session.id, rootNodeId, "执行程序");
    const replyNode = appendAssistantNode(db, created.session.id, userNode.id, "已完成 [1]");
    const now = Date.now();

    // Insert parent execution & workspace rows so FKs and activeResultSources checks are satisfied.
    db.prepare(
      `INSERT INTO workspaces (id, alias, root_path, canonical_key, enabled, version, security_version, created_at_ms, updated_at_ms)
       VALUES ('ws_1', 'demo', '/tmp/demo', '/tmp/demo', 1, 1, 1, ?, ?)`,
    ).run(now, now);
    for (const [idx, execId] of ["exec_p1", "exec_p2"].entries()) {
      db.prepare(
        `INSERT INTO tool_executions (
           execution_id, session_id, turn_id, call_id, tool_id, tool_display_name,
           fingerprint, grant_version, action_digest, leaf_id, branch_revision,
           effects_json, target_summary, approval_mode, decision_method,
           status, version, reason, created_at_ms, updated_at_ms
         ) VALUES (?, ?, 'turn_1', ?, 'local:program:prog_1', '测试程序', 'fp_1', 1, 'dig_1', ?, 0, '["execute"]', 'prog_1', 'auto', 'auto', 'succeeded', 1, 'within_grant', ?, ?)`,
      ).run(execId, created.session.id, `call_${String(idx)}`, userNode.id, now, now);
    }

    // 1. Valid publish succeeds; duplicate execution_id fails instead of silently replacing.
    publishProgramRunRecord(
      db,
      {
        executionId: "exec_p1",
        sessionId: created.session.id,
        turnId: "turn_1",
        programId: "prog_1",
        programName: "测试程序",
        mode: "managed",
        outcome: "exited",
        exitCode: 0,
        durationMs: 12,
        outputText: "ok",
        truncated: false,
        refNumber: 1,
        refEnd: 1,
      },
      replyNode.id,
    );
    expect(() =>
      publishProgramRunRecord(
        db,
        {
          executionId: "exec_p1",
          sessionId: created.session.id,
          turnId: "turn_1",
          programId: "prog_1",
          programName: "测试程序",
          mode: "managed",
          outcome: "exited",
          exitCode: 0,
          durationMs: 15,
          outputText: "overwrite attempt",
          truncated: false,
          refNumber: 2,
          refEnd: 2,
        },
        replyNode.id,
      ),
    ).toThrow();

    // 2. Duplicate (session_id, source_node_id, ref_number) rejected by partial unique index.
    expect(() =>
      publishProgramRunRecord(
        db,
        {
          executionId: "exec_p2",
          sessionId: created.session.id,
          turnId: "turn_1",
          programId: "prog_1",
          programName: "测试程序",
          mode: "managed",
          outcome: "exited",
          exitCode: 0,
          durationMs: 10,
          outputText: "dup ref",
          truncated: false,
          refNumber: 1,
          refEnd: 1,
        },
        replyNode.id,
      ),
    ).toThrow();

    // 3. Mismatched ref_number / ref_end coupling rejected by BEFORE INSERT trigger.
    expect(() =>
      db
        .prepare(
          `INSERT INTO program_run_records (
             execution_id, session_id, source_node_id, program_id, program_name,
             mode, outcome, exit_code, duration_ms, output_text, truncated, title,
             ref_number, ref_end, access_digest, created_at_ms
           ) VALUES ('exec_p2', ?, ?, 'prog_1', '测试程序', 'managed', 'exited', 0, 5, 'bad', 0, 'bad', 3, NULL, 'dig', ?)`,
        )
        .run(created.session.id, replyNode.id, now),
    ).toThrow(/coupling/i);

    expect(() =>
      db
        .prepare(
          `INSERT INTO workspace_change_records (
             execution_id, session_id, source_node_id, workspace_id, workspace_alias,
             relative_path, operation, base_sha256, after_sha256, added_lines, removed_lines,
             diff_text, truncated, ref_number, ref_end, title, access_digest, created_at_ms
           ) VALUES ('exec_p2', ?, ?, 'ws_1', 'demo', 'a.txt', 'modify', NULL, 'sha', 1, 0, '+a', 0, NULL, 5, 'bad', 'dig', ?)`,
        )
        .run(created.session.id, replyNode.id, now),
    ).toThrow(/coupling/i);

    expect(() =>
      db
        .prepare(
          `INSERT INTO workspace_change_records (
             execution_id, session_id, source_node_id, workspace_id, workspace_alias,
             relative_path, operation, base_sha256, after_sha256, added_lines, removed_lines,
             diff_text, truncated, ref_number, ref_end, title, access_digest, created_at_ms
           ) VALUES ('exec_p2', ?, ?, 'ws_1', 'demo', 'a.txt', 'modify', NULL, 'sha', 1, 0, '+a', 0, 2, -1, 'bad', 'dig', ?)`,
        )
        .run(created.session.id, replyNode.id, now),
    ).toThrow(/coupling/i);
  });

  it("applies default Cache-Control: private, no-store on /api/* while preserving avatar no-cache", async () => {
    const rt = createServerRuntime({ devMode: true, dbPath: ":memory:" });
    runtimes.push(rt);

    const healthRes = await rt.app.request("/api/healthz");
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("cache-control")).toBe("private, no-store");

    const bootstrapRes = await rt.app.request("/api/bootstrap");
    expect(bootstrapRes.status).toBe(200);
    expect(bootstrapRes.headers.get("cache-control")).toBe("private, no-store");

    // Upload character avatar and verify its explicit `no-cache` header is NOT overwritten.
    const ch = createCharacter(
      { db: rt.db },
      v.parse(CreateCharacterInputSchema, {
        name: "缓存头验证角色",
        description: "验证头像 Cache-Control",
        firstMes: "嗨。",
      }),
    );
    const putAvatar = await rt.app.request(`/api/characters/${ch.id}/avatar`, {
      method: "PUT",
      headers: { "Content-Type": "image/png" },
      body: TINY_PNG,
    });
    expect(putAvatar.status).toBe(200);

    const avatarRes = await rt.app.request(`/api/characters/${ch.id}/avatar`);
    expect(avatarRes.status).toBe(200);
    expect(avatarRes.headers.get("cache-control")).toBe("no-cache");
  });
});
