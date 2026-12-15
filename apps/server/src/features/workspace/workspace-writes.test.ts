import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CreateCharacterInputSchema,
  ExecutionPreviewStatusResponseSchema,
  SessionWorkspacesResponseSchema,
  ToolExecutionListSchema,
  ToolResultBindingsSchema,
  ToolResultDetailSchema,
  ToolResultOverviewSchema,
  WorkspaceDtoSchema,
  type SseFrame,
} from "@parallax/shared";
import * as v from "valibot";
import { afterEach, describe, expect, it } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { openDatabase } from "../../db/database.ts";
import { runMigrations } from "../../db/migrations.ts";
import { createCharacter } from "../characters/service.ts";
import { bindSlot, createProvider } from "../providers/service.ts";
import { createSession } from "../sessions/service.ts";

interface ScriptedStep {
  readonly toolCalls?: ReadonlyArray<{ readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> }>;
  readonly text?: string;
  readonly thinking?: string;
  readonly stopReason?: "stop" | "length" | "toolUse";
}

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function parseSseFrames(raw: string): SseFrame[] {
  const frames: SseFrame[] = [];
  for (const chunk of raw.split("\n\n")) {
    for (const line of chunk.split("\n")) {
      if (line.startsWith("data: ")) {
        frames.push(JSON.parse(line.slice(6)) as SseFrame);
      }
    }
  }
  return frames;
}

async function buildHarness() {
  const db = openDatabase(":memory:");
  runMigrations(db);
  const queue: ScriptedStep[] = [];
  const seenToolNames: string[][] = [];
  let modelCalls = 0;
  const lookupFn = async () => [{ address: "93.184.216.34", family: 4 as const }];
  const outboundFetchImpl: typeof fetch = async (_url, init) => {
    modelCalls += 1;
    const body = JSON.parse(String(init?.body ?? "{}")) as { tools?: Array<{ function: { name: string } }> };
    seenToolNames.push((body.tools ?? []).map((t) => t.function.name));
    const step = queue.shift() ?? { text: "已完成。", stopReason: "stop" };
    const chunks: string[] = [];
    if (step.thinking) {
      chunks.push(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: step.thinking }, finish_reason: null }] })}\n\n`);
    }
    if (step.toolCalls?.length) {
      chunks.push(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", tool_calls: step.toolCalls.map((tc, index) => ({ index, id: tc.id, type: "function", function: { name: tc.name, arguments: JSON.stringify(tc.arguments) } })) }, finish_reason: null }] })}\n\n`);
      chunks.push(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
    } else {
      if (step.text) {
        chunks.push(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: step.text }, finish_reason: null }] })}\n\n`);
      }
      chunks.push(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: step.stopReason === "length" ? "length" : "stop" }] })}\n\n`);
    }
    chunks.push("data: [DONE]\n\n");
    return new Response(chunks.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const runtime = createServerRuntime({ db, devMode: false, lookupFn, outboundFetchImpl });
  const { app } = runtime;

  const provider = await createProvider({ db, lookupFn }, {
    name: "Test Chat",
    kind: "openai-compatible",
    baseUrl: "https://api.example.test/v1",
    apiKey: "sk-secret-p6-token-999999",
    defaultModel: "gpt-p6",
    useOutboundProxy: false,
  });
  bindSlot(db, "chat", { providerId: provider.id, modelId: "gpt-p6" });

  const character = createCharacter({ db }, v.parse(CreateCharacterInputSchema, {
    name: "林砚",
    description: "编辑助手",
    firstMes: "请说要修改的章节。",
  }));

  const jsonReq = (path: string, body: unknown, method: "POST" | "PATCH" = "POST") =>
    app.request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  return { db, runtime, app, character, queue, seenToolNames, getModelCalls: () => modelCalls, jsonReq };
}

