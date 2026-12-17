import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CreateCharacterInputSchema } from "@parallax/shared";
import * as v from "valibot";
import { afterEach, describe, expect, it } from "vitest";
import { createServerRuntime } from "../../app.ts";
import {
  type SqliteDb,
  closeDatabase,
  openDatabase,
} from "../../db/database.ts";
import { runMigrations } from "../../db/migrations.ts";
import {
  createCharacter,
  ensureDefaultPersona,
} from "../characters/service.ts";
import {
  ensureProviderBaseline,
  resolveSlotProvider,
} from "../providers/service.ts";
import {
  appendAssistantNode,
  appendUserNode,
  createSession,
  forkSessionFromNode,
  selectBranch,
} from "../sessions/service.ts";
import {
  type EmbeddingResult,
  bufferToReadOnlyFloat32,
  cosineSimilarity,
  float32ToBuffer,
} from "./embeddings.ts";
import {
  type SafeAssociativeEdge,
  deriveSafeSparseSemanticEdges,
} from "./epistemic-ppr.ts";
import { retrieveAncestryMemories } from "./retrieval.ts";
import {
  type MemoryServiceDeps,
  createMemory,
  ensureVecTable,
  tryInitSqliteVec,
} from "./service.ts";

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function makeUnitVec(
  rng: () => number,
  dim: number,
  anchor?: Float32Array,
): Float32Array {
  const vec = new Float32Array(dim);
  let sq = 0;
  for (let i = 0; i < dim; i += 1) {
    const noise = rng() * 2 - 1;
    const val = anchor ? anchor[i]! * 0.78 + noise * 0.22 : noise;
    vec[i] = val;
    sq += val * val;
  }
  const inv = sq > 1e-12 ? 1 / Math.sqrt(sq) : 1;
  for (let i = 0; i < dim; i += 1) {
    vec[i] = vec[i]! * inv;
  }
  return vec;
}

/**
 * Unoptimized textbook reference of `deriveSafeSparseSemanticEdges` used to
 * assert bit-for-bit edge & weight equivalence against the optimized path.
 */
function referenceDeriveSparseSemanticEdges(
  candidates: ReadonlyArray<{
    readonly id: string;
    readonly embedding: Float32Array | null;
  }>,
  existingEdges: readonly SafeAssociativeEdge[],
): SafeAssociativeEdge[] {
  const embedded = candidates
    .filter(
      (c): c is { readonly id: string; readonly embedding: Float32Array } =>
        c.embedding !== null && c.embedding.length > 0,
    )
    .slice(0, 300);
  if (embedded.length < 2) {
    return [];
  }
  const connected = new Set<string>();
  const degree = new Map<string, number>();
  for (const edge of existingEdges) {
    const [a, b] =
      edge.sourceMemoryId < edge.targetMemoryId
        ? [edge.sourceMemoryId, edge.targetMemoryId]
        : [edge.targetMemoryId, edge.sourceMemoryId];
    connected.add(`${a}\0${b}`);
    degree.set(a, (degree.get(a) ?? 0) + 1);
    degree.set(b, (degree.get(b) ?? 0) + 1);
  }
  const pairs: Array<{ a: string; b: string; sim: number }> = [];
  for (let i = 0; i < embedded.length; i += 1) {
    for (let j = i + 1; j < embedded.length; j += 1) {
      const left = embedded[i]!;
      const right = embedded[j]!;
      if (left.embedding.length !== right.embedding.length) {
        continue;
      }
      const [a, b] = left.id < right.id ? [left.id, right.id] : [right.id, left.id];
      if (connected.has(`${a}\0${b}`)) {
        continue;
      }
      const sim = cosineSimilarity(left.embedding, right.embedding);
      if (Number.isFinite(sim)) {
        pairs.push({ a, b, sim });
      }
    }
  }
  if (pairs.length === 0) {
    return [];
  }
  pairs.sort((x, y) => {
    if (y.sim !== x.sim) {
      return y.sim - x.sim;
    }
    if (x.a !== y.a) {
      return x.a < y.a ? -1 : 1;
    }
    return x.b < y.b ? -1 : x.b > y.b ? 1 : 0;
  });
  const cutoffRank = Math.floor((pairs.length - 1) * (1 - 0.85));
  const threshold = Math.max(0.62, pairs[cutoffRank]?.sim ?? 0.62);
  const derived: SafeAssociativeEdge[] = [];
  for (const pair of pairs) {
    if (pair.sim < threshold || derived.length >= embedded.length) {
      break;
    }
    const degA = degree.get(pair.a) ?? 0;
    const degB = degree.get(pair.b) ?? 0;
    if (degA >= 2 || degB >= 2) {
      continue;
    }
    const w = Math.max(
      0,
      Math.min(1, 0.25 + ((pair.sim - threshold) / Math.max(1e-6, 1 - threshold)) * 0.6),
    );
    derived.push({ sourceMemoryId: pair.a, targetMemoryId: pair.b, weight: w });
    degree.set(pair.a, degA + 1);
    degree.set(pair.b, degB + 1);
  }
  return derived;
}

