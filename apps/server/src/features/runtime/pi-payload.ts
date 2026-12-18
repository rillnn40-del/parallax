import { type Api, type Model, type SimpleStreamOptions, type ThinkingBudgets, type ThinkingLevel, clampThinkingLevel } from "@earendil-works/pi-ai";
import { type ReasoningEffort, type SessionSamplingParams, mapThinkingBudgetToReasoningEffort } from "@parallax/shared";

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isExplicitActiveReasoning(
  effort: ReasoningEffort | undefined,
): effort is Exclude<ReasoningEffort, "auto" | "off"> {
  return effort !== undefined && effort !== "auto" && effort !== "off";
}

export function normalizeThinkingBudgetTokens(
  raw: number | undefined,
): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return undefined;
  }
  return Math.max(0, Math.floor(raw));
}

function getGeminiMajorVersion(modelId: string): number | undefined {
  const match = modelId.toLowerCase().match(/gemini(?:-live)?-(\d+)/);
  if (!match?.[1]) {
    return undefined;
  }
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Mirrors `@earendil-works/pi-ai`'s `usesGoogleThinkingLevel`:
 * Gemini 3+, Gemini 4+, `gemini-flash*-latest`, and Gemma 4
 * use discrete `thinkingLevel` enums and reject `thinkingBudget` (HTTP 400).
 */
export function isGoogleThinkingLevelModel(modelId: string): boolean {
  const id = modelId.trim().toLowerCase();
  if (id.length === 0) {
    return false;
  }
  return (
    /gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id) ||
    (getGeminiMajorVersion(id) ?? 0) >= 4 ||
    id === "gemini-flash-latest" ||
    id === "gemini-flash-lite-latest" ||
    /gemma-?4/.test(id)
  );
}

/**
 * Builds a uniform `pi-ai` `ThinkingBudgets` table when a positive explicit numeric
 * `thinkingBudgetTokens` is configured (`0` / `undefined` returns `undefined`).
 */
export function buildPiThinkingBudgets(
  budgetTokens: number | undefined,
): ThinkingBudgets | undefined {
  const normalized = normalizeThinkingBudgetTokens(budgetTokens);
  if (normalized === undefined || normalized <= 0) {
    return undefined;
  }
  return {
    minimal: normalized,
    low: normalized,
    medium: normalized,
    high: normalized,
  };
}

const THINKING_BUDGET_REJECTION_RE =
  /thinking[_-]?budget|thinking_token_budget|budget_tokens|thinkingconfig|thinking_level|reasoning\.max_tokens|unknown\s+(?:field|param(?:eter)?|property|argument)|unrecognized\s+(?:field|param(?:eter)?|request\s+argument)|extra[_ ]inputs|additional\s+properties|not\s+supported/i;
const NON_BUDGET_ERROR_RE =
  /api[_ ]?key|unauthorized|permission|forbidden|quota|rate[_ ]?limit|billing|balance|insufficient|safety|blocked|context[_ ]?(?:length|window)|maximum\s+context|too\s+long/i;

/**
 * Isolates HTTP 400/422 upstream payload rejections caused by unsupported explicit
 * `thinkingBudgetTokens` fields so `TurnRunner` can safely fail open once without
 * masking auth, quota, billing, safety, or context-length errors (`v0.2.5 P1`).
 */
export function isThinkingBudgetRejectionError(
  httpStatus: number | null,
  errorMessage: string | null,
): boolean {
  if (!errorMessage || errorMessage.trim().length === 0) {
    return false;
  }
  const has400Or422 =
    httpStatus === 400 ||
    httpStatus === 422 ||
    (httpStatus === null && /\b(?:400|422)\b/.test(errorMessage));
  if (!has400Or422) {
    return false;
  }
  if (NON_BUDGET_ERROR_RE.test(errorMessage)) {
    return false;
  }
  return THINKING_BUDGET_REJECTION_RE.test(errorMessage);
}

