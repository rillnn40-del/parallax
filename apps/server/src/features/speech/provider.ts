import { SPEECH_LIMITS } from "@parallax/shared";
import { AppError } from "../../lib/errors.ts";
import { readRequestBytesWithLimit } from "../../lib/http-transfer.ts";
import { outboundFetch, raceWithAbort } from "../../lib/outbound.ts";
import type { ProviderServiceDeps, ProviderSecretRecord } from "../providers/service.ts";

const invalid = () => new AppError(502, "SPEECH_AUDIO_INVALID", "语音服务返回的音频损坏或格式不支持。");

function normalizeDeclaredMime(contentType: string | undefined): "audio/mpeg" | "audio/wav" | "audio/ogg" | "sniff" | null {
  if (!contentType || contentType === "application/octet-stream" || contentType === "binary/octet-stream") {
    return "sniff";
  }
  if (contentType === "audio/mpeg" || contentType === "audio/mp3") return "audio/mpeg";
  if (contentType === "audio/wav" || contentType === "audio/x-wav" || contentType === "audio/wave") return "audio/wav";
  if (contentType === "audio/ogg") return "audio/ogg";
  return null;
}

function detectContainerMime(container: string): "audio/mpeg" | "audio/wav" | "audio/ogg" | null {
  if (container === "MPEG") return "audio/mpeg";
  if (container === "WAVE") return "audio/wav";
  if (container === "Ogg") return "audio/ogg";
  return null;
}

async function readSanitizedErrorDetail(res: Response, apiKey: string): Promise<string> {
  try {
    const bytes = await readRequestBytesWithLimit(res, 2048, "error-snippet");
    let text = new TextDecoder().decode(bytes).replace(/\s+/g, " ").trim();
    if (apiKey) text = text.split(apiKey).join("[REDACTED]");
    return text.slice(0, 240);
  } catch {
    await res.body?.cancel();
    return "";
  }
}

async function audioResponse(
  res: Response,
  signal: AbortSignal,
  meta: { modelId: string; voice: string; apiKey: string },
) {
  const type = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const declared = normalizeDeclaredMime(type);
  if (!res.ok || !declared) {
    if (res.status === 408 || res.status >= 500) {
      await res.body?.cancel();
      throw new Error("Speech request unconfirmed");
    }
    if (!res.ok) {
      const detail = await readSanitizedErrorDetail(res, meta.apiKey);
      console.warn("[speech] upstream rejected", {
        status: res.status,
        model: meta.modelId,
        voice: meta.voice,
        ...(detail ? { detail } : {}),
      });
      if (res.status === 401 || res.status === 403) {
        throw new AppError(502, "SPEECH_REJECTED", "语音服务鉴权失败，请检查模型连接的 API Key。");
      }
      if (res.status === 404) {
        throw new AppError(502, "SPEECH_REJECTED", "语音服务接口或模型不存在，请检查端点地址和模型名称。");
      }
      throw new AppError(
        502,
        "SPEECH_REJECTED",
        `语音服务拒绝了请求（HTTP ${String(res.status)}），请检查模型、音色和连接设置。`,
      );
    }
    await res.body?.cancel();
    console.warn("[speech] rejected unsupported content-type", { status: res.status, contentType: type ?? "(none)" });
    throw invalid();
  }
  const bytes = await raceWithAbort(readRequestBytesWithLimit(res, SPEECH_LIMITS.maxBytes, "音频超过 16 MiB。"), signal);
  try {
    const { parseBuffer } = await import("music-metadata");
    const { format } = await parseBuffer(bytes, undefined, { skipCovers: true, duration: true });
    const container = format.container ?? "";
    const detected = detectContainerMime(container);
    if (!detected || (declared !== "sniff" && declared !== detected) ||
      !format.sampleRate || !format.numberOfChannels) {
      console.warn("[speech] audio metadata mismatch", {
        declared,
        container,
        sampleRate: format.sampleRate ?? null,
        channels: format.numberOfChannels ?? null,
        bytes: bytes.length,
      });
      throw invalid();
    }
    let durationMs: number;
    if (format.duration !== undefined) {
      if (!Number.isFinite(format.duration) || format.duration <= 0 || format.duration > 900) {
        console.warn("[speech] audio duration out of range", { container, duration: format.duration, bytes: bytes.length });
        throw invalid();
      }
      durationMs = Math.max(1, Math.round(format.duration * 1000));
    } else {
      // Streaming MP3 chunks may omit Xing/VBRI headers; estimate conservatively from byte length.
      durationMs = Math.min(900_000, Math.max(1000, Math.round((bytes.length / 16_000) * 1000)));
    }
    return { bytes, mime: detected, durationMs };
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.warn("[speech] failed to parse audio buffer", { declared, bytes: bytes.length });
    throw invalid();
  }
}

export async function synthesize(deps: ProviderServiceDeps,
  slot: { provider: ProviderSecretRecord; modelId: string },
  request: { voice: string; speed: number; text: string; id: string }, signal: AbortSignal) {
  const { provider, modelId } = slot;
  const base = provider.baseUrl.replace(/\/+$/, "");
  const endpoint = base.endsWith("/v1") ? base + "/audio/speech" : base + "/v1/audio/speech";
  const response = await raceWithAbort(outboundFetch(endpoint, {
    fetchImpl: deps.fetchImpl, lookupFn: deps.lookupFn, useOutboundProxy: provider.useOutboundProxy,
    signal, timeoutMs: SPEECH_LIMITS.timeoutMs, method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": request.id,
      ...(provider.apiKey ? { Authorization: "Bearer " + provider.apiKey } : {}) },
    body: JSON.stringify({ model: modelId, voice: request.voice, speed: request.speed,
      input: request.text, response_format: "mp3" }),
  }), signal);
  return audioResponse(response, signal, { modelId, voice: request.voice, apiKey: provider.apiKey });
}