describe("Memory retrieval performance optimizations & correctness invariants (P6.5 -> P7)", () => {
  const openDbs: SqliteDb[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const db of openDbs.splice(0)) {
      closeDatabase(db);
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createEnv(dbPath = ":memory:") {
    const db = openDatabase(dbPath);
    openDbs.push(db);
    runMigrations(db);
    ensureProviderBaseline(db, true);
    ensureDefaultPersona(db);
    const char = createCharacter(
      { db },
      v.parse(CreateCharacterInputSchema, {
        name: "雾岛绫",
        description: "检索回归测试角色",
        firstMes: "记录开始。",
      }),
    );
    const created = createSession(db, {
      characterId: char.id,
      title: "检索边界测试",
      greetingIndex: 0,
    });
    const deps: MemoryServiceDeps = {
      db,
      resolveMemoryProvider: () => resolveSlotProvider(db, "memory"),
      resolveEmbeddingProvider: () => resolveSlotProvider(db, "embedding"),
      forceDisableVec: false,
    };
    return {
      db,
      deps,
      characterId: char.id,
      sessionId: created.session.id,
      rootNodeId: created.ancestry[0]!.id,
    };
  }

  it("matches reference deriveSafeSparseSemanticEdges exactly across clustered, tied, zero-norm, mixed-dim, and explicit-edge graphs", () => {
    const rng = createPrng(0x2026_1218);
    const dim = 32;
    const anchorA = makeUnitVec(rng, dim);
    const anchorB = makeUnitVec(rng, dim);
    const dupVec = makeUnitVec(rng, dim, anchorA);

    const candidates: Array<{ id: string; embedding: Float32Array | null }> = [];
    for (let i = 0; i < 65; i += 1) {
      const id = `m_${String(i).padStart(3, "0")}`;
      if (i === 5) {
        candidates.push({ id, embedding: null });
      } else if (i === 10) {
        candidates.push({ id, embedding: new Float32Array(dim) }); // zero-norm
      } else if (i === 15) {
        candidates.push({ id, embedding: makeUnitVec(rng, 16) }); // mismatched dim
      } else if (i === 20 || i === 21 || i === 22) {
        candidates.push({ id, embedding: dupVec }); // exact similarity ties
      } else {
        const anchor = i % 3 === 0 ? anchorA : i % 3 === 1 ? anchorB : undefined;
        candidates.push({ id, embedding: makeUnitVec(rng, dim, anchor) });
      }
    }

    const existingEdges: SafeAssociativeEdge[] = [
      { sourceMemoryId: "m_020", targetMemoryId: "m_021", weight: 0.9 },
      { sourceMemoryId: "m_000", targetMemoryId: "m_003", weight: 0.8 },
    ];

    const expected = referenceDeriveSparseSemanticEdges(candidates, existingEdges);
    const actual = deriveSafeSparseSemanticEdges(candidates, existingEdges);

    expect(actual.length).toBeGreaterThan(0);
    expect(actual).toEqual(expected);

    // Also verify unaligned and corrupted buffers in bufferToReadOnlyFloat32
    const raw = Buffer.alloc(20);
    const src = new Float32Array([0.5, -0.25, 1.25, -2.0]);
    float32ToBuffer(src).copy(raw, 2); // unaligned byteOffset = 2
    const unaligned = bufferToReadOnlyFloat32(raw.subarray(2, 18));
    expect(unaligned).not.toBeNull();
    expect(Array.from(unaligned!)).toEqual([0.5, -0.25, 1.25, -2.0]);

    const nanBuf = float32ToBuffer(new Float32Array([0.1, Number.NaN, 0.2, 0.3]));
    expect(bufferToReadOnlyFloat32(nanBuf)).toBeNull();
    const infBuf = float32ToBuffer(
      new Float32Array([Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, 0]),
    );
    expect(bufferToReadOnlyFloat32(infBuf)).toBeNull();
  });

  it("enforces deterministic tie-breaking (score -> salience -> updated_at_ms -> id) and handles empty, single, 400/401, incomplete index, dim mismatch, and disabled-vec paths", async () => {
    const { db, deps, characterId, sessionId, rootNodeId } = createEnv();
    expect(tryInitSqliteVec(db, false)).toBe(true);
    const dim = 16;
    expect(ensureVecTable(db, dim, false)).toBe(true);

    // 1. Empty candidates
    const emptyRes = await retrieveAncestryMemories(deps, {
      sessionId,
      queryText: "不存在的查询",
      limit: 6,
    });
    expect(emptyRes.memories).toHaveLength(0);

    // 2. Single candidate: orthogonal vector (sim <= 0.05) -> no vec hit; aligned vector -> vec hit
    const unitX = new Float32Array(dim);
    unitX[0] = 1;
    const unitY = new Float32Array(dim);
    unitY[1] = 1;

    const insMem = db.prepare(
      `INSERT INTO memories (
         id, session_id, character_id, source_node_id, is_global, category,
         content, salience, epistemic_type, holders_json, is_loop_carryover,
         embedding_model, embedding_dim, embedding_blob, version, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, 0, 'fact', ?, ?, 'fact', '["*"]', 0, 'test-16d', ?, ?, 1, ?, ?)`,
    );
    const insVec = db.prepare(
      "INSERT INTO memories_vec (memory_id, embedding) VALUES (?, ?)",
    );

    const ts = 1_767_100_000_000;
    insMem.run("mem_single", sessionId, characterId, rootNodeId, "单条向量测试", 0.8, dim, float32ToBuffer(unitX), ts, ts);
    insVec.run("mem_single", float32ToBuffer(unitX));

    const singleHit = await retrieveAncestryMemories(deps, {
      sessionId,
      queryText: "",
      limit: 6,
      precomputedQueryEmbedding: { vector: unitX, model: "test-16d", dim },
    });
    expect(singleHit.vectorBackend).toBe("sqlite-vec");
    expect(singleHit.items[0]?.memory.id).toBe("mem_single");
    expect(singleHit.items[0]?.matchedBy).toContain("vec");

    const singleOrthogonal = await retrieveAncestryMemories(deps, {
      sessionId,
      queryText: "",
      limit: 6,
      precomputedQueryEmbedding: { vector: unitY, model: "test-16d", dim },
    });
    expect(singleOrthogonal.items[0]?.matchedBy).not.toContain("vec");

    // 3. Exact distance tie-breaking across identical vectors (salience -> updated_at_ms -> id DESC)
    // First test a 2-node exact score tie (symmetric graph, identical salience & updated_at_ms -> id DESC)
    db.exec("DELETE FROM memories; DELETE FROM memories_vec;");
    const tieBlob = float32ToBuffer(unitX);
    insMem.run("mem_pair_a", sessionId, characterId, rootNodeId, "同分内容", 0.8, dim, tieBlob, ts, ts + 10);
    insMem.run("mem_pair_b", sessionId, characterId, rootNodeId, "同分内容", 0.8, dim, tieBlob, ts, ts + 10);
    insVec.run("mem_pair_a", tieBlob);
    insVec.run("mem_pair_b", tieBlob);
    const pairVec = await retrieveAncestryMemories(deps, {
      sessionId,
      queryText: "",
      limit: 2,
      precomputedQueryEmbedding: { vector: unitX, model: "test-16d", dim },
    });
    expect(pairVec.memories.map((m) => m.id)).toEqual(["mem_pair_b", "mem_pair_a"]);
    const pairCosine = await retrieveAncestryMemories(
      { ...deps, forceDisableVec: true },
      {
        sessionId,
        queryText: "",
        limit: 2,
        precomputedQueryEmbedding: { vector: unitX, model: "test-16d", dim },
      },
    );
    expect(pairCosine.memories.map((m) => m.id)).toEqual(["mem_pair_b", "mem_pair_a"]);

    // 4-node salience/updated_at_ms/id deterministic ordering across both sqlite-vec and cosine paths
    db.exec("DELETE FROM memories; DELETE FROM memories_vec;");
    insMem.run("mem_tie_a", sessionId, characterId, rootNodeId, "同分内容", 0.8, dim, tieBlob, ts, ts + 10);
    insMem.run("mem_tie_b", sessionId, characterId, rootNodeId, "同分内容", 0.9, dim, tieBlob, ts, ts + 5);
    insMem.run("mem_tie_c", sessionId, characterId, rootNodeId, "同分内容", 0.8, dim, tieBlob, ts, ts + 20);
    insMem.run("mem_tie_d", sessionId, characterId, rootNodeId, "同分内容", 0.8, dim, tieBlob, ts, ts + 10);
    for (const id of ["mem_tie_a", "mem_tie_b", "mem_tie_c", "mem_tie_d"]) {
      insVec.run(id, tieBlob);
    }

    const tieVec = await retrieveAncestryMemories(deps, {
      sessionId,
      queryText: "",
      limit: 4,
      precomputedQueryEmbedding: { vector: unitX, model: "test-16d", dim },
    });
    expect(tieVec.vectorBackend).toBe("sqlite-vec");
    expect(tieVec.memories.slice(0, 2).map((m) => m.id)).toEqual(["mem_tie_b", "mem_tie_c"]);

    const tieCosine = await retrieveAncestryMemories(
      { ...deps, forceDisableVec: true },
      {
        sessionId,
        queryText: "",
        limit: 4,
        precomputedQueryEmbedding: { vector: unitX, model: "test-16d", dim },
      },
    );
    expect(tieCosine.vectorBackend).toBe("fts5-fallback");
    expect(tieCosine.degradedReason).toBe("sqlite_vec_unavailable");
    expect(tieCosine.memories.map((m) => m.id)).toEqual(
      tieVec.memories.map((m) => m.id),
    );

    // 4. Incomplete memories_vec index: top L2 candidate missing from memories_vec is skipped for "vec"
    db.prepare("DELETE FROM memories_vec WHERE memory_id = ?").run("mem_tie_b");
    const partialVec = await retrieveAncestryMemories(deps, {
      sessionId,
      queryText: "",
      limit: 4,
      precomputedQueryEmbedding: { vector: unitX, model: "test-16d", dim },
    });
    expect(partialVec.vectorBackend).toBe("sqlite-vec");
    const bEntry = partialVec.items.find((i) => i.memory.id === "mem_tie_b");
    const cEntry = partialVec.items.find((i) => i.memory.id === "mem_tie_c");
    expect(bEntry?.matchedBy).not.toContain("vec");
    expect(cEntry?.matchedBy).toContain("vec");

    // 5. Completely empty memories_vec falls back cleanly to JS cosine
    db.exec("DELETE FROM memories_vec");
    const emptyVecRes = await retrieveAncestryMemories(deps, {
      sessionId,
      queryText: "",
      limit: 4,
      precomputedQueryEmbedding: { vector: unitX, model: "test-16d", dim },
    });
    expect(emptyVecRes.vectorBackend).toBe("fts5-fallback");
    expect(emptyVecRes.items[0]?.matchedBy).toContain("cosine");

    // 6. 400 -> 401 boundary with mixed NULL & dim-mismatched rows
    db.exec("DELETE FROM memories; DELETE FROM memories_vec;");
    const rng = createPrng(0x401);
    const qEmbed: EmbeddingResult = {
      vector: makeUnitVec(rng, dim),
      model: "test-16d",
      dim,
    };
    db.exec("BEGIN IMMEDIATE");
    for (let i = 0; i < 401; i += 1) {
      const id = `mem_b_${String(i).padStart(4, "0")}`;
      const vec = i === 400 ? qEmbed.vector : makeUnitVec(rng, dim);
      const blob = float32ToBuffer(vec);
      insMem.run(id, sessionId, characterId, rootNodeId, `第${String(i)}条边界记录`, 0.5, dim, blob, ts + i, ts + i);
      insVec.run(id, blob);
    }
    // Add a NULL-vector row and an 8-dim mismatched row
    insMem.run("mem_null_v", sessionId, characterId, rootNodeId, "无向量行", 0.9, null, null, ts + 500, ts + 500);
    insMem.run(
      "mem_mismatch_v",
      sessionId,
      characterId,
      rootNodeId,
      "错维行",
      0.9,
      8,
      float32ToBuffer(new Float32Array(8).fill(0.35)),
      ts + 501,
      ts + 501,
    );
    db.exec("COMMIT");

    const boundaryRes = await retrieveAncestryMemories(deps, {
      sessionId,
      queryText: "",
      limit: 6,
      precomputedQueryEmbedding: qEmbed,
    });
    expect(boundaryRes.vectorBackend).toBe("sqlite-vec");
    // Exact match at index 400 (the 401st candidate!) MUST be #1
    expect(boundaryRes.items[0]?.memory.id).toBe("mem_b_0400");
    expect(boundaryRes.items[0]?.matchedBy).toContain("vec");

    // Mismatched query dimension degrades cleanly with vector_dim_mismatch
    const dimMismatchRes = await retrieveAncestryMemories(deps, {
      sessionId,
      queryText: "第400条边界记录",
      limit: 6,
      precomputedQueryEmbedding: {
        vector: new Float32Array(8).fill(0.35),
        model: "legacy-8d",
        dim: 8,
      },
    });
    expect(dimMismatchRes.vectorBackend).toBe("fts5-fallback");
    expect(dimMismatchRes.degradedReason).toBe("vector_dim_mismatch");
  });

  it("preserves Swipe, Fork, global, superseded, and actor firewall isolation on a real WAL file DB while running concurrent retrieval and SSE stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "parallax-mem-wal-test-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "wal-regression.db");

    const runtime = createServerRuntime({ dbPath, devMode: true });
    openDbs.push(runtime.db);
    const db = runtime.db;
    const deps: MemoryServiceDeps = {
      db,
      resolveMemoryProvider: () => resolveSlotProvider(db, "memory"),
      resolveEmbeddingProvider: () => resolveSlotProvider(db, "embedding"),
    };

    const char = createCharacter(
      { db },
      v.parse(CreateCharacterInputSchema, {
        name: "白石真琴",
        description: "WAL 回归侦探",
        firstMes: "开始调查。",
      }),
    );
    const sessA = createSession(db, {
      characterId: char.id,
      title: "主档A",
      greetingIndex: 0,
    });
    const sessB = createSession(db, {
      characterId: char.id,
      title: "独立档B",
      greetingIndex: 0,
    });
    const rootA = sessA.ancestry[0]!.id;
    const u1 = appendUserNode(db, sessA.session.id, rootA, "检查金库线索");
    const branch1 = appendAssistantNode(db, sessA.session.id, u1.id, "分支一发现青铜怀表");
    const branch2 = appendAssistantNode(db, sessA.session.id, u1.id, "分支二发现黑曜石印章");

    const globalMem = await createMemory(deps, sessA.session.id, {
      content: "白石真琴随身携带银质放大镜。",
      category: "fact",
      salience: 0.8,
      isGlobal: true,
    });
    const memB1 = await createMemory(deps, sessA.session.id, {
      content: "分支一在书架暗格找到青铜怀表。",
      category: "fact",
      salience: 0.85,
      sourceNodeId: branch1.id,
    });
    const memOld = await createMemory(deps, sessA.session.id, {
      content: "早期误以为青铜怀表早已沉入海底。",
      category: "fact",
      salience: 0.9,
      sourceNodeId: rootA,
      epistemicType: "belief",
    });
    const memUserSecret = await createMemory(deps, sessA.session.id, {
      content: "玩家独自得知青铜怀表内部暗码是9527。",
      category: "fact",
      salience: 0.99,
      sourceNodeId: branch1.id,
      holders: ["user"],
    });
    const memB2 = await createMemory(deps, sessA.session.id, {
      content: "分支二在阁楼发现黑曜石印章。",
      category: "fact",
      salience: 0.85,
      sourceNodeId: branch2.id,
    });
    const memOtherSess = await createMemory(deps, sessB.session.id, {
      content: "独立档B的专属翡翠戒指线索。",
      category: "fact",
      salience: 0.95,
    });

    db.prepare(
      `INSERT INTO memory_edges (id, session_id, source_memory_id, target_memory_id, relation, weight, created_at_node_id, created_at_ms)
       VALUES ('e_sup_wal', ?, ?, ?, 'supersedes', 1.0, ?, ?)`,
    ).run(sessA.session.id, memB1.id, memOld.id, branch1.id, Date.now());

    // Branch 1 active: memB1 + globalMem visible; memOld superseded; memUserSecret blocked; memB2 & memOtherSess isolated
    selectBranch(db, sessA.session.id, branch1.id);
    const recallB1 = await retrieveAncestryMemories(deps, {
      sessionId: sessA.session.id,
      queryText: "青铜怀表 9527 放大镜 黑曜石印章 翡翠戒指",
      forActorFirewall: true,
      limit: 10,
    });
    const b1Ids = recallB1.memories.map((m) => m.id);
    expect(b1Ids).toContain(memB1.id);
    expect(b1Ids).toContain(globalMem.id);
    expect(b1Ids).not.toContain(memOld.id);
    expect(b1Ids).not.toContain(memUserSecret.id);
    expect(b1Ids).not.toContain(memB2.id);
    expect(b1Ids).not.toContain(memOtherSess.id);

    // Fork from u1: neither branch1 nor branch2 private memories leak, global stays
    const forked = forkSessionFromNode(db, sessA.session.id, {
      fromNodeId: u1.id,
      title: "WAL分叉档",
    });
    const recallFork = await retrieveAncestryMemories(deps, {
      sessionId: forked.session.id,
      queryText: "青铜怀表 黑曜石印章 放大镜",
      forActorFirewall: true,
      limit: 10,
    });
    const forkIds = recallFork.memories.map((m) => m.id);
    expect(forkIds).toContain(globalMem.id);
    expect(forkIds).not.toContain(memB1.id);
    expect(forkIds).not.toContain(memB2.id);

    // Concurrent SSE turn on sessB + memory retrieval on sessA + stop check
    const turnPromise = runtime.app.request(
      `/api/sessions/${sessB.session.id}/turns`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "请复核当前线索。" }),
      },
    );
    const concurrentRecallPromise = retrieveAncestryMemories(deps, {
      sessionId: sessA.session.id,
      queryText: "青铜怀表 放大镜",
      forActorFirewall: true,
      limit: 6,
    });
    const [turnRes, concurrentRecall] = await Promise.all([
      turnPromise,
      concurrentRecallPromise,
    ]);
    expect(turnRes.status).toBe(200);
    const sseText = await turnRes.text();
    expect(sseText).toContain('"type":"meta"');
    expect(sseText).toContain('"type":"done"');
    expect(concurrentRecall.memories.map((m) => m.id)).toContain(memB1.id);

    // Stop endpoint responds immediately without hanging when no active turn exists
    const stopRes = await runtime.app.request(
      `/api/sessions/${sessB.session.id}/stop`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ turnId: "turn_nonexistent" }),
      },
    );
    expect(stopRes.status).toBe(200);

    await runtime.taskTracker.drain(2_000);
  });
});
