import { type Api, type FetchFunction, type Model, lazyApi } from "@earendil-works/pi-ai";
import { DEFAULT_MAX_TOKENS, type SessionSamplingParams } from "@parallax/shared";
import { type FetchImpl, type LookupFn, dispatchOutboundHttpRequest } from "../../lib/outbound.ts";
import type { ProviderSecretRecord } from "../providers/service.ts";
import { lookupPiCatalogModel, normalizeCatalogLookupInput } from "./pi-catalog.ts";
import { isExplicitActiveReasoning, normalizeThinkingBudgetTokens } from "./pi-payload.ts";

export { DEFAULT_MAX_TOKENS };

/**
 * Extracts a positive reported `Usage.reasoning` token count from a `pi-ai`
 * usage object. Returns `null` when absent, non-finite, or `<= 0` (some
 * adapters such as `openai-completions` flatten absent `reasoning_tokens` to `0`).
 */
export function readReasoningTokens(usage: unknown): number | null {
  if (!usage || typeof usage !== "object") {
    return null;
  }
  const value = (usage as { reasoning?: unknown }).reasoning;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  const rounded = Math.round(value);
  return rounded > 0 ? rounded : null;
}

/**
 * Corrects single-step `usage.output` when an upstream Google relay folds
 * `thoughtsTokenCount` into `candidatesTokenCount` and `pi-ai` subsequently
 * adds `thoughtsTokenCount` a second time. Applies strictly when the exact
 * arithmetic identity `stepPromptTokens + rawOutputTokens - reasoningTokens === totalTokens`
 * holds so standard Gemini, OpenAI, and Anthropic accounting is never altered.
 */
export function normalizeStepOutputTokens(args: {
  readonly stepPromptTokens: number;
  readonly rawOutputTokens: number;
  readonly reasoningTokens: number | null;
  readonly totalTokens: number;
}): number {
  const { stepPromptTokens, rawOutputTokens, reasoningTokens, totalTokens } =
    args;
  if (
    reasoningTokens !== null &&
    reasoningTokens > 0 &&
    Number.isFinite(stepPromptTokens) &&
    stepPromptTokens > 0 &&
    Number.isFinite(rawOutputTokens) &&
    rawOutputTokens > reasoningTokens &&
    Number.isFinite(totalTokens) &&
    totalTokens > 0 &&
    stepPromptTokens + rawOutputTokens - reasoningTokens === totalTokens
  ) {
    return rawOutputTokens - reasoningTokens;
  }
  return rawOutputTokens;
}

const MIN_PHYSICAL_CONTEXT_WINDOW = 128_000;
const PI_CONTEXT_SAFETY_RESERVE = 4_096;
export const openaiCompletionsApi = lazyApi(
  () => import("@earendil-works/pi-ai/api/openai-completions"),
);
export const anthropicMessagesApi = lazyApi(
  () => import("@earendil-works/pi-ai/api/anthropic-messages"),
);
export const googleGenerativeAiApi = lazyApi(
  () => import("@earendil-works/pi-ai/api/google-generative-ai"),
);

/**
 * Builds a `pi-ai` `Model<Api>` definition for a user provider profile.
 * - Reuses `pi-ai`'s built-in catalog metadata (`reasoning`, `thinkingLevelMap`, `compat`,
 *   real `contextWindow`, `maxTokens`) when available while keeping the user's `baseUrl`.
 * - Strictly decouples soft `contextBudgetTokens` from physical `model.contextWindow`
 *   so `pi-ai`'s `clampMaxTokensToContext` safety reserve (4,096) never crushes `maxTokens` to 1.
 */
