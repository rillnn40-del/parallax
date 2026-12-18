import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { openDatabase, closeDatabase } from "../../db/database.ts";
import { MIGRATIONS, runMigrations } from "../../db/migrations.ts";
import { createProvider } from "../providers/service.ts";
import { appendUserNode, createSession, editMessageNode, getSessionDetail, selectBranch, starMessageNode } from "../sessions/service.ts";
import { parseSseTranscript } from "../runtime/sse-test-helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function wav() {
  const data = Buffer.alloc(1644);
  data.write("RIFF"); data.writeUInt32LE(data.length - 8, 4); data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(8000, 24); data.writeUInt32LE(16000, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write("data", 36);
  data.writeUInt32LE(data.length - 44, 40);
  return new Response(data, { headers: { "content-type": "audio/wav" } });
}

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "parallax-voice-"));
  const dbPath = join(dir, "parallax.db");
  const calls: { url: string; body: string }[] = [];
  const remote = { answer: async () => wav() };
  const start = () => createServerRuntime({ dbPath, devMode: true, fauxChunkDelayMs: 0,
    outboundFetchImpl: async (url, init) => {
      calls.push({ url: String(url), body: String(init?.body) });
      return remote.answer();
    },
  });
  let runtime = start();
  cleanup.push(async () => { await runtime.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  const { db } = runtime;
  const api = (path: string, body?: object, method = body ? "POST" : "GET") =>
    runtime.app.request("/api/" + path, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
  async function make(name: string) {
    const { id } = await (await api("characters", { name,
      firstMes: "她回头。\n“你好，[[ref:2|远方]]。” [[image:1]]\n「听见了吗？」" })).json() as { id: string };
    const { session, ancestry } = createSession(db, { characterId: id, greetingIndex: 0, samplingParams: { memoryExtractionEnabled: false } });
    return { characterId: id, sessionId: session.id, nodeId: ancestry[0]!.id, version: ancestry[0]!.version };
  }
  const a = await make("阿岚"), b = await make("苏禾");
  const provider = await createProvider({ db }, { name: "本地语音", kind: "openai-compatible",
    baseUrl: "http://127.0.0.1:53035/v1", apiKey: "voice-secret", defaultModel: "voice-a", useOutboundProxy: false });
  const bind = (modelId: string) => api("providers/slots/tts", { providerId: provider.id, modelId }, "PUT");
  const pref = (id: string) => "characters/" + id + "/speech";
  const save = (id: string, voice: string, speed = 1, auto = false, version = 0) =>
    api(pref(id), { voice, speed, auto, range: "full", expectedVersion: version }, "PUT");
  const root = "media/jobs/speech";
  const send = (node = a, changes: object = {}) => api(root, { kind: "message", sessionId: node.sessionId,
    nodeId: node.nodeId, version: node.version, range: "full", confirmed: true, requestId: randomUUID(), ...changes });
  type Job = { id: string; status: string; cached?: boolean; error?: string };
  const job = async (res: Response): Promise<Job> => {
    expect([200, 202]).toContain(res.status);
    return res.json() as Promise<Job>;
  };
  const url = (id: string, sessionId = a.sessionId, suffix = "") => root + "/" + id + suffix + "?sessionId=" + sessionId;
  const done = async (id: string, sessionId = a.sessionId, status = "succeeded") =>
    vi.waitFor(async () => expect(await (await api(url(id, sessionId))).json()).toMatchObject({ status }), { timeout: 3000 });
  return { api, calls, remote, bind, job, root, send, done, url, a, b, pref, save, dir, get db() { return runtime.db; },
    restart: async () => { await runtime.shutdown(); runtime = start(); } };
}

it("upgrades 0034 without changing bindings, sessions or foreign keys", () => {
  const db = openDatabase(":memory:");
  try {
    runMigrations(db, MIGRATIONS.filter(m => m.version <= 34));
    const s = createSession(db, { assistantProfile: "general", greetingIndex: 0 });
    appendUserNode(db, s.session.id, null, "原来的消息");
    db.prepare("INSERT OR REPLACE INTO model_slot_bindings VALUES ('image',NULL,'old-image',42)").run();
    runMigrations(db); runMigrations(db);
    expect(db.prepare("SELECT model_id FROM model_slot_bindings WHERE slot='image'").pluck().get()).toBe("old-image");
    expect(getSessionDetail(db, s.session.id).ancestry[0]?.content).toBe("原来的消息");
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.prepare("SELECT max(version) FROM schema_migrations").pluck().get()).toBe(MIGRATIONS.at(-1)?.version);
  } finally { closeDatabase(db); }
});

it("isolates character preferences and uses a distinct slot, visible text and a local restart cache", async () => {
  const h = await fixture();
  expect((await h.send()).status).toBe(400);
  expect((await h.bind("voice-a")).status).toBe(200);
  expect(await (await h.api(h.pref(h.a.characterId))).json()).toMatchObject({ auto: false, speed: 1 });
  expect((await h.save(h.a.characterId, "huihui", 1.2)).status).toBe(200);
  expect((await h.save(h.a.characterId, "changed")).status).toBe(412);
  expect((await h.save(h.b.characterId, "zira")).status).toBe(200);
  const first = await h.job(await h.send());
  await h.done(first.id);
  expect(h.calls[0]?.url).toBe("http://127.0.0.1:53035/v1/audio/speech");
  expect(JSON.parse(h.calls[0]!.body)).toMatchObject({ model: "voice-a", voice: "huihui", speed: 1.2 });
  expect(h.calls[0]?.body).toContain("远方");
  expect(h.calls[0]?.body).not.toMatch(/\[\[|image:1|ref:2|voice-secret/);
  const other = await h.job(await h.send(h.b));
  await h.done(other.id, h.b.sessionId);
  expect(JSON.parse(h.calls[1]!.body).voice).toBe("zira");
  await h.restart();
  expect(await h.job(await h.send())).toMatchObject({ id: first.id, cached: true });
  const audio = await h.api(h.url(first.id, h.a.sessionId, "/audio"));
  expect(audio.headers.get("content-type")).toBe("audio/wav");
  expect(Buffer.from(await audio.arrayBuffer()).toString("ascii", 0, 4)).toBe("RIFF");
  expect(h.calls).toHaveLength(2);
  expect(await (await h.api("usage?range=7d")).json()).toMatchObject({
    speech: { jobs: 2, seconds: 0.2 }, total: { generations: 0, totalTokens: 0 },
  });
  expect(getSessionDetail(h.db, h.a.sessionId).ancestry[0]?.content).toContain("[[ref:2|远方]]");
  expect(JSON.stringify(h.db.prepare("SELECT * FROM speech_jobs").all())).not.toMatch(/voice-secret|远方|你好/);
});

it("reads only dialogue, rejects ambiguous text and invalidates after voice, speed, model or message changes", async () => {
  const h = await fixture();
  await h.bind("voice-a");
  const say = async () => { const job = await h.job(await h.send(h.a, { range: "dialogue" })); await h.done(job.id); return job.id; };
  const id = await say();
  expect(JSON.parse(h.calls[0]!.body).input).toBe("你好，远方。\n听见了吗？");
  await h.save(h.a.characterId, "new-voice"); await say();
  await h.save(h.a.characterId, "new-voice", 1.5, false, 1); await say();
  await h.bind("voice-b"); await say();
  expect(h.calls).toHaveLength(4);
  const edited = editMessageNode(h.db, h.a.sessionId, h.a.nodeId, { content: "这是没有对白的叙述。" });
  expect((await h.api(h.url(id, h.a.sessionId, "/audio"))).status).toBe(404);
  expect((await h.send()).status).toBe(409);
  const reply = await h.send({ ...h.a, version: edited.version }, { range: "dialogue" });
  expect(reply.status).toBe(400);
  expect(await reply.json()).toMatchObject({ error: { code: "SPEECH_RANGE_UNCLEAR" } });
  const next = await h.job(await h.send({ ...h.a, version: edited.version }));
  await h.done(next.id);
  expect(h.calls).toHaveLength(5);
});

it("coalesces concurrent clicks, checks branch access, cancels and fences late writes", async () => {
  const h = await fixture();
  await h.bind("voice-a");
  let complete!: (r: Response) => void;
  h.remote.answer = () => new Promise(resolve => { complete = resolve; });
  const [a,b] = await Promise.all([h.send(), h.send()]);
  const first = await h.job(a);
  expect((await h.job(b)).id).toBe(first.id);
  await vi.waitFor(() => expect(h.calls).toHaveLength(1));
  expect((await h.api(h.url(first.id, h.b.sessionId))).status).toBe(404);
  expect((await h.api(h.url(first.id), undefined, "DELETE")).status).toBe(200);
  complete(wav());
  await h.done(first.id, h.a.sessionId, "unknown");
  const sibling = appendUserNode(h.db, h.a.sessionId, null, "另一个分支");
  expect((await h.api(h.url(first.id))).status).toBe(404);
  expect((await h.send()).status).toBe(404);
  expect((await h.send({ ...h.a, nodeId: sibling.id })).status).toBe(404);
  expect(readdirSync(h.dir)).not.toContain("audio");
  expect(h.calls).toHaveLength(1);
});

it.each(["bad", "oversize", "timeout"])("rejects %s without retry or disclosure", async kind => {
  const h = await fixture();
  await h.bind("voice-a");
  h.remote.answer = async () => {
    if (kind === "timeout") throw new DOMException("voice-secret", "TimeoutError");
    return new Response("voice-secret", { headers: { "Content-Type": "audio/mpeg",
      ...(kind === "oversize" ? { "Content-Length": "99999999" } : {}) } });
  };
  const job = await h.job(await h.send());
  await h.done(job.id, h.a.sessionId, kind === "timeout" ? "unknown" : "failed");
  expect(h.calls).toHaveLength(1);
  expect((await h.api(h.url(job.id))).status).toBe(200);
  expect(await (await h.api(h.url(job.id))).text()).not.toContain("voice-secret");
});

it("arms auto-read only for fresh, completed, opted-in sends and consumes eligibility once", async () => {
  const h = await fixture();
  await h.bind("voice-a");
  const turn = async (op: string) => parseSseTranscript(await (await h.api("sessions/" + h.a.sessionId + "/" + op,
    op === "turns" ? { content: "你好" } : {})).text()).frames.at(-1);
  expect(await turn("turns")).not.toHaveProperty("autoSpeech");
  await h.save(h.a.characterId, "huihui", 1, true);
  const frame = await turn("turns");
  expect(frame).toMatchObject({ type: "done", autoSpeech: true });
  if (frame?.type !== "done") throw new Error("No reply");
  const auto = () => h.api(h.root, { kind: "automatic", sessionId: h.a.sessionId, nodeId: frame.assistantNodeId });
  const job = await h.job(await auto());
  await h.done(job.id);
  expect((await auto()).status).toBe(409);
  for (const op of ["swipe", "continue", "impersonate"]) expect(await turn(op)).not.toHaveProperty("autoSpeech");
  expect(h.calls).toHaveLength(1);
});

it.each(["branch", "model"])("invalidates an unused automatic offer on %s change", async change => {
  const h = await fixture();
  await h.bind("voice-a");
  await h.save(h.a.characterId, "huihui", 1, true);
  const { sessionId } = h.a;
  const frame = parseSseTranscript(await (await h.api("sessions/" + sessionId + "/turns", { content: "你好" })).text()).frames.at(-1);
  if (frame?.type !== "done") throw new Error("No reply");
  const nodeId = frame.assistantNodeId;
  if (change === "branch") {
    appendUserNode(h.db, sessionId, null, "其他分支");
    selectBranch(h.db, sessionId, nodeId);
  } else await h.bind("voice-b");
  expect((await h.api(h.root, { kind: "automatic", sessionId, nodeId })).status).toBe(409);
  expect(h.calls).toHaveLength(0);
});

it("scopes previews to the character, rejects secrets and detects damaged cache without billing", async () => {
  const h = await fixture();
  await h.bind("voice-a");
  const { characterId } = h.a;
  const preview = (voice: string) => h.api(h.root, { kind: "preview", characterId,
    requestId: randomUUID(), confirmed: true, voice, speed: 1 });
  expect((await preview("voice-secret")).status).toBe(400);
  const job = await h.job(await preview("huihui"));
  const url = h.root + "/" + job.id;
  await vi.waitFor(async () => expect(await (await h.api(url + "?characterId=" + characterId)).json())
    .toMatchObject({ status: "succeeded" }));
  expect((await h.api(url + "/audio?characterId=" + h.b.characterId)).status).toBe(404);
  expect((await h.api(url + "/audio?sessionId=" + h.a.sessionId)).status).toBe(404);
  expect((await h.job(await preview("huihui"))).cached).toBe(true);
  writeFileSync(join(h.dir, "media", job.id), Buffer.alloc(1644));
  expect((await h.api(url + "/audio?characterId=" + characterId)).status).toBe(410);
  expect(h.calls).toHaveLength(1);
});

it("discards jobs when text changes, even if the old content is later restored", async () => {
  const h = await fixture();
  await h.bind("voice-a");
  const { sessionId, nodeId } = h.a;
  const original = getSessionDetail(h.db, sessionId).ancestry[0]!.content;
  const first = await h.job(await h.send());
  await h.done(first.id);
  editMessageNode(h.db, sessionId, nodeId, { content: "临时更新" });
  editMessageNode(h.db, sessionId, nodeId, { content: original });
  expect((await h.api(h.url(first.id, sessionId, "/audio"))).status).toBe(404);
  expect(h.db.prepare("SELECT id FROM speech_jobs WHERE node_id=?").all(nodeId)).toEqual([]);
  expect(await (await h.api("usage")).json()).toMatchObject({ speech: { jobs: 1, seconds: 0.1 } });
});

it("probes only the catalog even if the gateway does not support model listing", async () => {
  const h = await fixture();
  h.remote.answer = async () => new Response(null, { status: 404 });
  const response = await h.api("providers/probe", { kind: "openai-compatible", probeKind: "tts",
    baseUrl: "http://127.0.0.1:53035/v1", modelId: "voice-a" });
  expect(await response.json()).toMatchObject({ ok: false, statusCode: 404 });
  expect(h.calls.map(call => call.url)).toEqual(["http://127.0.0.1:53035/v1/models"]);
});

it("accepts gateway voice IDs with slashes and colons, octet-stream audio, nested dialogue quotes, and starring during synthesis", async () => {
  const h = await fixture();
  await h.bind("voice-a");
  const namespacedVoice = "FunAudioLLM/CosyVoice2-0.5B:alex";
  expect((await h.save(h.a.characterId, namespacedVoice, 1.1)).status).toBe(200);
  const preview = await h.job(await h.api(h.root, {
    kind: "preview", characterId: h.a.characterId, voice: namespacedVoice, speed: 1.1,
    confirmed: true, requestId: randomUUID(),
  }));
  await vi.waitFor(async () => expect(
    await (await h.api(h.root + "/" + preview.id + "?characterId=" + h.a.characterId)).json(),
  ).toMatchObject({ status: "succeeded" }));

  // Gateway returns application/octet-stream with valid WAV bytes
  let resolveAudio!: (res: Response) => void;
  h.remote.answer = () => new Promise<Response>(resolve => { resolveAudio = resolve; });
  const edited = editMessageNode(h.db, h.a.sessionId, h.a.nodeId, {
    content: "她轻声道：「他说“别走”，于是停下了脚步。」",
  });
  const started = await h.job(await h.send({ ...h.a, version: edited.version }, { range: "dialogue" }));
  await vi.waitFor(() => expect(h.calls).toHaveLength(2));
  expect(JSON.parse(h.calls[1]!.body).input).toBe("他说“别走”，于是停下了脚步。");

  // Starring the message while synthesis is in-flight bumps version without changing content
  starMessageNode({ db: h.db }, h.a.sessionId, h.a.nodeId, true);
  const wavBytes = await wav().arrayBuffer();
  resolveAudio(new Response(wavBytes, { headers: { "content-type": "application/octet-stream" } }));
  await h.done(started.id);
  const audio = await h.api(h.url(started.id, h.a.sessionId, "/audio"));
  expect(audio.status).toBe(200);
  expect(audio.headers.get("content-type")).toBe("audio/wav");

  // Unclosed nested quote is still rejected
  const broken = editMessageNode(h.db, h.a.sessionId, h.a.nodeId, { content: "「他说“别走」" });
  const badRes = await h.send({ ...h.a, version: broken.version }, { range: "dialogue" });
  expect(badRes.status).toBe(400);
  expect(await badRes.json()).toMatchObject({ error: { code: "SPEECH_RANGE_UNCLEAR" } });
});

it("supports custom voice for general assistant, CosyVoice2 default fallback, and redacted 4xx errors", async () => {
  const h = await fixture();
  await h.bind("FunAudioLLM/CosyVoice2-0.5B");
  const general = createSession(h.db, { assistantProfile: "general", greetingIndex: 0, samplingParams: { memoryExtractionEnabled: false } });
  const turnFrame = parseSseTranscript(
    await (await h.api("sessions/" + general.session.id + "/turns", { content: "你好" })).text(),
  ).frames.at(-1);
  if (turnFrame?.type !== "done") throw new Error("No general reply");
  const node = getSessionDetail(h.db, general.session.id).ancestry.find(n => n.id === turnFrame.assistantNodeId)!;
  const generalCharId = general.session.characterId;

  // Unsaved CosyVoice2-0.5B falls back to SiliconFlow's preset voice rather than OpenAI 'alloy'
  expect(await (await h.api(h.pref(generalCharId))).json()).toMatchObject({
    voice: "FunAudioLLM/CosyVoice2-0.5B:claire", auto: false,
  });
  const autoDefaultJob = await h.job(await h.send({
    characterId: generalCharId, sessionId: general.session.id, nodeId: node.id, version: node.version,
  }));
  await h.done(autoDefaultJob.id, general.session.id);
  expect(JSON.parse(h.calls[0]!.body).voice).toBe("FunAudioLLM/CosyVoice2-0.5B:claire");

  // General assistant can save a custom voice while auto stays forced false
  const saveRes = await h.save(generalCharId, "FunAudioLLM/CosyVoice2-0.5B:anna", 1.15, true, 0);
  expect(saveRes.status).toBe(200);
  expect(await saveRes.json()).toMatchObject({
    voice: "FunAudioLLM/CosyVoice2-0.5B:anna", speed: 1.15, auto: false, version: 1,
  });
  const customJob = await h.job(await h.send({
    characterId: generalCharId, sessionId: general.session.id, nodeId: node.id, version: node.version,
  }));
  await h.done(customJob.id, general.session.id);
  expect(JSON.parse(h.calls[1]!.body)).toMatchObject({
    voice: "FunAudioLLM/CosyVoice2-0.5B:anna", speed: 1.15,
  });

  // Upstream 400 surfaces HTTP status in message without leaking secret body
  await h.save(generalCharId, "invalid-voice", 1.15, false, 1);
  h.remote.answer = async () => new Response('{"error":"bad voice voice-secret"}', { status: 400 });
  const failJob = await h.job(await h.send({
    characterId: generalCharId, sessionId: general.session.id, nodeId: node.id, version: node.version,
  }, { range: "full" }));
  await h.done(failJob.id, general.session.id, "failed");
  const detail = await (await h.api(h.url(failJob.id, general.session.id))).json() as { error?: string };
  expect(detail.error).toContain("HTTP 400");
  expect(detail.error).not.toContain("voice-secret");
});
