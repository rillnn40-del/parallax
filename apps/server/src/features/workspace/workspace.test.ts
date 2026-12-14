import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import {
  SessionWorkspacesResponseSchema,
  ToolResultBindingsSchema,
  ToolResultDetailSchema,
  ToolResultOverviewSchema,
  ValidateWorkspacePathResponseSchema,
  WorkspaceDtoSchema,
  WorkspaceListResponseSchema,
  WorkspacePreviewResponseSchema,
} from "@parallax/shared";
import * as v from "valibot";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { bindSlot, boundProviderSecretMatcher, createProvider } from "../providers/service.ts";
import { createSession, getSessionDetail } from "../sessions/service.ts";
import { ExecutionService } from "../tools/executions.ts";
import * as paths from "./paths.ts";
import {
  canonicalPathKey,
  listContainedDirectory,
  readContainedTextSegment,
  resolveContainedPath,
  searchContainedText,
  statContainedEntry,
  validateWorkspaceRoot,
} from "./paths.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return realpathSync.native(dir);
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  for (const dir of tempDirs.splice(0).reverse()) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

describe("P5 · OS path containment, Windows junctions & sensitive exclusions", () => {
  it("limits previews without depending on disk order and honors a spent search budget", async () => {
    const root = makeTempDir("parallax-ws-order-");
    const key = canonicalPathKey(root);
    for (let i = 30; i > 0; i--) writeFileSync(join(root, i + ".md"), "matched");
    mkdirSync(join(root, "last"));
    const preview = await listContainedDirectory(root, key, "", 2);
    expect(preview.truncated).toBe(true);
    expect(preview.entries.map(e => e.name)).toEqual(["last", "1.md"]);
    const expired = await searchContainedText(root, key, "matched", "", 5, Date.now() - 1);
    expect(expired).toMatchObject({ scannedFiles: 0, truncated: true, matches: [] });
  });

  it("keeps segment bounds and CRLF handling for empty, short and newline-dense files", async () => {
    const root = makeTempDir("parallax-ws-lines-");
    const read = (start: number, count: number) =>
      readContainedTextSegment(root, canonicalPathKey(root), "lines.md", start, count);
    writeFileSync(join(root, "lines.md"), "");
    expect(await read(3, 2)).toMatchObject({ text: "", totalLines: 1, startLine: 1, endLine: 1 });
    writeFileSync(join(root, "lines.md"), "first\r\n\r\nthird\r\n");
    expect(await read(2, 2)).toMatchObject({ text: "\nthird", totalLines: 3, startLine: 2, endLine: 3 });
    writeFileSync(join(root, "lines.md"), "\n".repeat(100000) + "last");
    expect(await read(200000, 1)).toMatchObject({ text: "last", totalLines: 100001, startLine: 100001 });
  });

  it("rejects binary data anywhere in the bounded file and reports oversized skips separately", async () => {
    const root = makeTempDir("parallax-ws-scan-");
    const key = canonicalPathKey(root);
    writeFileSync(join(root, "a.md"), "x".repeat(524289));
    writeFileSync(join(root, "b.md"), "x".repeat(9000) + "\0needle");
    writeFileSync(join(root, "c.md"), "needle");
    const found = await searchContainedText(root, key, "needle");
    expect.soft(found).toMatchObject({
      skippedOversized: 1, truncated: false,
      matches: [{ path: "c.md", snippet: "needle" }],
    });
    expect((await statContainedEntry(root, key, "b.md")).isText).toBe(false);
    await expect(readContainedTextSegment(root, key, "b.md")).rejects.toMatchObject({ code: "WORKSPACE_BINARY_FILE" });
  });

  it("yields to the event loop and honors an in-flight abort without returning partial hits", async () => {
    const root = makeTempDir("parallax-ws-cancel-");
    for (let i = 0; i < 40; i++) writeFileSync(join(root, i + ".txt"), "body");
    const controller = new AbortController();
    const pending = searchContainedText(root, canonicalPathKey(root), "none", "", 10, Date.now() + 5000, undefined, controller.signal);
    setImmediate(() => controller.abort());
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("checks canonical names even after resolving an acceptable input name", async () => {
    const root = makeTempDir("parallax-ws-canonical-");
    const file = join(root, "normal.md");
    writeFileSync(file, "fixture");
    const original = fs.realpath;
    const spy = vi.spyOn(fs, "realpath").mockImplementation(async (path) =>
      path === file ? join(root, "credentials.json") : original(path),
    );
    try {
      await expect(resolveContainedPath(root, canonicalPathKey(root), "normal.md")).rejects.toMatchObject({ code: "WORKSPACE_PATH_DENIED" });
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses a mismatched file identity before consuming content", async () => {
    const root = makeTempDir("parallax-ws-identity-");
    writeFileSync(join(root, "first.md"), "first");
    writeFileSync(join(root, "second.md"), "second");
    const open = fs.open;
    const spy = vi.spyOn(fs, "open").mockImplementationOnce(() => open(join(root, "second.md"), "r"));
    try {
      await expect(readContainedTextSegment(root, canonicalPathKey(root), "first.md"))
        .rejects.toMatchObject({ code: "WORKSPACE_PATH_DENIED" });
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects unsupported Windows path segments before disk access", () => {
    if (process.platform === "win32") {
      expect(() => paths.normalizeRelativePathSegments("a/b:c", false)).toThrow();
    }
  });

  it("blocks traversal, sibling prefix escapes, Windows junctions, dotfiles, keys, databases, binaries, and configured secrets", async () => {
    const parent = makeTempDir("parallax-ws-parent-");
    const root = join(parent, "novel");
    const sibling = join(parent, "novel-secret");
    mkdirSync(join(root, "chapters"), { recursive: true });
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(sibling, { recursive: true });

    writeFileSync(
      join(root, "chapters", "ch01.md"),
      "# 第一章 潮声\n\n海雾在黎明前散去。\n角色踏上石阶。\n",
      "utf8",
    );
    writeFileSync(join(root, ".env"), "OPENAI_API_KEY=sk-test-secret", "utf8");
    writeFileSync(join(root, ".git", "config"), "[core]\n", "utf8");
    writeFileSync(join(root, "server.pem"), "synthetic pem fixture payload", "utf8");
    writeFileSync(join(root, "parallax.db"), "SQLite format 3\0", "utf8");
    writeFileSync(join(root, "image.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    writeFileSync(join(root, "leak.txt"), "safe line\nMY_LIVE_API_KEY_999\n", "utf8");
    writeFileSync(join(sibling, "loot.txt"), "OUTSIDE_SIBLING_SECRET", "utf8");

    // Create a real directory junction on Windows (or symlink on POSIX) pointing outside the workspace
    const linkPath = join(root, "escape-link");
    symlinkSync(
      sibling,
      linkPath,
      process.platform === "win32" ? "junction" : "dir",
    );

    const validated = await validateWorkspaceRoot(root);
    const key = canonicalPathKey(validated.rootPath);

    // Directory listing excludes dotfiles, .pem, .db, and junctions/symlinks
    const listed = await listContainedDirectory(validated.rootPath, key, "");
    const names = listed.entries.map((e) => e.name);
    expect(names).toContain("chapters");
    expect(names).toContain("image.bin");
    expect(names).not.toContain(".env");
    expect(names).not.toContain(".git");
    expect(names).not.toContain("server.pem");
    expect(names).not.toContain("parallax.db");
    expect(names).not.toContain("escape-link");

    // Direct reads of traversal, absolute, sibling prefix, junction, sensitive, reserved, and trailing-dot paths are rejected
    const forbiddenPaths = [
      "../novel-secret/loot.txt",
      "chapters/../../novel-secret/loot.txt",
      "escape-link",
      "escape-link/loot.txt",
      ".env",
      ".git/config",
      "server.pem",
      "parallax.db",
      "chapters/ch01.md.",
      "chapters/ch01.md ",
      "CON",
      "NUL.txt",
      join(sibling, "loot.txt"),
    ];
    for (const bad of forbiddenPaths) {
      await expect(resolveContainedPath(validated.rootPath, key, bad)).rejects.toThrow();
    }

    // Root validation rejects filesystem root, junction root, and app DB directory
    await expect(validateWorkspaceRoot(parse(root).root)).rejects.toThrow();
    await expect(validateWorkspaceRoot(linkPath)).rejects.toThrow();
    const fakeDbPath = join(root, "data", "parallax.db");
    mkdirSync(join(root, "data"), { recursive: true });
    await expect(validateWorkspaceRoot(root, fakeDbPath)).rejects.toThrow();

    // Binary file detected by stat and rejected by read
    const binStat = await statContainedEntry(validated.rootPath, key, "image.bin");
    expect(binStat.isText).toBe(false);
    await expect(readContainedTextSegment(validated.rootPath, key, "image.bin")).rejects.toThrow(/二进制/);

    // Configured real secret rejected by read and excluded by search
    const containsSecret = (text: string) => text.includes("MY_LIVE_API_KEY_999");
    await expect(
      readContainedTextSegment(validated.rootPath, key, "leak.txt", 1, 20, containsSecret),
    ).rejects.toThrow(/敏感凭据/);

    // Search finds chapter text, skips junction/sibling/dotfiles/secrets
    const hit = await searchContainedText(
      validated.rootPath,
      key,
      "海雾",
      "",
      10,
      Date.now() + 5_000,
      containsSecret,
    );
    expect(hit.matches).toEqual([
      { path: "chapters/ch01.md", line: 3, snippet: "海雾在黎明前散去。" },
    ]);
    const outsideHit = await searchContainedText(
      validated.rootPath,
      key,
      "OUTSIDE_SIBLING_SECRET",
      "",
      10,
      Date.now() + 5_000,
      containsSecret,
    );
    expect(outsideHit.matches).toEqual([]);
  });
});

describe("P5 · Authorized workspaces, smart read-only tools, citations, version drift & revocation", () => {
  async function createHarness(dbPath?: string) {
    const wsDir = makeTempDir("parallax-p5-ws-");
    mkdirSync(join(wsDir, "chapters"), { recursive: true });
    writeFileSync(
      join(wsDir, "chapters", "ch01.md"),
      "第一行：夜风掠过灯塔。\n第二行：星历表记录了潮汐。\n第三行：港口钟声响起。\n",
      "utf8",
    );
    writeFileSync(join(wsDir, ".env"), "SECRET_ENV=do-not-read", "utf8");

    const requests: Array<Record<string, unknown>> = [];
    const queue: Array<
      | { readonly toolCalls: Array<{ readonly name: string; readonly args: Record<string, unknown> }> }
      | { readonly reply: string }
    > = [];
    const apiKey = "live-chat-provider-key-xyz";
    const lookupFn = async () => [{ address: "93.184.216.34", family: 4 as const }];

    const runtime = createServerRuntime({
      dbPath,
      lookupFn,
      outboundFetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        requests.push(body);
        const step = queue.shift() ?? { reply: "OK" };
        const delta =
          "toolCalls" in step
            ? {
                role: "assistant",
                tool_calls: step.toolCalls.map((tc, index) => ({
                  index,
                  id: `call_${String(requests.length)}_${String(index)}`,
                  type: "function",
                  function: {
                    name: tc.name,
                    arguments: JSON.stringify(tc.args),
                  },
                })),
              }
            : { role: "assistant", content: step.reply };
        const chunk = {
          id: `cmpl_${String(requests.length)}`,
          object: "chat.completion.chunk",
          model: String(body.model ?? "fixture-chat"),
          created: 1,
          choices: [
            {
              index: 0,
              delta,
              finish_reason: "toolCalls" in step ? "tool_calls" : "stop",
            },
          ],
        };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });
    cleanups.push(() => runtime.shutdown());

    const { db, app } = runtime;
    const provider = await createProvider(
      { db, lookupFn },
      {
        name: "Fixture LLM",
        kind: "openai-compatible",
        baseUrl: "https://fixture.example.test/v1",
        apiKey,
        defaultModel: "fixture-chat",
        useOutboundProxy: false,
      },
    );
    const bindModel = (modelId: string) =>
      bindSlot(db, "chat", { providerId: provider.id, modelId });
    bindModel("fixture-chat");

    const jsonReq = (path: string, body?: unknown, method = "POST") =>
      app.request(path, {
        method,
        headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

    return { wsDir, db, app, runtime, lookupFn, requests, queue, bindModel, jsonReq };
  }

  async function register(h: Awaited<ReturnType<typeof createHarness>>) {
    const createRes = await h.jsonReq("/api/workspaces", {
      alias: "小说目录",
      path: h.wsDir,
      enabled: true,
      confirmDataDisclosure: true,
    });
    expect(createRes.status).toBe(201);
    const ws = v.parse(WorkspaceDtoSchema, await createRes.json());
    expect(ws.alias).toBe("小说目录");

    return ws;
  }

  async function smartWorkspace() {
    const h = await createHarness();
    const ws = await register(h);
    // Create general session -> switch to `smart` mode -> read tools auto-approve as trusted_read
    const sess = createSession(h.db, {
      assistantProfile: "general",
      samplingParams: { memoryExtractionEnabled: false },
    }).session;
    const wsGrantsRes = await h.app.request(`/api/sessions/${sess.id}/workspaces`);
    const wsGrants = v.parse(SessionWorkspacesResponseSchema, await wsGrantsRes.json());
    expect(wsGrants.workspaces).toMatchObject([
      { workspaceId: ws.id, choice: "inherit", effective: true, reason: null },
    ]);

    const polRes = await h.app.request(`/api/sessions/${sess.id}/tool-policy`);
    const pol = (await polRes.json()) as { version: number };
    expect(
      (
        await h.jsonReq(
          `/api/sessions/${sess.id}/tool-policy`,
          { expectedVersion: pol.version, approvalMode: "smart" },
          "PATCH",
        )
      ).status,
    ).toBe(200);

    return { h, ws, sess };
  }

  async function citedWorkspace() {
    const { h, ws, sess } = await smartWorkspace();
    // Run turn: list -> search -> read_file -> final reply with [[ref:1]]
    h.queue.push(
      {
        toolCalls: [
          { name: "workspace_list_dir", args: { workspaceId: ws.id, path: "" } },
        ],
      },
      {
        toolCalls: [
          { name: "workspace_search_text", args: { workspaceId: ws.id, query: "星历表" } },
        ],
      },
      {
        toolCalls: [
          {
            name: "workspace_read_file",
            args: {
              workspaceId: ws.id,
              path: "chapters/ch01.md",
              startLine: 1,
              lineCount: 2,
            },
          },
        ],
      },
      { reply: "第一章提到了灯塔与星历表 [[ref:1]]。" },
    );
    const turnRes = await h.jsonReq(`/api/sessions/${sess.id}/turns`, {
      content: "帮我读一下第一章前两行。",
    });
    expect(turnRes.status).toBe(200);
    await turnRes.text();

    const ov1 = v.parse(
      ToolResultOverviewSchema,
      await (await h.app.request(`/api/sessions/${sess.id}/tool-results/overview`)).json(),
    );
    expect(ov1.references).toHaveLength(1);
    const ref = ov1.references[0]!;
    return { h, ws, sess, ov1, ref };
  }

  it("validates, registers and previews, rejecting duplicates and stale edits", async () => {
    const h = await createHarness();
    // Validate & register workspace on local server (requires explicit confirmDataDisclosure)
    const valRes = await h.jsonReq("/api/workspaces/validate", { path: h.wsDir });
    expect(valRes.status).toBe(200);
    const valBody = v.parse(ValidateWorkspacePathResponseSchema, await valRes.json());
    expect(valBody.valid).toBe(true);
    expect(valBody.entryCountPreview).toBe(1);

    const badCreate = await h.jsonReq("/api/workspaces", {
      alias: "小说目录",
      path: h.wsDir,
      confirmDataDisclosure: false,
    });
    expect(badCreate.status).toBe(400);

    const ws = await register(h);
    // Duplicate registration returns 409
    const dupRes = await h.jsonReq("/api/workspaces", {
      alias: "重复目录",
      path: h.wsDir,
      confirmDataDisclosure: true,
    });
    expect(dupRes.status).toBe(409);

    // List & preview
    const listRes = await h.app.request("/api/workspaces");
    expect(
      v.parse(WorkspaceListResponseSchema, await listRes.json()).workspaces,
    ).toHaveLength(1);
    const prevRes = await h.app.request(`/api/workspaces/${ws.id}/preview`);
    const prev = v.parse(WorkspacePreviewResponseSchema, await prevRes.json());
    expect(prev.entries.map((e) => e.name)).toEqual(["chapters"]);

    // Optimistic version conflict on PATCH
    const stalePatch = await h.jsonReq(
      `/api/workspaces/${ws.id}`,
      { expectedVersion: 99, alias: "改名" },
      "PATCH",
    );
    expect(stalePatch.status).toBe(412);
  });

  it("projects a smart read once and reopens its metadata-only citation after model and file changes", async () => {
    const { h, ws, sess, ov1, ref } = await citedWorkspace();
    // Model never received the host absolute path, and received [[ref:1]] only for read_file
    expect(JSON.stringify(h.requests)).not.toContain(ws.rootPath);
    expect(JSON.stringify(h.requests.at(-1))).toContain("[[ref:1|自然名称]]");
    expect(JSON.stringify(h.requests.at(-1))).toContain("夜风掠过灯塔");

    // Check zero file content leaked into SQLite `tool_results`, `message_nodes.metadata_json`, or chat export
    expect(h.db.prepare("SELECT count(*) FROM tool_results").pluck().get()).toBe(0);
    const exportRes = await h.app.request(`/api/sessions/${sess.id}/export?format=json`);
    const exportText = await exportRes.text();
    expect(exportText).not.toContain("夜风掠过灯塔");
    expect(exportText).not.toContain(ws.rootPath);

    // Overview exposes workspace_file citation without file body; detail reads on demand with versionChanged=false
    expect(ref.kind).toBe("workspace_file");
    expect(ref.refNumber).toBe(1);
    expect(ref.fileRef).toMatchObject({
      workspaceId: ws.id,
      workspaceAlias: "小说目录",
      relativePath: "chapters/ch01.md",
      startLine: 1,
      endLine: 2,
      totalLines: 3,
      truncated: true,
    });
    expect(JSON.stringify(ov1)).not.toContain("夜风掠过灯塔");

    // Pin/delete on workspace file citation rejected cleanly (not stored as MCP blob)
    expect(
      (
        await h.jsonReq(
          `/api/sessions/${sess.id}/tool-results/${ref.executionId}/pin`,
          {},
        )
      ).status,
    ).toBe(409);

    const detail1 = v.parse(
      ToolResultDetailSchema,
      await (
        await h.app.request(`/api/sessions/${sess.id}/tool-results/${ref.executionId}`)
      ).json(),
    );
    expect(detail1.content).toMatchObject({
      kind: "workspace_file",
      versionChanged: false,
      currentStartLine: 1,
      currentEndLine: 2,
      currentTotalLines: 3,
    });
    expect(
      detail1.content.kind === "workspace_file" ? detail1.content.text : "",
    ).toContain("夜风掠过灯塔");

    // Switching chat model does NOT revoke workspace authorization or invalidate file citation!
    h.bindModel("another-chat-model");
    const detailAfterModelSwitch = await h.app.request(
      `/api/sessions/${sess.id}/tool-results/${ref.executionId}`,
    );
    expect(detailAfterModelSwitch.status).toBe(200);

    // Modifying the source file on disk flags versionChanged: true (never pretends disk matches old snapshot)
    writeFileSync(
      join(h.wsDir, "chapters", "ch01.md"),
      "第一行：改写后的灯塔。\n第二行：新的星历记录。\n第三行：钟声。\n",
      "utf8",
    );
    const detailAfterEdit = v.parse(
      ToolResultDetailSchema,
      await (
        await h.app.request(`/api/sessions/${sess.id}/tool-results/${ref.executionId}`)
      ).json(),
    );
    expect(
      detailAfterEdit.content.kind === "workspace_file" &&
        detailAfterEdit.content.versionChanged,
    ).toBe(true);

    // Deleting the file on disk returns clean unavailableReason: "file_missing"
    unlinkSync(join(h.wsDir, "chapters", "ch01.md"));
    const detailAfterUnlink = v.parse(
      ToolResultDetailSchema,
      await (
        await h.app.request(`/api/sessions/${sess.id}/tool-results/${ref.executionId}`)
      ).json(),
    );
    expect(
      detailAfterUnlink.content.kind === "workspace_file"
        ? detailAfterUnlink.content.unavailableReason
        : null,
    ).toBe("file_missing");
  });

  it("isolates file citations and tool declarations across fork, swipe and revocation", async () => {
    const { h, ws, sess, ref } = await citedWorkspace();
    // Fork does NOT inherit workspace grants or file citations, and declares zero workspace tools
    const leafId = getSessionDetail(h.db, sess.id).ancestry.at(-1)!.id;
    const forkRes = await h.jsonReq(`/api/sessions/${sess.id}/fork`, {
      fromNodeId: leafId,
    });
    expect(forkRes.status).toBe(201);
    const forkedId = ((await forkRes.json()) as { session: { id: string } }).session.id;
    const forkWs = v.parse(
      SessionWorkspacesResponseSchema,
      await (await h.app.request(`/api/sessions/${forkedId}/workspaces`)).json(),
    );
    expect(forkWs.forkOptIn).toBe(true);
    expect(forkWs.workspaces[0]).toMatchObject({
      workspaceId: ws.id,
      choice: "disabled",
      effective: false,
      reason: "fork_default_off",
    });
    const reqCountBeforeForkTurn = h.requests.length;
    h.queue.push({ reply: "分叉回复" });
    await (await h.jsonReq(`/api/sessions/${forkedId}/turns`, { content: "hi" })).text();
    expect(h.requests.length).toBe(reqCountBeforeForkTurn + 1);
    expect(((h.requests.at(-1)!.tools as Array<{ function?: { name?: string } }> | undefined) ?? []).filter((t) => t.function?.name?.startsWith("workspace_"))).toEqual([]);

    // Swipe never declares workspace tools
    const reqCountBeforeSwipe = h.requests.length;
    h.queue.push({ reply: "重掷回复" });
    await (await h.jsonReq(`/api/sessions/${sess.id}/swipe`, { targetNodeId: leafId })).text();
    expect(h.requests.length).toBe(reqCountBeforeSwipe + 1);
    expect(h.requests.at(-1)!.tools).toBeUndefined();

    expect(getSessionDetail(h.db, sess.id).ancestry.at(-1)?.id).not.toBe(leafId);
    expect((await h.app.request(`/api/sessions/${sess.id}/tool-results/${ref.executionId}`)).status).toBe(404);
    const sibling = await h.app.request(`/api/sessions/${sess.id}/tool-results/overview`);
    expect(v.parse(ToolResultOverviewSchema, await sibling.json()).references).toEqual([]);

    // Return to original branch -> citation returns -> disabling workspace in session immediately hides it (404)
    expect(
      (await h.jsonReq(`/api/sessions/${sess.id}/select-branch`, { nodeId: leafId })).status,
    ).toBe(200);
    expect(
      (await h.app.request(`/api/sessions/${sess.id}/tool-results/${ref.executionId}`)).status,
    ).toBe(200);

    expect(
      (
        await h.jsonReq(
          `/api/sessions/${sess.id}/workspaces`,
          {
            expectedVersion: 0,
            changes: [{ workspaceId: ws.id, choice: "disabled" }],
          },
          "PATCH",
        )
      ).status,
    ).toBe(200);
    const ovRevoked = v.parse(
      ToolResultOverviewSchema,
      await (await h.app.request(`/api/sessions/${sess.id}/tool-results/overview`)).json(),
    );
    expect(ovRevoked.references).toEqual([]);
    expect(
      (await h.app.request(`/api/sessions/${sess.id}/tool-results/${ref.executionId}`)).status,
    ).toBe(404);
  });

  it("keeps the live database directory out of workspace registration", async () => {
    const data = makeTempDir("parallax-ws-db-");
    const h = await createHarness(join(data, "runtime.db"));
    for (const route of ["/api/workspaces/validate", "/api/workspaces"]) {
      const payload = route.endsWith("/validate")
        ? { path: data }
        : { path: data, alias: "数据", confirmDataDisclosure: true };
      const response = await h.jsonReq(route, payload);
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("WORKSPACE_PATH_DENIED");
    }
  });

  it("probes directory availability after releasing the grant read transaction", async () => {
    const { h, sess } = await smartWorkspace();
    const states: boolean[] = [];
    const probe = paths.workspaceRootExists;
    const spy = vi.spyOn(paths, "workspaceRootExists").mockImplementation((...args) => {
      states.push(h.db.inTransaction);
      return probe(...args);
    });
    try {
      expect((await h.app.request(`/api/sessions/${sess.id}/workspaces`)).status).toBe(200);
      expect(states).toEqual([false]);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(["path", "enabled"])("invalidates old citations after a %s change, never serving them to another session", async field => {
    const { h, sess, ws, ref } = await citedWorkspace();
    const other = createSession(h.db, { assistantProfile: "general" }).session;
    const get = (id: string) => h.app.request(`/api/sessions/${id}/tool-results/${ref.executionId}`);
    expect((await get(other.id)).status).toBe(404);
    const patch = async (expectedVersion: number, change: { path?: string; enabled?: boolean }) => {
      const response = await h.jsonReq(`/api/workspaces/${ws.id}`, { expectedVersion, ...change }, "PATCH");
      expect(response.status).toBe(200);
      return v.parse(WorkspaceDtoSchema, await response.json());
    };
    const changed = await patch(ws.version, field === "path" ? { path: makeTempDir("parallax-ws-new-") } : { enabled: false });
    expect(changed.securityVersion).toBeGreaterThan(ws.securityVersion);
    expect((await get(sess.id)).status).toBe(404);
    await patch(changed.version, field === "path" ? { path: ws.rootPath } : { enabled: true });
    expect((await get(sess.id)).status).toBe(404);
  });

  it("wakes pending approvals before waiting for disk availability after a grant change", async () => {
    const { h, ws, sess } = await smartWorkspace();
    const probe = paths.workspaceRootExists;
    const pending = vi.spyOn(ExecutionService.prototype, "recheckPending");
    let rechecked = false;
    const spy = vi.spyOn(paths, "workspaceRootExists").mockImplementation((...args) => {
      rechecked = pending.mock.calls.length > 0;
      return probe(...args);
    });
    try {
      const revoked = await h.jsonReq(`/api/sessions/${sess.id}/workspaces`, {
        expectedVersion: 0, changes: [{ workspaceId: ws.id, choice: "disabled" }],
      }, "PATCH");
      expect(revoked.status).toBe(200);
      expect(v.parse(SessionWorkspacesResponseSchema, await revoked.json()).workspaces[0]?.effective).toBe(false);
      expect(rechecked).toBe(true);
    } finally {
      spy.mockRestore();
      pending.mockRestore();
    }
  });

  it("resolves an earlier file only while authorized, including a no-tool reply", async () => {
    const { h, ws, sess, ref } = await citedWorkspace();
    const root = `/api/sessions/${sess.id}`;
    h.queue.push({ reply: "见 [[ref:1|第一章]]。" });
    await (await h.jsonReq(root + "/turns", { content: "再说一遍" })).text();
    const nodeId = getSessionDetail(h.db, sess.id).ancestry.at(-1)!.id;
    const resolve = async () => {
      const res = await h.jsonReq(root + "/tool-results/bindings", { messages: [{ nodeId, refNumbers: [1] }] });
      return v.parse(ToolResultBindingsSchema, await res.json()).bindings;
    };
    expect(await resolve()).toMatchObject([{ nodeId, source: {
      sourceNodeId: ref.sourceNodeId, executionId: ref.executionId, title: "ch01.md",
    } }]);
    expect((await h.jsonReq(root + "/workspaces", {
      expectedVersion: 0, changes: [{ workspaceId: ws.id, choice: "disabled" }],
    }, "PATCH")).ok).toBe(true);
    expect(await resolve()).toEqual([]);
  });

  it("rechecks authorization after an asynchronous file detail read", async () => {
    const { h, ws, sess, ref } = await citedWorkspace();
    const root = `/api/sessions/${sess.id}`;
    const open = fs.open;
    const spy = vi.spyOn(fs, "open").mockImplementationOnce(async (...params) => {
      const revoked = await h.jsonReq(`${root}/workspaces`, {
        expectedVersion: 0, changes: [{ workspaceId: ws.id, choice: "disabled" }],
      }, "PATCH");
      expect(revoked.status).toBe(200);
      return open(...params);
    });
    try {
      const response = await h.app.request(`${root}/tool-results/${ref.executionId}`);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("夜风掠过灯塔");
    } finally {
      spy.mockRestore();
    }
  });

  it.each(["workspace_search_text", "workspace_read_file"])("serves SSE and revocation while %s is waiting for disk", async (name) => {
    const { h, ws, sess } = await smartWorkspace();
    const path = "chapters/ch01.md";
    const args = { workspaceId: ws.id, path, ...(name === "workspace_search_text" ? { query: "灯塔" } : {}) };
    h.queue.push({ toolCalls: [{ name, args }] }, { reply: "已停止" });
    let markOpened!: () => void;
    let resume!: () => void;
    const opened = new Promise<void>(resolve => { markOpened = resolve; });
    const release = new Promise<void>(resolve => { resume = resolve; });
    const open = fs.open;
    const spy = vi.spyOn(fs, "open").mockImplementationOnce(async (...params) => {
      const handle = await open(...params);
      markOpened();
      await release;
      return handle;
    });
    try {
      const root = `/api/sessions/${sess.id}`;
      const response = await h.jsonReq(`${root}/turns`, { content: "请检查文件" });
      const reader = response.body!.getReader();
      await opened;
      let events = "";
      while (!events.includes("running")) {
        const chunk = await reader.read();
        if (chunk.done) break;
        events += new TextDecoder().decode(chunk.value);
      }
      expect(events).toContain("running");
      const revoked = await h.jsonReq(`${root}/workspaces`, {
        expectedVersion: 0, changes: [{ workspaceId: ws.id, choice: "disabled" }],
      }, "PATCH");
      expect(revoked.status).toBe(200);
      resume();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        events += new TextDecoder().decode(chunk.value);
      }
      expect(events).toContain("authorization_changed");
      expect(JSON.stringify(h.requests)).not.toContain("夜风掠过灯塔");
      expect(h.db.prepare("SELECT count(*) FROM workspace_file_citations").pluck().get()).toBe(0);
    } finally {
      resume();
      spy.mockRestore();
    }
  });

  it("keeps keyless providers usable and does not treat configuration errors as empty bindings", async () => {
    const { db, lookupFn } = await createHarness();
    const provider = await createProvider({ db, lookupFn }, {
      name: "免密", kind: "openai-compatible", baseUrl: "https://local.example.test/v1",
      apiKey: "", defaultModel: "fixture", useOutboundProxy: false,
    });
    bindSlot(db, "chat", { providerId: provider.id, modelId: "fixture" });
    expect(boundProviderSecretMatcher(db)("ordinary")).toBe(false);
    db.transaction(() => {
      db.exec("ALTER TABLE model_slot_bindings RENAME TO unavailable_bindings");
      expect(() => boundProviderSecretMatcher(db)).toThrow();
      db.exec("ALTER TABLE unavailable_bindings RENAME TO model_slot_bindings");
    })();
  });

  it("filters non-chat bindings from live citation details, search and read projections", async () => {
    const { h, sess, ws, ref } = await citedWorkspace();
    const fixture = "fixture-vector-credential";
    const provider = await createProvider({ db: h.db, lookupFn: h.lookupFn }, {
      name: "辅助模型", kind: "openai-compatible", baseUrl: "https://aux.example.test/v1",
      apiKey: fixture, defaultModel: "aux", useOutboundProxy: false,
    });
    for (const slot of ["embedding", "memory"] as const) {
      bindSlot(h.db, slot, { providerId: provider.id, modelId: "aux" });
    }
    const path = "chapters/ch01.md";
    writeFileSync(join(h.wsDir, path), `匹配 ${fixture}\n匹配 普通段落\n`);
    const detail = await h.app.request(`/api/sessions/${sess.id}/tool-results/${ref.executionId}`);
    expect.soft(v.parse(ToolResultDetailSchema, await detail.json()).content).toMatchObject({
      kind: "workspace_file", unavailableReason: "path_denied",
    });
    h.queue.push(
      { toolCalls: [{ name: "workspace_search_text", args: { workspaceId: ws.id, query: "匹配" } }] },
      { toolCalls: [{ name: "workspace_read_file", args: { workspaceId: ws.id, path } }] },
      { reply: "结束" },
    );
    const events = await (await h.jsonReq(`/api/sessions/${sess.id}/turns`, { content: "搜索后再读" })).text();
    expect(events).not.toContain(fixture);
    expect(JSON.stringify(h.requests)).toContain("普通段落");
    expect(JSON.stringify(h.requests)).not.toContain(fixture);
    expect(h.db.prepare("SELECT count(*) FROM workspace_file_citations").pluck().get()).toBe(1);
  });

  it("requires approval in ask mode and cancels pending workspace approvals immediately when workspace is revoked", async () => {
    const h = await createHarness();
    const ws = v.parse(
      WorkspaceDtoSchema,
      await (
        await h.jsonReq("/api/workspaces", {
          alias: "项目代码",
          path: h.wsDir,
          enabled: true,
          confirmDataDisclosure: true,
        })
      ).json(),
    );
    const sess = createSession(h.db, {
      assistantProfile: "general",
      samplingParams: { memoryExtractionEnabled: false },
    }).session;

    // Session defaults to `ask` mode -> workspace_read_file pauses for approval
    h.queue.push(
      {
        toolCalls: [
          {
            name: "workspace_read_file",
            args: { workspaceId: ws.id, path: "chapters/ch01.md" },
          },
        ],
      },
      { reply: "已中止读取。" },
    );

    const turnPromise = h.jsonReq(`/api/sessions/${sess.id}/turns`, {
      content: "读文件",
    });

    // Wait for pending_approval execution to appear in ledger, then revoke workspace
    let pendingExec: { status: string } | undefined;
    for (let i = 0; i < 40; i += 1) {
      const execs = (await (
        await h.app.request(`/api/sessions/${sess.id}/tool-executions?pendingOnly=true`)
      ).json()) as { items: Array<{ status: string }> };
      if (execs.items[0]?.status === "pending_approval") {
        pendingExec = execs.items[0];
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(pendingExec?.status).toBe("pending_approval");

    // Revoking workspace cancels pending approval immediately
    const delRes = await h.app.request(`/api/workspaces/${ws.id}`, {
      method: "DELETE",
    });
    expect(delRes.status).toBe(204);

    const turnRes = await turnPromise;
    await turnRes.text();

    const finalExecs = (await (
      await h.app.request(`/api/sessions/${sess.id}/tool-executions`)
    ).json()) as { items: Array<{ status: string; reason: string | null }> };
    expect(finalExecs.items[0]).toMatchObject({
      status: "cancelled",
      reason: "authorization_changed",
    });
  });
});