export function resolvePiReasoningOption(
  model: Model<Api>,
  effort: ReasoningEffort | undefined,
  thinkingBudgetTokens?: number,
): ThinkingLevel | undefined {
  if (effort === "off") {
    return undefined;
  }
  if (!model.reasoning) {
    return undefined;
  }
  const normalizedBudget = normalizeThinkingBudgetTokens(thinkingBudgetTokens);
  let targetEffort: Exclude<ReasoningEffort, "auto" | "off"> | undefined;
  if (isExplicitActiveReasoning(effort)) {
    targetEffort = effort;
  } else if (normalizedBudget !== undefined) {
    if (normalizedBudget <= 0) {
      return undefined;
    }
    const derived = mapThinkingBudgetToReasoningEffort(normalizedBudget);
    targetEffort = derived === "off" ? undefined : derived;
  }
  if (!targetEffort) {
    return undefined;
  }
  const clamped = clampThinkingLevel(model, targetEffort);
  return clamped === "off" ? undefined : clamped;
}

export function buildSamplingOverrides(
  params: SessionSamplingParams,
): Record<string, unknown> | undefined {
  const extra: Record<string, unknown> = {};
  if (params.topP !== undefined) {
    extra["top_p"] = params.topP;
  }
  if (params.presencePenalty !== undefined) {
    extra["presence_penalty"] = params.presencePenalty;
  }
  if (params.frequencyPenalty !== undefined) {
    extra["frequency_penalty"] = params.frequencyPenalty;
  }
  return Object.keys(extra).length > 0 ? extra : undefined;
}

export type SingleTurnResponseFormat = "text" | "json_object";

export interface ProviderPayloadOptions {
  readonly responseFormat?: SingleTurnResponseFormat;
  readonly onResponseFormatApplied?: () => void;
  readonly getEffectiveReasoningEffort?: () => ReasoningEffort | undefined;
  readonly getEffectiveThinkingBudgetTokens?: () => number | undefined;
  readonly onThinkingBudgetApplied?: (
    appliedBudgetTokens: number,
    field: string,
  ) => void;
}

function hasDeclaredTools(
  payload: Record<string, unknown>,
  config?: Record<string, unknown>,
): boolean {
  const topTools = payload["tools"];
  if (Array.isArray(topTools) && topTools.length > 0) {
    return true;
  }
  const configTools = config?.["tools"];
  return Array.isArray(configTools) && configTools.length > 0;
}

/**
 * Builds an `onPayload` callback that:
 * - Maps `topP`, `presencePenalty`, and `frequencyPenalty` onto Google Gemini `config`.
 * - Maps `topP` onto Anthropic `top_p` (omitting unsupported `presence_penalty` / `frequency_penalty`,
 *   and respecting Anthropic's `top_p >= 0.95` constraint when extended thinking is active).
 * - Leaves explicit `"off"` disabled-thinking payloads intact, while removing forced-disable
 *   markers when `reasoningEffort` is `"auto"` or unset so the provider's own default applies.
 * - Safely injects `json_object` / `application/json` structured-output mode ONLY when no `tools`
 *   are attached to the payload (never emits `json_schema` `strict: true`).
 */
