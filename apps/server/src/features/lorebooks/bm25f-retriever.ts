import { createHash } from "node:crypto";
import type { LorebookDto, LorebookEntryDto } from "@parallax/shared";
import {
  DEFAULT_ACTIVE_VECTOR_ONLY_MIN_COSINE,
  DEFAULT_ACTIVE_VECTOR_ONLY_MIN_Z_SCORE,
  DEFAULT_CANDIDATE_POOL_PER_CHANNEL,
  DEFAULT_CONVEX_VECTOR_ALPHA,
  DEFAULT_FUSION_STRATEGY,
  DEFAULT_INCLUDE_ZH_SUBGRAMS,
  DEFAULT_KWIC_WINDOW_CHARS,
  DEFAULT_PASSIVE_VECTOR_ONLY_MIN_Z_SCORE,
  DEFAULT_RRF_K,
  type FusionStrategy,
  type HybridIndex,
  MAX_MUST_INCLUDE_TERMS,
  MAX_MUST_INCLUDE_TERM_CHARS,
  type MustIncludeStatus,
  type PlainBm25Document,
  type PlainBm25Hit,
  type SearchDocument,
  buildHybridIndex,
  buildKwicSnippet,
  compareCodePoints,
  normalizeMustIncludeTerms,
  scorePlainDocumentsBm25 as libScorePlainDocumentsBm25,
  searchHybridIndex,
  tokenizeQuery,
} from "zh-bm25f-hybrid";
import type { EnrichedLoreIndexFile } from "./enriched-index.ts";

export type {
  Bm25fQueryToken,
  FusionStrategy as LoreFusionStrategy,
  MustIncludeStatus,
  PlainBm25Document,
  PlainBm25Hit,
} from "zh-bm25f-hybrid";

export {
  DEFAULT_ACTIVE_VECTOR_ONLY_MIN_COSINE,
  DEFAULT_ACTIVE_VECTOR_ONLY_MIN_Z_SCORE,
  DEFAULT_CANDIDATE_POOL_PER_CHANNEL,
  DEFAULT_CONVEX_VECTOR_ALPHA,
  DEFAULT_FUSION_STRATEGY as DEFAULT_LORE_FUSION_STRATEGY,
  DEFAULT_INCLUDE_ZH_SUBGRAMS as DEFAULT_INCLUDE_CJK_SUBGRAMS,
  DEFAULT_KWIC_WINDOW_CHARS,
  DEFAULT_PASSIVE_VECTOR_ONLY_MIN_Z_SCORE,
  DEFAULT_RRF_K,
  MAX_MUST_INCLUDE_TERMS,
  MAX_MUST_INCLUDE_TERM_CHARS,
  buildKwicSnippet,
  normalizeMustIncludeTerms,
  tokenizeQuery as tokenizeQueryForBm25f,
};

const MAX_CACHED_SNAPSHOTS = 8;

const vectorArrayCache = new WeakMap<readonly number[], Float32Array>();
const entryContentDigestCache = new WeakMap<
  LorebookEntryDto,
  { readonly rawContent: string; readonly trimmedLen: number; readonly digest: string }
>();

interface LoreDocMeta {
  readonly lorebookId: string;
  readonly book: LorebookDto;
  readonly entry: LorebookEntryDto;
}

interface CachedLoreSnapshot {
  readonly index: HybridIndex<LoreDocMeta>;
  readonly entryIds: readonly string[];
}

const snapshotCache = new Map<string, CachedLoreSnapshot>();

export interface RetrieveLorebooksBm25fOptions {
  readonly books: readonly LorebookDto[];
  readonly enrichedIndex?: EnrichedLoreIndexFile;
  /** Optional zero-copy embedding map keyed by canonical `entry.id`. */
  readonly vectorMap?: ReadonlyMap<string, Float32Array>;
  /** Model ID corresponding to entries inside `vectorMap`. */
  readonly vectorMapModel?: string;
  readonly queryText: string;
  readonly queryEmbedding: {
    readonly model: string;
    readonly vector: Float32Array;
  } | null;
  readonly mustInclude?: readonly string[];
  readonly excludeIds?: ReadonlySet<string>;
  readonly mutedIds?: ReadonlySet<string>;
  readonly limit?: number;
  readonly candidatePoolSize?: number;
  readonly strategy?: FusionStrategy;
  readonly convexVectorAlpha?: number;
  readonly rrfK?: number;
  readonly includeCjkSubgrams?: boolean;
  /** Minimum cosine applied when `bm25Score === 0` (or unconditionally when `lexicalMode === "rerank_only"`). */
  readonly minVectorOnlyCosine?: number;
  /**
   * Relative cosine tail gate (`cos >= max(minVectorOnlyCosine, median + k * scaled MAD)`) active
   * on corpora with `>= 15` scored vectors. Pass `null` to disable relative gating.
   */
  readonly minVectorOnlyZScore?: number | null;
  readonly lexicalMode?: "hybrid" | "rerank_only";
}

