import { STATUS_CODES } from "node:http";
import type { Usage } from "@earendil-works/pi-ai";
import { estimateTokens } from "../prompts/token-budget.ts";
import { type WirePrefixDiagnosticsStore, computeWirePrefixHash } from "../prompts/prefix-diagnostics.ts";
import type { ProviderSecretRecord } from "../providers/service.ts";
import type { TurnMode } from "./turn-input.ts";

interface TurnDiagnosticContext {
  readonly sessionId: string;
  readonly mode: TurnMode;
  readonly provider: ProviderSecretRecord;
  readonly modelId: string;
}

const LOG_ERROR_MESSAGE_MAX_CHARS = 240;

// Errors after an external call may echo whole requests, not just keys. Extract
// a bounded category instead of forwarding any untrusted free-form substring.
const upstreamCauses: [RegExp, string][] = [
  [/unsupported tools?|tools? (?:are )?not supported|does not support tools/i, "unsupported tools"],
  [/tool[_ -]?call|tool[_ -]?result|tool_choice/i, "invalid tool exchange"],
  [/context[_ -]?(?:window|length)|too many tokens|maximum tokens/i, "context limit exceeded"],
  [/rate[_ -]?limit|too many requests/i, "rate limit"],
  [/quota|insufficient balance/i, "quota exceeded"],
  [/unauthori[sz]ed|authentication|invalid api key/i, "authentication failed"],
  [/timeout|timed out/i, "request timeout"],
  [/ECONNRESET|socket|fetch failed|network/i, "network failure"],
  [/invalid[_ -]?(?:argument|request|schema)/i, "invalid request"],
];

export class PostMcpFailure extends Error {
  readonly diagnostic: string;
  readonly httpStatus: number | null;

  constructor(error: unknown, httpStatus: number | null) {
    super("外部工具请求后，对话模型响应失败。请先核对执行记录。");
    this.httpStatus = httpStatus;
    const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    const sample = raw.slice(0, 512);
    const cause = upstreamCauses.find(([pattern]) => pattern.test(sample))?.[1];
    const status = httpStatus && httpStatus >= 400 ? STATUS_CODES[httpStatus] : undefined;
    this.diagnostic = "post-MCP: " + (cause ?? status ?? "upstream failure");
  }
}

type MainTurnDiagnosticOutcome =
  | "compile_error"
  | "compile_aborted"
  | "upstream_error"
  | "timeout"
  | "aborted"
  | "superseded";

