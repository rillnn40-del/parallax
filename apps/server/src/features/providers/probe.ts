import { type ModelSlot, type ProbeKind, type ProbeProviderInput, type ProbeProviderResponse, type ProviderKind, getSlotUnsupportedReason } from "@parallax/shared";
import type { SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { isClientPayloadError, outboundFetch } from "../../lib/outbound.ts";
import { type ProviderServiceDeps, getProviderWithSecret, FAUX_CHAT_MODEL, FAUX_EMBED_MODEL, FAUX_IMAGE_MODEL } from "./service.ts";

const MAX_PROBE_RESPONSE_BYTES = 1_048_576;
const MAX_DISCOVERED_MODELS = 200;
const MODEL_LIST_UNSUPPORTED_STATUSES = new Set([404, 405, 501]);
const EMBEDDING_MODEL_NAME_RE =
  /(?:^|[/._-])(embed|embedding|embeddings|bge|e5|gte|m3e|nomic|mxbai)(?:$|[/._-])/i;

function extractModelsFromPayload(kind: ProviderKind, json: unknown): string[] {
  if (!json || typeof json !== "object") {
    return [];
  }
  const obj = json as Record<string, unknown>;
  if (kind === "google" && Array.isArray(obj["models"])) {
    return obj["models"]
      .map((item) => {
        if (item && typeof item === "object" && "name" in item) {
          const name = String((item as Record<string, unknown>)["name"] ?? "");
          return name.replace(/^models\//, "");
        }
        return "";
      })
      .filter((name) => name.length > 0)
      .slice(0, MAX_DISCOVERED_MODELS);
  }

  if (Array.isArray(obj["data"])) {
    return obj["data"]
      .map((item) => {
        if (item && typeof item === "object" && "id" in item) {
          return String((item as Record<string, unknown>)["id"] ?? "");
        }
        return "";
      })
      .filter((id) => id.length > 0)
      .slice(0, MAX_DISCOVERED_MODELS);
  }

  return [];
}

function buildProbeTarget(
  kind: ProviderKind,
  baseUrl: string,
  apiKey: string,
): { readonly url: string; readonly headers: Record<string, string> } {
  const cleanBase = baseUrl.trim().replace(/\/+$/, "");
  const headers: Record<string, string> = {
    Accept: "application/json",
  };

  if (kind === "anthropic") {
    if (apiKey) {
      headers["x-api-key"] = apiKey;
    }
    headers["anthropic-version"] = "2023-06-01";
    const url = cleanBase.endsWith("/v1")
      ? `${cleanBase}/models`
      : `${cleanBase}/v1/models`;
    return { url, headers };
  }

  if (kind === "google") {
    if (apiKey) {
      headers["x-goog-api-key"] = apiKey;
    }
    const url = `${cleanBase}/models?pageSize=100`;
    return { url, headers };
  }

  // OpenAI-compatible (DeepSeek, OpenAI, Ollama /v1, LM Studio, OpenRouter, vLLM)
  if (apiKey) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }
  const url = `${cleanBase}/models`;
  return { url, headers };
}

async function readBoundedProbeJson(
  res: Response,
  maxBytes: number,
): Promise<
  | { readonly status: "ok"; readonly data: unknown }
  | { readonly status: "too_large" }
  | { readonly status: "invalid_json" }
> {
  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredBytes = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      return { status: "too_large" };
    }
  }

  if (res.body === null) {
    return { status: "invalid_json" };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { status: "too_large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const text = new TextDecoder().decode(merged);
    return { status: "ok", data: JSON.parse(text) as unknown };
  } catch {
    return { status: "invalid_json" };
  }
}

function resolveFallbackProbeKind(
  db: SqliteDb,
  requestedKind: ProbeKind | undefined,
  modelId: string,
  providerId: string | undefined,
): "chat" | "embedding" {
  if (requestedKind === "embedding" || requestedKind === "chat") {
    return requestedKind;
  }
  if (EMBEDDING_MODEL_NAME_RE.test(modelId)) {
    return "embedding";
  }
  if (providerId) {
    const boundRows = db
      .prepare("SELECT slot FROM model_slot_bindings WHERE provider_id = ?")
      .all(providerId) as Array<{ slot: ModelSlot }>;
    const hasEmbedding = boundRows.some((r) => r.slot === "embedding");
    const hasText = boundRows.some(
      (r) =>
        r.slot === "chat" || r.slot === "director" || r.slot === "memory",
    );
    if (hasEmbedding && !hasText) {
      return "embedding";
    }
  }
  return "chat";
}