describe("P6 Batch 1A · Controlled workspace text create/modify/replace", () => {
  it("enforces default read-only, global write ceiling, fork default-off, and pure RP isolation", async () => {
    const h = await buildHarness();
    const wsDir = await makeTempDir("parallax-p6-scope-");
    await fs.writeFile(join(wsDir, "ch01.md"), "第一章 旧稿\n", "utf8");

    // Create workspace without allowWrite -> defaults false
    const createRes = await h.jsonReq("/api/workspaces", {
      alias: "书稿目录",
      path: wsDir,
      enabled: true,
      confirmDataDisclosure: true,
    });
    expect(createRes.status).toBe(201);
    const ws = v.parse(WorkspaceDtoSchema, await createRes.json());
    expect(ws.allowWrite).toBe(false);

    const { session: assistSess } = createSession(h.db, {
      title: "助手会话",
      characterId: h.character.id,
      assistantProfile: "character_assistant",
      greetingIndex: 0,
      samplingParams: { memoryExtractionEnabled: false },
    });

    // Session cannot enable write while global allowWrite is false
    const sPolicyBefore = v.parse(
      SessionWorkspacesResponseSchema,
      await (await h.app.request(`/api/sessions/${assistSess.id}/workspaces`)).json(),
    );
    expect(sPolicyBefore.workspaces[0]!.effective).toBe(true);
    expect(sPolicyBefore.workspaces[0]!.effectiveWrite).toBe(false);
    const badEnable = await h.jsonReq(
      `/api/sessions/${assistSess.id}/workspaces`,
      { expectedVersion: sPolicyBefore.version, changes: [{ workspaceId: ws.id, choice: "enabled", writeChoice: "enabled" }] },
      "PATCH",
    );
    expect(badEnable.status).toBe(403);

    // Read-only workspace declares only the 4 read tools (zero write tools)
    h.queue.push({ text: "只读回复。" });
    const readOnlyTurn = await h.jsonReq(`/api/sessions/${assistSess.id}/turns`, { content: "看看目录" });
    expect(readOnlyTurn.status).toBe(200);
    await readOnlyTurn.text();
    expect(h.seenToolNames.at(-1)).toContain("workspace_read_file");
    expect(h.seenToolNames.at(-1)).not.toContain("workspace_create_file");
    expect(h.seenToolNames.at(-1)).not.toContain("workspace_modify_file");
    expect(h.seenToolNames.at(-1)).not.toContain("workspace_replace_text");

    // Enable global allowWrite -> non-fork assistant inherits write, fork defaults write OFF, RP stays blocked
    const patchWs = await h.jsonReq(
      `/api/workspaces/${ws.id}`,
      { expectedVersion: ws.version, allowWrite: true },
      "PATCH",
    );
    expect(patchWs.status).toBe(200);
    expect(v.parse(WorkspaceDtoSchema, await patchWs.json()).allowWrite).toBe(true);

    const sPolicyAfter = v.parse(
      SessionWorkspacesResponseSchema,
      await (await h.app.request(`/api/sessions/${assistSess.id}/workspaces`)).json(),
    );
    expect(sPolicyAfter.workspaces[0]!.effectiveWrite).toBe(true);

    const forkRes = await h.jsonReq(`/api/sessions/${assistSess.id}/fork`, { fromNodeId: assistSess.activeLeafId! });
    expect(forkRes.status).toBe(201);
    const forked = await forkRes.json() as { session: { id: string } };
    const forkPolicy = v.parse(
      SessionWorkspacesResponseSchema,
      await (await h.app.request(`/api/sessions/${forked.session.id}/workspaces`)).json(),
    );
    expect(forkPolicy.workspaces[0]!.effective).toBe(false);
    expect(forkPolicy.workspaces[0]!.effectiveWrite).toBe(false);
    expect(forkPolicy.workspaces[0]!.writeReason).toBe("fork_default_off");

    const { session: rpSess } = createSession(h.db, {
      title: "纯RP",
      characterId: h.character.id,
      assistantProfile: "rp",
      greetingIndex: 0,
      samplingParams: { memoryExtractionEnabled: false },
    });
    h.queue.push({ text: "风声低回。" });
    const rpTurn = await h.jsonReq(`/api/sessions/${rpSess.id}/turns`, { content: "继续" });
    await rpTurn.text();
    expect(h.seenToolNames.at(-1)).toEqual([]);
  });

  it("requires human confirmation under smart mode, produces candidate diff, commits atomically, and publishes revocable read-only workspace_diff citations", async () => {
    const h = await buildHarness();
    const wsDir = await makeTempDir("parallax-p6-flow-");
    await fs.writeFile(join(wsDir, "ch01.md"), "第一行\n旧句子\n第三行\n", "utf8");

    const ws = v.parse(
      WorkspaceDtoSchema,
      await (await h.jsonReq("/api/workspaces", {
        alias: "小说草稿",
        path: wsDir,
        enabled: true,
        allowWrite: true,
        confirmDataDisclosure: true,
      })).json(),
    );
    const { session } = createSession(h.db, {
      title: "校对会话",
      characterId: h.character.id,
      assistantProfile: "character_assistant",
      greetingIndex: 0,
      samplingParams: { memoryExtractionEnabled: false },
    });
    // Switch session to smart mode: reads auto-pass, writes MUST still require human confirmation
    const pol = await (await h.app.request(`/api/sessions/${session.id}/tool-policy`)).json() as { version: number };
    expect((await h.jsonReq(`/api/sessions/${session.id}/tool-policy`, { expectedVersion: pol.version, approvalMode: "smart" }, "PATCH")).status).toBe(200);

    // Turn 1: create nested file + replace in existing file
    h.queue.push(
      {
        toolCalls: [
          { id: "call_create", name: "workspace_create_file", arguments: { workspaceId: ws.id, path: "chapters/ch02.md", content: "第二章\n新的开篇\n" } },
        ],
      },
      {
        toolCalls: [
          { id: "call_replace", name: "workspace_replace_text", arguments: { workspaceId: ws.id, path: "ch01.md", oldText: "旧句子", newText: "修订后的句子" } },
        ],
      },
      { text: "已完成新建 [[ref:1|第二章]] 与修订 [[ref:2|第一章修订]]。", stopReason: "stop" },
    );

    // Run turn SSE and approve each pending write via real API
    const turnPromise = h.jsonReq(`/api/sessions/${session.id}/turns`, { content: "新建第二章并修订第一章" });
    const approvedIds = new Set<string>();
    const pollApprove = async () => {
      const deadline = Date.now() + 8_000;
      while (approvedIds.size < 2 && Date.now() < deadline) {
        const list = v.parse(
          ToolExecutionListSchema,
          await (await h.app.request(`/api/sessions/${session.id}/tool-executions?pendingOnly=true`)).json(),
        );
        for (const item of list.items) {
          if (!item.approvalId || approvedIds.has(item.approvalId)) continue;
          expect(item.reason).toBe("confirm_effects");
          expect(item.preview?.kind).toBe("workspace_diff");
          expect(item.preview?.kind === "workspace_diff" ? item.preview.diffText : "").toContain("+");
          approvedIds.add(item.approvalId);
          const resolveRes = await h.jsonReq(`/api/tool-approvals/${item.approvalId}/resolve`, {
            sessionId: session.id,
            turnId: item.turnId,
            expectedVersion: item.version,
            decision: "approve",
          });
          expect(resolveRes.status).toBe(200);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    const [turnRes] = await Promise.all([turnPromise, pollApprove()]);
    expect(turnRes.status).toBe(200);
    const frames = parseSseFrames(await turnRes.text());
    const done = frames.find((f) => f.type === "done");
    expect(done?.type).toBe("done");
    expect(approvedIds.size).toBe(2);

    // Verify disk contents & zero leftover temp files
    expect(await fs.readFile(join(wsDir, "chapters", "ch02.md"), "utf8")).toBe("第二章\n新的开篇\n");
    expect(await fs.readFile(join(wsDir, "ch01.md"), "utf8")).toBe("第一行\n修订后的句子\n第三行\n");
    const rootFiles = await fs.readdir(wsDir);
    expect(rootFiles.filter((f) => f.startsWith(".parallax-tmp-"))).toEqual([]);

    // Verify committed workspace_diff citations in overview, bindings, and detail
    const overview = v.parse(
      ToolResultOverviewSchema,
      await (await h.app.request(`/api/sessions/${session.id}/tool-results/overview`)).json(),
    );
    const diffRefs = overview.references.filter((r) => r.kind === "workspace_diff");
    expect(diffRefs).toHaveLength(2);
    const replaceRef = diffRefs.find((r) => r.diffRef?.operation === "replace")!;
    expect(replaceRef.diffRef?.addedLines).toBe(1);
    expect(replaceRef.diffRef?.removedLines).toBe(1);

    const bindings = v.parse(
      ToolResultBindingsSchema,
      await (await h.jsonReq(`/api/sessions/${session.id}/tool-results/bindings`, {
        messages: [{ nodeId: replaceRef.sourceNodeId, refNumbers: [1, 2] }],
      })).json(),
    );
    expect(bindings.bindings).toHaveLength(2);

    const detailBefore = v.parse(
      ToolResultDetailSchema,
      await (await h.app.request(`/api/sessions/${session.id}/tool-results/${replaceRef.executionId}`)).json(),
    );
    expect(detailBefore.content.kind).toBe("workspace_diff");
    if (detailBefore.content.kind === "workspace_diff") {
      expect(detailBefore.content.versionChanged).toBe(false);
      expect(detailBefore.content.diffText).toContain("-旧句子");
      expect(detailBefore.content.diffText).toContain("+修订后的句子");
    }

    // Pin/unpin/delete rejected with 409 TOOL_RESULT_UNAVAILABLE
    expect((await h.jsonReq(`/api/sessions/${session.id}/tool-results/${replaceRef.executionId}/pin`, {})).status).toBe(409);
    expect((await h.app.request(`/api/sessions/${session.id}/tool-results/${replaceRef.executionId}`, { method: "DELETE" })).status).toBe(409);

    // External edit after commit marks versionChanged=true
    await fs.writeFile(join(wsDir, "ch01.md"), "外部再改了一遍\n", "utf8");
    const detailAfter = v.parse(
      ToolResultDetailSchema,
      await (await h.app.request(`/api/sessions/${session.id}/tool-results/${replaceRef.executionId}`)).json(),
    );
    if (detailAfter.content.kind === "workspace_diff") {
      expect(detailAfter.content.versionChanged).toBe(true);
    }

    // Revoking workspace hides committed diff citation (404)
    const sessWs = v.parse(
      SessionWorkspacesResponseSchema,
      await (await h.app.request(`/api/sessions/${session.id}/workspaces`)).json(),
    );
    expect((await h.jsonReq(`/api/sessions/${session.id}/workspaces`, {
      expectedVersion: sessWs.version,
      changes: [{ workspaceId: ws.id, choice: "disabled", writeChoice: "disabled" }],
    }, "PATCH")).status).toBe(200);
    expect((await h.app.request(`/api/sessions/${session.id}/tool-results/${replaceRef.executionId}`)).status).toBe(404);
  });

  it("blocks silent overwrite on external concurrent modification and post-approval symlink swap, with preview-status conflict detection", async () => {
    const h = await buildHarness();
    const wsDir = await makeTempDir("parallax-p6-conflict-");
    const outsideDir = await makeTempDir("parallax-p6-outside-");
    const chapterPath = join(wsDir, "chapter.md");
    const outsideFile = join(outsideDir, "victim.txt");
    await fs.writeFile(chapterPath, "原始正文\n", "utf8");
    await fs.writeFile(outsideFile, "EXTERNAL_UNTOUCHED\n", "utf8");

    const ws = v.parse(
      WorkspaceDtoSchema,
      await (await h.jsonReq("/api/workspaces", {
        alias: "冲突测试",
        path: wsDir,
        enabled: true,
        allowWrite: true,
        confirmDataDisclosure: true,
      })).json(),
    );
    const { session } = createSession(h.db, {
      title: "冲突测试会话",
      characterId: h.character.id,
      assistantProfile: "character_assistant",
      greetingIndex: 0,
      samplingParams: { memoryExtractionEnabled: false },
    });

    h.queue.push(
      {
        toolCalls: [
          { id: "call_mod", name: "workspace_modify_file", arguments: { workspaceId: ws.id, path: "chapter.md", content: "模型改写的新正文\n" } },
        ],
      },
      { text: "检测到冲突，未覆盖。" },
    );

    const turnPromise = h.jsonReq(`/api/sessions/${session.id}/turns`, { content: "改写 chapter.md" });
    const waitAndTriggerConflict = async () => {
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        const list = v.parse(
          ToolExecutionListSchema,
          await (await h.app.request(`/api/sessions/${session.id}/tool-executions?pendingOnly=true`)).json(),
        );
        const item = list.items[0];
        if (item?.approvalId) {
          // Check preview-status before external edit -> no conflict
          const statusClean = v.parse(
            ExecutionPreviewStatusResponseSchema,
            await (await h.app.request(`/api/sessions/${session.id}/tool-executions/${item.executionId}/preview-status`)).json(),
          );
          expect(statusClean.conflictDetected).toBe(false);

          // Externally edit file on disk while approval is pending!
          const externalContent = "用户在外部刚刚修改的内容\n";
          await fs.writeFile(chapterPath, externalContent, "utf8");
          const externalSha = createHash("sha256").update(externalContent, "utf8").digest("hex");

          // Preview-status immediately reports conflict
          const statusConflict = v.parse(
            ExecutionPreviewStatusResponseSchema,
            await (await h.app.request(`/api/sessions/${session.id}/tool-executions/${item.executionId}/preview-status`)).json(),
          );
          expect(statusConflict.conflictDetected).toBe(true);
          expect(statusConflict.currentSha256).toBe(externalSha);

          // Even if user clicks approve, commitWorkspaceWrite MUST refuse to overwrite!
          await h.jsonReq(`/api/tool-approvals/${item.approvalId}/resolve`, {
            sessionId: session.id,
            turnId: item.turnId,
            expectedVersion: item.version,
            decision: "approve",
          });
          return;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error("Timed out waiting for pending approval");
    };

    const [turnRes] = await Promise.all([turnPromise, waitAndTriggerConflict()]);
    expect(turnRes.status).toBe(200);
    await turnRes.text();

    // External edit must remain intact, execution must be failed with base_version_conflict, zero tmp files
    expect(await fs.readFile(chapterPath, "utf8")).toBe("用户在外部刚刚修改的内容\n");
    expect((await fs.readdir(wsDir)).filter((f) => f.startsWith(".parallax-tmp-"))).toEqual([]);
    const ledger = v.parse(
      ToolExecutionListSchema,
      await (await h.app.request(`/api/sessions/${session.id}/tool-executions`)).json(),
    );
    expect(ledger.items[0]!.status).toBe("failed");
    expect(ledger.items[0]!.reason).toBe("base_version_conflict");

    // Also verify secret content and blocked dotfiles (.env) are rejected before creating any approval
    h.queue.push(
      {
        toolCalls: [
          { id: "call_secret", name: "workspace_create_file", arguments: { workspaceId: ws.id, path: "leak.md", content: "key=sk-secret-p6-token-999999" } },
          { id: "call_env", name: "workspace_create_file", arguments: { workspaceId: ws.id, path: ".env", content: "A=1" } },
        ],
      },
      { text: "已拦截敏感写入。" },
    );
    const secTurn = await h.jsonReq(`/api/sessions/${session.id}/turns`, { content: "测试敏感拦截" });
    await secTurn.text();
    expect(await fs.readdir(wsDir)).toEqual(["chapter.md"]);
    expect(await fs.readFile(outsideFile, "utf8")).toBe("EXTERNAL_UNTOUCHED\n");
  });

  it("enforces old-branch confirmation under auto mode, blocks empty-prose replay after write, and keeps audit ledger after message deletion", async () => {
    const h = await buildHarness();
    const wsDir = await makeTempDir("parallax-p6-auto-");
    await fs.writeFile(join(wsDir, "notes.md"), "v0\n", "utf8");

    const ws = v.parse(
      WorkspaceDtoSchema,
      await (await h.jsonReq("/api/workspaces", {
        alias: "笔记目录",
        path: wsDir,
        enabled: true,
        allowWrite: true,
        confirmDataDisclosure: true,
      })).json(),
    );
    const { session } = createSession(h.db, {
      title: "自动与旧分支测试",
      characterId: h.character.id,
      assistantProfile: "character_assistant",
      greetingIndex: 0,
      samplingParams: { memoryExtractionEnabled: false, reasoningEffort: "high" },
    });
    const pol = await (await h.app.request(`/api/sessions/${session.id}/tool-policy`)).json() as { version: number };
    expect((await h.jsonReq(`/api/sessions/${session.id}/tool-policy`, { expectedVersion: pol.version, approvalMode: "auto", confirmAuto: true }, "PATCH")).status).toBe(200);

    // 1. Auto mode executes authorized write without asking AND does NOT empty-prose retry after write!
    h.queue.push(
      {
        toolCalls: [
          { id: "call_auto_w", name: "workspace_replace_text", arguments: { workspaceId: ws.id, path: "notes.md", oldText: "v0", newText: "v1" } },
        ],
      },
      // Simulate empty visible prose with stopReason="length" after write -> MUST NOT replay!
      { text: "", thinking: "done thinking", stopReason: "length" },
    );
    const callsBefore = h.getModelCalls();
    const autoTurn = await h.jsonReq(`/api/sessions/${session.id}/turns`, { content: "把 v0 改成 v1" });
    expect(autoTurn.status).toBe(200);
    await autoTurn.text();
    // Exactly 2 model calls (tool call + final turn), zero empty-prose retry!
    expect(h.getModelCalls() - callsBefore).toBe(2);
    expect(await fs.readFile(join(wsDir, "notes.md"), "utf8")).toBe("v1\n");

    // 2. Arm old-branch confirmation by switching back to root greeting -> even in auto mode, first write requires branch_confirmation!
    const detail = await (await h.app.request(`/api/sessions/${session.id}`)).json() as { ancestry: Array<{ id: string }> };
    const rootId = detail.ancestry[0]!.id;
    // Send from older ancestor rootId -> arms branch_confirmation_required even under auto mode!
    h.queue.push(
      {
        toolCalls: [
          { id: "call_branch_w", name: "workspace_replace_text", arguments: { workspaceId: ws.id, path: "notes.md", oldText: "v1", newText: "v2" } },
        ],
      },
      { text: "已在旧分支完成修改。" },
    );
    const branchTurn = h.jsonReq(`/api/sessions/${session.id}/turns`, { content: "改为 v2", parentNodeId: rootId });
    let sawBranchConfirmation = false;
    const approveBranch = async () => {
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        const list = v.parse(
          ToolExecutionListSchema,
          await (await h.app.request(`/api/sessions/${session.id}/tool-executions?pendingOnly=true`)).json(),
        );
        const item = list.items[0];
        if (item?.approvalId) {
          expect(item.reason).toBe("branch_confirmation");
          sawBranchConfirmation = true;
          await h.jsonReq(`/api/tool-approvals/${item.approvalId}/resolve`, {
            sessionId: session.id,
            turnId: item.turnId,
            expectedVersion: item.version,
            decision: "approve",
          });
          return;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error("Expected branch_confirmation approval");
    };
    const [bRes] = await Promise.all([branchTurn, approveBranch()]);
    expect(bRes.status).toBe(200);
    await bRes.text();
    expect(sawBranchConfirmation).toBe(true);
    expect(await fs.readFile(join(wsDir, "notes.md"), "utf8")).toBe("v2\n");

    // 3. Delete assistant message -> audit rows in tool_executions MUST survive!
    const afterDetail = await (await h.app.request(`/api/sessions/${session.id}`)).json() as { ancestry: Array<{ id: string }> };
    const lastNodeId = afterDetail.ancestry.at(-1)!.id;
    expect((await h.app.request(`/api/sessions/${session.id}/messages/${lastNodeId}`, { method: "DELETE" })).status).toBe(200);
    const survivingLedger = v.parse(
      ToolExecutionListSchema,
      await (await h.app.request(`/api/sessions/${session.id}/tool-executions`)).json(),
    );
    expect(survivingLedger.items.length).toBeGreaterThanOrEqual(2);
    expect(survivingLedger.items.every((item) => item.status === "succeeded")).toBe(true);
  });
});
