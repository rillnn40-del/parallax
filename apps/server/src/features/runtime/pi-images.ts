import { IMAGE_LIMITS, isImageMime, type ImageAttachment } from "@parallax/shared";
import { readRequestBytesWithLimit } from "../../lib/http-transfer.ts";
import { AppError } from "../../lib/errors.ts";
import { dispatchOutboundHttpRequest, raceWithAbort } from "../../lib/outbound.ts";
import type { ProviderServiceDeps, ProviderSecretRecord } from "../providers/service.ts";

// Pi 1.8's registered image APIs target OpenRouter. Use the host's guarded
// dispatcher for the OpenAI Images endpoint, retaining the existing slot.
export interface ImageTarget { provider: ProviderSecretRecord; modelId: string }
export const invalidImage = () => new AppError(502, "INVALID_IMAGE_RESULT", "图片服务未返回可验证的图片。");

export function base64Image(raw: string) {
  if (!raw || raw.length > Math.ceil(IMAGE_LIMITS.bytes / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw invalidImage();
  const bytes = Buffer.from(raw, "base64");
  if (!bytes.length || bytes.length > IMAGE_LIMITS.bytes || bytes.toString("base64") !== raw) throw invalidImage();
  return bytes;
}

export async function generateImage(deps: ProviderServiceDeps, target: ImageTarget, prompt: string,
  executionId: string, signal: AbortSignal, reference?: { data: Buffer; mime: ImageAttachment["mime"] }) {
  const { provider, modelId } = target;
  const endpoint = provider.baseUrl.replace(/\/+$/, "") + (reference ? "/images/edits" : "/images/generations");
  const headers: Record<string, string> = { "Idempotency-Key": executionId };
  if (provider.apiKey) headers.Authorization = "Bearer " + provider.apiKey;
  let body: RequestInit["body"];
  if (reference) {
    const form = new FormData();
    form.set("model", modelId);
    form.set("prompt", prompt);
    form.set("image", new Blob([new Uint8Array(reference.data)], { type: reference.mime }), "input." + reference.mime.slice(6));
    const encoded = new Response(form);
    headers["Content-Type"] = encoded.headers.get("content-type")!;
    body = new Uint8Array(await encoded.arrayBuffer());
  } else {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify({ model: modelId, prompt, n: 1 });
  }
  signal.throwIfAborted();
  const request = (input: string, init: RequestInit) => raceWithAbort(dispatchOutboundHttpRequest({
    input, init: { ...init, signal }, fetchImpl: deps.fetchImpl,
    lookupFn: deps.lookupFn, useOutboundProxy: provider.useOutboundProxy,
  }), signal);
  const res = await request(endpoint, { method: "POST", headers, body });
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status === 408 || res.status >= 500) throw new Error("Unconfirmed image request");
    throw invalidImage();
  }
  const type = res.headers.get("content-type")?.split(";")[0]?.trim();
  if (type !== "application/json") {
    await res.body?.cancel();
    throw invalidImage();
  }
  const bytes = await raceWithAbort(readRequestBytesWithLimit(res, 12 * 1024 * 1024, "图片响应超出限制。"), signal);
  let value: unknown;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw invalidImage(); }
  if (!value || typeof value !== "object" || !("data" in value) || !Array.isArray(value.data) || value.data.length !== 1) throw invalidImage();
  const item: unknown = value.data[0];
  if (!item || typeof item !== "object") throw invalidImage();
  if ("b64_json" in item && typeof item.b64_json === "string") return { bytes: base64Image(item.b64_json), mime: undefined };
  if (!("url" in item) || typeof item.url !== "string" || item.url.length > 8192) throw invalidImage();
  const url = URL.parse(item.url);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash) throw invalidImage();
  // Do not forward the credential or the idempotency key to the download host.
  const download = await request(url.href, { method: "GET" });
  const mime = download.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
  if (!download.ok || !isImageMime(mime)) {
    await download.body?.cancel();
    throw invalidImage();
  }
  return { bytes: await raceWithAbort(readRequestBytesWithLimit(download, IMAGE_LIMITS.bytes, "图片超过限制。"), signal), mime };
}