function buildFallbackProbeRequest(
  kind: ProviderKind,
  fallbackKind: "chat" | "embedding",
  baseUrl: string,
  apiKey: string,
  modelId: string,
): {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
} | null {
  const cleanBase = baseUrl.trim().replace(/\/+$/, "");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };

  if (kind === "anthropic") {
    if (fallbackKind === "embedding") {
      return null;
    }
    if (apiKey) {
      headers["x-api-key"] = apiKey;
    }
    headers["anthropic-version"] = "2023-06-01";
    const url = cleanBase.endsWith("/v1")
      ? `${cleanBase}/messages`
      : `${cleanBase}/v1/messages`;
    return {
      url,
      headers,
      body: JSON.stringify({
        model: modelId,
        max_tokens: 1,
        messages: [{ role: "user", content: "ping" }],
      }),
    };
  }

  if (kind === "google") {
    if (apiKey) {
      headers["x-goog-api-key"] = apiKey;
    }
    const normalizedModel = modelId.replace(/^models\//, "");
    if (fallbackKind === "embedding") {
      return {
        url: `${cleanBase}/models/${encodeURIComponent(normalizedModel)}:embedContent`,
        headers,
        body: JSON.stringify({
          model: `models/${normalizedModel}`,
          content: { parts: [{ text: "ping" }] },
          taskType: "RETRIEVAL_QUERY",
        }),
      };
    }
    return {
      url: `${cleanBase}/models/${encodeURIComponent(normalizedModel)}:generateContent`,
      headers,
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "ping" }] }],
        generationConfig: { maxOutputTokens: 1 },
      }),
    };
  }

  if (apiKey) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }
  if (fallbackKind === "embedding") {
    return {
      url: `${cleanBase}/embeddings`,
      headers,
      body: JSON.stringify({
        model: modelId,
        input: "ping",
      }),
    };
  }
  return {
    url: `${cleanBase}/chat/completions`,
    headers,
    body: JSON.stringify({
      model: modelId,
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 1,
      stream: false,
    }),
  };
}