export interface Bm25fLoreSearchHit {
  readonly lorebookId: string;
  readonly book: LorebookDto;
  readonly entry: LorebookEntryDto;
  readonly score: number;
  readonly bm25Score: number;
  /** True when the entry passed the lexical information-mass gate on its own (not vector-only). */
  readonly lexicalStrong: boolean;
  readonly matchedWord: boolean;
  readonly matchedSubgram: boolean;
  readonly cosine: number | null;
  readonly kwicSnippet: string;
  readonly matchedMustInclude: boolean;
}

export interface RetrieveLorebooksBm25fResult {
  readonly hits: readonly Bm25fLoreSearchHit[];
  readonly mustIncludeTerms: readonly string[];
  readonly mustIncludeStatus: MustIncludeStatus;
  readonly bm25HitCount: number;
  readonly vectorHitCount: number;
  readonly topCosine: number | null;
  readonly queryTermIdfs: ReadonlyMap<string, number>;
}

function getEntryContentDigest(entry: LorebookEntryDto): {
  readonly trimmedLen: number;
  readonly digest: string;
} {
  const cached = entryContentDigestCache.get(entry);
  if (cached !== undefined && cached.rawContent === entry.content) {
    return cached;
  }
  const trimmed = entry.content.trim();
  const digest =
    trimmed.length > 0
      ? createHash("sha256").update(trimmed, "utf16le").digest("hex")
      : "";
  const record = {
    rawContent: entry.content,
    trimmedLen: trimmed.length,
    digest,
  };
  entryContentDigestCache.set(entry, record);
  return record;
}

function computeSnapshotKey(
  books: readonly LorebookDto[],
  enrichedIndex: EnrichedLoreIndexFile | undefined,
  includeCjkSubgrams: boolean,
): string {
  const hash = createHash("sha256");
  hash.update(includeCjkSubgrams ? "v3:sub:1\0" : "v3:sub:0\0");
  const sortedBooks = books
    .filter((b) => b.enabled)
    .toSorted((a, b) => compareCodePoints(a.id, b.id));
  for (const book of sortedBooks) {
    hash.update(
      `B\0${book.id}\0${String(book.version)}\0${String(book.updatedAtMs)}\0`,
    );
    for (const entry of book.entries) {
      if (!entry.enabled) {
        continue;
      }
      const { trimmedLen, digest } = getEntryContentDigest(entry);
      if (trimmedLen === 0) {
        continue;
      }
      const rec = enrichedIndex?.entries[entry.id];
      hash.update(
        `E\0${entry.id}\0${String(entry.updatedAtMs)}\0${entry.name}\0${String(entry.keys.length)}\0`,
      );
      for (const k of entry.keys) {
        hash.update(`${k}\0`);
      }
      hash.update(`${String(entry.secondaryKeys.length)}\0`);
      for (const k of entry.secondaryKeys) {
        hash.update(`${k}\0`);
      }
      hash.update(`${String(trimmedLen)}\0${digest}\0`);
      if (rec) {
        hash.update(
          `R\0${rec.contentHash}\0${String(rec.updatedAtMs)}\0${rec.title}\0${String(rec.aliases.length)}\0`,
        );
        for (const alias of rec.aliases) {
          hash.update(`${alias}\0`);
        }
        hash.update(`${rec.summary}\0`);
      }
      hash.update("\x1e");
    }
  }
  return hash.digest("hex");
}

