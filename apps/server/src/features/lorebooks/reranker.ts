import {
  DEFAULT_RERANK_LOW_CONFIDENCE_CEILING,
  DEFAULT_RERANK_MIN_SCORE,
  DEFAULT_RERANK_RELATIVE_MIN_RATIO,
  DEFAULT_RERANK_TIMEOUT_MS,
  RERANK_DOC_MAX_CHARS,
  RERANK_MAX_DOCUMENTS,
  type RerankCandidateInput,
  type RerankOrderedItem,
  type RerankResult as LibRerankResult,
  formatRerankDocument,
  rerankCandidates as libRerankCandidates,
  rerankWithLocalOverlap,
} from "zh-bm25f-hybrid";
import {
  type FetchImpl,
  type LookupFn,
  dispatchOutboundHttpRequest,
} from "../../lib/outbound.ts";
import type { ResolvedSlotProvider } from "../memory/embeddings.ts";

export type { RerankCandidateInput, RerankOrderedItem } from "zh-bm25f-hybrid";

export {
  DEFAULT_RERANK_LOW_CONFIDENCE_CEILING,
  DEFAULT_RERANK_MIN_SCORE,
  DEFAULT_RERANK_RELATIVE_MIN_RATIO,
  DEFAULT_RERANK_TIMEOUT_MS,
  RERANK_DOC_MAX_CHARS,
  RERANK_MAX_DOCUMENTS,
  formatRerankDocument as formatLorebookRerankDocument,
};

export type RerankDegradedReason =
  | "unbound"
  | "too_few_candidates"
  | "unsupported_kind"
  | "aborted"
  | "timeout"
  | "upstream_error"
  | "invalid_response"
  | null;

export interface RerankResult {
  readonly applied: boolean;
  readonly items: readonly RerankOrderedItem[];
  readonly degradedReason: RerankDegradedReason;
  /** True when reranking succeeded on `[0, 1]` scores and all candidates fell below the relevance floor. */
  readonly abstained?: boolean;
  /** True when retained `[0, 1]` candidates sit in the weak-confidence band (`minScore <= top < 0.35`). */
  readonly lowConfidence?: boolean;
  /** Count of scored candidates filtered out by the absolute floor or relative margin gate. */
  readonly filteredOutCount?: number;
}

function toParallaxRerankResult(result: LibRerankResult): RerankResult {
  return {
    ...result,
    degradedReason:
      result.degradedReason === "unconfigured" ? "unbound" : result.degradedReason,
  };
}

function buildPassthrough(
  candidates: readonly RerankCandidateInput[],
  topN: number,
  degradedReason: Exclude<RerankDegradedReason, null>,
): RerankResult {
  const limit = Math.max(0, Math.min(candidates.length, Math.floor(topN)));
  return {
    applied: false,
    items: candidates.slice(0, limit).map((item, index) => ({
      id: item.id,
      index,
      score: 0,
    })),
    degradedReason,
    abstained: false,
    lowConfidence: false,
    filteredOutCount: 0,
  };
}

/**
 * Optionally reranks first-stage retrieval candidates through an OpenAI/SiliconFlow-compatible
 * `POST /rerank` endpoint (or deterministic `faux` overlap scorer) via `zh-bm25f-hybrid`.
 * All remote HTTP traffic is routed through `dispatchOutboundHttpRequest` to enforce
 * SSRF protection, DNS lookup hooks, redirect blocking, and explicit proxy settings.
 */
export async function rerankCandidates(args: {
  readonly query: string;
  readonly candidates: readonly RerankCandidateInput[];
  readonly topN: number;
  readonly slot: ResolvedSlotProvider | null;
  readonly timeoutMs?: number;
  readonly minRelevanceScore?: number;
  readonly relativeMinRatio?: number;
  /** Allow verifying a lone candidate (e.g. a vector-only hit susceptible to hubness false positives). */
  readonly verifySingleCandidate?: boolean;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: FetchImpl;
  readonly lookupFn?: LookupFn;
}): Promise<RerankResult> {
  const cleanQuery = args.query.trim();
  const topN = Math.max(1, Math.floor(args.topN));
  const minCandidates =
    args.verifySingleCandidate === true &&
    args.slot?.provider.kind === "openai-compatible"
      ? 1
      : 2;
  if (args.candidates.length < minCandidates || cleanQuery.length === 0) {
    return buildPassthrough(args.candidates, topN, "too_few_candidates");
  }
  if (!args.slot) {
    return buildPassthrough(args.candidates, topN, "unbound");
  }
  const model = args.slot.modelId.trim() || args.slot.provider.defaultModel.trim();
  if (model.length === 0) {
    return buildPassthrough(args.candidates, topN, "unbound");
  }
  const sliced = args.candidates.slice(0, RERANK_MAX_DOCUMENTS);
  const effectiveTopN = Math.max(1, Math.min(sliced.length, topN));

  if (args.slot.provider.kind === "faux") {
    return toParallaxRerankResult(
      rerankWithLocalOverlap(cleanQuery, sliced, effectiveTopN),
    );
  }
  if (args.slot.provider.kind !== "openai-compatible") {
    return buildPassthrough(sliced, effectiveTopN, "unsupported_kind");
  }
  if (args.signal?.aborted) {
    return buildPassthrough(sliced, effectiveTopN, "aborted");
  }

  const cleanBase = args.slot.provider.baseUrl.trim().replace(/\/+$/u, "");
  if (cleanBase.length === 0) {
    return buildPassthrough(sliced, effectiveTopN, "upstream_error");
  }

  const useOutboundProxy = args.slot.provider.useOutboundProxy;
  const safeFetch: typeof fetch = (input, init) =>
    dispatchOutboundHttpRequest({
      input,
      init,
      fetchImpl: args.fetchImpl,
      lookupFn: args.lookupFn,
      useOutboundProxy,
    });

  const result = await libRerankCandidates({
    query: cleanQuery,
    candidates: sliced,
    topN: effectiveTopN,
    endpoint: {
      baseUrl: cleanBase,
      model,
      apiKey: args.slot.provider.apiKey.trim() || undefined,
    },
    timeoutMs: args.timeoutMs,
    minRelevanceScore: args.minRelevanceScore,
    relativeMinRatio: args.relativeMinRatio,
    verifySingleCandidate: args.verifySingleCandidate,
    stage1RankBonus: true,
    signal: args.signal,
    fetchImpl: safeFetch,
  });

  return toParallaxRerankResult(result);
}