export async function probeProvider(
  deps: ProviderServiceDeps,
  input: ProbeProviderInput,
  signal?: AbortSignal,
): Promise<ProbeProviderResponse> {
  const startedAt = Date.now();
  let kind: ProviderKind;
  let baseUrl: string;
  let apiKey: string;
  let useOutboundProxy = false;
  let fallbackModelId = input.modelId?.trim() ?? "";

  if (input.providerId) {
    const saved = getProviderWithSecret(deps.db, input.providerId);
    if (!saved) {
      throw new AppError(404, "PROVIDER_NOT_FOUND", "Provider profile not found.");
    }
    const reusingSavedKey =
      input.apiKey === undefined && saved.apiKey.length > 0;
    if (reusingSavedKey) {
      if (input.kind !== undefined && input.kind !== saved.kind) {
        throw new AppError(
          400,
          "VALIDATION_FAILED",
          "Changing provider protocol requires providing an API key explicitly or saving the profile first.",
        );
      }
      if (input.baseUrl !== undefined) {
        let sameOrigin = false;
        try {
          const nextUrl = new URL(input.baseUrl);
          const savedUrl = new URL(saved.baseUrl);
          sameOrigin = nextUrl.origin === savedUrl.origin;
        } catch {
          sameOrigin = false;
        }
        if (!sameOrigin) {
          throw new AppError(
            400,
            "VALIDATION_FAILED",
            "Changing provider endpoint origin requires providing an API key explicitly or saving the profile first.",
          );
        }
      }
    }
    kind = input.kind ?? saved.kind;
    baseUrl = input.baseUrl ?? saved.baseUrl;
    apiKey = input.apiKey !== undefined ? input.apiKey.trim() : saved.apiKey;
    useOutboundProxy = input.useOutboundProxy ?? saved.useOutboundProxy;
    if (fallbackModelId.length === 0) {
      fallbackModelId = saved.defaultModel.trim();
    }
  } else {
    if (!input.kind || !input.baseUrl) {
      throw new AppError(
        400,
        "VALIDATION_FAILED",
        "Either providerId or both kind and baseUrl must be provided.",
      );
    }
    kind = input.kind;
    baseUrl = input.baseUrl;
    apiKey = (input.apiKey ?? "").trim();
    useOutboundProxy = input.useOutboundProxy ?? false;
  }

  if (kind === "faux") {
    return {
      ok: true,
      latencyMs: Math.max(1, Date.now() - startedAt),
      statusCode: 200,
      models: [FAUX_CHAT_MODEL, FAUX_EMBED_MODEL, FAUX_IMAGE_MODEL],
      detail: "本地开发模拟引擎连接正常",
      serverNowMs: Date.now(),
    };
  }

  const target = buildProbeTarget(kind, baseUrl, apiKey);

  try {
    const res = await outboundFetch(target.url, {
      method: "GET",
      headers: target.headers,
      signal,
      timeoutMs: 8_000,
      fetchImpl: deps.fetchImpl,
      lookupFn: deps.lookupFn,
      useOutboundProxy,
    });

    const latencyMs = Math.max(1, Date.now() - startedAt);
    if (res.ok) {
      const bounded = await readBoundedProbeJson(res, MAX_PROBE_RESPONSE_BYTES);
      if (bounded.status === "too_large") {
        return {
          ok: false,
          latencyMs,
          statusCode: res.status,
          models: [],
          detail: "上游响应体超过 1 MiB 安全大小上限",
          serverNowMs: Date.now(),
        };
      }
      const models =
        bounded.status === "ok"
          ? extractModelsFromPayload(kind, bounded.data)
          : [];
      return {
        ok: true,
        latencyMs,
        statusCode: res.status,
        models,
        detail:
          models.length > 0
            ? `连接成功，发现 ${String(models.length)} 个可用模型`
            : "连接成功，接口响应正常",
        serverNowMs: Date.now(),
      };
    }

    await res.body?.cancel().catch(() => undefined);

    if (input.probeKind === "tts") {
      return { ok: false, latencyMs, statusCode: res.status, models: [],
        detail: "无法获取模型列表，未提交语音合成请求。", serverNowMs: Date.now() };
    }
    if (input.probeKind === "image") {
      return { ok: false, latencyMs, statusCode: res.status, models: [],
        detail: "无法获取模型列表，未提交收费绘图请求。", serverNowMs: Date.now() };
    }

    if (MODEL_LIST_UNSUPPORTED_STATUSES.has(res.status)) {
      if (fallbackModelId.length === 0) {
        return {
          ok: false,
          latencyMs,
          statusCode: res.status,
          models: [],
          detail: `上游不支持模型列表查询（HTTP ${String(res.status)}），请先填写默认模型标识后再测试连接`,
          serverNowMs: Date.now(),
        };
      }

      const fallbackKind = resolveFallbackProbeKind(
        deps.db,
        input.probeKind,
        fallbackModelId,
        input.providerId,
      );
      const stage2Req = buildFallbackProbeRequest(
        kind,
        fallbackKind,
        baseUrl,
        apiKey,
        fallbackModelId,
      );
      if (stage2Req === null) {
        return {
          ok: false,
          latencyMs,
          statusCode: res.status,
          models: [],
          detail:
            getSlotUnsupportedReason(kind, "embedding") ??
            "当前协议暂不支持该探测类型",
          serverNowMs: Date.now(),
        };
      }

      const stage2Res = await outboundFetch(stage2Req.url, {
        method: "POST",
        headers: stage2Req.headers,
        body: stage2Req.body,
        signal,
        timeoutMs: 8_000,
        fetchImpl: deps.fetchImpl,
        lookupFn: deps.lookupFn,
        useOutboundProxy,
      });
      const stage2LatencyMs = Math.max(1, Date.now() - startedAt);
      await stage2Res.body?.cancel().catch(() => undefined);

      if (stage2Res.ok) {
        return {
          ok: true,
          latencyMs: stage2LatencyMs,
          statusCode: stage2Res.status,
          models: [fallbackModelId],
          detail:
            fallbackKind === "embedding"
              ? `该端点不支持模型列表（HTTP ${String(res.status)}），已通过最小向量探测验证模型「${fallbackModelId}」可用`
              : `该端点不支持模型列表（HTTP ${String(res.status)}），已通过最小对话探测验证模型「${fallbackModelId}」可用`,
          serverNowMs: Date.now(),
        };
      }

      const stage2Detail =
        stage2Res.status === 401 || stage2Res.status === 403
          ? `鉴权失败（HTTP ${String(stage2Res.status)}），请检查密钥与权限`
          : isClientPayloadError(stage2Res.status)
            ? `降级探测失败：上游返回请求参数错误（HTTP ${String(stage2Res.status)}），请检查模型标识与协议类型`
            : `降级探测失败：上游服务响应异常（HTTP ${String(stage2Res.status)}）`;

      return {
        ok: false,
        latencyMs: stage2LatencyMs,
        statusCode: stage2Res.status,
        models: [],
        detail: stage2Detail,
        serverNowMs: Date.now(),
      };
    }

    const detail = isClientPayloadError(res.status)
      ? `上游返回请求参数错误（HTTP ${String(res.status)}），未触发线路冷却`
      : res.status === 401 || res.status === 403
        ? `鉴权失败（HTTP ${String(res.status)}），请检查密钥与权限`
        : `上游服务响应异常（HTTP ${String(res.status)}）`;

    return {
      ok: false,
      latencyMs,
      statusCode: res.status,
      models: [],
      detail,
      serverNowMs: Date.now(),
    };
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const reason =
      err instanceof Error ? err.message : "网络连接失败或已超时";
    return {
      ok: false,
      latencyMs,
      statusCode: null,
      models: [],
      detail: `探测失败：${reason}`,
      serverNowMs: Date.now(),
    };
  }
}