function getOrBuildSnapshot(
  books: readonly LorebookDto[],
  enrichedIndex: EnrichedLoreIndexFile | undefined,
  includeCjkSubgrams: boolean,
): CachedLoreSnapshot {
  const key = computeSnapshotKey(books, enrichedIndex, includeCjkSubgrams);
  const cached = snapshotCache.get(key);
  if (cached) {
    snapshotCache.delete(key);
    snapshotCache.set(key, cached);
    return cached;
  }

  const documents: SearchDocument<LoreDocMeta>[] = [];
  const entryIds: string[] = [];

  for (const book of books) {
    if (!book.enabled) {
      continue;
    }
    for (const entry of book.entries) {
      const content = entry.content.trim();
      if (!entry.enabled || content.length === 0) {
        continue;
      }
      const rec = enrichedIndex?.entries[entry.id];
      const title =
        rec?.title.trim() || entry.name.trim() || entry.keys[0]?.trim() || entry.id;
      const aliases = [...(rec?.aliases ?? []), ...entry.keys, ...entry.secondaryKeys];
      const summary = rec?.summary.trim() ?? "";

      documents.push({
        id: entry.id,
        title,
        aliases,
        summary,
        content: entry.content,
        meta: {
          lorebookId: book.id,
          book,
          entry,
        },
      });
      entryIds.push(entry.id);
    }
  }

  const snapshot: CachedLoreSnapshot = {
    index: buildHybridIndex(documents, {
      includeZhSubgrams: includeCjkSubgrams,
      skipSlashPrefixedAliases: true,
    }),
    entryIds,
  };

  if (snapshotCache.size >= MAX_CACHED_SNAPSHOTS) {
    const oldestKey = snapshotCache.keys().next().value;
    if (oldestKey !== undefined) {
      snapshotCache.delete(oldestKey);
    }
  }
  snapshotCache.set(key, snapshot);
  return snapshot;
}

function resolveQueryVectorMap(
  snapshot: CachedLoreSnapshot,
  queryEmbedding: RetrieveLorebooksBm25fOptions["queryEmbedding"],
  vectorMap: ReadonlyMap<string, Float32Array> | undefined,
  vectorMapModel: string | undefined,
  enrichedIndex: EnrichedLoreIndexFile | undefined,
): {
  readonly vectorMap?: ReadonlyMap<string, Float32Array>;
  readonly vectorMapModel?: string;
} {
  if (!queryEmbedding || queryEmbedding.vector.length === 0) {
    return {};
  }
  if (!enrichedIndex) {
    return { vectorMap, vectorMapModel };
  }

  const expectedModel = queryEmbedding.model;
  const expectedDim = queryEmbedding.vector.length;
  const useVectorMap =
    vectorMap !== undefined &&
    (vectorMapModel === undefined || vectorMapModel === expectedModel);

  let merged: Map<string, Float32Array> | null = null;
  for (const entryId of snapshot.entryIds) {
    if (useVectorMap) {
      const direct = vectorMap.get(entryId);
      if (direct && direct.length === expectedDim) {
        if (merged) {
          merged.set(entryId, direct);
        }
        continue;
      }
    }
    const emb = enrichedIndex.entries[entryId]?.embedding;
    if (!emb || emb.model !== expectedModel || emb.dim !== expectedDim) {
      continue;
    }
    let cached = vectorArrayCache.get(emb.vector);
    if (!cached) {
      cached = Float32Array.from(emb.vector);
      vectorArrayCache.set(emb.vector, cached);
    }
    if (!merged) {
      merged = new Map<string, Float32Array>();
      if (useVectorMap) {
        for (const [id, vec] of vectorMap) {
          if (vec.length === expectedDim) {
            merged.set(id, vec);
          }
        }
      }
    }
    merged.set(entryId, cached);
  }

  if (merged) {
    return { vectorMap: merged, vectorMapModel: expectedModel };
  }
  return { vectorMap, vectorMapModel };
}

function mergeExcludedIds(
  excludeIds: ReadonlySet<string> | undefined,
  mutedIds: ReadonlySet<string> | undefined,
): ReadonlySet<string> | undefined {
  const hasExclude = excludeIds !== undefined && excludeIds.size > 0;
  const hasMuted = mutedIds !== undefined && mutedIds.size > 0;
  if (!hasExclude && !hasMuted) {
    return undefined;
  }
  if (hasExclude && !hasMuted) {
    return excludeIds;
  }
  if (!hasExclude && hasMuted) {
    return mutedIds;
  }
  const merged = new Set<string>(excludeIds);
  for (const id of mutedIds!) {
    merged.add(id);
  }
  return merged;
}

