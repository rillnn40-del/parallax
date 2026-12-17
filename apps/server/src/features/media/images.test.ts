import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, expect, it, vi } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { createSession, getSessionDetail, appendUserNode, deleteMessageNode, forkSessionFromNode, exportSessionJson, exportSessionJsonl, editMessageNode } from "../sessions/service.ts";
import { loopForkSessionFromNode } from "../sessions/loop-fork.ts";
import { createProvider, bindSlot } from "../providers/service.ts";
import { parseSseTranscript } from "../runtime/sse-test-helpers.ts";

const dirs: string[] = [];
const runtimes: ReturnType<typeof createServerRuntime>[] = [];
afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.shutdown();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function setup(mode?: "echo" | "block") {
  const dir = mkdtempSync(join(tmpdir(), "parallax-images-"));
  dirs.push(dir);
  const calls: string[] = [];
  const lookupFn = async () => [{ address: "93.184.216.34", family: 4 as const }];
  const dbPath = join(dir, "parallax.db");
  const runtime = createServerRuntime({ dbPath, lookupFn, outboundFetchImpl: async (_, init) => {
    calls.push(String(init?.body));
    if (mode === "echo") return new Response(JSON.stringify({ error: { message: "data:image/png;base64,PRIVATE_IMAGE_PAYLOAD" } }), { status: 400 });
    if (mode === "block") {
      await new Promise<void>(resolve => {
        if (init?.signal?.aborted) resolve();
        else init?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new Error("aborted");
    }
    const chunk = { id: "chatcmpl-img", object: "chat.completion.chunk", model: "gpt-4o", created: 123,
      choices: [{ index: 0, delta: { role: "assistant", content: "图中 [[image:1]]" }, finish_reason: "stop" }] };
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
  } });
  runtimes.push(runtime);
  const { db, app } = runtime;
  const provider = await createProvider({ db, lookupFn }, { name: "fixture", kind: "openai-compatible",
    baseUrl: "https://api.openai.com/v1", apiKey: "fixture", defaultModel: "gpt-4o", useOutboundProxy: false });
  const bind = (modelId: string) => bindSlot(db, "chat", { providerId: provider.id, modelId });
  bind("gpt-4o");
  const create = () => createSession(db, { assistantProfile: "general", greetingIndex: 0 }).session.id;
  const id = create();
  const png = await sharp({ create: { width: 32, height: 24, channels: 3, background: "red" } }).png().toBuffer();
  const upload = (body = png, mime = "image/png") => app.request("/api/media?sessionId=" + id,
    { method: "POST", headers: { "content-type": mime }, body: new Uint8Array(body) });
  const add = async () => {
    const res = await upload();
    expect(res.status).toBe(201);
    return (await res.json() as { id: string }).id;
  };
  const read = (key: string, sid = id, method = "GET") => app.request("/api/media/" + key + "?sessionId=" + sid, { method });
  const send = (ids: string[], content = "") => app.request("/api/sessions/" + id + "/turns",
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content, attachmentIds: ids }) });
  return { dir, dbPath, db, app, id, create, bind, calls, png, upload, add, read, send };
}

it("validates bytes, MIME, bounds, scope and cancellation", async () => {
  const h = await setup();
  expect((await h.upload(h.png, "image/jpeg")).status).toBe(415);
  expect((await h.upload(h.png.subarray(0, 40))).status).toBe(400);
  const wide = await sharp({ create: { width: 8193, height: 1, channels: 3, background: "red" } }).png().toBuffer();
  expect((await h.upload(wide)).status).toBe(400);
  expect((await h.upload(Buffer.alloc(8 * 1024 * 1024 + 1))).status).toBe(413);
  expect((await h.upload(Buffer.from("<svg/>"), "image/svg+xml")).status).toBe(415);
  const key = await h.add();
  const other = h.create();
  expect((await h.read(key, other)).status).toBe(404);
  expect((await h.read(key, other, "DELETE")).status).toBe(404);
  expect((await h.send([key, key])).status).toBe(400);
  expect((await h.send([], "  ")).status).toBe(400);
  h.bind("text-only-fixture");
  expect((await h.send([key])).status).toBe(400);
  expect(h.calls).toHaveLength(0);
  expect((await h.read(key, h.id, "DELETE")).status).toBe(204);
  expect((await h.read(key)).status).toBe(404);
  expect(readdirSync(join(h.dir, "media"))).toEqual([]);
});

