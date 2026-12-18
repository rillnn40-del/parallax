import { randomBytes } from "node:crypto";
import { SPEECH_LIMITS, SPEECH_SAMPLE, type SpeechJob, type StartSpeech } from "@parallax/shared";
import { type SqliteDb, runImmediateTransaction } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import type { TaskTracker } from "../../lib/task-tracker.ts";
import { boundProviderSecretMatcher, resolveSlotProvider, type ProviderServiceDeps } from "../providers/service.ts";
import { ACTIVE_PATH_CTE } from "../sessions/branches.ts";
import { voiceSettings } from "./preferences.ts";
import { speechText } from "./projection.ts";
import { synthesize } from "./provider.ts";
import { digest } from "../media/files.ts";
import { createSpeechStore, unavailable } from "./store.ts";

interface Source {
  characterId: string; character: string; user: string; general: number;
  leaf: string; content: string; version: number;
}
interface Row {
  id: string; status: SpeechJob["status"]; session_id: string | null; character_id: string;
  node_id: string | null; node_version: number | null; source_hash: string;
  mime: string | null; bytes: number | null; sha256: string | null; error: string | null;
}
export interface Scope { sessionId?: string; characterId?: string }

const missing = () => new AppError(404, "SPEECH_NOT_FOUND", "朗读目标已失效或不属于当前分支。");
const stale = () => new AppError(409, "SPEECH_STALE", "消息或声音设置已变化，请重新选择朗读。");
const uncertain = "合成结果未知，服务可能已经收费，请先核对记录。";
const dto = (row: Row, cached = false): SpeechJob => ({
  id: row.id, status: row.status, cached, ...(row.error ? { error: row.error } : {}),
});

function message(db: SqliteDb, sessionId: string, nodeId: string) {
  const source = db.prepare(`${ACTIVE_PATH_CTE}
    SELECT n.content,n.version,s.active_leaf_id leaf,c.id characterId,c.name character,
      coalesce(p.name,'旅人') user,c.is_neutral general
    FROM path JOIN message_nodes n ON path.id=n.id JOIN sessions s ON s.id=n.session_id
    JOIN characters c ON c.id=s.character_id LEFT JOIN user_personas p ON p.id=s.persona_id
    WHERE n.session_id=? AND n.id=? AND n.role='assistant' AND EXISTS(SELECT 1 FROM path WHERE parent IS NULL)`)
    .get(sessionId, sessionId, sessionId, nodeId) as Source | undefined;
  if (!source) throw missing();
  return source;
}