function sanitizeLogErrorText(
  raw: string | null | undefined,
  apiKey?: string,
): string | null {
  if (!raw) {
    return null;
  }
  let text = raw.replace(/[\r\n\t]+/g, " ").trim();
  if (text.length === 0) {
    return null;
  }
  const trimmedKey = apiKey?.trim() ?? "";
  if (trimmedKey.length >= 4) {
    text = text.split(trimmedKey).join("[REDACTED]");
    const encodedKey = encodeURIComponent(trimmedKey);
    if (encodedKey !== trimmedKey) {
      text = text.split(encodedKey).join("[REDACTED]");
    }
  }
  text = text
    .replace(/(https?:\/\/)[^/\s@]+:[^/\s@]+@/gi, "$1[REDACTED]@")
    .replace(
      /\b((?:Proxy-)?Authorization)\s*[:=]\s*(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi,
      "$1: $2 [REDACTED]",
    )
    .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/\bAIza[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]")
    .replace(
      /([?&](?:api[_-]?key|key|access[_-]?token|token|client[_-]?secret|secret)=)[^&\s]+/gi,
      "$1[REDACTED]",
    )
    .replace(
      /(["']?(?:x-(?:goog-)?api-key|api[_-]?key|apikey|(?:proxy-)?authorization|access[_-]?token|client[_-]?secret)["']?\s*[:=]\s*["']?)[^\s,;}"']+/gi,
      "$1[REDACTED]",
    );
  if (text.length > LOG_ERROR_MESSAGE_MAX_CHARS) {
    return `${text.slice(0, LOG_ERROR_MESSAGE_MAX_CHARS - 1)}…`;
  }
  return text;
}

export function createMainTurnOutcomeLogger(ctx: TurnDiagnosticContext & {
  readonly turnId: string;
  readonly startedAtMs: number;
}) {
  return (details: {
    readonly outcome: MainTurnDiagnosticOutcome;
    readonly errorCode?: string | null;
    readonly httpStatus?: number | null;
    readonly timeoutKind?: "connect" | "idle" | "deadline" | null;
    readonly abortedByClient?: boolean;
    readonly partialPersisted?: boolean;
    readonly userNodeRolledBack?: boolean;
    readonly visibleChars?: number;
    readonly thinkingChars?: number;
    readonly message?: string | null;
  }): void => {
    const record = JSON.stringify({
      component: "turn-runner",
      operation: "stream_outcome",
      sessionId: ctx.sessionId,
      turnId: ctx.turnId,
      mode: ctx.mode,
      providerId: ctx.provider.id,
      providerKind: ctx.provider.kind,
      modelId: ctx.modelId.trim() || ctx.provider.defaultModel.trim(),
      outcome: details.outcome,
      errorCode: details.errorCode ?? null,
      httpStatus: details.httpStatus ?? null,
      timeoutKind: details.timeoutKind ?? null,
      elapsedMs: Math.max(0, Math.round(Date.now() - ctx.startedAtMs)),
      abortedByClient: details.abortedByClient ?? false,
      partialPersisted: details.partialPersisted ?? false,
      userNodeRolledBack: details.userNodeRolledBack ?? false,
      visibleChars: details.visibleChars ?? 0,
      thinkingChars: details.thinkingChars ?? 0,
      message: sanitizeLogErrorText(details.message, ctx.provider.apiKey),
    });
    process.stderr.write(`[parallax-server] warning: ${record}\n`);
  };
}

export function logEmptyProseRetryFallback(
  provider: ProviderSecretRecord,
  modelId: string,
  reason: "timeout" | "upstream_error",
): void {
  const record = JSON.stringify({
    component: "turn-runner",
    operation: "empty_prose_retry",
    providerId: provider.id,
    providerKind: provider.kind,
    modelId: modelId.trim() || provider.defaultModel.trim(),
    reason,
  });
  process.stderr.write(`[parallax-server] warning: ${record}\n`);
}

export function logThinkingBudgetDowngrade(args: TurnDiagnosticContext & {
  readonly httpStatus: number | null;
  readonly requestedBudgetTokens: number;
  readonly appliedField: string;
  readonly fallbackEffort: string;
  readonly message: string | null;
}): void {
  const record = JSON.stringify({
    component: "turn-runner",
    operation: "thinking_budget_downgrade",
    sessionId: args.sessionId,
    mode: args.mode,
    providerId: args.provider.id,
    providerKind: args.provider.kind,
    modelId: args.modelId.trim() || args.provider.defaultModel.trim(),
    httpStatus: args.httpStatus,
    requestedBudgetTokens: args.requestedBudgetTokens,
    appliedField: args.appliedField,
    fallbackEffort: args.fallbackEffort,
    reason: "unsupported_thinking_budget",
    message: sanitizeLogErrorText(args.message, args.provider.apiKey),
  });
  process.stderr.write(`[parallax-server] warning: ${record}\n`);
}

export function recordTurnPrefix(
  store: WirePrefixDiagnosticsStore | undefined,
  { sessionId, mode, provider, modelId }: TurnDiagnosticContext,
  wirePrefixText: string,
): string {
  if (mode === "impersonate" || !store) return computeWirePrefixHash(wirePrefixText);
  const diag = store.record(sessionId, {
    prefixText: wirePrefixText,
    mode,
    providerId: provider.id,
    modelId: modelId.trim() || provider.defaultModel.trim(),
    redactSecret: provider.apiKey,
  });
  if (diag.matched === false) {
    const record = JSON.stringify({
      component: "turn-runner",
      operation: "wire_prefix_diverged",
      sessionId,
      mode,
      providerId: provider.id,
      modelId: modelId.trim() || provider.defaultModel.trim(),
      previousHash: diag.previous?.hash ?? null,
      latestHash: diag.latest.hash,
      firstDiffOffset: diag.firstDiffOffset,
      charLength: diag.latest.charLength,
      comparisonTruncated: diag.comparisonTruncated,
    });
    process.stderr.write(`[parallax-server] info: ${record}\n`);
  }
  return diag.latest.hash;
}

export function logToolsDowngrade(
  { sessionId, mode, provider, modelId }: TurnDiagnosticContext,
  lastHttpStatus: number | null,
  errorMessage: string | null,
): void {
  const rawMsg = (errorMessage ?? "").slice(0, 240);
  const safeMsg =
    provider.apiKey.length > 0
      ? rawMsg.split(provider.apiKey).join("[REDACTED]")
      : rawMsg;
  const record = JSON.stringify({
    component: "turn-runner",
    operation: "tools_unsupported_downgrade",
    sessionId,
    mode,
    providerId: provider.id,
    modelId: modelId.trim() || provider.defaultModel.trim(),
    httpStatus: lastHttpStatus,
    message: safeMsg,
  });
  process.stderr.write(`[parallax-server] warn: ${record}\n`);
}

export function checkReasoningAccounting(args: {
  readonly sessionId: string;
  readonly modelId: string;
  readonly usage: Usage;
  readonly visibleText: string;
  readonly stepPromptTokens: number;
  readonly stepReasoningTokens: number;
  readonly stepOutputTokens: number;
}): void {
  const {
    sessionId, modelId, usage, visibleText,
    stepPromptTokens, stepReasoningTokens, stepOutputTokens,
  } = args;
  if (
    stepOutputTokens === usage.output &&
    usage.output > stepReasoningTokens * 2 &&
    visibleText.trim().length > 0
  ) {
    const estVis = estimateTokens(visibleText.trim(), 1.0);
    if (
      usage.output - stepReasoningTokens > Math.max(120, Math.round(estVis * 1.8)) &&
      usage.output - stepReasoningTokens * 2 >= Math.round(estVis * 0.5)
    ) {
      const record = JSON.stringify({
        component: "turn-runner",
        operation: "usage_reasoning_accounting",
        sessionId,
        modelId,
        stepPromptTokens,
        rawOutputTokens: usage.output,
        reasoningTokens: stepReasoningTokens,
        totalTokens: usage.totalTokens,
        estVisibleTokens: estVis,
      });
      process.stderr.write(`[parallax-server] info: ${record}\n`);
    }
  }
}
