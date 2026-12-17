#!/usr/bin/env node
/**
 * Deterministic synthetic benchmark for Parallax memory retrieval (`P6.5 -> P7`).
 *
 * Usage (from repo root):
 *   node apps/server/scripts/bench-memory-retrieval.ts [--tiers] [--matrix] [--wal] [--concurrent] [--iterations=5] [--save-snapshot=<file>] [--compare-snapshot=<file>]
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { CreateCharacterInputSchema } from "@parallax/shared";
import * as v from "valibot";
import {
  type SqliteDb,
  closeDatabase,
  openDatabase,
} from "../src/db/database.ts";
import { runMigrations } from "../src/db/migrations.ts";
import {
  createCharacter,
  ensureDefaultPersona,
} from "../src/features/characters/service.ts";
import { scorePlainDocumentsBm25 } from "../src/features/lorebooks/bm25f-retriever.ts";
import {
  type EmbeddingResult,
  bufferToFloat32,
  float32ToBuffer,
} from "../src/features/memory/embeddings.ts";
import {
  deriveSafeSparseSemanticEdges,
  isMemoryVisibleToActor,
  querySafeAssociativeEdges,
  querySupersededMemoryIds,
  runEpistemicPpr,
} from "../src/features/memory/epistemic-ppr.ts";
import {
  buildFtsTrigramQuery,
  queryAncestryMemoryRows,
  retrieveAncestryMemories,
} from "../src/features/memory/retrieval.ts";
import {
  type MemoryServiceDeps,
  ensureVecTable,
  parseMemoryHoldersJson,
  tryInitSqliteVec,
} from "../src/features/memory/vec-store.ts";
import { ensureProviderBaseline } from "../src/features/providers/service.ts";
import {
  appendAssistantNode,
  appendUserNode,
  createSession,
} from "../src/features/sessions/service.ts";

const VECTOR_DIM = 768;
const PRNG_SEED = 0x51a7_c0de;
const QUERY_TEXT = "雾钟塔主钟子夜连响三声 青铜罗盘 密道钥匙 星图校准";

interface TierConfig {
  readonly label: string;
  readonly activeCandidates: number;
  readonly totalMemories: number;
}

const PRIMARY_TIERS: readonly TierConfig[] = [
  { label: "300 / 2,000", activeCandidates: 300, totalMemories: 2_000 },
  { label: "3,000 / 30,000", activeCandidates: 3_000, totalMemories: 30_000 },
  { label: "10,000 / 100,000", activeCandidates: 10_000, totalMemories: 100_000 },
];

const MATRIX_TIERS: readonly TierConfig[] = [
  { label: "fixed-cand 300 / 30,000", activeCandidates: 300, totalMemories: 30_000 },
  { label: "fixed-cand 300 / 100,000", activeCandidates: 300, totalMemories: 100_000 },
  { label: "fixed-db 10,000 / 30,000", activeCandidates: 10_000, totalMemories: 30_000 },
];

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function makeUnitVector(rng: () => number, dim: number, clusterCenter?: Float32Array): Float32Array {
  const vec = new Float32Array(dim);
  let normSq = 0;
  for (let i = 0; i < dim; i += 1) {
    const noise = rng() * 2 - 1;
    const val = clusterCenter ? clusterCenter[i]! * 0.72 + noise * 0.28 : noise;
    vec[i] = val;
    normSq += val * val;
  }
  const inv = normSq > 1e-12 ? 1 / Math.sqrt(normSq) : 1;
  for (let i = 0; i < dim; i += 1) {
    vec[i] = vec[i]! * inv;
  }
  return vec;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx]!;
}

function fmt(ms: number): string {
  return ms.toFixed(1);
}

interface TierSnapshot {
  readonly label: string;
  readonly top6: ReadonlyArray<{
    readonly id: string;
    readonly score: number;
    readonly matchedBy: readonly string[];
  }>;
  readonly top36VecIds: readonly string[];
  readonly vectorBackend: string;
  readonly degradedReason: string | null;
}

interface TierBenchResult {
  readonly label: string;
  readonly activeCandidates: number;
  readonly totalMemories: number;
  readonly storage: "memory" | "wal-file";
  readonly coldFullMs: number;
  readonly fullMedianMs: number;
  readonly fullP95Ms: number;
  readonly fetchRowsMedianMs: number;
  readonly decode300MedianMs: number;
  readonly decodeAllMedianMs: number;
  readonly ftsMedianMs: number;
  readonly bm25MedianMs: number;
  readonly semanticEdgesMedianMs: number;
  readonly pprMedianMs: number;
  readonly rssMb: number;
  readonly heapUsedMb: number;
  readonly snapshot: TierSnapshot;
}

const TOPICS = [
  "雾钟塔主钟在子夜无故连响三声，海港值班室立即升起风暴警戒灯。",
  "青铜罗盘藏在阁楼暗门后第三块松动地板之下，指针偏向北东三度。",
  "地下档案馆的密道钥匙由老管家分别交给三位守夜人轮流保管。",
  "星图校准仪式必须在极光最亮前的半小时内完成七号晶镜对准。",
  "北码头仓库昨晚停靠了一艘悬挂灰帆的无名货船，卸下密封木箱。",
  "琉璃温室的夜光苔在霜降后出现异变，花匠正在记录叶片纹路。",
  "南港灯塔的备用鲸油在暴雨夜消耗殆尽，看守人启用了信号火盆。",
  "旧书亭老板提起三年前那场沉船事故中遗失的黄铜怀表与航海志。",
  "茶会宾客们讨论着城邦议会即将颁布的港务税则与夜航禁令。",
  "学院天象馆的铜制浑天仪齿轮卡顿，工匠需要特制润滑油检修。",
] as const;

function seedSyntheticDatabase(
  db: SqliteDb,
  tier: TierConfig,
): {
  readonly deps: MemoryServiceDeps;
  readonly sessionId: string;
  readonly characterId: string;
  readonly ancestryNodeIds: readonly string[];
  readonly queryEmbedding: EmbeddingResult;
} {
  runMigrations(db);
  ensureProviderBaseline(db, false);
  ensureDefaultPersona(db);
  if (!ensureVecTable(db, VECTOR_DIM, false)) {
    throw new Error("sqlite-vec failed to initialize");
  }

  const char = createCharacter(
    { db },
    v.parse(CreateCharacterInputSchema, {
      name: "星野琉璃",
      description: "基准测试角色",
      firstMes: "开始记录。",
    }),
  );
  const mainSession = createSession(db, {
    characterId: char.id,
    title: "主基准会话",
    greetingIndex: 0,
  });
  const bgSession = createSession(db, {
    characterId: char.id,
    title: "背景存档会话",
    greetingIndex: 0,
  });

  const ancestryNodeIds: string[] = [mainSession.ancestry[0]!.id];
  let cursor = mainSession.ancestry[0]!.id;
  for (let turn = 1; turn <= 12; turn += 1) {
    const u = appendUserNode(db, mainSession.session.id, cursor, `主线第${String(turn)}轮`);
    const a = appendAssistantNode(db, mainSession.session.id, u.id, `回复第${String(turn)}轮`);
    ancestryNodeIds.push(u.id, a.id);
    cursor = a.id;
  }
  const bgRootId = bgSession.ancestry[0]!.id;

  const rng = createPrng(PRNG_SEED);
  const clusterCount = 10;
  const clusters: Float32Array[] = [];
  for (let c = 0; c < clusterCount; c += 1) {
    clusters.push(makeUnitVector(rng, VECTOR_DIM));
  }
  const queryVec = makeUnitVector(rng, VECTOR_DIM, clusters[0]);

  const insertMem = db.prepare(
    `INSERT INTO memories (
       id, session_id, character_id, source_node_id, is_global, category,
       content, salience, epistemic_type, holders_json, is_loop_carryover,
       embedding_model, embedding_dim, embedding_blob, version, created_at_ms, updated_at_ms
     ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, 'fact', ?, 0, 'bench-768d', ?, ?, 1, ?, ?)`,
  );
  const insertVec = db.prepare(
    "INSERT INTO memories_vec (memory_id, embedding) VALUES (?, ?)",
  );
  const insertEdge = db.prepare(
    `INSERT INTO memory_edges (id, session_id, source_memory_id, target_memory_id, relation, weight, created_at_node_id, created_at_ms)
     VALUES (?, ?, ?, ?, 'related_to', ?, ?, ?)`,
  );

  const categories = ["fact", "episodic", "relationship", "world_state"] as const;
  const baseTs = 1_767_000_000_000;

  db.exec("BEGIN IMMEDIATE");
  try {
    // 1. Insert active visible candidates (plus ~5% user-only hidden rows to verify firewall)
    const hiddenCount = Math.max(2, Math.floor(tier.activeCandidates * 0.05));
    const activeTotal = tier.activeCandidates + hiddenCount;
    for (let i = 0; i < activeTotal; i += 1) {
      const id = `mem_act_${String(i).padStart(6, "0")}`;
      const isHidden = i >= tier.activeCandidates;
      const clusterIdx = i % clusterCount;
      const vec = makeUnitVector(
        rng,
        VECTOR_DIM,
        i % 3 === 0 ? clusters[clusterIdx] : undefined,
      );
      const blob = float32ToBuffer(vec);
      const topic = TOPICS[i % TOPICS.length]!;
      const content = isHidden
        ? `玩家私密线索${String(i)}：保险箱暗码与${topic}`
        : `第${String(i)}条档案记录（区段${String(i % 40)}）：${topic}`;
      const salience = 0.2 + ((i * 37) % 80) / 100;
      const sourceNodeId = ancestryNodeIds[i % ancestryNodeIds.length]!;
      const ts = baseTs + i * 10;
      insertMem.run(
        id,
        mainSession.session.id,
        char.id,
        sourceNodeId,
        categories[i % categories.length]!,
        content,
        salience,
        isHidden ? '["user"]' : '["*"]',
        VECTOR_DIM,
        blob,
        ts,
        ts,
      );
      insertVec.run(id, blob);
    }

    // Add 12 deterministic explicit associative edges within active visible memories
    const edgeCount = Math.min(12, Math.floor(tier.activeCandidates / 4));
    for (let e = 0; e < edgeCount; e += 1) {
      const src = `mem_act_${String(e * 2).padStart(6, "0")}`;
      const dst = `mem_act_${String(e * 2 + 1).padStart(6, "0")}`;
      insertEdge.run(
        `edge_act_${String(e)}`,
        mainSession.session.id,
        src,
        dst,
        0.75,
        ancestryNodeIds[e % ancestryNodeIds.length]!,
        baseTs + e,
      );
    }

    // 2. Insert background memories in other session to reach `tier.totalMemories`
    const bgCount = Math.max(0, tier.totalMemories - activeTotal);
    for (let i = 0; i < bgCount; i += 1) {
      const id = `mem_bg_${String(i).padStart(6, "0")}`;
      const vec = makeUnitVector(rng, VECTOR_DIM);
      const blob = float32ToBuffer(vec);
      const topic = TOPICS[(i + 3) % TOPICS.length]!;
      const ts = baseTs + activeTotal * 10 + i;
      insertMem.run(
        id,
        bgSession.session.id,
        char.id,
        bgRootId,
        categories[i % categories.length]!,
        `他档记录${String(i)}：${topic}`,
        0.5,
        '["*"]',
        VECTOR_DIM,
        blob,
        ts,
        ts,
      );
      insertVec.run(id, blob);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  const deps: MemoryServiceDeps = {
    db,
    resolveMemoryProvider: () => null,
    resolveEmbeddingProvider: () => null,
    forceDisableVec: false,
  };

  return {
    deps,
    sessionId: mainSession.session.id,
    characterId: char.id,
    ancestryNodeIds,
    queryEmbedding: {
      vector: queryVec,
      model: "bench-768d",
      dim: VECTOR_DIM,
    },
  };
}

async function benchmarkTier(
  tier: TierConfig,
  iterations: number,
  useWalFile: boolean,
): Promise<TierBenchResult> {
  let tempDir: string | null = null;
  let dbPath = ":memory:";
  if (useWalFile) {
    tempDir = mkdtempSync(join(tmpdir(), "parallax-mem-bench-"));
    dbPath = join(tempDir, "bench.db");
  }
  const db = openDatabase(dbPath);
  try {
    const seeded = seedSyntheticDatabase(db, tier);
    const { deps, sessionId, characterId, ancestryNodeIds, queryEmbedding } = seeded;

    // Cold full run
    const coldStart = performance.now();
    const coldRes = await retrieveAncestryMemories(deps, {
      sessionId,
      queryText: QUERY_TEXT,
      ancestryNodeIds,
      forActorFirewall: true,
      limit: 6,
      precomputedQueryEmbedding: queryEmbedding,
    });
    const coldFullMs = performance.now() - coldStart;

    // Also capture top-36 vector ranking via limit=36 on a clean reference query or from retrieval
    const top36Res = await retrieveAncestryMemories(deps, {
      sessionId,
      queryText: "",
      ancestryNodeIds,
      forActorFirewall: true,
      limit: 36,
      precomputedQueryEmbedding: queryEmbedding,
    });

    // Timed warm runs
    const fullTimes: number[] = [];
    for (let i = 0; i < iterations; i += 1) {
      const t0 = performance.now();
      await retrieveAncestryMemories(deps, {
        sessionId,
        queryText: QUERY_TEXT,
        ancestryNodeIds,
        forActorFirewall: true,
        limit: 6,
        precomputedQueryEmbedding: queryEmbedding,
      });
      fullTimes.push(performance.now() - t0);
    }

    // Sub-stage breakdown (warmed)
    const fetchTimes: number[] = [];
    const decode300Times: number[] = [];
    const decodeAllTimes: number[] = [];
    const ftsTimes: number[] = [];
    const bm25Times: number[] = [];
    const edgeTimes: number[] = [];
    const pprTimes: number[] = [];

    for (let i = 0; i < iterations; i += 1) {
      const tFetch0 = performance.now();
      const raw = queryAncestryMemoryRows(db, sessionId, characterId, ancestryNodeIds);
      const superseded = querySupersededMemoryIds(
        db,
        sessionId,
        raw.map((r) => r.id),
        ancestryNodeIds,
      );
      const candidates = raw.filter(
        (r) =>
          !superseded.has(r.id) &&
          isMemoryVisibleToActor(parseMemoryHoldersJson(r.holders_json)),
      );
      fetchTimes.push(performance.now() - tFetch0);

      const tDec300_0 = performance.now();
      const first300: Array<{ id: string; embedding: Float32Array }> = [];
      for (const row of candidates) {
        const vec = bufferToFloat32(row.embedding_blob);
        if (vec && vec.length > 0) {
          first300.push({ id: row.id, embedding: vec });
          if (first300.length >= 300) {
            break;
          }
        }
      }
      decode300Times.push(performance.now() - tDec300_0);

      const tDecAll0 = performance.now();
      let decodedCount = 0;
      for (const row of candidates) {
        const vec = bufferToFloat32(row.embedding_blob);
        if (vec && vec.length > 0) {
          decodedCount += 1;
        }
      }
      if (decodedCount < 0) {
        throw new Error("unreachable");
      }
      decodeAllTimes.push(performance.now() - tDecAll0);

      const tFts0 = performance.now();
      const ftsQuery = buildFtsTrigramQuery(QUERY_TEXT);
      if (ftsQuery) {
        const candidateIds = candidates.map((c) => c.id);
        for (let off = 0; off < candidateIds.length; off += 400) {
          const batch = candidateIds.slice(off, off + 400);
          const ph = batch.map(() => "?").join(", ");
          db.prepare(
            `SELECT memory_id, bm25(memories_fts) AS rank
             FROM memories_fts
             WHERE memories_fts MATCH ? AND memory_id IN (${ph})
             ORDER BY rank ASC LIMIT 128`,
          ).all(ftsQuery, ...batch);
        }
      }
      ftsTimes.push(performance.now() - tFts0);

      const tBm250 = performance.now();
      const bm25Hits = scorePlainDocumentsBm25({
        docs: candidates.map((r) => ({ id: r.id, text: r.content })),
        queryText: QUERY_TEXT,
      });
      bm25Times.push(performance.now() - tBm250);

      const safeIds = new Set(candidates.map((c) => c.id));
      const explicitEdges = querySafeAssociativeEdges(
        db,
        sessionId,
        safeIds,
        ancestryNodeIds,
      );
      const tEdge0 = performance.now();
      const sparseEdges = deriveSafeSparseSemanticEdges(first300, explicitEdges);
      edgeTimes.push(performance.now() - tEdge0);

      const seedScores = new Map<string, number>();
      for (let k = 0; k < Math.min(8, bm25Hits.length); k += 1) {
        seedScores.set(bm25Hits[k]!.id, 1 / (k + 1));
      }
      const tPpr0 = performance.now();
      runEpistemicPpr({
        safeCandidateIds: safeIds,
        seedScores,
        edges: [...explicitEdges, ...sparseEdges],
      });
      pprTimes.push(performance.now() - tPpr0);
    }

    const mem = process.memoryUsage();
    return {
      label: tier.label,
      activeCandidates: tier.activeCandidates,
      totalMemories: tier.totalMemories,
      storage: useWalFile ? "wal-file" : "memory",
      coldFullMs,
      fullMedianMs: percentile(fullTimes, 0.5),
      fullP95Ms: percentile(fullTimes, 0.95),
      fetchRowsMedianMs: percentile(fetchTimes, 0.5),
      decode300MedianMs: percentile(decode300Times, 0.5),
      decodeAllMedianMs: percentile(decodeAllTimes, 0.5),
      ftsMedianMs: percentile(ftsTimes, 0.5),
      bm25MedianMs: percentile(bm25Times, 0.5),
      semanticEdgesMedianMs: percentile(edgeTimes, 0.5),
      pprMedianMs: percentile(pprTimes, 0.5),
      rssMb: mem.rss / (1024 * 1024),
      heapUsedMb: mem.heapUsed / (1024 * 1024),
      snapshot: {
        label: tier.label,
        top6: coldRes.items.map((item) => ({
          id: item.memory.id,
          score: Number(item.score.toFixed(12)),
          matchedBy: [...item.matchedBy],
        })),
        top36VecIds: top36Res.items
          .filter((item) => item.matchedBy.includes("vec"))
          .map((item) => item.memory.id),
        vectorBackend: coldRes.vectorBackend,
        degradedReason: coldRes.degradedReason,
      },
    };
  } finally {
    closeDatabase(db);
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

async function benchmarkConcurrency(useWalFile: boolean): Promise<void> {
  const tier: TierConfig = {
    label: "3,000 / 30,000",
    activeCandidates: 3_000,
    totalMemories: 30_000,
  };
  let tempDir: string | null = null;
  let dbPath = ":memory:";
  if (useWalFile) {
    tempDir = mkdtempSync(join(tmpdir(), "parallax-mem-conc-"));
    dbPath = join(tempDir, "conc.db");
  }
  const db = openDatabase(dbPath);
  try {
    const seeded = seedSyntheticDatabase(db, tier);
    // Warm up once
    await retrieveAncestryMemories(seeded.deps, {
      sessionId: seeded.sessionId,
      queryText: QUERY_TEXT,
      ancestryNodeIds: seeded.ancestryNodeIds,
      forActorFirewall: true,
      limit: 6,
      precomputedQueryEmbedding: seeded.queryEmbedding,
    });

    const t0 = performance.now();
    let timerLagMs = 0;
    const timerPromise = new Promise<void>((resolve) => {
      setTimeout(() => {
        timerLagMs = performance.now() - t0;
        resolve();
      }, 0);
    });
    const p1 = retrieveAncestryMemories(seeded.deps, {
      sessionId: seeded.sessionId,
      queryText: QUERY_TEXT,
      ancestryNodeIds: seeded.ancestryNodeIds,
      forActorFirewall: true,
      limit: 6,
      precomputedQueryEmbedding: seeded.queryEmbedding,
    });
    const p2 = retrieveAncestryMemories(seeded.deps, {
      sessionId: seeded.sessionId,
      queryText: QUERY_TEXT,
      ancestryNodeIds: seeded.ancestryNodeIds,
      forActorFirewall: true,
      limit: 6,
      precomputedQueryEmbedding: seeded.queryEmbedding,
    });
    await Promise.all([p1, p2, timerPromise]);
    const totalMs = performance.now() - t0;
    console.log(
      `\n[Concurrency ${useWalFile ? "wal-file" : "memory"} | ${tier.label}] 2 concurrent calls total=${fmt(totalMs)} ms, setTimeout(0) lag=${fmt(timerLagMs)} ms`,
    );
  } finally {
    closeDatabase(db);
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flagSet = new Set(args.filter((a) => !a.includes("=")));
  const getArgValue = (prefix: string): string | null => {
    const found = args.find((a) => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : null;
  };

  const iterations = Math.max(
    1,
    Number.parseInt(getArgValue("--iterations=") ?? "5", 10) || 5,
  );
  const includeMatrix = flagSet.has("--matrix");
  const useWal = flagSet.has("--wal");
  const runConc = flagSet.has("--concurrent");
  const saveSnapshotPath = getArgValue("--save-snapshot=");
  const compareSnapshotPath = getArgValue("--compare-snapshot=");

  // Print environment metadata
  const probeDb = openDatabase(":memory:");
  const sqliteVersion = (
    probeDb.prepare("SELECT sqlite_version() AS v").get() as { v: string }
  ).v;
  const vecLoaded = tryInitSqliteVec(probeDb, false);
  const vecVersion = vecLoaded
    ? (probeDb.prepare("SELECT vec_version() AS v").get() as { v: string }).v
    : "unavailable";
  closeDatabase(probeDb);

  console.log(
    `Environment: ${process.platform} ${process.arch} | Node ${process.version} | SQLite ${sqliteVersion} | sqlite-vec ${vecVersion} | dim=${String(VECTOR_DIM)} | iters=${String(iterations)} | storage=${useWal ? "wal-file" : "memory"}`,
  );

  const tiers = includeMatrix ? [...PRIMARY_TIERS, ...MATRIX_TIERS] : [...PRIMARY_TIERS];
  const results: TierBenchResult[] = [];
  for (const tier of tiers) {
    const res = await benchmarkTier(tier, iterations, useWal);
    results.push(res);
  }

  console.table(
    results.map((r) => ({
      Tier: r.label,
      "Cold(ms)": fmt(r.coldFullMs),
      "FullMed(ms)": fmt(r.fullMedianMs),
      "FullP95(ms)": fmt(r.fullP95Ms),
      "Fetch(ms)": fmt(r.fetchRowsMedianMs),
      "Dec300(ms)": fmt(r.decode300MedianMs),
      "DecAll(ms)": fmt(r.decodeAllMedianMs),
      "FTS(ms)": fmt(r.ftsMedianMs),
      "BM25(ms)": fmt(r.bm25MedianMs),
      "Edges(ms)": fmt(r.semanticEdgesMedianMs),
      "PPR(ms)": fmt(r.pprMedianMs),
      "RSS(MB)": fmt(r.rssMb),
    })),
  );

  if (runConc) {
    await benchmarkConcurrency(useWal);
  }

  const snapshots: Record<string, TierSnapshot> = {};
  for (const r of results) {
    snapshots[r.label] = r.snapshot;
  }

  if (saveSnapshotPath) {
    writeFileSync(saveSnapshotPath, JSON.stringify(snapshots, null, 2), "utf8");
    console.log(`Saved baseline snapshot to ${saveSnapshotPath}`);
  }

  if (compareSnapshotPath) {
    const baseline = JSON.parse(readFileSync(compareSnapshotPath, "utf8")) as Record<
      string,
      TierSnapshot
    >;
    let mismatches = 0;
    for (const [label, cur] of Object.entries(snapshots)) {
      const base = baseline[label];
      if (!base) {
        continue;
      }
      const sameTop6Ids =
        JSON.stringify(cur.top6.map((x) => x.id)) ===
        JSON.stringify(base.top6.map((x) => x.id));
      const sameTop6Sources =
        JSON.stringify(cur.top6.map((x) => x.matchedBy)) ===
        JSON.stringify(base.top6.map((x) => x.matchedBy));
      const sameTop36Vec =
        JSON.stringify(cur.top36VecIds) === JSON.stringify(base.top36VecIds);
      const sameBackend =
        cur.vectorBackend === base.vectorBackend &&
        cur.degradedReason === base.degradedReason;
      if (!sameTop6Ids || !sameTop6Sources || !sameTop36Vec || !sameBackend) {
        mismatches += 1;
        console.error(
          `[MISMATCH] ${label}: top6Ids=${String(sameTop6Ids)} top6Sources=${String(sameTop6Sources)} top36Vec=${String(sameTop36Vec)} backend=${String(sameBackend)}`,
        );
      } else {
        console.log(`[EXACT MATCH] ${label}: top-36 vec & top-6 recall/order/sources identical`);
      }
    }
    if (mismatches > 0) {
      process.exitCode = 1;
    }
  }
}

void main();