export function buildPiModel(
  provider: ProviderSecretRecord,
  modelId: string,
  samplingParams: SessionSamplingParams,
): Model<Api> {
  const { effectiveModelId, targetApi } = normalizeCatalogLookupInput(
    provider,
    modelId,
  );

  const catalogModel = lookupPiCatalogModel(
    provider,
    effectiveModelId,
    targetApi,
  );
  const catalogWindow = catalogModel?.contextWindow ?? 0;
  const softBudget = samplingParams.contextBudgetTokens ?? 0;
  const effectiveMaxTokens =
    samplingParams.maxTokens ?? catalogModel?.maxTokens ?? DEFAULT_MAX_TOKENS;
  const contextWindow = Math.max(
    catalogWindow,
    MIN_PHYSICAL_CONTEXT_WINDOW,
    softBudget + effectiveMaxTokens + PI_CONTEXT_SAFETY_RESERVE,
  );

  const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const normalizedBudget = normalizeThinkingBudgetTokens(
    samplingParams.thinkingBudgetTokens,
  );
  const hasExplicitPositiveBudget =
    normalizedBudget !== undefined &&
    normalizedBudget > 0 &&
    samplingParams.reasoningEffort !== "off";
  const resolvedReasoning =
    catalogModel?.reasoning ??
    (isExplicitActiveReasoning(samplingParams.reasoningEffort) ||
    hasExplicitPositiveBudget
      ? true
      : provider.kind === "google" &&
          /gemini-(?:2\.5|[3-9])|gemma-?4/i.test(effectiveModelId));

  const providerName =
    provider.kind === "anthropic"
      ? "anthropic"
      : provider.kind === "google"
        ? "google"
        : provider.kind === "faux"
          ? "faux"
          : (catalogModel?.provider ?? "openai");

  const baseModel: Model<Api> = {
    id: effectiveModelId,
    name: catalogModel?.name ?? effectiveModelId,
    api: targetApi,
    provider: providerName,
    baseUrl: provider.baseUrl,
    reasoning: resolvedReasoning,
    input: catalogModel?.input ? [...catalogModel.input] : ["text"],
    cost: catalogModel?.cost ?? zeroCost,
    contextWindow,
    maxTokens: effectiveMaxTokens,
    ...(catalogModel?.thinkingLevelMap
      ? { thinkingLevelMap: catalogModel.thinkingLevelMap }
      : {}),
    ...(catalogModel?.promptCache
      ? { promptCache: catalogModel.promptCache }
      : {}),
    ...(catalogModel?.inputLimits
      ? { inputLimits: catalogModel.inputLimits }
      : {}),
    ...(catalogModel?.samplingParams
      ? { samplingParams: catalogModel.samplingParams }
      : {}),
    ...(catalogModel?.samplingParamsByThinkingLevel
      ? {
          samplingParamsByThinkingLevel:
            catalogModel.samplingParamsByThinkingLevel,
        }
      : {}),
  };

  if (targetApi === "anthropic-messages") {
    const existingCompat =
      catalogModel && catalogModel.api === targetApi && catalogModel.compat
        ? catalogModel.compat
        : {};
    // Disable Anthropic's experimental message-threads beta: pi-ai@1.8.0's HTTP 400
    // fallback strips `thread` from the body but retains `message-threads-2026-08-12`
    // in `anthropic-beta`, causing hard 400s on keys/gateways without beta access.
    // Prompt caching (`cache_control: { type: "ephemeral" }`) still works via `cacheRetention`.
    return {
      ...baseModel,
      compat: {
        ...existingCompat,
        supportsMessageThreads: false,
      },
    } as Model<Api>;
  }

  if (catalogModel && catalogModel.api === targetApi && catalogModel.compat) {
    return {
      ...baseModel,
      compat: catalogModel.compat,
    } as Model<Api>;
  }

  return baseModel;
}

export function resolvePiApiKey(
  provider: ProviderSecretRecord,
): string | undefined {
  const trimmed = provider.apiKey.trim();
  if (trimmed.length > 0) {
    return trimmed;
  }
  return provider.kind === "openai-compatible"
    ? "parallax-local-no-key"
    : undefined;
}

export function resolvePiStreamSimple(model: Model<Api>) {
  if (model.api === "anthropic-messages") {
    return anthropicMessagesApi.streamSimple;
  }
  if (model.api === "google-generative-ai") {
    return googleGenerativeAiApi.streamSimple;
  }
  return openaiCompletionsApi.streamSimple;
}

/**
 * Maps `SessionSamplingParams.reasoningEffort` (and optional explicit `thinkingBudgetTokens`)
 * to `pi-ai` `SimpleStreamOptions.reasoning`.
 * - Explicit `"off"` always disables thinking (`undefined`).
 * - When `effort` is unset / `"auto"` and `thinkingBudgetTokens === 0`, returns `undefined` (disabled).
 * - When `effort` is unset / `"auto"` and `thinkingBudgetTokens > 0`, derives the matching
 *   discrete level so level-only models (Gemini 3/4, Anthropic adaptive) and budget adapters
 *   both enter active thinking cleanly.
 */
export interface SafePiFetchOptions {
  readonly fetchImpl?: FetchImpl;
  readonly lookupFn?: LookupFn;
  readonly useOutboundProxy?: boolean;
  readonly connectTimeoutMs: number;
  readonly onFetchStart?: () => void;
  readonly onFetchHeaders?: () => void;
  readonly onConnectTimeout?: () => void;
}

export function createSafePiFetch(options: SafePiFetchOptions): FetchFunction {
  const safeFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const headerTimeoutController = new AbortController();
    const upstreamSignal =
      init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const combinedSignal = upstreamSignal
      ? AbortSignal.any([upstreamSignal, headerTimeoutController.signal])
      : headerTimeoutController.signal;

    options.onFetchStart?.();
    const headerTimer = setTimeout(() => {
      options.onConnectTimeout?.();
      headerTimeoutController.abort(
        new Error(
          `Upstream model provider timed out after ${String(options.connectTimeoutMs)}ms before returning response headers.`,
        ),
      );
    }, Math.max(1, options.connectTimeoutMs));
    headerTimer.unref();

    try {
      const response = await dispatchOutboundHttpRequest({
        input,
        lookupFn: options.lookupFn,
        init: {
          ...init,
          signal: combinedSignal,
        },
        fetchImpl: options.fetchImpl,
        useOutboundProxy: options.useOutboundProxy,
      });
      options.onFetchHeaders?.();
      return response;
    } finally {
      clearTimeout(headerTimer);
    }
  };

  return safeFetch as FetchFunction;
}

export { resolveKnownModelContextWindow } from "./pi-catalog.ts";
export * from "./pi-text.ts";
export { buildProviderOnPayload, buildPiThinkingBudgets, buildSamplingOverrides, resolvePiReasoningOption, isGoogleThinkingLevelModel, isThinkingBudgetRejectionError, type SingleTurnResponseFormat, type ProviderPayloadOptions } from "./pi-payload.ts";
