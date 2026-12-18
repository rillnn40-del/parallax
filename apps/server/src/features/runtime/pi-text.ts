import { type AssistantMessage, type FetchFunction, type SimpleStreamOptions, normalizeContext } from "@earendil-works/pi-ai";
import { type ReasoningEffort, type SessionSamplingParams } from "@parallax/shared";
import { type FetchImpl, type LookupFn } from "../../lib/outbound.ts";
import type { ProviderSecretRecord } from "../providers/service.ts";
import { buildProviderOnPayload, resolvePiReasoningOption, type SingleTurnResponseFormat } from "./pi-payload.ts";
import { buildPiModel, createSafePiFetch, resolvePiApiKey, resolvePiStreamSimple } from "./pi-client.ts";

const DEFAULT_SINGLE_TURN_MAX_TOKENS = 2_048;
const DEFAULT_SINGLE_TURN_TIMEOUT_MS = 30_000;

export interface SingleTurnTextUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface SingleTurnTextRequest {
  readonly provider: ProviderSecretRecord;
  readonly modelId: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly timeoutMs?: number;
  readonly reasoningEffort?: ReasoningEffort;
  readonly responseFormat?: SingleTurnResponseFormat;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: FetchImpl;
  readonly lookupFn?: LookupFn;
}

export type SingleTurnTextResult =
  | {
      readonly text: string;
      readonly stopReason: string;
      readonly usage?: SingleTurnTextUsage;
      readonly responseFormat: SingleTurnResponseFormat;
      readonly downgradedResponseFormat?: boolean;
      readonly aborted: false;
    }
  | {
      readonly text: null;
      readonly reason: string;
      readonly stopReason?: string;
      readonly usage?: SingleTurnTextUsage;
      readonly responseFormat?: SingleTurnResponseFormat;
      readonly downgradedResponseFormat?: boolean;
      readonly aborted: boolean;
    };

const NON_FORMAT_CLIENT_ERROR_RE =
  /api[_\s-]?key|invalid[_\s-]?key|unauthorized|authentication|context[_\s-]?length|maximum[_\s-]?context|too[_\s-]?many[_\s-]?tokens|token[_\s-]?limit|model[_\s-]?not[_\s-]?found|unknown[_\s-]?model|content[_\s-]?filter|safety|blocked|insufficient[_\s-]?quota|billing|rate[_\s-]?limit/i;

function extractSingleTurnUsage(
  usage: AssistantMessage["usage"] | undefined,
): SingleTurnTextUsage | undefined {
  if (!usage) {
    return undefined;
  }
  const uncachedInput = Number.isFinite(usage.input) ? usage.input : 0;
  const cacheRead = Number.isFinite(usage.cacheRead) ? usage.cacheRead : 0;
  const cacheWrite = Number.isFinite(usage.cacheWrite) ? usage.cacheWrite : 0;
  const hasAnyInput =
    Number.isFinite(usage.input) ||
    Number.isFinite(usage.cacheRead) ||
    Number.isFinite(usage.cacheWrite);
  const totalInput = uncachedInput + cacheRead + cacheWrite;
  const hasOutput = Number.isFinite(usage.output);
  if (!hasAnyInput && !hasOutput) {
    return undefined;
  }
  if (
    totalInput === 0 &&
    (!hasOutput || usage.output === 0) &&
    usage.totalTokens === 0
  ) {
    return undefined;
  }
  return {
    ...(hasAnyInput ? { inputTokens: totalInput } : {}),
    ...(hasOutput ? { outputTokens: usage.output } : {}),
  };
}

/**
 * Shared single-turn auxiliary text completion via `pi-ai` `streamSimple`.
 * Used by memory extraction and episode summary distillation so
 * OpenAI-compatible, Anthropic, and Google Gemini share identical
 * catalog/reasoning/responseFormat/SSRF/proxy semantics.
 */