it("sends ordered pure images via Pi, keeps bytes out of SQLite/SSE/export, remaps forks and fences sibling reads", async () => {
  const h = await setup();
  const ids = [await h.add(), await h.add()].reverse();
  const res = await h.send(ids);
  expect(res.status).toBe(200);
  const sse = await res.text();
  expect(parseSseTranscript(sse).frames.at(-1)).toMatchObject({ type: "done" });
  expect(h.calls[0]?.match(/data:image\/png;base64,/g)).toHaveLength(2);
  const [user, reply] = getSessionDetail(h.db, h.id).ancestry;
  expect(user!.attachments?.map(a => a.id)).toEqual(ids);
  expect(reply!.metadata.imageSources?.map(a => a.id)).toEqual(ids);
  const edited = editMessageNode(h.db, h.id, user!.id, { content: "图片说明" });
  expect(edited.attachments).toEqual(user!.attachments);
  const exported = exportSessionJson(h.db, h.id).body + exportSessionJsonl(h.db, h.id).body;
  expect(exported).toContain("image/png");
  expect(exported).not.toContain(ids[0]);
  expect(exported + sse + JSON.stringify([user, reply])).not.toMatch(/base64|iVBOR|[A-Z]:\\\\/);
  const preview = await h.app.request("/api/sessions/" + h.id + "/prompt-inspector");
  expect(await preview.json()).toMatchObject({ imageReserveTokens: 2048 });
  const fork = forkSessionFromNode(h.db, h.id, { fromNodeId: reply!.id });
  const loop = loopForkSessionFromNode(h.db, h.id, { fromNodeId: reply!.id });
  const sibling = appendUserNode(h.db, h.id, null, "别的分支");
  expect((await h.read(ids[0]!)).status).toBe(404);
  expect((await h.send(ids)).status).toBe(404);
  expect(() => forkSessionFromNode(h.db, h.id, { fromNodeId: reply!.id })).toThrow(/当前分支/);
  expect(() => loopForkSessionFromNode(h.db, h.id, { fromNodeId: reply!.id })).toThrow(/当前分支/);
  expect(getSessionDetail(h.db, h.id).session.activeLeafId).toBe(sibling.id);
  deleteMessageNode(h.db, h.id, user!.id);
  for (const copy of [fork, loop]) {
    const key = copy.ancestry[0]!.attachments![0]!.id;
    expect(key).not.toBe(ids[0]);
    expect(copy.ancestry[1]!.metadata.imageSources![0]!.id).toBe(key);
    expect((await h.read(key, copy.session.id)).status).toBe(200);
    expect((await h.read(ids[0]!, copy.session.id)).status).toBe(404);
    await h.app.request("/api/sessions/" + copy.session.id, { method: "DELETE" });
  }
  expect(readdirSync(join(h.dir, "media"))).toHaveLength(0);
});

it("restores rolled-back drafts, rejects a stale branch and detects damaged assets", async () => {
  const h = await setup();
  const key = await h.add();
  const node = appendUserNode(h.db, h.id, null, "", [key]);
  deleteMessageNode(h.db, h.id, node.id, undefined, { restoreActiveLeafId: null });
  expect((await h.read(key)).status).toBe(200);
  const other = appendUserNode(h.db, h.id, null, "new");
  expect((await h.send([key])).status).toBe(404);
  deleteMessageNode(h.db, h.id, other.id);
  const media = join(h.dir, "media");
  writeFileSync(join(media, readdirSync(media)[0]!), "corrupted");
  expect((await h.read(key)).status).toBe(410);
  expect(existsSync(h.dbPath)).toBe(true);
  expect(h.db.pragma("foreign_key_check")).toEqual([]);
});