/**
 * Unified single-core lorebook retriever backed by `zh-bm25f-hybrid` with
 * Parallax snapshot caching, SillyTavern entry filtering, and query-time
 * enriched-index vector resolution.
 */
export function retrieveLorebooksBm25f(
  options: RetrieveLorebooksBm25fOptions,
): RetrieveLorebooksBm25fResult {
  const cleanQuery = options.queryText.trim();
  const mustIncludeTerms = normalizeMustIncludeTerms(options.mustInclude);
  if (cleanQuery.length === 0 && mustIncludeTerms.length === 0) {
    return {
      hits: [],
      mustIncludeTerms: [],
      mustIncludeStatus: "none",
      bm25HitCount: 0,
      vectorHitCount: 0,
      topCosine: null,
      queryTermIdfs: new Map(),
    };
  }

  const includeCjkSubgrams =
    options.includeCjkSubgrams ?? DEFAULT_INCLUDE_ZH_SUBGRAMS;
  const snapshot = getOrBuildSnapshot(
    options.books,
    options.enrichedIndex,
    includeCjkSubgrams,
  );
  if (snapshot.index.docCount === 0) {
    return {
      hits: [],
      mustIncludeTerms,
      mustIncludeStatus: mustIncludeTerms.length > 0 ? "relaxed" : "none",
      bm25HitCount: 0,
      vectorHitCount: 0,
      topCosine: null,
      queryTermIdfs: new Map(),
    };
  }

  const { vectorMap, vectorMapModel } = resolveQueryVectorMap(
    snapshot,
    options.queryEmbedding,
    options.vectorMap,
    options.vectorMapModel,
    options.enrichedIndex,
  );

  const result = searchHybridIndex(snapshot.index, {
    queryText: cleanQuery,
    queryEmbedding: options.queryEmbedding,
    vectorMap,
    vectorMapModel,
    mustInclude: options.mustInclude,
    excludeIds: mergeExcludedIds(options.excludeIds, options.mutedIds),
    limit: options.limit,
    candidatePoolSize: options.candidatePoolSize,
    strategy: options.strategy,
    convexVectorAlpha: options.convexVectorAlpha,
    rrfK: options.rrfK,
    minVectorOnlyCosine: options.minVectorOnlyCosine,
    minVectorOnlyZScore: options.minVectorOnlyZScore,
    lexicalMode: options.lexicalMode,
  });

  const hits: Bm25fLoreSearchHit[] = [];
  for (const hit of result.hits) {
    const meta = hit.document.meta;
    if (!meta) {
      continue;
    }
    hits.push({
      lorebookId: meta.lorebookId,
      book: meta.book,
      entry: meta.entry,
      score: hit.score,
      bm25Score: hit.bm25Score,
      lexicalStrong: hit.lexicalStrong,
      matchedWord: hit.matchedWord,
      matchedSubgram: hit.matchedSubgram,
      cosine: hit.cosine,
      kwicSnippet: hit.kwicSnippet,
      matchedMustInclude: hit.matchedMustInclude,
    });
  }

  return {
    hits,
    mustIncludeTerms: result.mustIncludeTerms,
    mustIncludeStatus: result.mustIncludeStatus,
    bm25HitCount: result.bm25HitCount,
    vectorHitCount: result.vectorHitCount,
    topCosine: result.topCosine,
    queryTermIdfs: result.queryTermIdfs,
  };
}

/**
 * Single-field Okapi BM25 scorer delegating to `zh-bm25f-hybrid` while
 * preserving Parallax's `includeCjkSubgrams` option name.
 */
export function scorePlainDocumentsBm25(args: {
  readonly docs: readonly PlainBm25Document[];
  readonly queryText: string;
  readonly contextQueryText?: string;
  readonly includeCjkSubgrams?: boolean;
}): readonly PlainBm25Hit[] {
  return libScorePlainDocumentsBm25({
    docs: args.docs,
    queryText: args.queryText,
    contextQueryText: args.contextQueryText,
    includeZhSubgrams: args.includeCjkSubgrams,
  });
}
