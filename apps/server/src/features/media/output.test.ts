import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { setup as mcpFixture } from "../../../test/mcp-action-fixture.ts";
import { createServerRuntime } from "../../app.ts";
import { bindSlot, createProvider } from "../providers/service.ts";
import { appendUserNode, createSession, deleteMessageNode, getSessionDetail } from "../sessions/service.ts";
import { parseSseTranscript } from "../runtime/sse-test-helpers.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

async function setup(
  modelTool = false,
  toolArgs: Record<string, unknown> = { prompt: "海上灯塔" },
  imageInlineWaitMs?: number,
) {
  const dir = mkdtempSync(join(tmpdir(), "image-jobs-"));
  const dbPath = join(dir, "parallax.db");
  const calls: { url: string; init?: RequestInit }[] = [];
  const png = await sharp({ create: { width: 16, height: 12, channels: 3, background: "blue" } }).png().toBuffer();
  const lookupFn = async () => [{ address: "93.184.216.34", family: 4 as const }];
  const ok = () => Response.json({ data: [{ b64_json: png.toString("base64") }] });
  const remote = { respond: async (_signal?: AbortSignal | null) => ok() };
  const start = () => createServerRuntime({ dbPath, lookupFn, imageInlineWaitMs, outboundFetchImpl: async (url, init) => {
    calls.push({ url: String(url), init });
    if (modelTool && String(url).endsWith("/chat/completions")) {
      const first = calls.filter(c => c.url.endsWith("/chat/completions")).length === 1;
      const chunk = { id: "chatcmpl-fixture", object: "chat.completion.chunk", model: "gpt-4o", created: 1,
        choices: [{ index: 0, delta: first
          ? { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: {
            name: "generate_image", arguments: JSON.stringify(toolArgs) } }] }
          : { role: "assistant", content: "已提交绘图请求" }, finish_reason: first ? "tool_calls" : "stop" }] };
      return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
    }
    return remote.respond(init?.signal);
  } });
  let run = start();
  cleanups.push(async () => { await run.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  const { db } = run;
  const post = (path: string, body: unknown, method = "POST") => run.app.request("/api/" + path, {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const card = await (await post("characters", { name: "星澜", firstMes: "你好" })).json() as { id: string };
  const sessionId = createSession(db, { assistantProfile: "character_assistant", characterId: card.id, greetingIndex: 0 }).session.id;
  const nodeId = getSessionDetail(db, sessionId).session.activeLeafId!;
  const provider = await createProvider({ db, lookupFn }, { name: "测试绘图", kind: "openai-compatible",
    baseUrl: "https://images.example.test/v1", apiKey: "private-provider-key", defaultModel: "gpt-image-1", useOutboundProxy: false });
  bindSlot(db, "image", { modelId: "gpt-image-1", providerId: provider.id });
  const query = "?sessionId=" + sessionId;
  const list = async () => (await run.app.request("/api/media/jobs" + query)).json() as Promise<{
    allowModel: boolean; targetVersion: string; items: { executionId: string; nodeId: string; status: string; image?: { id: string } }[];
  }>;
  const payload = { sessionId, nodeId, prompt: "测试海岛", requestId: randomUUID(), confirmed: true, targetVersion: (await list()).targetVersion };
  const avatar = "characters/" + card.id + "/avatar";
  return { get run() { return run; }, calls, png, provider, sessionId, nodeId, list, post, payload, query, remote, ok, avatar,
    read: (id: string) => run.app.request("/api/media/" + id + query),
    restart: async () => { await run.shutdown(); run = start(); },
    upload: (data: Buffer, mime: string) => run.app.request("/api/" + avatar, { method: "PUT", headers: { "Content-Type": mime }, body: new Uint8Array(data) }),
  };
}

it("normalizes, replaces and clears avatars, preserving PNG card export and rejecting forged bytes", async () => {
  const h = await setup();
  expect((await h.upload(h.png, "image/jpeg")).status).toBe(415);
  const a = await h.upload(await sharp(h.png).webp().toBuffer(), "image/webp");
  expect(a.status).toBe(200);
  const { avatarUrl } = await a.json() as { avatarUrl: string };
  expect(avatarUrl).toContain("?v=");
  const b = await h.upload(h.png, "image/png");
  expect((await b.json() as { avatarUrl: string }).avatarUrl).not.toEqual(avatarUrl);
  const exported = await h.run.app.request("/api/" + h.avatar.replace("/avatar", "/export?format=png"));
  const image = Buffer.from(await exported.arrayBuffer());
  expect(await sharp(image).metadata()).toMatchObject({ width: 16, height: 12, format: "png" });
  expect(image.toString("latin1")).toMatch(/chara|ccv3/);
  expect((await h.post(h.avatar, {}, "DELETE")).status).toBe(200);
  expect((await h.run.app.request(avatarUrl)).status).toBe(404);
});

it("requires confirmation, rejects stale targets and duplicates, persists output, reuses it and scopes avatar adoption", async () => {
  const h = await setup();
  expect((await h.post("media/jobs", { ...h.payload, confirmed: false })).status).toBe(400);
  expect((await h.post("media/jobs", { ...h.payload, targetVersion: "b".repeat(64) })).status).toBe(409);
  expect(h.calls).toHaveLength(0);
  expect((await h.post("media/jobs", h.payload)).status).toBe(202);
  expect((await h.post("media/jobs", h.payload)).status).toBe(409);
  await vi.waitFor(async () => expect((await h.list()).items[0]?.status).toBe("succeeded"));
  const job = (await h.list()).items[0]!;
  expect(h.calls[0]?.url).toContain("/images/generations");
  expect(h.calls).toHaveLength(1);
  await h.restart();
  expect((await h.list()).items[0]).toEqual(job);
  expect(h.calls).toHaveLength(1);
  const imageId = job.image!.id;
  expect((await h.read(imageId)).status).toBe(200);
  expect((await h.post(h.avatar, { sessionId: "other", imageId }, "PUT")).status).toBe(404);
  expect((await h.post(h.avatar, { sessionId: h.sessionId, imageId }, "PUT")).status).toBe(200);
  expect((await h.post("media/jobs", { ...h.payload, requestId: randomUUID(), referenceId: imageId })).status).toBe(202);
  await vi.waitFor(() => expect(h.calls).toHaveLength(2));
  expect(h.calls[1]?.url).toContain("/images/edits");
  expect(h.run.db.prepare("SELECT decision_method FROM tool_executions").pluck().get()).toBe("user");
  appendUserNode(h.run.db, h.sessionId, null, "相邻分支");
  expect((await h.read(imageId)).status).toBe(404);
  expect((await h.list()).items).toEqual([]);
});

it.each(["private-url", "oversize", "bad-type", "timeout"])("rejects %s without retrying or changing the message", async mode => {
  const h = await setup();
  h.remote.respond = async () => {
    if (mode === "timeout") throw new DOMException("secret", "TimeoutError");
    if (mode === "bad-type") return new Response("<html/>");
    if (mode === "oversize") return new Response("{}", { headers: { "Content-Type": "application/json", "Content-Length": "20000000" } });
    return Response.json({ data: [{ url: "http://127.0.0.1/private" }] });
  };
  expect((await h.post("media/jobs", h.payload)).status).toBe(202);
  await vi.waitFor(async () => expect((await h.list()).items[0]?.status).toBe(mode === "timeout" ? "unknown" : "failed"));
  expect(h.calls).toHaveLength(1);
  expect(getSessionDetail(h.run.db, h.sessionId).ancestry.at(-1)?.content).toBe("你好");
  expect(JSON.stringify(await h.list())).not.toMatch(/secret|测试海岛|private/);
});

it("cancels queued jobs and ignores late completion after node deletion", async () => {
  const h = await setup();
  let finish!: (r: Response) => void;
  h.remote.respond = () => new Promise(resolve => { finish = resolve; });
  await h.post("media/jobs", h.payload);
  await vi.waitFor(() => expect(h.calls).toHaveLength(1));
  const queued = await h.post("media/jobs", { ...h.payload, requestId: randomUUID() });
  expect(queued.status).toBe(202);
  const id = (await queued.json() as { executionId: string }).executionId;
  expect((await h.run.app.request("/api/media/jobs/" + id + h.query, { method: "DELETE" })).status).toBe(200);
  expect((await h.list()).items.find(j => j.executionId === id)?.status).toBe("cancelled");
  deleteMessageNode(h.run.db, h.sessionId, h.nodeId);
  finish(h.ok());
  await h.run.taskTracker.drain(3000);
  expect(h.calls).toHaveLength(1);
  expect((await h.list()).items).toEqual([]);
});

it("declares image generation by default in assistant sessions, suppresses it when disabled, and forwards referenceIndex to edits", async () => {
  const h = await setup(false);
  bindSlot(h.run.db, "chat", { providerId: h.provider.id, modelId: "gpt-4o" });
  expect((await h.list()).allowModel).toBe(true);
  expect((await h.post("media/preferences", { sessionId: h.sessionId, targetVersion: h.payload.targetVersion,
    allowModel: false, style: "" }, "PUT")).status).toBe(200);
  const disabledReply = await h.post("sessions/" + h.sessionId + "/turns", { content: "生成图片" });
  expect(parseSseTranscript(await disabledReply.text()).frames[0]?.type).toBe("meta");
  expect(String(h.calls[0]?.init?.body)).not.toContain("generate_image");

  // Default-on assistant session with an attached image forwards referenceIndex: 1 to /images/edits
  const hRef = await setup(true, { prompt: "水彩重绘", referenceIndex: 1 });
  bindSlot(hRef.run.db, "chat", { providerId: hRef.provider.id, modelId: "gpt-4o" });
  const uploaded = await hRef.run.app.request("/api/media" + hRef.query, {
    method: "POST", headers: { "Content-Type": "image/png" }, body: new Uint8Array(hRef.png),
  });
  expect(uploaded.status).toBe(201);
  const { id: attachedId } = await uploaded.json() as { id: string };
  expect((await hRef.post("sessions/" + hRef.sessionId + "/tool-policy", { approvalMode: "auto", confirmAuto: true, expectedVersion: 0 }, "PATCH")).status).toBe(200);
  const turn = await hRef.post("sessions/" + hRef.sessionId + "/turns", { content: "把这张图改成水彩", attachmentIds: [attachedId] });
  expect(parseSseTranscript(await turn.text()).frames.at(-1)?.type).toBe("done");
  // Fast image finishes inline before the assistant finishes replying
  expect((await hRef.list()).items[0]?.status).toBe("succeeded");
  const secondChatReq = hRef.calls.filter(c => c.url.endsWith("/chat/completions"))[1];
  expect(String(secondChatReq?.init?.body)).toContain("图片已生成完成（16 × 12）");
  expect(String(secondChatReq?.init?.body)).toContain("data:image/png;base64,");
  expect(hRef.calls.some(c => c.url.includes("/images/edits"))).toBe(true);

  // Zero image bytes persisted into SQLite node metadata, while compact toolExchange is kept
  const storedMeta = String(
    hRef.run.db.prepare("SELECT metadata_json FROM message_nodes WHERE id=?")
      .pluck().get(getSessionDetail(hRef.run.db, hRef.sessionId).session.activeLeafId),
  );
  expect(storedMeta).toContain("generate_image");
  expect(storedMeta).not.toContain(hRef.png.toString("base64"));

  // Turn 2 replays native generate_image toolExchange + multimodal generated image
  const beforeTurn2 = hRef.calls.length;
  const turn2 = await hRef.post("sessions/" + hRef.sessionId + "/turns", { content: "可爱捏，再加个铃铛" });
  expect(parseSseTranscript(await turn2.text()).frames.at(-1)?.type).toBe("done");
  const turn2FirstReq = String(hRef.calls.slice(beforeTurn2).find(c => c.url.endsWith("/chat/completions"))?.init?.body ?? "");
  expect(turn2FirstReq).toContain('"name":"generate_image"');
  expect(turn2FirstReq).toContain("referenceIndex: 2");
  expect(turn2FirstReq).toContain("data:image/png;base64,");
});

it("gates image calls on approval, detaches after inline wait timeout and binds the exact reply without replay", async () => {
  const h = await setup(true, { prompt: "海上灯塔" }, 30);
  bindSlot(h.run.db, "chat", { providerId: h.provider.id, modelId: "gpt-4o" });
  let complete!: (res: Response) => void;
  h.remote.respond = () => new Promise(resolve => { complete = resolve; });
  expect((await h.post("media/preferences", { sessionId: h.sessionId, targetVersion: h.payload.targetVersion,
    allowModel: true, style: "水彩" }, "PUT")).status).toBe(200);
  const response = await h.post("sessions/" + h.sessionId + "/turns", { content: "请画一张风景" });
  const sse = response.text();
  const pending = () => h.run.db.prepare("SELECT approval_id,turn_id,version FROM tool_executions WHERE status='pending_approval'").get() as
    { approval_id: string; turn_id: string; version: number } | undefined;
  await vi.waitFor(() => expect(pending()).toBeDefined());
  const row = pending()!;
  expect(h.calls).toHaveLength(1);
  expect((await h.post("tool-approvals/" + row.approval_id + "/resolve", {
    decision: "approve", expectedVersion: row.version, turnId: row.turn_id, sessionId: h.sessionId,
  })).status).toBe(200);
  const text = await sse;
  expect(parseSseTranscript(text).frames.at(-1)?.type).toBe("done");
  expect(text).not.toContain("海上灯塔");
  const leaf = getSessionDetail(h.run.db, h.sessionId).ancestry.at(-1)!;
  expect((await h.list()).items[0]).toMatchObject({ nodeId: leaf.id, status: "running" });
  expect(h.calls.filter(c => c.url.includes("/images/"))).toHaveLength(1);
  complete(h.ok());
  await vi.waitFor(async () => expect((await h.list()).items[0]?.status).toBe("succeeded"));
  expect(getSessionDetail(h.run.db, h.sessionId).ancestry.at(-1)).toEqual(leaf);
  await (await h.post("sessions/" + h.sessionId + "/swipe", {})).text();
  expect(String(h.calls.at(-1)?.init?.body)).not.toContain("generate_image");
  expect((await h.list()).items).toEqual([]);
});

it("keeps MCP image bytes out of text and makes the validated result available at the reply", async () => {
  const h = await mcpFixture();
  await h.allow();
  const png = await sharp({ create: { width: 24, height: 8, channels: 3, background: "red" } }).png().toBuffer();
  h.state.result = { content: [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }] };
  const sse = await h.send();
  expect(sse + h.stored() + h.requests.join("")).not.toContain(png.toString("base64"));
  const result = await h.app.request("/api/media/jobs?sessionId=" + h.id);
  expect(await result.json()).toMatchObject({ items: [{ origin: "mcp", status: "succeeded",
    nodeId: getSessionDetail(h.db, h.id).ancestry.at(-1)?.id, image: { width: 24, height: 8 } }] });
});

it("preserves images when starring messages, reuses an image only on its current leaf, and drops stale references", async () => {
  const h = await setup();
  await h.post("media/jobs", h.payload);
  await vi.waitFor(async () => expect((await h.list()).items[0]?.status).toBe("succeeded"));
  const key = (await h.list()).items[0]!.image!.id;
  const star = await h.post("sessions/" + h.sessionId + "/messages/" + h.nodeId + "/star", { starred: true }, "PATCH");
  expect(star.status).toBe(200);
  expect((await h.read(key)).status).toBe(200);
  const reuse = "media/" + key + "/reuse" + h.query + "&leaf=";
  expect((await h.post(reuse + "stale", {})).status).toBe(404);
  const result = await h.post(reuse + h.nodeId, {});
  expect(result.status).toBe(201);
  expect((await result.json() as { id: string }).id).not.toBe(key);
  expect(h.calls).toHaveLength(1);
  const edited = await h.post("sessions/" + h.sessionId + "/messages/" + h.nodeId, { content: "改写后的正文" }, "PATCH");
  expect(edited.status).toBe(200);
  expect((await h.read(key)).status).toBe(404);
  expect((await h.list()).items).toEqual([]);
});

it("discards credentials on URL download and does not use the generation endpoint for image discovery", async () => {
  const h = await setup();
  h.remote.respond = async () => h.calls.length === 1
    ? Response.json({ data: [{ url: "https://cdn.example.test/picture" }] })
    : new Response(new Uint8Array(h.png), { headers: { "Content-Type": "image/png" } });
  expect((await h.post("media/jobs", h.payload)).status).toBe(202);
  await vi.waitFor(async () => expect((await h.list()).items[0]?.status).toBe("succeeded"));
  expect(new Headers(h.calls[1]?.init?.headers).has("Authorization")).toBe(false);
  expect(new Headers(h.calls[1]?.init?.headers).has("Idempotency-Key")).toBe(false);
  h.remote.respond = async () => new Response(null, { status: 404 });
  const res = await h.post("providers/probe", { providerId: h.provider.id, probeKind: "image" });
  expect(res.status).toBe(200);
  expect(h.calls.slice(2).map(c => c.init?.method)).toEqual(["GET"]);
});

it("treats cancellation after dispatch as unknown and never charges again on restart", async () => {
  const h = await setup();
  h.remote.respond = async () => new Promise<Response>(() => undefined);
  const started = await h.post("media/jobs", h.payload);
  const { executionId } = await started.json() as { executionId: string };
  await vi.waitFor(() => expect(h.calls.length).toBe(1));
  expect((await h.run.app.request("/api/media/jobs/" + executionId + h.query, { method: "DELETE" })).status).toBe(200);
  await h.restart();
  expect((await h.list()).items[0]?.status).toBe("unknown");
  expect((await h.post("media/jobs", h.payload)).status).toBe(409);
  expect(h.calls).toHaveLength(1);
});

it("prevents session grants from RP and rejects provider secrets in generation text", async () => {
  const h = await setup();
  const rp = createSession(h.run.db, {
    characterId: getSessionDetail(h.run.db, h.sessionId).session.characterId, greetingIndex: 0,
  }).session;
  const details = await (await h.run.app.request("/api/media/jobs?sessionId=" + rp.id)).json() as { targetVersion: string };
  expect((await h.post("media/preferences", { sessionId: rp.id, targetVersion: details.targetVersion,
    allowModel: true, style: "" }, "PUT")).status).toBe(400);
  expect((await h.post("media/jobs", { ...h.payload, prompt: "private-provider-key" })).status).toBe(400);
  expect(h.calls).toHaveLength(0);
});
