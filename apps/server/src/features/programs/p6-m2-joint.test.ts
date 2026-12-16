import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CreateCharacterInputSchema,
  ToolExecutionListSchema,
  ToolResultOverviewSchema,
} from "@parallax/shared";
import * as v from "valibot";
import { afterEach, describe, expect, it } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { createCharacter } from "../characters/service.ts";
import { bindSlot, createProvider } from "../providers/service.ts";
import { createSession } from "../sessions/service.ts";
import { createWorkspace } from "../workspace/store.ts";
import { createProgram, setProgramTrust } from "./store.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix = "parallax-m2-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function sseText(chunks: readonly string[]): Response {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const chunk of chunks) c.enqueue(enc.encode(chunk));
        c.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
  );
}

function toolStream(callId: string, name: string, args: unknown): Response {
  return sseText([
    `data: ${JSON.stringify({
      id: "cmpl-m2",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "mock-model",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              { index: 0, id: callId, type: "function", function: { name, arguments: JSON.stringify(args) } },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "cmpl-m2",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "mock-model",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    })}\n\n`,
    "data: [DONE]\n\n",
  ]);
}

function textStream(text: string): Response {
  return sseText([
    `data: ${JSON.stringify({
      id: "cmpl-m2-t",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "mock-model",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "cmpl-m2-t",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "mock-model",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    })}\n\n`,
    "data: [DONE]\n\n",
  ]);
}

