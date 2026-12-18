import { SPEECH_LIMITS, type SpeechJob, type StartSpeech } from "@parallax/shared";
import { assertApiOk, readApiJson } from "../../../lib/api.ts";

const root = "/api/media/jobs/speech";

// On a trusted LAN over HTTP, randomUUID may be unavailable.
export function requestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
}

function cancel(url: string) {
  void fetch(url, { method: "DELETE", keepalive: true }).catch(() => undefined);
}

function waitForPoll(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, 400);
    function abort() {
      window.clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

export async function requestAudio(input: StartSpeech, stop: AbortSignal) {
  const signal = AbortSignal.any([stop, AbortSignal.timeout(SPEECH_LIMITS.timeoutMs + 5000)]);
  const query = new URLSearchParams(input.kind === "preview"
    ? { characterId: input.characterId } : { sessionId: input.sessionId });
  // Let the submit finish after Stop so we can cancel the newly assigned job.
  let job = await readApiJson<SpeechJob>(await fetch(root, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input), signal: AbortSignal.timeout(15_000),
  }));
  const path = root + "/" + encodeURIComponent(job.id);
  const status = path + "?" + query.toString();
  const owned = !job.cached;
  const abort = () => {
    if (owned && job.status === "running") cancel(status);
  };
  if (signal.aborted) abort();
  signal.throwIfAborted();
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (job.status === "running") {
      await waitForPoll(signal);
      job = await readApiJson<SpeechJob>(await fetch(status, { signal }));
    }
  } finally {
    signal.removeEventListener("abort", abort);
    if (!signal.aborted) abort();
  }
  if (job.status !== "succeeded") return { error: job.error ?? "合成失败，请检查语音服务。" };
  const response = await fetch(path + "/audio?" + query.toString(), { signal });
  await assertApiOk(response);
  return { blob: await response.blob() };
}