export async function completeSingleTurnText(
  req: SingleTurnTextRequest,
): Promise<SingleTurnTextResult> {
  if (req.provider.kind === "faux") {
    return { text: null, reason: "faux_provider_skipped", aborted: false };
  }

  const cleanBase = req.provider.baseUrl.trim();
  const rawModel = req.modelId.trim() || req.provider.defaultModel.trim();
  if (!cleanBase || !rawModel) {
    return {
      text: null,
      reason: "missing_base_url_or_model",
      aborted: false,
    };
  }

  const maxTokens = req.maxTokens ?? DEFAULT_SINGLE_TURN_MAX_TOKENS;
  const rawTimeoutMs = req.timeoutMs ?? DEFAULT_SINGLE_TURN_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(rawTimeoutMs)
    ? Math.max(1, Math.floor(rawTimeoutMs))
    : DEFAULT_SINGLE_TURN_TIMEOUT_MS;
  const reasoningEffort: ReasoningEffort = req.reasoningEffort ?? "off";
  const requestedFormat: SingleTurnResponseFormat = req.responseFormat ?? "text";
  const samplingParams: SessionSamplingParams = {
    maxTokens,
    reasoningEffort,
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
  };

  const model = buildPiModel(req.provider, rawModel, samplingParams);
  const apiKey = resolvePiApiKey(req.provider);
  if (!apiKey) {
    return { text: null, reason: "missing_api_key", aborted: false };
  }

  const deadlineMs = Date.now() + timeoutMs;
  const timeoutController = new AbortController();
  const timeoutTimer = setTimeout(() => {
    timeoutController.abort(
      new Error(`Auxiliary model request timed out after ${String(timeoutMs)}ms.`),
    );
  }, timeoutMs);
  timeoutTimer.unref();

  const combinedSignal = req.signal
    ? AbortSignal.any([req.signal, timeoutController.signal])
    : timeoutController.signal;

  const now = Date.now();
  const transcript = normalizeContext({
    systemPrompt: req.systemPrompt,
    messages: [{ role: "user", content: req.userPrompt, timestamp: now }],
  });

  const streamSimple = resolvePiStreamSimple(model);

  const runAttempt = async (
    activeFormat: SingleTurnResponseFormat,
    downgraded: boolean,
  ): Promise<SingleTurnTextResult> => {
    let lastHttpStatus: number | null = null;
    let responseFormatApplied = false;
    const remainingMs = Math.max(1, deadlineMs - Date.now());

    const baseSafeFetch = createSafePiFetch({
      fetchImpl: req.fetchImpl,
      lookupFn: req.lookupFn,
      useOutboundProxy: req.provider.useOutboundProxy,
      connectTimeoutMs: remainingMs,
    });
    const observedFetch: FetchFunction = async (input, init) => {
      const response = await baseSafeFetch(input, init);
      lastHttpStatus = response.status;
      return response;
    };

    const canDowngrade = (errorReason: string): boolean =>
      activeFormat === "json_object" &&
      !downgraded &&
      responseFormatApplied &&
      !req.signal?.aborted &&
      !timeoutController.signal.aborted &&
      deadlineMs - Date.now() > 0 &&
      (lastHttpStatus === 400 || lastHttpStatus === 422) &&
      !NON_FORMAT_CLIENT_ERROR_RE.test(errorReason);

    const options: SimpleStreamOptions = {
      apiKey,
      fetch: observedFetch,
      signal: combinedSignal,
      timeoutMs: remainingMs,
      maxTokens,
      maxRetries: 0,
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      reasoning: resolvePiReasoningOption(model, reasoningEffort),
      onPayload: buildProviderOnPayload(samplingParams, {
        responseFormat: activeFormat,
        onResponseFormatApplied: () => {
          responseFormatApplied = true;
        },
      }),
    };

    const getFormatMeta = () => ({
      responseFormat: (activeFormat === "json_object" && responseFormatApplied
        ? "json_object"
        : "text") as SingleTurnResponseFormat,
      ...(downgraded ? { downgradedResponseFormat: true as const } : {}),
    });

    try {
      const eventStream = streamSimple(model, transcript, options);
      const finalMessage = await eventStream.result();
      const usage = extractSingleTurnUsage(finalMessage.usage);
      const formatMeta = getFormatMeta();

      if (req.signal?.aborted) {
        return { text: null, reason: "aborted", ...formatMeta, aborted: true };
      }
      if (timeoutController.signal.aborted) {
        return {
          text: null,
          reason: `timeout_after_${String(timeoutMs)}ms`,
          ...formatMeta,
          aborted: false,
        };
      }
      if (finalMessage.stopReason === "aborted") {
        return {
          text: null,
          reason: "aborted",
          stopReason: finalMessage.stopReason,
          ...formatMeta,
          aborted: true,
        };
      }
      if (finalMessage.stopReason === "error") {
        const reason = finalMessage.errorMessage || "upstream_stream_error";
        if (canDowngrade(reason)) {
          return await runAttempt("text", true);
        }
        return {
          text: null,
          reason,
          stopReason: finalMessage.stopReason,
          ...(usage ? { usage } : {}),
          ...formatMeta,
          aborted: false,
        };
      }

      const parts: string[] = [];
      for (const block of finalMessage.content) {
        if (block.type === "text" && block.text.length > 0) {
          parts.push(block.text);
        }
      }
      const joined = parts.join("").trim();
      if (joined.length === 0) {
        return {
          text: null,
          reason: `empty_output_${finalMessage.stopReason}`,
          stopReason: finalMessage.stopReason,
          ...(usage ? { usage } : {}),
          ...formatMeta,
          aborted: false,
        };
      }

      return {
        text: joined,
        stopReason: finalMessage.stopReason,
        ...(usage ? { usage } : {}),
        ...formatMeta,
        aborted: false,
      };
    } catch (err) {
      const formatMeta = getFormatMeta();
      if (req.signal?.aborted) {
        return { text: null, reason: "aborted", ...formatMeta, aborted: true };
      }
      if (timeoutController.signal.aborted) {
        return {
          text: null,
          reason: `timeout_after_${String(timeoutMs)}ms`,
          ...formatMeta,
          aborted: false,
        };
      }
      const reason = err instanceof Error ? err.message : "unknown_error";
      if (canDowngrade(reason)) {
        return await runAttempt("text", true);
      }
      return { text: null, reason, ...formatMeta, aborted: false };
    }
  };

  try {
    return await runAttempt(requestedFormat, false);
  } finally {
    clearTimeout(timeoutTimer);
  }
}