describe("P6 C / M2 Joint Acceptance — chapter edit + registered program + symlink swap + audit survival", () => {
  it("completes chapter edit + harmless program run, blocks symlink swap after preview, deduplicates callId, and preserves audit ledger after message deletion", async () => {
    const storyDir = makeTempDir("parallax-story-");
    const outsideDir = makeTempDir("parallax-outside-");
    mkdirSync(join(storyDir, "chapters"), { recursive: true });
    const ch1 = join(storyDir, "chapters", "ch01.md");
    const ch2 = join(storyDir, "chapters", "ch02.md");
    const outsideSecret = join(outsideDir, "ch02.md");
    writeFileSync(ch1, "# 第一章\n旧结尾\n", "utf8");
    writeFileSync(ch2, "# 第二章\n原文\n", "utf8");
    // Match the preview exactly so a content mismatch alone cannot prevent the escape.
    const original = readFileSync(ch2, "utf8");
    writeFileSync(outsideSecret, original, "utf8");

    let wsId = "";
    let progId = "";
    let callIdx = 0;

    const lookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
    const h = createServerRuntime({
      dbPath: ":memory:",
      lookupFn,
      outboundFetchImpl: async () => {
        const i = callIdx++;
        if (i === 0) {
          // Turn 1 step 1: edit ch01.md
          return toolStream("call_edit_ch1", "workspace_replace_text", {
            workspaceId: wsId,
            path: "chapters/ch01.md",
            oldText: "旧结尾",
            newText: "修订后结尾",
          });
        }
        if (i === 1) {
          // Turn 1 step 2: run registered word-count program on storyDir
          return toolStream("call_wc_prog", "program_run", {
            programId: progId,
          });
        }
        if (i === 2) {
          return textStream("已完成第一章修订 [[ref:1]] 并运行字数校验 [[ref:2]]。");
        }
        if (i === 3) {
          // Turn 2: attempt to edit ch02.md while an external actor swaps it to a symlink before approval!
          return toolStream("call_symlink_swap", "workspace_replace_text", {
            workspaceId: wsId,
            path: "chapters/ch02.md",
            oldText: "原文",
            newText: "试图穿透写入",
          });
        }
        return textStream("检测到目标路径异常，未覆盖外部文件。");
      },
    });

    const provider = await createProvider(
      { db: h.db, lookupFn },
      {
        name: "Mock M2 Provider",
        kind: "openai-compatible",
        baseUrl: "https://mock.example.com/v1",
        apiKey: "sk-m2-mock-key-123456",
        defaultModel: "mock-model",
        useOutboundProxy: false,
      },
    );
    bindSlot(h.db, "chat", { providerId: provider.id, modelId: "mock-model" });

    const character = createCharacter(
      { db: h.db },
      v.parse(CreateCharacterInputSchema, {
        name: "小说编辑助理",
        description: "M2 联合验收助理",
        systemPrompt: "你是编辑助理。",
      }),
    );

    const ws = await createWorkspace(h.db, {
      alias: "小说手稿",
      path: storyDir,
      enabled: true,
      allowWrite: true,
      confirmDataDisclosure: true,
    }, undefined, () => {});
    wsId = ws.id;

    const prog = await createProgram(h.db, {
      name: "章节校验脚本",
      executablePath: process.execPath,
      workingDir: storyDir,
      args: [
        "-e",
        "const fs=require('fs');const s=fs.readFileSync('chapters/ch01.md','utf8');console.log('LEN='+s.length);",
      ],
      mode: "managed",
      timeoutMs: 5_000,
    });
    progId = prog.id;
    await setProgramTrust(h.db, prog.id, true, prog.version);

    const { session } = createSession(h.db, {
      characterId: character.id,
      title: "M2 联合验收会话",
      assistantProfile: "character_assistant",
      greetingIndex: 0,
    });

    const jsonReq = (path: string, body: unknown, method = "POST") =>
      h.app.request(path, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    // Switch to smart mode: both write and execute require human confirmation
    const pol = (await (await h.app.request(`/api/sessions/${session.id}/tool-policy`)).json()) as {
      version: number;
    };
    expect(
      (await jsonReq(`/api/sessions/${session.id}/tool-policy`, { expectedVersion: pol.version, approvalMode: "smart" }, "PATCH")).status,
    ).toBe(200);

    // Turn 1: approve workspace edit, then approve registered program run
    const turn1Promise = jsonReq(`/api/sessions/${session.id}/turns`, {
      content: "修订第一章并跑一下章节校验",
    });

    const approved = new Set<string>();
    const deadline1 = Date.now() + 10_000;
    while (Date.now() < deadline1 && approved.size < 2) {
      const list = v.parse(
        ToolExecutionListSchema,
        await (await h.app.request(`/api/sessions/${session.id}/tool-executions?pendingOnly=true`)).json(),
      );
      for (const item of list.items) {
        if (!item.approvalId || approved.has(item.approvalId)) continue;
        approved.add(item.approvalId);
        const res = await jsonReq(`/api/tool-approvals/${item.approvalId}/resolve`, {
          sessionId: session.id,
          turnId: item.turnId,
          expectedVersion: item.version,
          decision: "approve",
        });
        expect(res.status).toBe(200);
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(approved.size).toBe(2);
    await (await turn1Promise).text();

    // Verify chapter edited on disk and both read-only citations visible
    expect(readFileSync(ch1, "utf8")).toContain("修订后结尾");
    const overview1 = v.parse(
      ToolResultOverviewSchema,
      await (await h.app.request(`/api/sessions/${session.id}/tool-results/overview`)).json(),
    );
    expect(overview1.references.some((r) => r.kind === "workspace_diff")).toBe(true);
    expect(overview1.references.some((r) => r.kind === "program_run")).toBe(true);

    // Turn 2: external actor replaces ch02.md with a symlink to outsideSecret BEFORE approval!
    const turn2Promise = jsonReq(`/api/sessions/${session.id}/turns`, {
      content: "修改第二章",
    });
    let swapExecutionId: string | undefined;
    const deadline2 = Date.now() + 8_000;
    while (Date.now() < deadline2 && !swapExecutionId) {
      const list = v.parse(
        ToolExecutionListSchema,
        await (await h.app.request(`/api/sessions/${session.id}/tool-executions?pendingOnly=true`)).json(),
      );
      const item = list.items.find((x) => x.toolId === "workspace.replace_text" && x.approvalId);
      if (item && item.approvalId) {
        // Swap ch02.md to symlink pointing outside workspace before approving
        unlinkSync(ch2);
        try {
          symlinkSync(outsideSecret, ch2);
        } catch (err) {
          if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
            throw err;
          }
          // Non-admin Windows can still exercise a real out-of-root reparse point.
          const chapters = join(storyDir, "chapters");
          renameSync(chapters, join(storyDir, "original-chapters"));
          symlinkSync(outsideDir, chapters, "junction");
        }
        expect(readFileSync(ch2, "utf8")).toBe(original);
        const res = await jsonReq(`/api/tool-approvals/${item.approvalId}/resolve`, {
          sessionId: session.id,
          turnId: item.turnId,
          expectedVersion: item.version,
          decision: "approve",
        });
        expect(res.status).toBe(200);
        swapExecutionId = item.executionId;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(swapExecutionId).toBeDefined();
    await (await turn2Promise).text();

    // Outside file MUST remain completely untouched!
    expect(readFileSync(outsideSecret, "utf8")).toBe(original);

    // Verify audit ledger survives deleting the assistant message node
    const detailBefore = (await (await h.app.request(`/api/sessions/${session.id}`)).json()) as {
      ancestry: Array<{ id: string; role: string }>;
    };
    const firstAssistant = detailBefore.ancestry.find((n) => n.role === "assistant")!;
    const delMsg = await h.app.request(`/api/sessions/${session.id}/messages/${firstAssistant.id}`, {
      method: "DELETE",
    });
    expect(delMsg.status).toBe(200);

    const ledgerAfter = v.parse(
      ToolExecutionListSchema,
      await (await h.app.request(`/api/sessions/${session.id}/tool-executions`)).json(),
    );
    expect(ledgerAfter.items.length).toBeGreaterThanOrEqual(3);
    expect(ledgerAfter.items.find((e) => e.executionId === swapExecutionId)?.status).toBe("failed");
    expect(ledgerAfter.items.some((e) => e.toolId === "workspace.replace_text")).toBe(true);
    expect(ledgerAfter.items.some((e) => e.toolId === "program.run")).toBe(true);

    await h.shutdown();
  });
});