export function createSpeechJobs(deps: ProviderServiceDeps, tracker: TaskTracker) {
  const { db } = deps;
  const store = createSpeechStore(db);
  const pending = new Map<string, AbortController>();
  const offers = new Map<string, { nodeId: string; stamp: string; expires: number }>();
  let closing = false;
  db.prepare("UPDATE speech_jobs SET status='unknown',error=? WHERE status='running'").run(uncertain);
  store.sweep(true);

  function offerStamp(sessionId: string, nodeId: string) {
    const row = db.prepare(`SELECT p.version,s.branch_revision,b.provider_id,b.model_id,b.updated_at_ms,
      v.base_url,v.default_model,v.use_outbound_proxy,v.version provider_version
      FROM sessions s JOIN speech_preferences p ON p.character_id=s.character_id
      JOIN model_slot_bindings b ON b.slot='tts' JOIN provider_profiles v ON v.id=b.provider_id
      WHERE s.id=? AND s.active_leaf_id=? AND p.auto=1 AND s.assistant_profile<>'general'`)
      .get(sessionId, nodeId);
    return row ? digest(JSON.stringify(row)) : null;
  }

  function offer(sessionId: string, nodeId: string) {
    // A one-shot indication, never a dispatch. No eligibility survives restart.
    try {
      const stamp = offerStamp(sessionId, nodeId);
      offers.delete(sessionId);
      if (!stamp || closing) return false;
      if (offers.size >= 128) offers.delete(offers.keys().next().value!);
      offers.set(sessionId, { nodeId, stamp, expires: Date.now() + 60_000 });
      return true;
    } catch { return false; }
  }

  function authorized(id: string, scope: Scope) {
    const row = db.prepare("SELECT * FROM speech_jobs WHERE id=?").get(id) as Row | undefined;
    if (!row) throw missing();
    if (row.node_id && row.session_id) {
      if (scope.sessionId !== row.session_id) throw missing();
      const node = message(db, row.session_id, row.node_id);
      if (digest(node.content) !== row.source_hash) throw missing();
    } else if (scope.characterId !== row.character_id || scope.sessionId) throw missing();
    return row;
  }

  function fail(id: string, status: SpeechJob["status"], error: string) {
    db.prepare("UPDATE speech_jobs SET status=?,error=? WHERE id=? AND status='running'").run(status, error, id);
  }

  async function perform(slot: NonNullable<ReturnType<typeof resolveSlotProvider>>, scope: Scope,
    request: { id: string; text: string; voice: string; speed: number }, controller: AbortController) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(SPEECH_LIMITS.timeoutMs)]);
    const { id } = request;
    let stored = false;
    try {
      const { bytes, mime, durationMs } = await synthesize(deps, slot, request, signal);
      signal.throwIfAborted();
      authorized(id, scope);
      await store.save(id, bytes);
      signal.throwIfAborted();
      const current = authorized(id, scope);
      const hash = digest(bytes);
      stored = runImmediateTransaction(db, conn => {
        const changed = conn.prepare(`UPDATE speech_jobs SET status='succeeded',bytes=?,sha256=?,mime=?
          WHERE id=? AND status='running'`).run(bytes.length, hash, mime, id);
        if (!changed.changes) return false;
        conn.prepare(`INSERT INTO speech_usage(job_id, character_id, session_id, duration_ms, created_at_ms)
          VALUES(?,?,?,?,?)`).run(id, current.character_id, current.session_id, durationMs, Date.now());
        return true;
      });
    } catch (error) {
      if (signal.aborted || !(error instanceof AppError)) fail(id, "unknown", uncertain);
      else fail(id, "failed", error.code.startsWith("SPEECH_") || error.code === "PAYLOAD_TOO_LARGE"
        ? error.message : "语音服务不可用，请检查连接和音频格式。");
    } finally {
      if (!stored) store.remove(id);
      pending.delete(id);
    }
  }

  function start(input: StartSpeech): SpeechJob {
    if (closing) throw stale();
    const slot = resolveSlotProvider(db, "tts");
    if (!slot || slot.provider.kind !== "openai-compatible" || !slot.modelId.trim()) {
      throw new AppError(400, "SPEECH_NOT_CONFIGURED", "请先在「模型连接 → 语音合成」绑定兼容端点和模型。");
    }
    const source = input.kind === "preview" ? null : message(db, input.sessionId, input.nodeId);
    const characterId = input.kind === "preview" ? input.characterId : source!.characterId;
    const rawPrefs = voiceSettings(db, characterId);
    const prefs = source?.general ? { ...rawPrefs, auto: false } : rawPrefs;
    const preview = input.kind === "preview";
    const scope = preview ? { characterId } : { sessionId: input.sessionId };
    if (input.kind === "message" && input.version !== source?.version) throw stale();
    if (input.kind === "automatic") {
      const eligible = offers.get(input.sessionId);
      if (!eligible || eligible.expires < Date.now() || eligible.nodeId !== input.nodeId ||
        eligible.stamp !== offerStamp(input.sessionId, input.nodeId) || !prefs.auto || source?.leaf !== input.nodeId || source.version !== 1) throw stale();
      offers.delete(input.sessionId);
    }
    const requestId = input.kind === "automatic" ? "auto:" + input.nodeId : input.requestId;
    const { voice, speed } = preview ? input : prefs;
    const range = input.kind === "message" ? input.range : prefs.range;
    const text = source ? speechText(source.content, range, source.general ? undefined : source) : SPEECH_SAMPLE;
    const blocked = boundProviderSecretMatcher(db);
    if (blocked(text) || blocked(voice)) throw new AppError(400, "SPEECH_PRIVATE", "内容含已配置的凭据，已阻止朗读。");
    const key = digest(JSON.stringify([characterId, preview ? null : input.nodeId, source?.content, text,
      slot.provider.id, slot.provider.baseUrl, slot.modelId, voice, speed, preview ? "preview" : range]));
    const reserved = runImmediateTransaction(db, (conn): { job: SpeechJob; dispatchId?: string } => {
      const prior = conn.prepare("SELECT * FROM speech_jobs WHERE request_id=?").get(requestId) as (Row & { cache_key: string }) | undefined;
      if (prior) {
        if (prior.cache_key !== key) throw stale();
        return { job: dto(prior, true) };
      }
      const existing = conn.prepare("SELECT * FROM speech_jobs WHERE cache_key=? AND status IN ('running','succeeded')")
        .get(key) as Row | undefined;
      if (existing) return { job: dto(existing, true) };
      if (pending.size >= 4) throw new AppError(429, "SPEECH_BUSY", "当前朗读任务过多，请稍后再试。");
      const id = "aud_" + randomBytes(16).toString("hex");
      conn.prepare(`INSERT INTO speech_jobs(id,request_id,character_id,session_id,node_id,node_version,
        cache_key,source_hash,origin,status,created_at_ms) VALUES(?,?,?,?,?,?,?,?,?,'running',?)`)
        .run(id, requestId, characterId, preview ? null : input.sessionId, preview ? null : input.nodeId,
          source?.version ?? null, key, digest(source?.content ?? SPEECH_SAMPLE), input.kind, Date.now());
      return { job: { id, status: "running", cached: false }, dispatchId: id };
    });
    if (!reserved.dispatchId) return reserved.job;
    const controller = new AbortController();
    pending.set(reserved.dispatchId, controller);
    void tracker.track("speech", perform(slot, scope, { id: reserved.dispatchId, voice, speed, text }, controller));
    return reserved.job;
  }

  return {
    start, offer, sweep: store.sweep, close: store.close,
    get: (id: string, scope: Scope) => dto(authorized(id, scope)),
    cancel(id: string, scope: Scope) {
      const row = authorized(id, scope);
      if (row.status === "running") {
        pending.get(id)?.abort();
        fail(id, "unknown", uncertain);
      }
      return dto(authorized(id, scope));
    },
    async audio(id: string, scope: Scope) {
      const row = authorized(id, scope);
      if (row.status !== "succeeded" || !row.sha256 || !row.mime || !row.bytes) throw unavailable();
      try {
        const bytes = await store.read(id, row.bytes, row.sha256);
        authorized(id, scope);
        return { bytes, mime: row.mime };
      } catch (err) {
        if (err instanceof AppError && err.status === 410) {
          db.prepare("UPDATE speech_jobs SET status='failed',error=? WHERE id=?").run(err.message, id);
        }
        throw err;
      }
    },
    shutdown() {
      closing = true;
      offers.clear();
      for (const controller of pending.values()) controller.abort();
    },
  };
}
export type SpeechJobs = ReturnType<typeof createSpeechJobs>;
