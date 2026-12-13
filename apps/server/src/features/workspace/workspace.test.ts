import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import {
  SessionWorkspacesResponseSchema,
  ToolResultDetailSchema,
  ToolResultOverviewSchema,
  ValidateWorkspacePathResponseSchema,
  WorkspaceDtoSchema,
  WorkspaceListResponseSchema,
  WorkspacePreviewResponseSchema,
} from "@parallax/shared";
import * as v from "valibot";
import { afterEach, describe, expect, it } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { bindSlot, createProvider } from "../providers/service.ts";
import { createSession, getSessionDetail } from "../sessions/service.ts";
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
  it("blocks traversal, sibling prefix escapes, Windows junctions, dotfiles, keys, databases, binaries, and configured secrets", () => {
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

    const validated = validateWorkspaceRoot(root);
    const key = canonicalPathKey(validated.rootPath);

    // Directory listing excludes dotfiles, .pem, .db, and junctions/symlinks
    const listed = listContainedDirectory(validated.rootPath, key, "");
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
      expect(() =>
        resolveContainedPath(validated.rootPath, key, bad),
      ).toThrow();
    }

    // Root validation rejects filesystem root, junction root, and app DB directory
    expect(() => validateWorkspaceRoot(parse(root).root)).toThrow();
    expect(() => validateWorkspaceRoot(linkPath)).toThrow();
    const fakeDbPath = join(root, "data", "parallax.db");
    mkdirSync(join(root, "data"), { recursive: true });
    expect(() => validateWorkspaceRoot(root, fakeDbPath)).toThrow();

    // Binary file detected by stat and rejected by read
    const binStat = statContainedEntry(validated.rootPath, key, "image.bin");
    expect(binStat.isText).toBe(false);
    expect(() =>
      readContainedTextSegment(validated.rootPath, key, "image.bin"),
    ).toThrow(/二进制/);

    // Configured real secret rejected by read and excluded by search
    const containsSecret = (text: string) => text.includes("MY_LIVE_API_KEY_999");
    expect(() =>
      readContainedTextSegment(
        validated.rootPath,
        key,
        "leak.txt",
        1,
        20,
        containsSecret,
      ),
    ).toThrow(/敏感凭据/);

    // Search finds chapter text, skips junction/sibling/dotfiles/secrets
    const hit = searchContainedText(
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
    const outsideHit = searchContainedText(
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
  async function createHarness() {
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

    return { wsDir, db, app, runtime, requests, queue, bindModel, jsonReq };
  }

  it("validates, registers, previews, auto-runs read tools in smart mode, binds citations with version drift detection, survives model switch, and enforces revocation/fork/edit/replay boundaries", async () => {
    const h = await createHarness();

    // 1) Validate & register workspace on local server (requires explicit confirmDataDisclosure)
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

    const createRes = await h.jsonReq("/api/workspaces", {
      alias: "小说目录",
      path: h.wsDir,
      enabled: true,
      confirmDataDisclosure: true,
    });
    expect(createRes.status).toBe(201);
    const ws = v.parse(WorkspaceDtoSchema, await createRes.json());
    expect(ws.alias).toBe("小说目录");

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

    // 2) Create general session -> switch to `smart` mode -> read tools auto-approve as trusted_read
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

    // Model never received the host absolute path, and received [[ref:1]] only for read_file
    expect(JSON.stringify(h.requests)).not.toContain(ws.rootPath);
    expect(JSON.stringify(h.requests.at(-1))).toContain("[[ref:1]]");
    expect(JSON.stringify(h.requests.at(-1))).toContain("夜风掠过灯塔");

    // 3) Check zero file content leaked into SQLite `tool_results`, `message_nodes.metadata_json`, or chat export
    expect(h.db.prepare("SELECT count(*) FROM tool_results").pluck().get()).toBe(0);
    const exportRes = await h.app.request(`/api/sessions/${sess.id}/export?format=json`);
    const exportText = await exportRes.text();
    expect(exportText).not.toContain("夜风掠过灯塔");
    expect(exportText).not.toContain(ws.rootPath);

    // 4) Overview exposes workspace_file citation without file body; detail reads on demand with versionChanged=false
    const ov1 = v.parse(
      ToolResultOverviewSchema,
      await (await h.app.request(`/api/sessions/${sess.id}/tool-results/overview`)).json(),
    );
    expect(ov1.references).toHaveLength(1);
    const ref = ov1.references[0]!;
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

    // 5) Switching chat model does NOT revoke workspace authorization or invalidate file citation!
    h.bindModel("another-chat-model");
    const detailAfterModelSwitch = await h.app.request(
      `/api/sessions/${sess.id}/tool-results/${ref.executionId}`,
    );
    expect(detailAfterModelSwitch.status).toBe(200);

    // 6) Modifying the source file on disk flags versionChanged: true (never pretends disk matches old snapshot)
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

    // 7) Deleting the file on disk returns clean unavailableReason: "file_missing"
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

    // 8) Fork does NOT inherit workspace grants or file citations, and declares zero workspace tools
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
    expect(h.requests.at(-1)!.tools).toBeUndefined();

    // 9) Swipe / Continue never declare workspace tools
    const reqCountBeforeSwipe = h.requests.length;
    h.queue.push({ reply: "重掷回复" });
    await (await h.jsonReq(`/api/sessions/${sess.id}/swipe`, { targetNodeId: leafId })).text();
    expect(h.requests.length).toBe(reqCountBeforeSwipe + 1);
    expect(h.requests.at(-1)!.tools).toBeUndefined();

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
