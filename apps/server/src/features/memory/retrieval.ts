import { createHash } from "node:crypto";
import {
  type RetrievalDegradedReason,
  type MemoryGraphEdge,
  type MemoryGraphNode,
  type MemoryGraphPayload,
  MemoryGraphPayloadSchema,
  type MemoryItemDto,
} from "@parallax/shared";
import * as v from "valibot";
import type { SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { scorePlainDocumentsBm25 } from "../lorebooks/bm25f-retriever.ts";
import { stripThinkTags } from "../runtime/think-splitter.ts";
import { getSessionSummary, resolveAncestry } from "../sessions/service.ts";
import {
  type EmbeddingResult,
  bufferToFloat32,
  bufferToReadOnlyFloat32,
  cosineSimilarity,
  requestEmbedding,
} from "./embeddings.ts";
import {
  SPARSE_SEMANTIC_EDGE_MAX_NODES,
  type SafeAssociativeEdge,
  deriveSafeSparseSemanticEdges,
  isMemoryVisibleToActor,
  querySafeAssociativeEdges,
  querySupersededMemoryIds,
  runEpistemicPpr,
} from "./epistemic-ppr.ts";
import { projectMemoriesTo3d } from "./projection-3d.ts";
import {
  type MemoryEdgeRow,
  type MemoryRow,
  type MemoryServiceDeps,
  SQL_IN_LIMIT,
  clampUnit,
  getVecTableDim,
  memoryRowToDto,
  parseMemoryHoldersJson,
  resolveEmbeddingSlot,
  tryInitSqliteVec,
} from "./vec-store.ts";

const SPARSE_EDGE_CACHE_MAX_ENTRIES = 16;
const sparseEdgeCacheByDb = new WeakMap<
  SqliteDb,
  Map<string, readonly SafeAssociativeEdge[]>
>();

function getCachedSafeSparseSemanticEdges(
  db: SqliteDb,
  candidates: ReadonlyArray<{
    readonly id: string;
    readonly embedding: Float32Array;
    readonly blob: Buffer;
  }>,
  explicitEdges: readonly SafeAssociativeEdge[],
): readonly SafeAssociativeEdge[] {
  if (candidates.length < 2) {
    return [];
  }
  const hash = createHash("sha256");
  for (const item of candidates) {
    hash.update(item.id);
    hash.update("\0");
    hash.update(item.blob);
    hash.update("\0");
  }
  hash.update("|edges|");
  for (const edge of explicitEdges) {
    hash.update(edge.sourceMemoryId);
    hash.update("\0");
    hash.update(edge.targetMemoryId);
    hash.update("\0");
  }
  const cacheKey = hash.digest("hex");

  let dbCache = sparseEdgeCacheByDb.get(db);
  if (dbCache === undefined) {
    dbCache = new Map();
    sparseEdgeCacheByDb.set(db, dbCache);
  }
  const hit = dbCache.get(cacheKey);
  if (hit !== undefined) {
    // Refresh LRU order.
    dbCache.delete(cacheKey);
    dbCache.set(cacheKey, hit);
    return hit;
  }

  const derived = deriveSafeSparseSemanticEdges(candidates, explicitEdges);
  dbCache.set(cacheKey, derived);
  if (dbCache.size > SPARSE_EDGE_CACHE_MAX_ENTRIES) {
    const oldestKey = dbCache.keys().next().value;
    if (oldestKey !== undefined) {
      dbCache.delete(oldestKey);
    }
  }
  return derived;
}

export interface RetrieveMemoriesOptions {
  readonly sessionId: string;
  readonly queryText: string;
  /** Optional trailing assistant/context text appended after the primary user query with bounded quota. */
  readonly contextQueryText?: string;
  readonly limit?: number;
  readonly ancestryNodeIds?: readonly string[];
  /** Physically exclude memories whose holders contain neither `"*"` nor `"char"`. */
  readonly forActorFirewall?: boolean;
  /** Include memories invalidated by active-branch `supersedes` edges (default `false`). */
  readonly includeSuperseded?: boolean;
  /** Exclude non-persistent (`is_global = 0`, `is_loop_carryover = 0`) rows whose `source_node_id` is in this set. */
  readonly excludeInWindowNodeIds?: ReadonlySet<string> | readonly string[];
  /** Optional decoupled timeout (ms) for remote query embedding before degrading to pure FTS5+keyword. */
  readonly embeddingTimeoutMs?: number;
  /**
   * Optional precomputed query embedding shared across lorebook hybrid search and
   * ancestry memory retrieval within the same turn.
   * Pass `undefined` to fetch normally; pass `null` when the turn already skipped
   * or failed remote embedding.
   */
  readonly precomputedQueryEmbedding?: EmbeddingResult | null;
  readonly precomputedEmbeddingTimedOut?: boolean;
  readonly signal?: AbortSignal;
}

export interface UserFirstRetrievalQuery {
  readonly queryText: string;
  readonly contextQueryText: string;
}

export type MemoryMatchSource =
  | "vec"
  | "cosine"
  | "fts"
  | "bm25"
  | "keyword"
  | "ppr"
  | "salience";

export type MemoryTimelineStage = "长期设定" | "早期" | "较早" | "近期";

export interface RetrievedMemoryEntry {
  readonly memory: MemoryItemDto;
  readonly score: number;
  readonly matchedBy: readonly MemoryMatchSource[];
  /** 0-based position along `ancestryNodeIds`, or `null` for global / carryover / unanchored memories. */
  readonly narrativeTurnIndex?: number | null;
  readonly narrativeTotalNodes?: number;
  /** Relative narrative stage label derived from `ancestryNodeIds` (present when `ancestryNodeIds.length >= 6`). */
  readonly timelineStage?: MemoryTimelineStage;
}

export interface RetrieveMemoriesResult {
  readonly memories: MemoryItemDto[];
  readonly items: RetrievedMemoryEntry[];
  readonly vectorBackend: "sqlite-vec" | "fts5-fallback";
  readonly degradedReason: RetrievalDegradedReason | "aborted" | null;
}

const MAX_GRAPH_NODES = 300;
const RETRIEVAL_IN_BATCH_SIZE = 400;
const QUERY_RRF_K = 16;
const SALIENCE_RRF_K = 60;
const MIN_USER_TRIGRAM_QUOTA = 12;
const MAX_PRIMARY_FTS_TERMS = 18;
const MAX_SECONDARY_FTS_TERMS = 6;
const MAX_TOTAL_FTS_TERMS = 20;
const ASSISTANT_TAIL_MAX_CHARS = 120;
const FTS_TOKEN_SCAN_RE =
  /[a-zA-Z0-9_]{3,}|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{3,}/gu;

export function queryAncestryMemoryRows(
  db: SqliteDb,
  sessionId: string,
  characterId: string,
  ancestryNodeIds: readonly string[],
  limit?: number,
): MemoryRow[] {
  // A neutral identity is only a foreign key, never a cross-session recall scope.
  const globalScope = `is_global = 1 AND character_id = (
    SELECT id FROM characters WHERE id = ? AND is_neutral = 0
  )`;
  const limitClause =
    limit !== undefined ? ` LIMIT ${String(Math.max(1, Math.floor(limit)))}` : "";

  if (ancestryNodeIds.length === 0) {
    return db
      .prepare(
        `SELECT * FROM memories
         WHERE (${globalScope})
            OR (session_id = ? AND (is_loop_carryover = 1 OR source_node_id IS NULL))
         ORDER BY salience DESC, updated_at_ms DESC, id DESC${limitClause}`,
      )
      .all(characterId, sessionId) as MemoryRow[];
  }

  if (ancestryNodeIds.length <= SQL_IN_LIMIT) {
    const placeholders = ancestryNodeIds.map(() => "?").join(", ");
    return db
      .prepare(
        `SELECT * FROM memories
         WHERE (${globalScope})
            OR (session_id = ? AND (is_loop_carryover = 1 OR source_node_id IS NULL OR source_node_id IN (${placeholders})))
         ORDER BY salience DESC, updated_at_ms DESC, id DESC${limitClause}`,
      )
      .all(characterId, sessionId, ...ancestryNodeIds) as MemoryRow[];
  }

  const ancestrySet = new Set(ancestryNodeIds);
  const allCandidateRows = db
    .prepare(
      `SELECT * FROM memories
       WHERE (${globalScope})
          OR session_id = ?
       ORDER BY salience DESC, updated_at_ms DESC, id DESC`,
    )
    .all(characterId, sessionId) as MemoryRow[];

  const filtered = allCandidateRows.filter(
    (row) =>
      row.is_global === 1 ||
      row.is_loop_carryover === 1 ||
      row.source_node_id === null ||
      ancestrySet.has(row.source_node_id),
  );
  return limit !== undefined ? filtered.slice(0, limit) : filtered;
}

export interface ActorVisibleActiveMemorySummary {
  readonly count: number;
  readonly persistentOrOutOfWindowCount: number;
  readonly recalledPersistentOrOutOfWindowCount: number;
  /** Sorted IDs from `alreadyInjectedMemoryIds` belonging strictly to persistent or out-of-window memories (`I-9`). */
  readonly recalledPersistentOrOutOfWindowIds: readonly string[];
  readonly inWindowCount: number;
  readonly fingerprint: string;
  /** SHA-256 fingerprint over only persistent (`is_global`, `is_loop_carryover`, manual `source_node_id IS NULL`) or out-of-window actor-visible memories (`I-9`). */
  readonly persistentOrOutOfWindowFingerprint: string;
}

function isPersistentMemoryRow(row: MemoryRow): boolean {
  return (
    row.is_global === 1 ||
    row.is_loop_carryover === 1 ||
    row.source_node_id === null
  );
}

/**
 * Synchronous zero-HTTP check returning `true` when at least one active
 * (non-superseded) persistent memory (`is_global = 1`, `is_loop_carryover = 1`,
 * or manual `source_node_id IS NULL`) exists on the active branch.
 */
export function hasPersistentActiveMemories(
  db: SqliteDb,
  sessionId: string,
  characterId: string,
  ancestryNodeIds: readonly string[],
  forActorFirewall: boolean,
): boolean {
  const persistentRows = queryAncestryMemoryRows(db, sessionId, characterId, []);
  if (persistentRows.length === 0) {
    return false;
  }
  const supersededIds = querySupersededMemoryIds(
    db,
    sessionId,
    persistentRows.map((row) => row.id),
    ancestryNodeIds,
  );
  for (const row of persistentRows) {
    if (supersededIds.has(row.id)) {
      continue;
    }
    if (
      forActorFirewall &&
      !isMemoryVisibleToActor(parseMemoryHoldersJson(row.holders_json))
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Pure read-only count + revision fingerprint of active (non-superseded) ancestry
 * memories visible to the Actor epistemic firewall (`holders` includes `"*"` or `"char"`).
 * When `inWindowNodeIds` is provided, splits totals into `persistentOrOutOfWindowCount`
 * vs `inWindowCount` so Archivist does not waste `search_memory` calls on verbatim turns.
 */
export function describeActorVisibleActiveMemories(
  db: SqliteDb,
  sessionId: string,
  characterId: string,
  ancestryNodeIds: readonly string[],
  inWindowNodeIds?: ReadonlySet<string> | readonly string[],
  alreadyInjectedMemoryIds?: ReadonlySet<string> | readonly string[],
): ActorVisibleActiveMemorySummary {
  const rows = queryAncestryMemoryRows(db, sessionId, characterId, ancestryNodeIds);
  if (rows.length === 0) {
    return {
      count: 0,
      persistentOrOutOfWindowCount: 0,
      recalledPersistentOrOutOfWindowCount: 0,
      recalledPersistentOrOutOfWindowIds: [],
      inWindowCount: 0,
      fingerprint: "0",
      persistentOrOutOfWindowFingerprint: "0",
    };
  }
  const supersededIds = querySupersededMemoryIds(
    db,
    sessionId,
    rows.map((row) => row.id),
    ancestryNodeIds,
  );
  const inWindowSet =
    inWindowNodeIds === undefined
      ? null
      : inWindowNodeIds instanceof Set
        ? inWindowNodeIds
        : new Set(inWindowNodeIds);
  const injectedSet =
    alreadyInjectedMemoryIds === undefined
      ? null
      : alreadyInjectedMemoryIds instanceof Set
        ? alreadyInjectedMemoryIds
        : new Set(alreadyInjectedMemoryIds);
  const tokens: string[] = [];
  const durableTokens: string[] = [];
  const recalledDurableIds: string[] = [];
  let inWindowCount = 0;
  for (const row of rows) {
    if (supersededIds.has(row.id)) {
      continue;
    }
    const holders = parseMemoryHoldersJson(row.holders_json);
    if (isMemoryVisibleToActor(holders)) {
      const revisionToken = `${row.id}:${String(row.version)}:${String(row.updated_at_ms)}`;
      tokens.push(revisionToken);
      const isInWindowOnly =
        inWindowSet !== null &&
        !isPersistentMemoryRow(row) &&
        row.source_node_id !== null &&
        inWindowSet.has(row.source_node_id);
      if (isInWindowOnly) {
        inWindowCount += 1;
      } else {
        durableTokens.push(revisionToken);
        if (injectedSet?.has(row.id)) {
          recalledDurableIds.push(row.id);
        }
      }
    }
  }
  if (tokens.length === 0) {
    return {
      count: 0,
      persistentOrOutOfWindowCount: 0,
      recalledPersistentOrOutOfWindowCount: 0,
      recalledPersistentOrOutOfWindowIds: [],
      inWindowCount: 0,
      fingerprint: "0",
      persistentOrOutOfWindowFingerprint: "0",
    };
  }
  tokens.sort();
  const fingerprint = createHash("sha256")
    .update(tokens.join("|"), "utf8")
    .digest("hex");
  let persistentOrOutOfWindowFingerprint = "0";
  if (durableTokens.length > 0) {
    durableTokens.sort();
    persistentOrOutOfWindowFingerprint = createHash("sha256")
      .update(durableTokens.join("|"), "utf8")
      .digest("hex");
  }
  recalledDurableIds.sort();
  return {
    count: tokens.length,
    persistentOrOutOfWindowCount: durableTokens.length,
    recalledPersistentOrOutOfWindowCount: recalledDurableIds.length,
    recalledPersistentOrOutOfWindowIds: recalledDurableIds,
    inWindowCount,
    fingerprint,
    persistentOrOutOfWindowFingerprint,
  };
}

function escapeFtsTerm(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x22) {
      continue;
    }
    out += raw[i]!;
  }
  return out.trim();
}

function sliceTrailingCodePoints(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length === 0 || maxChars <= 0) {
    return "";
  }
  const chars = Array.from(trimmed);
  if (chars.length <= maxChars) {
    return trimmed;
  }
  return chars.slice(-maxChars).join("").trim();
}

/**
 * Builds a user-first memory retrieval query from conversation ancestry:
 * - Pins the latest non-empty `user` message as the primary query.
 * - Appends only the trailing snippet (`<= 120` chars) of the latest non-empty
 *   `assistant` message (with `<think>` tags stripped) as bounded supplemental context.
 */
export function buildUserFirstRetrievalQuery(
  ancestry: ReadonlyArray<{
    readonly role: "system" | "user" | "assistant";
    readonly content: string;
  }>,
  fallbackText: string,
): UserFirstRetrievalQuery {
  let latestUser = "";
  let latestAssistant = "";

  for (let i = ancestry.length - 1; i >= 0; i -= 1) {
    const node = ancestry[i];
    if (!node) {
      continue;
    }
    if (latestUser.length === 0 && node.role === "user") {
      const cleaned = node.content.trim();
      if (cleaned.length > 0) {
        latestUser = cleaned;
      }
    } else if (latestAssistant.length === 0 && node.role === "assistant") {
      const cleaned = stripThinkTags(node.content).trim();
      if (cleaned.length > 0) {
        latestAssistant = cleaned;
      }
    }
    if (latestUser.length > 0 && latestAssistant.length > 0) {
      break;
    }
  }

  const assistantTail = sliceTrailingCodePoints(
    latestAssistant,
    ASSISTANT_TAIL_MAX_CHARS,
  );

  if (latestUser.length > 0) {
    return {
      queryText: latestUser,
      contextQueryText: assistantTail,
    };
  }
  if (assistantTail.length > 0) {
    return {
      queryText: assistantTail,
      contextQueryText: "",
    };
  }
  return {
    queryText: fallbackText.trim(),
    contextQueryText: "",
  };
}

function collectOrderedFtsTerms(
  rawText: string,
  maxTerms: number,
  target: Set<string>,
): void {
  if (maxTerms <= 0) {
    return;
  }
  const normalized = rawText.normalize("NFKC").trim();
  if (normalized.length < 3) {
    return;
  }

  const startSize = target.size;
  const matches = normalized.match(FTS_TOKEN_SCAN_RE) ?? [];
  for (const segment of matches) {
    if (target.size - startSize >= maxTerms) {
      break;
    }
    if (/^[a-zA-Z0-9_]+$/.test(segment)) {
      const cleaned = escapeFtsTerm(segment);
      if (cleaned.length >= 3) {
        target.add(cleaned);
      }
      continue;
    }
    const chars = Array.from(segment);
    for (let i = 0; i <= chars.length - 3; i += 1) {
      if (target.size - startSize >= maxTerms) {
        break;
      }
      const tri = escapeFtsTerm(`${chars[i]!}${chars[i + 1]!}${chars[i + 2]!}`);
      if (tri.length === 3) {
        target.add(tri);
      }
    }
  }

  if (target.size === startSize) {
    const fallback = escapeFtsTerm(normalized);
    if (fallback.length >= 3) {
      target.add(fallback.slice(0, 32));
    }
  }
}

function collectUserFirstFtsTerms(
  primaryText: string,
  secondaryText?: string,
): { readonly primaryTerms: Set<string>; readonly allTerms: Set<string> } {
  const primaryTerms = new Set<string>();
  collectOrderedFtsTerms(primaryText, MAX_PRIMARY_FTS_TERMS, primaryTerms);

  const allTerms = new Set<string>(primaryTerms);
  if (secondaryText && secondaryText.trim().length >= 3) {
    const tail = sliceTrailingCodePoints(secondaryText, ASSISTANT_TAIL_MAX_CHARS);
    const reservedPrimarySlots = Math.max(
      primaryTerms.size,
      MIN_USER_TRIGRAM_QUOTA,
    );
    const remainingBudget = Math.max(
      0,
      MAX_TOTAL_FTS_TERMS - reservedPrimarySlots,
    );
    const secondaryQuota = Math.min(MAX_SECONDARY_FTS_TERMS, remainingBudget);
    collectOrderedFtsTerms(tail, secondaryQuota, allTerms);
  }

  return { primaryTerms, allTerms };
}

/**
 * Constructs a safe FTS5 `trigram` `OR` query prioritizing `primaryText` (latest
 * user turn) with a dedicated exclusive quota (`>= 12` terms, up to `18`), followed
 * by bounded supplemental trigrams from the trailing snippet of `secondaryText`.
 */
export function buildFtsTrigramQuery(
  queryText: string,
  secondaryText?: string,
): string | null {
  const { allTerms } = collectUserFirstFtsTerms(queryText, secondaryText);
  if (allTerms.size === 0) {
    return null;
  }
  return Array.from(allTerms)
    .map((term) => `"${term}"`)
    .join(" OR ");
}

export function extractKeywordTokens(text: string): Set<string> {
  const normalized = text.normalize("NFKC").toLowerCase();
  const tokens = new Set<string>();

  const words = normalized.match(/[a-z0-9]{2,}/g) ?? [];
  for (const w of words) {
    tokens.add(w);
  }

  const cjkRuns =
    normalized.match(
      /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu,
    ) ?? [];
  for (const run of cjkRuns) {
    const chars = Array.from(run);
    if (chars.length === 1) {
      tokens.add(chars[0]!);
      continue;
    }
    for (let i = 0; i < chars.length - 1; i += 1) {
      tokens.add(`${chars[i]!}${chars[i + 1]!}`);
    }
    for (let i = 0; i < chars.length - 2; i += 1) {
      tokens.add(`${chars[i]!}${chars[i + 1]!}${chars[i + 2]!}`);
    }
  }

  return tokens;
}

function compareMemoryRowTieBreak(a: MemoryRow, b: MemoryRow): number {
  if (b.salience !== a.salience) {
    return b.salience - a.salience;
  }
  if (b.updated_at_ms !== a.updated_at_ms) {
    return b.updated_at_ms - a.updated_at_ms;
  }
  return b.id.localeCompare(a.id);
}

function computeSquaredL2Distance(a: Float32Array, b: Float32Array): number {
  const len = a.length;
  let sumSq = 0;
  let i = 0;
  const len4 = len - 3;
  for (; i < len4; i += 4) {
    const d0 = a[i]! - b[i]!;
    const d1 = a[i + 1]! - b[i + 1]!;
    const d2 = a[i + 2]! - b[i + 2]!;
    const d3 = a[i + 3]! - b[i + 3]!;
    sumSq = sumSq + d0 * d0 + d1 * d1 + d2 * d2 + d3 * d3;
  }
  for (; i < len; i += 1) {
    const d = a[i]! - b[i]!;
    sumSq += d * d;
  }
  return sumSq;
}

function populateCosineRanks(
  candidates: readonly MemoryRow[],
  queryEmbedding: EmbeddingResult,
  cosineRanks: Map<string, number>,
): void {
  const scoredCosine: Array<{ readonly row: MemoryRow; readonly sim: number }> =
    [];
  for (const row of candidates) {
    if (row.embedding_dim !== queryEmbedding.dim || !row.embedding_blob) {
      continue;
    }
    const vec = bufferToReadOnlyFloat32(row.embedding_blob);
    if (!vec || vec.length !== queryEmbedding.dim) {
      continue;
    }
    const sim = cosineSimilarity(queryEmbedding.vector, vec);
    if (sim > 0.05) {
      scoredCosine.push({ row, sim });
    }
  }
  scoredCosine.sort((a, b) =>
    b.sim !== a.sim ? b.sim - a.sim : compareMemoryRowTieBreak(a.row, b.row),
  );
  for (let i = 0; i < scoredCosine.length; i += 1) {
    cosineRanks.set(scoredCosine[i]!.row.id, i);
  }
}

const MIN_ANCESTRY_NODES_FOR_TIMELINE_STAGE = 6;

function resolveTimelineMeta(
  row: MemoryRow,
  ancestryIndexById: ReadonlyMap<string, number>,
  ancestryLength: number,
): {
  readonly narrativeTurnIndex: number | null;
  readonly narrativeProgress: number | null;
  readonly timelineStage: MemoryTimelineStage | undefined;
} {
  const showStage = ancestryLength >= MIN_ANCESTRY_NODES_FOR_TIMELINE_STAGE;
  if (
    row.is_global === 1 ||
    row.is_loop_carryover === 1 ||
    row.source_node_id === null
  ) {
    return {
      narrativeTurnIndex: null,
      narrativeProgress: null,
      timelineStage: showStage ? "长期设定" : undefined,
    };
  }
  const idx = ancestryIndexById.get(row.source_node_id) ?? null;
  if (idx === null) {
    return {
      narrativeTurnIndex: null,
      narrativeProgress: null,
      timelineStage: showStage ? "长期设定" : undefined,
    };
  }
  const progress = ancestryLength > 1 ? idx / (ancestryLength - 1) : 1;
  let timelineStage: MemoryTimelineStage | undefined;
  if (showStage) {
    if (progress < 0.35) {
      timelineStage = "早期";
    } else if (progress < 0.72) {
      timelineStage = "较早";
    } else {
      timelineStage = "近期";
    }
  }
  return {
    narrativeTurnIndex: idx,
    narrativeProgress: progress,
    timelineStage,
  };
}

export async function retrieveAncestryMemories(
  deps: MemoryServiceDeps,
  options: RetrieveMemoriesOptions,
): Promise<RetrieveMemoriesResult> {
  const session = getSessionSummary(deps.db, options.sessionId);
  if (!session) {
    throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
  }

  const ancestryIds =
    options.ancestryNodeIds !== undefined
      ? [...options.ancestryNodeIds]
      : resolveAncestry(deps.db, options.sessionId).map((node) => node.id);

  const rawCandidates = queryAncestryMemoryRows(
    deps.db,
    options.sessionId,
    session.characterId,
    ancestryIds,
  );

  if (rawCandidates.length === 0) {
    return {
      memories: [],
      items: [],
      vectorBackend: "fts5-fallback",
      degradedReason: null,
    };
  }

  const supersededIds = querySupersededMemoryIds(
    deps.db,
    options.sessionId,
    rawCandidates.map((row) => row.id),
    ancestryIds,
  );

  const excludeInWindowSet =
    options.excludeInWindowNodeIds === undefined
      ? null
      : options.excludeInWindowNodeIds instanceof Set
        ? options.excludeInWindowNodeIds
        : new Set(options.excludeInWindowNodeIds);

  const candidates = rawCandidates.filter((row) => {
    if (!options.includeSuperseded && supersededIds.has(row.id)) {
      return false;
    }
    if (
      options.forActorFirewall &&
      !isMemoryVisibleToActor(parseMemoryHoldersJson(row.holders_json))
    ) {
      return false;
    }
    if (
      excludeInWindowSet !== null &&
      !isPersistentMemoryRow(row) &&
      row.source_node_id !== null &&
      excludeInWindowSet.has(row.source_node_id)
    ) {
      return false;
    }
    return true;
  });

  if (candidates.length === 0) {
    return {
      memories: [],
      items: [],
      vectorBackend: "fts5-fallback",
      degradedReason: null,
    };
  }

  const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 6), 100));
  const candidateMap = new Map<string, MemoryRow>(
    candidates.map((row) => [row.id, row]),
  );

  const trimmedPrimary = options.queryText.trim();
  const trimmedContext = sliceTrailingCodePoints(
    options.contextQueryText ?? "",
    ASSISTANT_TAIL_MAX_CHARS,
  );
  const embeddingQueryText =
    trimmedPrimary.length > 0 && trimmedContext.length > 0
      ? `${trimmedPrimary}\n${trimmedContext}`
      : trimmedPrimary || trimmedContext;

  if (options.signal?.aborted) {
    return {
      memories: [],
      items: [],
      vectorBackend: "fts5-fallback",
      degradedReason: "aborted",
    };
  }

  let embeddingTimedOut =
    options.precomputedQueryEmbedding === null &&
    options.precomputedEmbeddingTimedOut === true;
  const slot = options.precomputedQueryEmbedding === undefined && embeddingQueryText.length > 0
    ? resolveEmbeddingSlot(deps) : undefined;
  const queryEmbedding =
    options.precomputedQueryEmbedding !== undefined
      ? options.precomputedQueryEmbedding
      : slot
        ? await requestEmbedding(embeddingQueryText, slot, {
            fetchImpl: deps.fetchImpl,
            lookupFn: deps.lookupFn,
            signal: options.signal,
            taskType: "RETRIEVAL_QUERY",
            timeoutMs: options.embeddingTimeoutMs,
            onTimeout: () => {
              embeddingTimedOut = true;
            },
          })
        : null;

  if (options.signal?.aborted) {
    return {
      memories: [],
      items: [],
      vectorBackend: "fts5-fallback",
      degradedReason: "aborted",
    };
  }

  let vectorBackend: "sqlite-vec" | "fts5-fallback" = "fts5-fallback";
  let degradedReason: RetrievalDegradedReason | null =
    queryEmbedding === null && embeddingTimedOut ? "embedding_timeout"
      : slot === null ? "no_embedding_slot" : null;
  const vecRanks = new Map<string, number>();
  const cosineRanks = new Map<string, number>();
  const cachedReadOnlyVecById = new Map<string, Float32Array>();

  if (queryEmbedding !== null) {
    const vecAvailable = tryInitSqliteVec(
      deps.db,
      deps.forceDisableVec ?? false,
    );
    const vecTableDim = vecAvailable ? getVecTableDim(deps.db) : null;

    const vecCandidates: MemoryRow[] = [];
    let mismatchedDimCandidateCount = 0;
    for (const row of candidates) {
      if (row.embedding_dim !== null && row.embedding_blob !== null) {
        if (row.embedding_dim === queryEmbedding.dim) {
          vecCandidates.push(row);
        } else {
          mismatchedDimCandidateCount += 1;
        }
      }
    }
    const matchingDimCandidateCount = vecCandidates.length;

    const canUseSqliteVec =
      vecAvailable &&
      vecTableDim === queryEmbedding.dim &&
      matchingDimCandidateCount > 0;

    if (canUseSqliteVec) {
      try {
        const kLimit = Math.min(
          matchingDimCandidateCount,
          Math.max(limit * 6, 32),
        );
        const vecExistsStmt = deps.db.prepare(
          "SELECT 1 AS ok FROM memories_vec WHERE memory_id = ?",
        );

        if (matchingDimCandidateCount === 1) {
          const singleRow = vecCandidates[0]!;
          const vecIndexed = vecExistsStmt.get(singleRow.id) as
            | { ok: number }
            | undefined;
          if (vecIndexed && singleRow.embedding_blob) {
            const vec = bufferToReadOnlyFloat32(singleRow.embedding_blob);
            if (vec && vec.length === queryEmbedding.dim) {
              cachedReadOnlyVecById.set(singleRow.id, vec);
              const sim = cosineSimilarity(queryEmbedding.vector, vec);
              if (sim > 0.05) {
                vectorBackend = "sqlite-vec";
                vecRanks.set(singleRow.id, 0);
              }
            }
          }
        } else {
          const scoredVec: Array<{
            readonly row: MemoryRow;
            readonly distSq: number;
          }> = [];
          const qVec = queryEmbedding.vector;
          for (let idx = 0; idx < vecCandidates.length; idx += 1) {
            const row = vecCandidates[idx]!;
            const vec = bufferToReadOnlyFloat32(row.embedding_blob);
            if (!vec || vec.length !== queryEmbedding.dim) {
              continue;
            }
            if (idx < SPARSE_SEMANTIC_EDGE_MAX_NODES) {
              cachedReadOnlyVecById.set(row.id, vec);
            }
            const distSq = computeSquaredL2Distance(qVec, vec);
            if (Number.isFinite(distSq)) {
              scoredVec.push({ row, distSq });
            }
          }

          scoredVec.sort((a, b) =>
            a.distSq !== b.distSq
              ? a.distSq - b.distSq
              : compareMemoryRowTieBreak(a.row, b.row),
          );

          let rankIdx = 0;
          let consecutiveMisses = 0;
          let checkedTableNonEmpty = false;
          for (const hit of scoredVec) {
            if (rankIdx >= kLimit) {
              break;
            }
            const vecIndexed = vecExistsStmt.get(hit.row.id) as
              | { ok: number }
              | undefined;
            if (vecIndexed) {
              vecRanks.set(hit.row.id, rankIdx);
              rankIdx += 1;
              consecutiveMisses = 0;
            } else {
              consecutiveMisses += 1;
              if (
                rankIdx === 0 &&
                !checkedTableNonEmpty &&
                consecutiveMisses >= 16
              ) {
                checkedTableNonEmpty = true;
                const anyRow = deps.db
                  .prepare("SELECT 1 AS ok FROM memories_vec LIMIT 1")
                  .get() as { ok: number } | undefined;
                if (!anyRow) {
                  break;
                }
              }
            }
          }

          if (rankIdx > 0) {
            vectorBackend = "sqlite-vec";
          }
        }
      } catch {
        vectorBackend = "fts5-fallback";
        degradedReason = "sqlite_vec_query_error";
      }
    } else {
      if (!vecAvailable) {
        degradedReason = "sqlite_vec_unavailable";
      } else if (
        vecTableDim !== null &&
        vecTableDim !== queryEmbedding.dim
      ) {
        degradedReason = "vector_dim_mismatch";
      } else if (
        mismatchedDimCandidateCount > 0 &&
        matchingDimCandidateCount === 0
      ) {
        degradedReason = "vector_dim_mismatch";
      }
    }

    if (matchingDimCandidateCount > 0 && vecRanks.size === 0) {
      populateCosineRanks(candidates, queryEmbedding, cosineRanks);
    }
  }

  // FTS5 trigram search scoped strictly to ancestry + global candidateIds in batches
  const ftsRanks = new Map<string, number>();
  const { primaryTerms, allTerms } = collectUserFirstFtsTerms(
    trimmedPrimary,
    trimmedContext || undefined,
  );
  const ftsQuery =
    allTerms.size > 0
      ? Array.from(allTerms)
          .map((term) => `"${term}"`)
          .join(" OR ")
      : null;
  const primaryTermsLower = Array.from(primaryTerms).map((t) => t.toLowerCase());
  if (ftsQuery !== null && candidateMap.size > 0) {
    try {
      const candidateIds = Array.from(candidateMap.keys());
      const mergedFtsHits: Array<{ memory_id: string; rank: number }> = [];
      for (
        let offset = 0;
        offset < candidateIds.length;
        offset += RETRIEVAL_IN_BATCH_SIZE
      ) {
        const batchIds = candidateIds.slice(
          offset,
          offset + RETRIEVAL_IN_BATCH_SIZE,
        );
        const placeholders = batchIds.map(() => "?").join(", ");
        const batchHits = deps.db
          .prepare(
            `SELECT memory_id, bm25(memories_fts) AS rank
             FROM memories_fts
             WHERE memories_fts MATCH ?
               AND memory_id IN (${placeholders})
             ORDER BY rank ASC
             LIMIT 128`,
          )
          .all(ftsQuery, ...batchIds) as Array<{
          memory_id: string;
          rank: number;
        }>;
        mergedFtsHits.push(...batchHits);
      }

      const primaryHitIds = new Set<string>();
      if (trimmedContext.length > 0 && primaryTermsLower.length > 0) {
        for (const hit of mergedFtsHits) {
          const row = candidateMap.get(hit.memory_id);
          if (!row) {
            continue;
          }
          const lowerContent = row.content.normalize("NFKC").toLowerCase();
          if (primaryTermsLower.some((term) => lowerContent.includes(term))) {
            primaryHitIds.add(hit.memory_id);
          }
        }
      }

      mergedFtsHits.sort((a, b) => {
        const aPrimary = primaryHitIds.has(a.memory_id) ? 0 : 1;
        const bPrimary = primaryHitIds.has(b.memory_id) ? 0 : 1;
        if (aPrimary !== bPrimary) {
          return aPrimary - bPrimary;
        }
        return a.rank - b.rank;
      });
      let rankIdx = 0;
      for (const hit of mergedFtsHits) {
        if (candidateMap.has(hit.memory_id) && !ftsRanks.has(hit.memory_id)) {
          ftsRanks.set(hit.memory_id, rankIdx);
          rankIdx += 1;
        }
      }
    } catch {
      // Ignore malformed FTS syntax and rely on keyword fallback below
    }
  }

  // Unified continuous-IDF BM25 + CJK subgram lexical channel (shared with lorebook retriever)
  const bm25Ranks = new Map<string, number>();
  const bm25Scores = new Map<string, number>();
  let maxBm25Score = 0;
  if (trimmedPrimary.length > 0 || trimmedContext.length > 0) {
    const bm25Hits = scorePlainDocumentsBm25({
      docs: candidates.map((row) => ({ id: row.id, text: row.content })),
      queryText: trimmedPrimary,
      contextQueryText: trimmedContext || undefined,
    });
    for (let i = 0; i < bm25Hits.length; i += 1) {
      const hit = bm25Hits[i]!;
      bm25Ranks.set(hit.id, i);
      bm25Scores.set(hit.id, hit.score);
      if (hit.score > maxBm25Score) {
        maxBm25Score = hit.score;
      }
    }
  }

  // Salience ranking + Reciprocal Rank Fusion (RRF)
  const salienceSorted = [...candidates].sort(compareMemoryRowTieBreak);
  const salienceRanks = new Map<string, number>(
    salienceSorted.map((row, idx) => [row.id, idx]),
  );

  const scoredEntries = candidates.map((row) => {
    const matchedBy: MemoryMatchSource[] = [];
    let queryScore = 0;

    const vRank = vecRanks.get(row.id);
    if (vRank !== undefined) {
      queryScore += 1.2 / (QUERY_RRF_K + vRank + 1);
      matchedBy.push("vec");
    } else {
      const cRank = cosineRanks.get(row.id);
      if (cRank !== undefined) {
        queryScore += 1.0 / (QUERY_RRF_K + cRank + 1);
        matchedBy.push("cosine");
      }
    }

    const bRank = bm25Ranks.get(row.id);
    if (bRank !== undefined) {
      const bScore = bm25Scores.get(row.id) ?? 0;
      const normBm25 = maxBm25Score > 1e-9 ? bScore / maxBm25Score : 1;
      queryScore +=
        1.35 / (QUERY_RRF_K + bRank + 1) +
        (0.75 * normBm25) / (QUERY_RRF_K + 1);
      matchedBy.push("bm25");
    }

    const fRank = ftsRanks.get(row.id);
    if (fRank !== undefined) {
      // Avoid double-dipping lexical RRF when unified BM25 already scored the doc;
      // preserve `fts` trace attribution and use FTS5 trigram as lightweight fallback otherwise.
      if (bRank === undefined) {
        queryScore += 0.35 / (QUERY_RRF_K + fRank + 1);
      }
      matchedBy.push("fts");
    }

    const sRank = salienceRanks.get(row.id) ?? candidates.length;
    const salienceWeight = 0.14 + 0.18 * clampUnit(row.salience, 0.6);
    const rrfScore = queryScore + salienceWeight / (SALIENCE_RRF_K + sRank + 1);
    matchedBy.push("salience");

    return {
      row,
      queryScore,
      rrfScore,
      matchedBy,
    };
  });

  // Fail-closed branch-scoped damped Epistemic PPR over `candidates` (already filtered
  // by ancestry, `supersedes`, and `forActorFirewall`). Only query-matched rows seed PPR.
  const pprSeedScores = new Map<string, number>();
  for (const entry of scoredEntries) {
    if (entry.queryScore > 0) {
      pprSeedScores.set(entry.row.id, entry.queryScore);
    }
  }
  const pprRanks = new Map<string, number>();
  if (pprSeedScores.size > 0 && candidates.length >= 2) {
    const safeCandidateIds = new Set(candidateMap.keys());
    const explicitEdges = querySafeAssociativeEdges(
      deps.db,
      options.sessionId,
      safeCandidateIds,
      ancestryIds,
    );
    const semanticCandidates: Array<{
      readonly id: string;
      readonly embedding: Float32Array;
      readonly blob: Buffer;
    }> = [];
    for (const row of candidates) {
      if (row.embedding_blob === null) {
        continue;
      }
      const vec =
        cachedReadOnlyVecById.get(row.id) ??
        bufferToReadOnlyFloat32(row.embedding_blob);
      if (vec !== null && vec.length > 0) {
        semanticCandidates.push({
          id: row.id,
          embedding: vec,
          blob: row.embedding_blob,
        });
        if (semanticCandidates.length >= SPARSE_SEMANTIC_EDGE_MAX_NODES) {
          break;
        }
      }
    }
    const sparseSemanticEdges = getCachedSafeSparseSemanticEdges(
      deps.db,
      semanticCandidates,
      explicitEdges,
    );
    const ppr = runEpistemicPpr({
      safeCandidateIds,
      seedScores: pprSeedScores,
      edges: [...explicitEdges, ...sparseSemanticEdges],
    });
    for (let i = 0; i < ppr.rankedNodeIds.length; i += 1) {
      pprRanks.set(ppr.rankedNodeIds[i]!, i);
    }
  }

  const ancestryIndexById = new Map<string, number>(
    ancestryIds.map((id, idx) => [id, idx]),
  );

  const ranked = scoredEntries.map((entry) => {
    const row = entry.row;
    const timeline = resolveTimelineMeta(
      row,
      ancestryIndexById,
      ancestryIds.length,
    );
    const pprRank = pprRanks.get(row.id);
    const pprBoost =
      pprRank !== undefined ? 0.9 / (QUERY_RRF_K + pprRank + 1) : 0;
    const hasQueryOrGraphSignal = entry.queryScore > 0 || pprRank !== undefined;
    const recencyBoost =
      hasQueryOrGraphSignal && timeline.narrativeProgress !== null
        ? (0.14 * timeline.narrativeProgress) / (QUERY_RRF_K + 1)
        : 0;
    return {
      row,
      score: entry.rrfScore + pprBoost + recencyBoost,
      matchedBy:
        pprRank !== undefined ? [...entry.matchedBy, "ppr" as const] : entry.matchedBy,
      timeline,
    };
  });

  ranked.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return compareMemoryRowTieBreak(a.row, b.row);
  });

  const sliced: RetrievedMemoryEntry[] = ranked.slice(0, limit).map((entry) => ({
    memory: memoryRowToDto(entry.row, supersededIds.has(entry.row.id)),
    score: entry.score,
    matchedBy: entry.matchedBy,
    narrativeTurnIndex: entry.timeline.narrativeTurnIndex,
    narrativeTotalNodes: ancestryIds.length,
    ...(entry.timeline.timelineStage !== undefined
      ? { timelineStage: entry.timeline.timelineStage }
      : {}),
  }));
  return {
    memories: sliced.map((entry) => entry.memory),
    items: sliced,
    vectorBackend,
    degradedReason,
  };
}

