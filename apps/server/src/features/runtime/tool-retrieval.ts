import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
  CharacterDto,
  LorebookDto,
  MessageNodeDto,
  RetrievedTraceRef,
  SearchDegradation,
  SessionSamplingParams,
  SessionSummaryDto,
  ToolRetrievalArm,
  UserPersonaDto,
} from "@parallax/shared";
import type { SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import type { FetchImpl, LookupFn } from "../../lib/outbound.ts";
import {
  buildKwicSnippet,
  retrieveLorebooksBm25f,
} from "../lorebooks/bm25f-retriever.ts";
import {
  type EnrichedLoreIndexFile,
  buildLoreEntryRefMap,
  findLowCompressionAutoBookIds,
  formatStaticEnrichedCatalog,
  hasMatchingEnrichedEntries,
} from "../lorebooks/enriched-index.ts";
import {
  loadEnrichedLoreIndexFromDb,
  loadEnrichedLoreVectorsFromDb,
} from "../lorebooks/enriched-store.ts";
import {
  MAX_LOREBOOK_ENTRY_TOKENS,
  expandLorebookEntryDetail,
  truncateCodePoints,
} from "../lorebooks/search.ts";
import { listLorebooks } from "../lorebooks/service.ts";
import {
  RERANK_MAX_DOCUMENTS,
  formatLorebookRerankDocument,
  formatRerankDegradedNotice,
  rerankCandidates,
} from "../lorebooks/reranker.ts";
import {
  type EmbeddingResult,
  type ResolvedSlotProvider,
  requestEmbedding,
} from "../memory/embeddings.ts";
import { resolveSlotProvider } from "../providers/service.ts";
import {
  type MemoryServiceDeps,
  describeActorVisibleActiveMemories,
} from "../memory/service.ts";
import { resolveEmbeddingSlot } from "../memory/vec-store.ts";
import { computePromptBudget } from "../prompts/compiler-core-tail.ts";
import {
  isAtDepthLoreEntry,
  resolveStaticLoreSelection,
} from "../prompts/static-lore.ts";
import { computeCalibrationFactor, estimateTokens } from "../prompts/token-budget.ts";
import { getSessionStaticLoreLock } from "../sessions/service.ts";
import { snapshotKnowledge } from "../tools/policy.ts";
import { armAllows, READ_ID, SEARCH_ID } from "../tools/catalog.ts";
import {
  ACTOR_READ_DESCRIPTION,
  SEARCH_ARCHIVE_SCHEMA,
  SEARCH_ONLY_DESCRIPTION,
} from "../tools/knowledge-definitions.ts";
import {
  type ArchivistToolDetails,
  type ArchivistToolResultWithStructured,
  DEFAULT_SEARCH_LIMIT,
  MAX_SECONDARY_SCOPE_LIMIT,
  type OutOfWindowTurnRecord,
  createArchivistTools,
  formatMustIncludeRelaxedNotice,
} from "./archivist-tools.ts";
import type { RecordedToolCallMeta } from "./tool-history.ts";
import { formatEnrichedSearchText, formatFullReadEntryText } from "./tool-projection.ts";

export { isToolsUnsupportedError } from "./tool-compatibility.ts";
export * from "./tool-budget.ts";
export * from "./tool-history.ts";

export const ACTIVE_TOOL_EMBED_TIMEOUT_MS = 4_000;
const MIN_STRICT_MUST_INCLUDE_CANDIDATES = 10;
const MUST_INCLUDE_RULE_SUFFIX =
  "mustInclude 仅放人名、地名、专有术语或精确标签；外貌、性格、武器类型等描述词一律放进 query（反例：把「尾巴」放进 mustInclude 会误杀写了「龙尾」的条目）。";
const ACTOR_SEARCH_PARAMETERS = {
  ...SEARCH_ARCHIVE_SCHEMA,
  properties: {
    ...SEARCH_ARCHIVE_SCHEMA.properties,
    mustInclude: {
      ...SEARCH_ARCHIVE_SCHEMA.properties.mustInclude,
      description:
        "Optional list of up to 4 required exact literals ONLY for proper nouns (person/place names, specialized terms, exact tags). NEVER put appearance, personality, or generic descriptors (e.g., '尾巴' will falsely exclude entries written as '龙尾') — put those in query instead.",
    },
  },
} as const;

export interface ResolvedToolRetrievalConfig {
  readonly arm: ToolRetrievalArm;
  readonly includeStKeywords: boolean;
  readonly isToolArm: boolean;
  readonly usesCatalog: boolean;
  readonly usesSearchTool: boolean;
  readonly usesReadTool: boolean;
}

export function resolveToolRetrievalConfig(
  params: SessionSamplingParams,
  allows: (id: string) => boolean = () => true,
): ResolvedToolRetrievalConfig {
  const arm: ToolRetrievalArm = params.toolRetrievalArm ?? "st_keyword";
  const isToolArm = arm !== "st_keyword";
  return {
    arm,
    includeStKeywords: isToolArm ? params.toolIncludeStKeywords !== false : true,
    isToolArm,
    usesCatalog: arm === "catalog_read" || arm === "catalog_plus_search",
    usesSearchTool: armAllows(arm, SEARCH_ID) && allows(SEARCH_ID),
    usesReadTool: armAllows(arm, READ_ID) && allows(READ_ID),
  };
}

function budgetInstruction(config: ResolvedToolRetrievalConfig) {
  if (!config.usesReadTool) {
    return '- 最多查档 2 轮，搜索最多 4 次。请调用 search_archive(query="关键词1 关键词2")，依据返回摘要回答。';
  }
  if (!config.usesSearchTool && config.arm !== "catalog_read") {
    return "- 最多查档 2 轮，精读最多 6 次。请用目录短编号或精确标题调用 read_entry。";
  }
  // Preserve the existing bytes for unmodified RP arms, including catalog_read.
  return "- 可单轮并行调用多个工具，最多查档 2 轮（搜索最多 4 次、精读最多 6 次）；查阅时优先传目录短编号（如 L01），也可传精确词条标题。";
}

export function buildStaticRetrievalInstruction(args: {
  readonly config: ResolvedToolRetrievalConfig;
  readonly catalogText: string;
  readonly manifestText?: string;
  readonly catalogTruncated: boolean;
  readonly totalDynamicEntries: number;
  readonly hasArchiveHistory: boolean;
}): string {
  const { config, catalogText, catalogTruncated, totalDynamicEntries } = args;
  const manifestText = args.manifestText?.trim() ?? "";
  if (!config.isToolArm || (!config.usesReadTool && !config.usesSearchTool)) {
    return "";
  }
  if (totalDynamicEntries === 0 && !args.hasArchiveHistory) {
    return "";
  }

  const lines: string[] = [
    "# Archive Retrieval Policy",
    "你配备了只读设定与档案查阅工具，用于在需要核对隐藏设定、外文原名/音译、间接外貌线索或早期已滑出窗口的剧情时按需查证。",
    "- 普通日常对白、情绪承接或当前上下文已足以回答的回合，请**不要**调用任何工具，直接撰写回复正文。",
    "- 仅在当前对话明确出现、提及或暗示未载入正文的人物、地点、物件、别名或早期事件时再调用工具；未在场且未被提及的背景人物/地点无需提前预读。",
    "- 若玩家仅在日常闲聊且未点名离场人物，请优先围绕当前在场角色回应，不要为了拉新人物进场而提前翻阅设定。",
    budgetInstruction(config),
    "- 查阅后直接自然融入叙事正文，不要在正文中提及工具名、条目编号或“检索/档案”等系统词汇。",
  ];

  if (!config.usesReadTool) {
    if (manifestText) lines.push("<lorebook_manifest>", manifestText, "</lorebook_manifest>");
  } else if (config.usesCatalog && catalogText.length > 0) {
    lines.push(
      catalogTruncated
        ? `以下是按需设定目录（已列出前部分，共 ${String(totalDynamicEntries)} 条${config.usesSearchTool ? "；未列出条目可用 search_archive 搜索" : ""}）。命中时直接调用 read_entry(kind="lorebook", id="L01") 读取完整设定：`
        : "以下是完整按需设定目录（命中时直接调用 read_entry(kind=\"lorebook\", id=\"L01\") 读取完整设定）：",
      "<lorebook_catalog>",
      catalogText,
      "</lorebook_catalog>",
    );
  } else if (config.usesSearchTool) {
    if (manifestText.length > 0) {
      lines.push(
        `当前存在 ${String(totalDynamicEntries)} 条未直接展开的按需设定，覆盖以下主题范围（若对话涉及其中具体名称、菜单、规则、物件或人物细节，请先调用 search_archive 查证，切勿凭空编造）：`,
        "<lorebook_manifest>",
        manifestText,
        "</lorebook_manifest>",
        "检索时请用空格分隔多个关键词（如 search_archive(query=\"关键词1 关键词2\")，保留原文里的完整词如“龙尾”“长发”，不要拆成单字）；" +
          MUST_INCLUDE_RULE_SUFFIX +
          "获取候选后再对需要的条目调用 read_entry 读取正文（超长截断时可传 charOffset 续读）。",
      );
    } else {
      lines.push(
        `当前存在 ${String(totalDynamicEntries)} 条未直接展开的按需设定；涉及相关线索时先调用 search_archive(query="关键词1 关键词2")（用空格分隔多个关键词，保留原文里的完整词如“龙尾”“长发”，不要拆成单字；${MUST_INCLUDE_RULE_SUFFIX}）获取候选，再对需要的条目调用 read_entry 读取全文。`,
      );
    }
  }

  return lines.join("\n");
}

export interface MainActorToolContext {
  readonly config: ResolvedToolRetrievalConfig;
  readonly sessionId: string;
  readonly books: readonly LorebookDto[];
  readonly enrichedIndex?: EnrichedLoreIndexFile;
  /** Lazily loads enriched entries including float32 blobs only when `search_archive` executes. */
  readonly loadEnrichedIndexForSearch?: () => EnrichedLoreIndexFile;
  /** Lazily loads zero-copy `Float32Array` embeddings matched to `(model, dim)` when `search_archive` executes. */
  readonly loadEnrichedVectorsForSearch?: (
    model: string,
    dim: number,
  ) => ReadonlyMap<string, Float32Array>;
  /** Optional resolver returning the bound Cross-Encoder reranker slot when configured. */
  readonly resolveRerankSlot?: () => ResolvedSlotProvider | null;
  readonly memoryDeps: MemoryServiceDeps;
  readonly ancestryNodeIds: readonly string[];
  readonly outOfWindowTurns: readonly OutOfWindowTurnRecord[];
  readonly persistentOrOutOfWindowMemoryCount?: number;
  readonly alreadyInjectedLoreIds: ReadonlySet<string>;
  readonly alreadyInjectedMemoryIds?: ReadonlySet<string>;
  readonly mutedLoreIds: ReadonlySet<string>;
  readonly charName: string;
  readonly userName: string;
  readonly turnSeed: string;
  readonly calibrationFactor: number;
  readonly queryEmbeddingTimeoutMs?: number;
  readonly fetchImpl?: FetchImpl;
  readonly lookupFn?: LookupFn;
  readonly onToolRecorded?: (record: RecordedToolCallMeta) => void;
}

/**
 * Reuses `createArchivistTools` (keeping `forActorFirewall: true` hardcoded)
 * while returning full macro-expanded prose directly inside `toolResult.content`
 * for the primary actor model and wiring optional offline-enriched lore search.
 */
export function createMainActorRetrievalTools(
  ctx: MainActorToolContext,
): AgentTool<any, ArchivistToolDetails>[] {
  if (!ctx.config.usesReadTool && !ctx.config.usesSearchTool) return [];
  const embeddingTimeoutMs =
    ctx.queryEmbeddingTimeoutMs ?? ACTIVE_TOOL_EMBED_TIMEOUT_MS;
  const precomputedQueryEmbeddings = new Map<
    string,
    { readonly embedding: EmbeddingResult | null; readonly timedOut: boolean }
  >();
  let cachedSearchIndex: EnrichedLoreIndexFile | undefined;
  const cachedVectorsByKey = new Map<string, ReadonlyMap<string, Float32Array>>();
  const getSearchIndexWithEmbeddings = (): EnrichedLoreIndexFile => {
    if (!ctx.loadEnrichedIndexForSearch) {
      return ctx.enrichedIndex!;
    }
    if (cachedSearchIndex === undefined) {
      cachedSearchIndex = ctx.loadEnrichedIndexForSearch();
    }
    return cachedSearchIndex;
  };
  const getSearchVectors = (
    model: string,
    dim: number,
  ): ReadonlyMap<string, Float32Array> | undefined => {
    if (!ctx.loadEnrichedVectorsForSearch) {
      return undefined;
    }
    const cacheKey = `${model}:${String(dim)}`;
    let map = cachedVectorsByKey.get(cacheKey);
    if (!map) {
      map = ctx.loadEnrichedVectorsForSearch(model, dim);
      cachedVectorsByKey.set(cacheKey, map);
    }
    return map;
  };
  const baseTools = createArchivistTools({
    sessionId: ctx.sessionId,
    books: ctx.books,
    memoryDeps: ctx.memoryDeps,
    ancestryNodeIds: ctx.ancestryNodeIds,
    outOfWindowTurns: ctx.outOfWindowTurns,
    persistentOrOutOfWindowMemoryCount: ctx.persistentOrOutOfWindowMemoryCount,
    alreadyInjectedLoreIds: ctx.alreadyInjectedLoreIds,
    alreadyInjectedMemoryIds: ctx.alreadyInjectedMemoryIds,
    mutedLoreIds: ctx.mutedLoreIds,
    charName: ctx.charName,
    userName: ctx.userName,
    turnSeed: ctx.turnSeed,
    calibrationFactor: ctx.calibrationFactor,
    queryEmbeddingTimeoutMs: embeddingTimeoutMs,
    getPrecomputedQueryEmbedding: (callId) =>
      precomputedQueryEmbeddings.get(callId),
    ...(ctx.resolveRerankSlot
      ? { resolveRerankSlot: ctx.resolveRerankSlot }
      : {}),
    fetchImpl: ctx.fetchImpl,
    lookupFn: ctx.lookupFn,
  });

  const baseRead = baseTools.find((t) => t.name === "read_entry")!;
  const baseSearch = baseTools.find((t) => t.name === "search_archive")!;
  const refMap = buildLoreEntryRefMap(ctx.books);

  const wrappedRead: AgentTool<any, ArchivistToolDetails> = {
    ...baseRead,
    description: ACTOR_READ_DESCRIPTION,
    execute: async (toolCallId, params, signal, onUpdate) => {
      const normalizedParams =
        params &&
        typeof params === "object" &&
        !Array.isArray(params) &&
        (params as { kind?: unknown }).kind === "lorebook" &&
        typeof (params as { id?: unknown }).id === "string"
          ? {
              ...(params as Record<string, unknown>),
              id: refMap.resolve((params as { id: string }).id),
            }
          : params;
      const res = (await baseRead.execute(
        toolCallId,
        normalizedParams,
        signal,
        onUpdate,
      )) as ArchivistToolResultWithStructured;
      const entryIds = res.details.refs
        .filter((r) => r.kind === "lorebook")
        .map((r) => r.id);
      ctx.onToolRecorded?.({
        toolCallId,
        toolName: "read_entry",
        query: res.details.query,
        refs: res.details.refs,
        entryIds,
      });
      if (res.isError) {
        return res;
      }
      return {
        ...res,
        content: [
          { type: "text", text: formatFullReadEntryText(res, refMap.codeByEntryId) },
        ],
      };
    },
  };

  if (!ctx.config.usesSearchTool) {
    return [wrappedRead];
  }

  const useEnrichedLore =
    ctx.enrichedIndex !== undefined &&
    hasMatchingEnrichedEntries(ctx.books, ctx.enrichedIndex);
  const bookById = new Map(ctx.books.map((b) => [b.id, b]));
  const fetchImpl = ctx.fetchImpl ?? ctx.memoryDeps.fetchImpl;
  const lookupFn = ctx.lookupFn ?? ctx.memoryDeps.lookupFn;

  const wrappedSearch: AgentTool<any, ArchivistToolDetails> = {
    ...baseSearch,
    description: `${ctx.config.usesReadTool ? baseSearch.description : `${SEARCH_ONLY_DESCRIPTION}.`} Only put proper nouns (person/place names, exact terms) in mustInclude; put appearance/personality words in query (e.g. mustInclude=['尾巴'] drops '龙尾').`,
    parameters: ACTOR_SEARCH_PARAMETERS as unknown as AgentTool<any, ArchivistToolDetails>["parameters"],
    execute: async (toolCallId, params, signal, onUpdate) => {
      const prepared = (baseSearch.prepareArguments?.(params) ?? params) as {
        readonly query?: string;
        readonly scope?: "all" | "lorebook" | "memory" | "past_turns";
        readonly limit?: number;
        readonly mustInclude?: readonly string[];
      };
      const query = typeof prepared.query === "string" ? prepared.query : "";
      const scope = prepared.scope ?? "all";
      const limit = prepared.limit ?? DEFAULT_SEARCH_LIMIT;
      const secondaryLimit = Math.min(limit, MAX_SECONDARY_SCOPE_LIMIT);
      const wantLore = scope === "all" || scope === "lorebook";

      if (!useEnrichedLore || !wantLore || !ctx.enrichedIndex || !query) {
        const res = (await baseSearch.execute(
          toolCallId,
          prepared,
          signal,
          onUpdate,
        )) as ArchivistToolResultWithStructured;
        const entryIds = res.details.refs
          .filter((r) => r.kind === "lorebook")
          .map((r) => r.id);
        ctx.onToolRecorded?.({
          toolCallId,
          toolName: "search_archive",
          query: res.details.query,
          degradation: res.details.degradation,
          refs: res.details.refs,
          entryIds,
        });
        if (entryIds.length === 0) {
          return res;
        }
        return {
          ...res,
          content: res.content.map((block) => {
            if (block.type !== "text") {
              return block;
            }
            let rewritten = block.text;
            for (const entryId of entryIds) {
              const code = refMap.codeByEntryId.get(entryId);
              if (code) {
                rewritten = rewritten.split(entryId).join(code);
              }
            }
            return { ...block, text: rewritten };
          }),
        };
      }

      const embedSlot = resolveEmbeddingSlot(ctx.memoryDeps);
      let queryVecTimedOut = false;
      const queryVec =
        embedSlot !== null && !signal?.aborted
          ? await requestEmbedding(query, embedSlot, {
              fetchImpl,
              lookupFn,
              signal,
              taskType: "RETRIEVAL_QUERY",
              timeoutMs: embeddingTimeoutMs,
              onTimeout: () => {
                queryVecTimedOut = true;
              },
            })
          : null;

      const rerankSlot = (
        ctx.resolveRerankSlot ??
        (() => resolveSlotProvider(ctx.memoryDeps.db, "rerank"))
      )();
      const candidateLimit = rerankSlot
        ? Math.max(limit, RERANK_MAX_DOCUMENTS)
        : limit;
      const vectorMap =
        queryVec !== null
          ? getSearchVectors(queryVec.model, queryVec.vector.length)
          : undefined;
      const searchIndex =
        queryVec !== null && vectorMap === undefined
          ? getSearchIndexWithEmbeddings()
          : ctx.enrichedIndex;
      const retrieval = retrieveLorebooksBm25f({
        books: ctx.books,
        enrichedIndex: searchIndex,
        ...(vectorMap !== undefined && queryVec !== null
          ? { vectorMap, vectorMapModel: queryVec.model }
          : {}),
        queryText: query,
        queryEmbedding: queryVec
          ? { model: queryVec.model, vector: queryVec.vector }
          : null,
        mustInclude: prepared.mustInclude,
        excludeIds: ctx.alreadyInjectedLoreIds,
        mutedIds: ctx.mutedLoreIds,
        limit: candidateLimit,
      });

      let effectiveHits = retrieval.hits;
      let mustIncludeFallbackApplied = false;
      if (
        rerankSlot &&
        prepared.mustInclude &&
        prepared.mustInclude.length > 0 &&
        retrieval.mustIncludeStatus === "matched" &&
        retrieval.hits.length < MIN_STRICT_MUST_INCLUDE_CANDIDATES
      ) {
        const strictIds = new Set(retrieval.hits.map((hit) => hit.entry.id));
        const supplemented = retrieveLorebooksBm25f({
          books: ctx.books,
          enrichedIndex: searchIndex,
          ...(vectorMap !== undefined && queryVec !== null
            ? { vectorMap, vectorMapModel: queryVec.model }
            : {}),
          queryText: query,
          queryEmbedding: queryVec
            ? { model: queryVec.model, vector: queryVec.vector }
            : null,
          excludeIds: new Set([...ctx.alreadyInjectedLoreIds, ...strictIds]),
          mutedIds: ctx.mutedLoreIds,
          limit: Math.max(0, candidateLimit - retrieval.hits.length),
        });
        if (supplemented.hits.length > 0) {
          effectiveHits = [...retrieval.hits, ...supplemented.hits];
          mustIncludeFallbackApplied = true;
        }
      }

      const preparedHits = effectiveHits.flatMap((hit) => {
        const book = bookById.get(hit.lorebookId);
        if (!book) {
          return [];
        }
        const detail = expandLorebookEntryDetail(book, hit.entry, {
          maxEntryTokens: MAX_LOREBOOK_ENTRY_TOKENS,
          charName: ctx.charName,
          userName: ctx.userName,
          seedPrefix: ctx.turnSeed,
          calibrationFactor: ctx.calibrationFactor,
        });
        const cached = ctx.enrichedIndex!.entries[hit.entry.id];
        const kwic = hit.entry.content.includes("{{")
          ? buildKwicSnippet(
              detail.content,
              retrieval.queryTermIdfs,
              retrieval.mustIncludeTerms,
            ) || hit.kwicSnippet
          : hit.kwicSnippet;
        return [{ hit, detail, cached, kwic }];
      });

      let finalHits = preparedHits.slice(0, limit);
      let rerankLowConfidence = false;
      let rerankDegradedNotice: string | null = null;
      const isSingleVectorOnlyHit =
        preparedHits.length === 1 &&
        !preparedHits[0]!.hit.lexicalStrong &&
        retrieval.mustIncludeStatus !== "matched";
      if (
        rerankSlot &&
        (preparedHits.length >= 2 || isSingleVectorOnlyHit) &&
        !signal?.aborted
      ) {
        const reranked = await rerankCandidates({
          query,
          candidates: preparedHits.map((item) => ({
            id: item.detail.id,
            text: formatLorebookRerankDocument({
              title: item.detail.title,
              aliases: item.cached?.aliases ?? item.detail.keys,
              summary: item.cached?.summary || (item.kwic ? item.detail.snippet120 : ""),
              kwicSnippet: item.kwic,
              fallbackContent: item.detail.content,
            }),
          })),
          topN: limit,
          slot: rerankSlot,
          verifySingleCandidate: isSingleVectorOnlyHit,
          stage1RankBonus: false,
          ...(retrieval.mustIncludeStatus === "matched" && !mustIncludeFallbackApplied
            ? { relativeMinRatio: 0 }
            : {}),
          signal,
          fetchImpl,
          lookupFn,
        });
        rerankLowConfidence = reranked.applied && reranked.lowConfidence === true;
        rerankDegradedNotice = reranked.applied
          ? null
          : formatRerankDegradedNotice(reranked.degradedReason);
        finalHits = reranked.items
          .map((ordered) => preparedHits[ordered.index])
          .filter(
            (item): item is (typeof preparedHits)[number] => item !== undefined,
          );
      }

      const loreRefs: RetrievedTraceRef[] = [];
      const loreLines: string[] = [];
      if (rerankDegradedNotice) {
        loreLines.push(rerankDegradedNotice);
      }
      if (
        (retrieval.mustIncludeStatus === "relaxed" || mustIncludeFallbackApplied) &&
        retrieval.mustIncludeTerms.length > 0 &&
        finalHits.length > 0
      ) {
        loreLines.push(
          formatMustIncludeRelaxedNotice(
            retrieval.mustIncludeTerms,
            mustIncludeFallbackApplied,
          ),
        );
      }
      if (rerankLowConfidence && finalHits.length > 0) {
        loreLines.push(
          "注意：以下档案条目仅与本次查询存在弱关联，若与当前剧情不符请直接忽略，切勿强行套用。",
        );
      }
      for (const { detail, cached, kwic } of finalHits) {
        const summary = cached?.summary || detail.snippet120;
        const aliases =
          cached && cached.aliases.length > 0
            ? `（${cached.aliases.slice(0, 4).join(" / ")}）`
            : "";
        const shortCode = refMap.codeByEntryId.get(detail.id) ?? detail.id;
        const baseLine = `- [lorebook] ${shortCode} | ${detail.title}${aliases} — ${summary}`;
        const formattedLine =
          kwic.length > 0 && cached?.summary
            ? truncateCodePoints(`${baseLine}｜片段：${kwic}`, 260)
            : truncateCodePoints(baseLine, 260);
        loreLines.push(formattedLine);
        loreRefs.push({
          kind: "lorebook",
          id: detail.id,
          lorebookId: detail.lorebookId,
          title: detail.title,
          snippet: kwic || detail.snippet120,
        });
      }

      let restMemory: ArchivistToolResultWithStructured | null = null;
      if (scope === "all" && !signal?.aborted) {
        const memCallId = `${toolCallId}:mem`;
        if (embedSlot !== null) {
          precomputedQueryEmbeddings.set(memCallId, {
            embedding: queryVec,
            timedOut: queryVecTimedOut,
          });
        }
        try {
          restMemory = (await baseSearch.execute(
            memCallId,
            { query, scope: "memory", limit: secondaryLimit },
            signal,
            onUpdate,
          )) as ArchivistToolResultWithStructured;
        } finally {
          precomputedQueryEmbeddings.delete(memCallId);
        }
      }
      const restTurns =
        scope === "all" && ctx.outOfWindowTurns.length > 0 && !signal?.aborted
          ? ((await baseSearch.execute(
              `${toolCallId}:turns`,
              { query, scope: "past_turns", limit: secondaryLimit },
              signal,
              onUpdate,
            )) as ArchivistToolResultWithStructured)
          : null;

      const degradation: SearchDegradation = { ...restMemory?.details.degradation };
      if (!embedSlot) degradation.lorebook = "no_embedding_slot";
      else if (queryVecTimedOut) degradation.lorebook = "embedding_timeout";
      else if (queryVec && vectorMap?.size === 0) degradation.lorebook = "no_indexed_entries";
      const diagnostics = degradation.memory || degradation.lorebook ? { degradation } : {};
      const combinedRefs: RetrievedTraceRef[] = [
        ...loreRefs,
        ...(restMemory?.details.refs ?? []),
        ...(restTurns?.details.refs ?? []),
      ];
      const mergedText = formatEnrichedSearchText(loreLines, [
        restMemory,
        restTurns,
      ]);

      ctx.onToolRecorded?.({
        toolCallId,
        toolName: "search_archive",
        query,
        ...diagnostics,
        refs: combinedRefs,
        entryIds: loreRefs.map((r) => r.id),
      });

      return {
        content: [{ type: "text", text: mergedText }],
        details: {
          query,
          ...diagnostics,
          hitCount: combinedRefs.length,
          refs: combinedRefs,
        },
      };
    },
  };

  // Canonical `name ASC` order for prefix-cache stability.
  return ctx.config.usesReadTool ? [wrappedRead, wrappedSearch] : [wrappedSearch];
}

export interface TurnRetrievalRuntime<TCompiled = unknown> {
  readonly tools: AgentTool<any>[];
  readonly canExecute: (alias: string) => boolean;
  readonly mutedLoreIds: ReadonlySet<string>;
  readonly getRecordedByCallId: () => ReadonlyMap<string, RecordedToolCallMeta>;
  readonly resetRecorded: () => void;
  readonly compileFallbackPrompt: (signal: AbortSignal) => Promise<TCompiled>;
}

export interface StaticRetrievalContext {
  readonly policy: ReturnType<typeof snapshotKnowledge>;
  readonly config: ResolvedToolRetrievalConfig;
  readonly books: readonly LorebookDto[];
  readonly enrichedIndex: EnrichedLoreIndexFile;
  readonly promotedEntryIds: ReadonlySet<string>;
  readonly extraStaticBookIds: ReadonlySet<string>;
  readonly mutedSet: ReadonlySet<string>;
  readonly staticRetrievalBlock: string;
}

export function buildStaticRetrievalContextForSession(args: {
  readonly db: SqliteDb;
  readonly session: SessionSummaryDto;
  readonly character: CharacterDto;
  readonly persona: UserPersonaDto | null;
  readonly modelContextWindow?: number;
}): StaticRetrievalContext | null {
  if (args.session.assistantProfile === "general") return null;
  const params = args.session.samplingParams;
  if (!params.toolRetrievalArm || params.toolRetrievalArm === "st_keyword") return null;
  const policy = snapshotKnowledge(args.db, args.session.id);
  const config = resolveToolRetrievalConfig(params, policy.allows);
  const books = listLorebooks(args.db, args.character.id);
  const enrichedIndex = loadEnrichedLoreIndexFromDb(
    args.db,
    books.map((book) => book.id),
    { includeEmbeddings: false },
  );
  const charName = args.character.name.trim() || "Assistant";
  const userName = args.persona?.name.trim() || "User";
  const staticSeed = `${args.session.id}:static`;
  const mutedLoreIds = args.session.samplingParams.mutedLoreEntryIds ?? [];
  const mutedSet = new Set(mutedLoreIds);
  const { effectiveBudget } = computePromptBudget({
    modelContextWindow: args.modelContextWindow,
    samplingParams: args.session.samplingParams,
  });
  const extraStaticBookIds = config.usesCatalog
    ? findLowCompressionAutoBookIds(books, enrichedIndex, {
        charName,
        estimateRawTokens: (text) => estimateTokens(text, 1.0),
        isEligibleEntry: (entry) => !isAtDepthLoreEntry(entry),
      })
    : new Set<string>();
  const staticLore = resolveStaticLoreSelection({
    books,
    effectiveBudget,
    existingLock: getSessionStaticLoreLock(args.db, args.session.id),
    mutedEntryIds: mutedLoreIds,
    charName,
    userName,
    staticSeed,
    extraStaticBookIds,
  });
  const catalog = formatStaticEnrichedCatalog(books, enrichedIndex, {
    excludeIds: staticLore.promotedEntryIds,
    mutedIds: mutedSet,
    charName,
  });
  const staticRetrievalBlock = buildStaticRetrievalInstruction({
    config,
    catalogText: config.usesCatalog ? catalog.text : "",
    manifestText: config.usesCatalog && config.usesReadTool ? "" : catalog.manifestText,
    catalogTruncated: config.usesCatalog ? catalog.truncated : false,
    totalDynamicEntries: catalog.totalDynamicEntries,
    hasArchiveHistory: armAllows(config.arm, SEARCH_ID),
  });
  return {
    policy,
    config,
    books,
    enrichedIndex,
    promotedEntryIds: staticLore.promotedEntryIds,
    extraStaticBookIds,
    mutedSet,
    staticRetrievalBlock,
  };
}

export function createTurnRetrievalSession<TCompiled>(args: {
  readonly snapshot?: StaticRetrievalContext | null;
  readonly db: SqliteDb;
  readonly memoryDeps: MemoryServiceDeps;
  readonly session: SessionSummaryDto;
  readonly character: CharacterDto;
  readonly persona: UserPersonaDto | null;
  readonly ancestry: readonly MessageNodeDto[];
  readonly outOfWindowNodeIds: readonly string[];
  readonly alreadyInjectedLoreIds: readonly string[];
  readonly alreadyInjectedMemoryIds: readonly string[];
  readonly mode: "turn" | "swipe";
  readonly targetModelId: string;
  readonly modelContextWindow?: number;
  readonly fetchImpl?: FetchImpl;
  readonly lookupFn?: LookupFn;
  readonly compileFallbackPrompt: (signal: AbortSignal) => Promise<TCompiled>;
}): TurnRetrievalRuntime<TCompiled> | null {
  const ctx = args.snapshot === undefined ? buildStaticRetrievalContextForSession(args) : args.snapshot;
  if (!ctx || ctx.staticRetrievalBlock.length === 0) {
    return null;
  }
  if (ctx.policy.sessionId !== args.session.id) {
    throw new AppError(403, "TOOL_NOT_ALLOWED", "Tool scope mismatch.");
  }
  const outOfWindowSet = new Set(args.outOfWindowNodeIds);
  const ancestryNodeIds = args.ancestry.map((node) => node.id);
  const inWindowNodeIds = new Set(
    ancestryNodeIds.filter((id) => !outOfWindowSet.has(id)),
  );
  const outOfWindowTurns: OutOfWindowTurnRecord[] = [];
  let dialogTurnIdx = 0;
  for (const node of args.ancestry) {
    if (node.role !== "user" && node.role !== "assistant") {
      continue;
    }
    dialogTurnIdx += 1;
    if (outOfWindowSet.has(node.id)) {
      outOfWindowTurns.push({
        nodeId: node.id,
        turnIndex: dialogTurnIdx,
        role: node.role,
        rawContent: node.content,
      });
    }
  }
  const injectedMemorySet = new Set(args.alreadyInjectedMemoryIds);
  const memorySummary = describeActorVisibleActiveMemories(
    args.db,
    args.session.id,
    args.character.id,
    ancestryNodeIds,
    inWindowNodeIds,
    injectedMemorySet,
  );
  const charName = args.character.name.trim() || "Assistant";
  const userName = args.persona?.name.trim() || "User";
  const activeLeafId =
    args.session.activeLeafId ?? args.ancestry.at(-1)?.id ?? null;
  const recorded = new Map<string, RecordedToolCallMeta>();
  const candidates = createMainActorRetrievalTools({
    config: ctx.config,
    sessionId: args.session.id,
    books: ctx.books,
    enrichedIndex: ctx.enrichedIndex,
    loadEnrichedIndexForSearch: () =>
      loadEnrichedLoreIndexFromDb(
        args.db,
        ctx.books.filter((book) => book.enabled).map((book) => book.id),
        { includeEmbeddings: true },
      ),
    loadEnrichedVectorsForSearch: (model, dim) =>
      loadEnrichedLoreVectorsFromDb(
        args.db,
        ctx.books.filter((book) => book.enabled).map((book) => book.id),
        model,
        dim,
      ),
    resolveRerankSlot: () => resolveSlotProvider(args.db, "rerank"),
    memoryDeps: args.memoryDeps,
    ancestryNodeIds,
    outOfWindowTurns,
    persistentOrOutOfWindowMemoryCount:
      memorySummary.persistentOrOutOfWindowCount,
    alreadyInjectedLoreIds: new Set([
      ...ctx.promotedEntryIds,
      ...args.alreadyInjectedLoreIds,
    ]),
    alreadyInjectedMemoryIds: injectedMemorySet,
    mutedLoreIds: ctx.mutedSet,
    charName,
    userName,
    turnSeed: `${args.session.id}:${activeLeafId ?? "root"}:${args.mode}`,
    calibrationFactor: computeCalibrationFactor(args.ancestry, args.targetModelId),
    fetchImpl: args.fetchImpl,
    lookupFn: args.lookupFn,
    onToolRecorded: (record) => {
      recorded.set(record.toolCallId, record);
    },
  });

  // Recheck after the Pi guard and immediately before execution because
  // parallel calls can be prepared before a user revokes access.
  const tools = candidates.map((tool): typeof tool => ({
    ...tool,
    execute: async (callId, params, signal, onUpdate) => {
      signal?.throwIfAborted();
      if (!ctx.policy.canExecute(tool.name)) {
        throw new AppError(403, "TOOL_NOT_ALLOWED", "工具权限已变更，请重新发起对话。");
      }
      return tool.execute(callId, params, signal, onUpdate);
    },
  }));
  return {
    tools,
    canExecute: ctx.policy.canExecute,
    mutedLoreIds: ctx.mutedSet,
    getRecordedByCallId: () => recorded,
    resetRecorded: () => {
      recorded.clear();
    },
    compileFallbackPrompt: args.compileFallbackPrompt,
  };
}