it("limits historical images, preserves a text-only follow-up and rejects unsupported image swipes", async () => {
  const h = await setup();
  for (let n = 0; n < 3; n++) {
    const ids = await Promise.all([h.add(), h.add(), h.add(), h.add()]);
    const text = await (await h.send(ids, "按顺序描述照片")).text();
    expect(parseSseTranscript(text).frames.at(-1)?.type).toBe("done");
    expect(h.calls[n]).toContain("按顺序描述照片");
    expect(h.calls[n]?.match(/data:image\/png;base64,/g)).toHaveLength(n === 0 ? 4 : 8);
  }
  h.bind("unknown-text");
  const swipe = await h.app.request("/api/sessions/" + h.id + "/swipe", {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  expect(swipe.status).toBe(400);
  await (await h.send([], "只用文字继续")).text();
  expect(h.calls).toHaveLength(4);
  expect(h.calls.at(-1)).not.toContain("base64");
  expect(h.calls.at(-1)).toContain("只用文字继续");
});

it("keeps echoed provider image payloads out of errors and restores the draft on pre-chunk failure", async () => {
  const h = await setup("echo");
  const key = await h.add();
  const stderr = vi.spyOn(process.stderr, "write");
  try {
    const text = await (await h.send([key])).text();
    expect(parseSseTranscript(text).frames.at(-1)).toMatchObject({ type: "error", userNodeRolledBack: true });
    expect(text + JSON.stringify(stderr.mock.calls)).not.toContain("PRIVATE_IMAGE_PAYLOAD");
    expect((await h.read(key)).status).toBe(200);
  } finally { stderr.mockRestore(); }
});

it("restores draft ownership after disconnect before visible output", async () => {
  const h = await setup("block");
  const id = await h.add();
  const res = await h.send([id]);
  const reader = res.body!.getReader();
  await reader.read();
  await vi.waitFor(() => expect(h.calls).toHaveLength(1));
  await reader.cancel();
  await vi.waitFor(() => expect(getSessionDetail(h.db, h.id).ancestry).toHaveLength(0));
  expect((await h.read(id)).status).toBe(200);
});

it("reconciles orphan files and expired uploads on restart without losing live files", async () => {
  const h = await setup();
  const kept = await h.add();
  await (await h.send([kept])).text();
  const pending = await h.add();
  const expired = await h.add();
  await runtimes.pop()!.shutdown();
  const path = join(h.dir, "media");
  writeFileSync(join(path, "img_" + "f".repeat(32)), "orphan");
  writeFileSync(join(path, "user.txt"), "untouched");
  const first = createServerRuntime({ dbPath: h.dbPath });
  expect(readdirSync(path)).toHaveLength(4);
  first.db.prepare("UPDATE image_assets SET expires=0 WHERE id=?").run(expired);
  await first.shutdown();
  const next = createServerRuntime({ dbPath: h.dbPath });
  runtimes.push(next);
  expect(readdirSync(path).sort()).toEqual([kept, pending, "user.txt"].sort());
  expect((await next.app.request("/api/media/" + kept + "?sessionId=" + h.id)).status).toBe(200);
});

it("preserves missing historical image positions without blocking later turns or retargeting references", async () => {
  const h = await setup();
  const missing = await h.add();
  const valid = await h.add();
  await (await h.send([missing, valid])).text();
  writeFileSync(join(h.dir, "media", missing), "broken");
  const later = await (await h.send([], "继续")).text();
  expect(parseSseTranscript(later).frames.at(-1)).toMatchObject({ type: "done" });
  const nodes = getSessionDetail(h.db, h.id).ancestry;
  expect(nodes[1]?.metadata.imageSources?.[0]?.id).toBe(missing);
  expect(nodes.at(-1)?.metadata.imageSources?.map(ref => ref.id)).toEqual([valid]);
  expect(h.calls.at(-1)).toContain("历史图片不可用");
  expect((await h.read(missing)).status).toBe(410);
});