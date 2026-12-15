import {
  DEFAULT_RERANK_LOW_CONFIDENCE_CEILING,
  DEFAULT_RERANK_MIN_SCORE,
  DEFAULT_RERANK_RELATIVE_MIN_RATIO,
  DEFAULT_RERANK_TIMEOUT_MS,
  RERANK_DOC_MAX_CHARS,
  RERANK_MAX_DOCUMENTS,
  type RerankCandidateInput,
  type RerankFusionMode,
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

export type {
  RerankCandidateInput,
  RerankFusionMode,
  RerankOrderedItem,
} from "zh-bm25f-hybrid";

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

export const DEFAULT_PARALLAX_RERANK_TIMEOUT_MS = 8_000;
const MIN_RETRY_BUDGET_MS = 250;
const RETRY_SPLIT_THRESHOLD_MS = 1_000;

const rerankEndpointQueues = new Map<string, Promise<void>>();

/**
 * Formats a concise Chinese warning for model-visible tool outputs when
 * Stage-2 reranking failed/timed out and fell back to Stage-1 ordering.
 */
export function formatRerankDegradedNotice(
  reason: RerankDegradedReason,
): string | null {
  if (reason === "timeout") {
    return "[提示：本轮语义精排超时，以下仅按一阶段相关性排序，准确性可能下降；若未命中预期条目可精简或换词重搜]";
  }
  if (
    reason === "upstream_error" ||
    reason === "invalid_response" ||
    reason === "unsupported_kind"
  ) {
    return "[提示：本轮语义精排暂不可用，以下仅按一阶段相关性排序，准确性可能下降；若未命中预期条目可精简或换词重搜]";
  }
  return null;
}

async function enqueueEndpointRerank<T>(
  endpointKey: string,
  signal: AbortSignal | undefined,
  task: () => Promise<T>,
): Promise<T | "aborted"> {
  if (signal?.aborted) {
    return "aborted";
  }
  const previous = rerankEndpointQueues.get(endpointKey) ?? Promise.resolve();
  let releaseCurrent: (() => void) | undefined;
  const currentGate = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const nextTail = previous.then(() => currentGate, () => currentGate);
  rerankEndpointQueues.set(endpointKey, nextTail);

  try {
    if (signal) {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        const onAbort = () => {
          reject(new DOMException("Aborted", "AbortError"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        previous.then(
          () => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          },
          () => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          },
        );
      });
    } else {
      await previous;
    }
    if (signal?.aborted) {
      return "aborted";
    }
    return await task();
  } catch (err) {
    if (signal?.aborted && err instanceof DOMException && err.name === "AbortError") {
      return "aborted";
    }
    throw err;
  } finally {
    releaseCurrent?.();
    if (rerankEndpointQueues.get(endpointKey) === nextTail) {
      rerankEndpointQueues.delete(endpointKey);
    }
  }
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
  /** Ranking mode forwarded to `zh-bm25f-hybrid` (`"raw"` default, or `"joint"` with `stage1Score`). */
  readonly fusion?: RerankFusionMode;
  /**
   * Optional Stage-1 reciprocal-rank tie-breaker toggle in `"raw"` mode (defaults to `true`
   * for legacy callers without `fusion: "joint"`).
   */
  readonly stage1RankBonus?: boolean;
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

  const totalBudgetMs =
    args.timeoutMs !== undefined &&
    Number.isFinite(args.timeoutMs) &&
    args.timeoutMs > 0
      ? Math.max(1, Math.floor(args.timeoutMs))
      : DEFAULT_PARALLAX_RERANK_TIMEOUT_MS;

  const useOutboundProxy = args.slot.provider.useOutboundProxy;
  const safeFetch: typeof fetch = (input, init) =>
    dispatchOutboundHttpRequest({
      input,
      init,
      fetchImpl: args.fetchImpl,
      lookupFn: args.lookupFn,
      useOutboundProxy,
    });

  const runOnce = (attemptTimeoutMs: number): Promise<LibRerankResult> =>
    libRerankCandidates({
      query: cleanQuery,
      candidates: sliced,
      topN: effectiveTopN,
      endpoint: {
        baseUrl: cleanBase,
        model,
        apiKey: args.slot!.provider.apiKey.trim() || undefined,
      },
      timeoutMs: attemptTimeoutMs,
      minRelevanceScore: args.minRelevanceScore,
      relativeMinRatio: args.relativeMinRatio,
      verifySingleCandidate: args.verifySingleCandidate,
      fusion: args.fusion,
      stage1RankBonus: args.stage1RankBonus ?? (args.fusion === "joint" ? undefined : true),
      signal: args.signal,
      fetchImpl: safeFetch,
    });

  const endpointKey = `${cleanBase}::${model}`;
  const queued = await enqueueEndpointRerank(endpointKey, args.signal, async () => {
    const startedAtMs = Date.now();
    const deadlineMs = startedAtMs + totalBudgetMs;
    const canRetryTimeout = totalBudgetMs >= RETRY_SPLIT_THRESHOLD_MS;
    const firstAttemptMs = canRetryTimeout
      ? Math.max(1, Math.floor(totalBudgetMs * 0.625))
      : totalBudgetMs;

    let result = await runOnce(firstAttemptMs);
    if (
      canRetryTimeout &&
      !result.applied &&
      result.degradedReason === "timeout" &&
      !args.signal?.aborted
    ) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs >= MIN_RETRY_BUDGET_MS) {
        result = await runOnce(remainingMs);
      }
    }

    if (
      !result.applied &&
      result.degradedReason !== null &&
      result.degradedReason !== "aborted"
    ) {
      console.warn("[lorebook-rerank] degraded", {
        reason: result.degradedReason,
        model,
        candidateCount: sliced.length,
        elapsedMs: Date.now() - startedAtMs,
      });
    }
    return result;
  });

  if (queued === "aborted") {
    return buildPassthrough(sliced, effectiveTopN, "aborted");
  }
  return toParallaxRerankResult(queued);
}