const CONSTELLATION_MIN_COSINE = 0.35;
const CONSTELLATION_PERCENTILE = 0.75;
const CONSTELLATION_MAX_DEGREE = 2;
const CONSTELLATION_MIN_WEIGHT = 0.25;
const CONSTELLATION_MAX_WEIGHT = 0.8;

/**
 * Derives sparse, read-only `semantic_neighbor` edges for 3D star-map display
 * from already-loaded node embeddings without writing to `memory_edges` or
 * affecting retrieval. Uses a per-graph percentile floor (bounded below by
 * `0.35`) and greedy descending matching capped at degree 2 so graphs keep a
 * constellation silhouette across different embedding models' score ranges.
 */
function deriveConstellationDisplayEdges(
  entries: ReadonlyArray<{ readonly id: string; readonly embedding: Float32Array | null }>,
  existingEdges: readonly MemoryGraphEdge[],
): MemoryGraphEdge[] {
  const embedded = entries.filter(
    (entry): entry is { readonly id: string; readonly embedding: Float32Array } =>
      entry.embedding !== null && entry.embedding.length > 0,
  );
  if (embedded.length < 2) {
    return [];
  }

  const connectedPairs = new Set<string>();
  const degree = new Map<string, number>();
  for (const edge of existingEdges) {
    const [a, b] =
      edge.sourceMemoryId < edge.targetMemoryId
        ? [edge.sourceMemoryId, edge.targetMemoryId]
        : [edge.targetMemoryId, edge.sourceMemoryId];
    connectedPairs.add(`${a}\0${b}`);
    degree.set(a, (degree.get(a) ?? 0) + 1);
    degree.set(b, (degree.get(b) ?? 0) + 1);
  }

  const pairs: Array<{ readonly a: string; readonly b: string; readonly sim: number }> = [];
  for (let i = 0; i < embedded.length; i += 1) {
    const left = embedded[i]!;
    for (let j = i + 1; j < embedded.length; j += 1) {
      const right = embedded[j]!;
      if (left.embedding.length !== right.embedding.length) {
        continue;
      }
      const [a, b] = left.id < right.id ? [left.id, right.id] : [right.id, left.id];
      if (connectedPairs.has(`${a}\0${b}`)) {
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

  const cutoffRank = Math.floor((pairs.length - 1) * (1 - CONSTELLATION_PERCENTILE));
  const threshold = Math.max(
    CONSTELLATION_MIN_COSINE,
    pairs[cutoffRank]?.sim ?? CONSTELLATION_MIN_COSINE,
  );
  const maxEdges = Math.max(1, Math.round(embedded.length * 1.1));
  const selected: Array<{ readonly a: string; readonly b: string; readonly sim: number }> = [];

  for (const pair of pairs) {
    if (pair.sim < threshold || selected.length >= maxEdges) {
      break;
    }
    const degA = degree.get(pair.a) ?? 0;
    const degB = degree.get(pair.b) ?? 0;
    if (degA >= CONSTELLATION_MAX_DEGREE || degB >= CONSTELLATION_MAX_DEGREE) {
      continue;
    }
    selected.push(pair);
    degree.set(pair.a, degA + 1);
    degree.set(pair.b, degB + 1);
  }
  if (selected.length === 0) {
    return [];
  }

  const maxSim = selected[0]!.sim;
  const span = maxSim - threshold;
  const weightRange = CONSTELLATION_MAX_WEIGHT - CONSTELLATION_MIN_WEIGHT;
  return selected.map((pair) => {
    const normalized = span > 1e-6 ? (pair.sim - threshold) / span : 1;
    return {
      id: `viz:${pair.a}:${pair.b}`,
      sourceMemoryId: pair.a,
      targetMemoryId: pair.b,
      relation: "semantic_neighbor",
      weight: clampUnit(CONSTELLATION_MIN_WEIGHT + normalized * weightRange, 0.5),
    };
  });
}

/**
 * Builds the strictly ancestry-filtered, schema-validated 3D Memory Graph payload (<= 300 nodes).
 * Guarantees finite [-1, 1]^3 coordinates across semantic-pca-3d and topology-3d modes.
 */
export function buildMemoryGraphPayload(
  db: SqliteDb,
  sessionId: string,
  ancestryNodeIds?: readonly string[],
): MemoryGraphPayload {
  const session = getSessionSummary(db, sessionId);
  if (!session) {
    throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
  }

  const resolvedAncestryIds =
    ancestryNodeIds !== undefined
      ? [...ancestryNodeIds]
      : resolveAncestry(db, sessionId).map((node) => node.id);

  const rows = queryAncestryMemoryRows(
    db,
    sessionId,
    session.characterId,
    resolvedAncestryIds,
    MAX_GRAPH_NODES,
  );

  const nodeIdSet = new Set(rows.map((row) => row.id));
  const projectionInputs = rows.map((row) => ({
    id: row.id,
    category: row.category,
    salience: clampUnit(row.salience, 0.6),
    embedding: bufferToFloat32(row.embedding_blob),
  }));
  const projection = projectMemoriesTo3d(projectionInputs);

  const nodes: MemoryGraphNode[] = rows.map((row) => ({
    id: row.id,
    content: row.content,
    category: row.category,
    salience: clampUnit(row.salience, 0.6),
    sourceNodeId: row.source_node_id,
    isGlobal: row.is_global === 1,
    createdAtMs: row.created_at_ms,
    position3d: projection.positions.get(row.id) ?? [0, 0, 0],
  }));

  const edges: MemoryGraphEdge[] = [];
  if (rows.length >= 2) {
    const nodeIds = Array.from(nodeIdSet);
    const placeholders = nodeIds.map(() => "?").join(", ");
    const edgeRows = db
      .prepare(
        `SELECT * FROM memory_edges
         WHERE session_id = ?
           AND source_memory_id IN (${placeholders})
           AND target_memory_id IN (${placeholders})
         ORDER BY weight DESC, created_at_ms DESC, id ASC`,
      )
      .all(sessionId, ...nodeIds, ...nodeIds) as MemoryEdgeRow[];

    for (const edge of edgeRows) {
      if (
        edge.source_memory_id === edge.target_memory_id ||
        !nodeIdSet.has(edge.source_memory_id) ||
        !nodeIdSet.has(edge.target_memory_id)
      ) {
        continue;
      }
      edges.push({
        id: edge.id,
        sourceMemoryId: edge.source_memory_id,
        targetMemoryId: edge.target_memory_id,
        relation: edge.relation,
        weight: clampUnit(edge.weight, 0.5),
      });
    }
    edges.push(...deriveConstellationDisplayEdges(projectionInputs, edges));
  }

  return v.parse(MemoryGraphPayloadSchema, {
    sessionId,
    projectionMode: projection.projectionMode,
    nodes,
    edges,
    serverNowMs: Date.now(),
  });
}