export function buildProviderOnPayload(
  samplingParams: SessionSamplingParams,
  payloadOptions?: ProviderPayloadOptions,
): NonNullable<SimpleStreamOptions["onPayload"]> {
  const wantsJsonObject = payloadOptions?.responseFormat === "json_object";

  return (payload, model) => {
    if (!isPlainRecord(payload)) {
      return undefined;
    }

    const effectiveReasoningEffort = payloadOptions?.getEffectiveReasoningEffort
      ? payloadOptions.getEffectiveReasoningEffort()
      : samplingParams.reasoningEffort;
    const rawEffectiveBudget = payloadOptions?.getEffectiveThinkingBudgetTokens
      ? payloadOptions.getEffectiveThinkingBudgetTokens()
      : samplingParams.thinkingBudgetTokens;
    const effectiveBudget = normalizeThinkingBudgetTokens(rawEffectiveBudget);
    const hasPositiveBudget =
      effectiveBudget !== undefined &&
      effectiveBudget > 0 &&
      effectiveReasoningEffort !== "off";
    const isExplicitBudgetDisable =
      effectiveBudget === 0 && !isExplicitActiveReasoning(effectiveReasoningEffort);
    const isAutoReasoning =
      (effectiveReasoningEffort === undefined ||
        effectiveReasoningEffort === "auto") &&
      effectiveBudget === undefined;

    if (model.api === "google-generative-ai") {
      const existingConfig = isPlainRecord(payload["config"])
        ? { ...payload["config"] }
        : {};
      let mutated = false;
      if (samplingParams.topP !== undefined) {
        existingConfig["topP"] = samplingParams.topP;
        mutated = true;
      }
      if (samplingParams.presencePenalty !== undefined) {
        existingConfig["presencePenalty"] = samplingParams.presencePenalty;
        mutated = true;
      }
      if (samplingParams.frequencyPenalty !== undefined) {
        existingConfig["frequencyPenalty"] = samplingParams.frequencyPenalty;
        mutated = true;
      }
      if (isAutoReasoning && "thinkingConfig" in existingConfig) {
        delete existingConfig["thinkingConfig"];
        mutated = true;
      } else if (!isExplicitBudgetDisable && hasPositiveBudget) {
        const existingThinking = isPlainRecord(existingConfig["thinkingConfig"])
          ? { ...existingConfig["thinkingConfig"] }
          : {};
        if (isGoogleThinkingLevelModel(model.id)) {
          // Gemini 3/4 strictly accept `thinkingLevel` and reject `thinkingBudget` (HTTP 400).
          if ("thinkingBudget" in existingThinking) {
            delete existingThinking["thinkingBudget"];
            existingConfig["thinkingConfig"] = existingThinking;
            mutated = true;
          }
        } else {
          // Gemini 2.5 uses numeric `thinkingBudget`; never emit both `thinkingLevel` and `thinkingBudget`.
          delete existingThinking["thinkingLevel"];
          existingThinking["includeThoughts"] = true;
          existingThinking["thinkingBudget"] = effectiveBudget;
          existingConfig["thinkingConfig"] = existingThinking;
          mutated = true;
          payloadOptions?.onThinkingBudgetApplied?.(
            effectiveBudget,
            "thinkingConfig.thinkingBudget",
          );
        }
      }
      if (wantsJsonObject && !hasDeclaredTools(payload, existingConfig)) {
        existingConfig["responseMimeType"] = "application/json";
        mutated = true;
        payloadOptions?.onResponseFormatApplied?.();
      }
      return mutated ? { ...payload, config: existingConfig } : undefined;
    }

    if (model.api === "anthropic-messages") {
      const next: Record<string, unknown> = { ...payload };
      let mutated = false;
      const thinkingBlock = isPlainRecord(next["thinking"])
        ? { ...next["thinking"] }
        : null;
      const thinkingType = thinkingBlock?.["type"];
      const thinkingActive =
        thinkingType === "enabled" || thinkingType === "adaptive";

      if (hasPositiveBudget && thinkingType === "enabled" && thinkingBlock) {
        const rawMaxTokens =
          typeof next["max_tokens"] === "number" &&
          Number.isFinite(next["max_tokens"])
            ? Math.floor(next["max_tokens"])
            : model.maxTokens;
        const clampedBudget =
          rawMaxTokens > 1_024
            ? Math.max(1_024, Math.min(effectiveBudget, rawMaxTokens - 1_024))
            : Math.max(1_024, effectiveBudget);
        if (thinkingBlock["budget_tokens"] !== clampedBudget) {
          thinkingBlock["budget_tokens"] = clampedBudget;
          next["thinking"] = thinkingBlock;
          mutated = true;
        }
        payloadOptions?.onThinkingBudgetApplied?.(
          clampedBudget,
          "thinking.budget_tokens",
        );
      }

      if (samplingParams.topP !== undefined) {
        // Anthropic rejects top_p < 0.95 when extended thinking is active, and
        // never accepts presence_penalty / frequency_penalty on Messages API.
        if (!thinkingActive || samplingParams.topP >= 0.95) {
          next["top_p"] = samplingParams.topP;
          mutated = true;
        }
      }
      if (isAutoReasoning && thinkingType === "disabled") {
        delete next["thinking"];
        mutated = true;
      }
      return mutated ? next : undefined;
    }

    if (model.api === "openai-completions") {
      const next: Record<string, unknown> = { ...payload };
      let mutated = false;
      if (isAutoReasoning) {
        const thinkingBlock = isPlainRecord(next["thinking"])
          ? next["thinking"]
          : null;
        if (
          thinkingBlock?.["type"] === "disabled" ||
          next["thinking"] === "none"
        ) {
          delete next["thinking"];
          mutated = true;
        }
        const reasoningBlock = isPlainRecord(next["reasoning"])
          ? next["reasoning"]
          : null;
        if (
          reasoningBlock?.["effort"] === "none" ||
          reasoningBlock?.["enabled"] === false
        ) {
          delete next["reasoning"];
          mutated = true;
        }
        if (next["reasoning_effort"] === "none") {
          delete next["reasoning_effort"];
          mutated = true;
        }
        if (next["enable_thinking"] === false) {
          delete next["enable_thinking"];
          mutated = true;
        }
        const chatTemplateKwargs = isPlainRecord(next["chat_template_kwargs"])
          ? next["chat_template_kwargs"]
          : null;
        if (chatTemplateKwargs?.["enable_thinking"] === false) {
          const restKwargs = { ...chatTemplateKwargs };
          delete restKwargs["enable_thinking"];
          if (Object.keys(restKwargs).length === 0) {
            delete next["chat_template_kwargs"];
          } else {
            next["chat_template_kwargs"] = restKwargs;
          }
          mutated = true;
        }
      } else if (!isExplicitBudgetDisable && hasPositiveBudget) {
        const ceilingCandidate =
          typeof next["max_completion_tokens"] === "number"
            ? next["max_completion_tokens"]
            : typeof next["max_tokens"] === "number"
              ? next["max_tokens"]
              : model.maxTokens;
        const clampedBudget =
          Number.isFinite(ceilingCandidate) && ceilingCandidate > 1
            ? Math.max(1, Math.min(effectiveBudget, Math.floor(ceilingCandidate) - 1))
            : effectiveBudget;
        if (typeof next["thinking_token_budget"] === "number") {
          payloadOptions?.onThinkingBudgetApplied?.(
            next["thinking_token_budget"],
            "thinking_token_budget",
          );
        } else if (typeof next["thinking_budget"] === "number") {
          payloadOptions?.onThinkingBudgetApplied?.(
            next["thinking_budget"],
            "thinking_budget",
          );
        } else if (isPlainRecord(next["reasoning"])) {
          const reasoningObj = { ...next["reasoning"] };
          if (reasoningObj["max_tokens"] !== clampedBudget) {
            reasoningObj["max_tokens"] = clampedBudget;
            next["reasoning"] = reasoningObj;
            mutated = true;
          }
          payloadOptions?.onThinkingBudgetApplied?.(
            clampedBudget,
            "reasoning.max_tokens",
          );
        } else {
          next["thinking_budget"] = clampedBudget;
          mutated = true;
          payloadOptions?.onThinkingBudgetApplied?.(
            clampedBudget,
            "thinking_budget",
          );
        }
      }
      if (wantsJsonObject && !hasDeclaredTools(next)) {
        next["response_format"] = { type: "json_object" };
        mutated = true;
        payloadOptions?.onResponseFormatApplied?.();
      }
      return mutated ? next : undefined;
    }

    return undefined;
  };
}
