import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CreateCharacterInputSchema,
  PROGRAM_LIMITS,
  ToolExecutionListSchema,
  ToolResultDetailSchema,
  ToolResultOverviewSchema,
} from "@parallax/shared";
import * as v from "valibot";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { createCharacter } from "../characters/service.ts";
import { bindSlot, createProvider } from "../providers/service.ts";
import { createSession } from "../sessions/service.ts";
import { TaskTracker } from "../../lib/task-tracker.ts";
import { ExecutionService } from "../tools/executions.ts";
import { runRegisteredProgram } from "./runner.ts";
import { createProgram, setProgramTrust } from "./store.ts";

const TEST_API_KEY = "sk-parallax-program-secret-99887766";
const tempDirs: string[] = [];

function makeTempDir(prefix = "parallax-prog-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 200 });
  }
});

function sseText(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

function openAiToolCallStream(
  callId: string,
  name: string,
  argsObj: unknown,
): Response {
  const argsJson = JSON.stringify(argsObj);
  return sseText([
    `data: ${JSON.stringify({
      id: "chatcmpl-prog-tool",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "mock-model",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: callId,
                type: "function",
                function: { name, arguments: argsJson },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "chatcmpl-prog-tool",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "mock-model",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    })}\n\n`,
    "data: [DONE]\n\n",
  ]);
}

function openAiTextStream(text: string): Response {
  return sseText([
    `data: ${JSON.stringify({
      id: "chatcmpl-prog-text",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "mock-model",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "chatcmpl-prog-text",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "mock-model",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    })}\n\n`,
    "data: [DONE]\n\n",
  ]);
}

async function setupHarness(
  onModelCall: (callIndex: number, body: Record<string, unknown>) => Response,
) {
  let callIndex = 0;
  const lookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
  const runtime = createServerRuntime({
    dbPath: ":memory:",
    lookupFn,
    outboundFetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return onModelCall(callIndex++, body);
    },
  });

  const provider = await createProvider(
    { db: runtime.db, lookupFn },
    {
      name: "Mock Program Provider",
      kind: "openai-compatible",
      baseUrl: "https://mock.example.com/v1",
      apiKey: TEST_API_KEY,
      defaultModel: "mock-model",
      useOutboundProxy: false,
    },
  );
  bindSlot(runtime.db, "chat", {
    providerId: provider.id,
    modelId: "mock-model",
  });

  const character = createCharacter(
    { db: runtime.db },
    v.parse(CreateCharacterInputSchema, {
      name: "工程助手",
      description: "受控程序运行助手",
      systemPrompt: "你是受控助手。",
    }),
  );

  async function jsonReq(path: string, body: unknown, method = "POST") {
    return runtime.app.request(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  return { ...runtime, character, jsonReq };
}

describe("P6 Batch 2A — minimal registered program launch", () => {
  it("enforces explicit trust lifecycle, security-edit trust reset, fork default-off, and pure RP isolation", async () => {
    const cwd = makeTempDir();
    const seenToolNames: string[][] = [];
    const h = await setupHarness((_i, body) => {
      const tools = Array.isArray(body.tools)
        ? (body.tools as Array<{ function?: { name?: string } }>).map(
            (t) => t.function?.name ?? "",
          )
        : [];
      seenToolNames.push(tools);
      return openAiTextStream("好的");
    });

    // Reject invalid executable and unsafe workingDir (root)
    const badExec = await h.jsonReq("/api/programs", {
      name: "不存在",
      executablePath: join(cwd, "does-not-exist-bin"),
      workingDir: cwd,
    });
    expect(badExec.status).toBe(400);

    const badCwd = await h.jsonReq("/api/programs", {
      name: "根目录拒绝",
      executablePath: process.execPath,
      workingDir: "/",
    });
    expect(badCwd.status).toBe(400);

    // Create valid program — starts untrusted
    const createRes = await h.jsonReq("/api/programs", {
      name: "版本检查",
      executablePath: process.execPath,
      workingDir: cwd,
      args: ["-e", "console.log('ok')"],
      mode: "managed",
      timeoutMs: 5_000,
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      id: string;
      trusted: boolean;
      version: number;
      securityVersion: number;
    };
    expect(created.trusted).toBe(false);
    expect(created.version).toBe(1);

    // Assistant session does NOT receive untrusted program
    const { session: assistantSession } = createSession(h.db, { greetingIndex: 0,
      characterId: h.character.id,
      title: "通用工作会话",
      assistantProfile: "general",
    });
    const r0 = await h.jsonReq(`/api/sessions/${assistantSession.id}/turns`, {
      content: "检查一下",
    });
    await r0.text();
    expect(seenToolNames[0]).not.toContain("program_run");

    // Stale expectedVersion returns 412
    const staleTrust = await h.jsonReq(`/api/programs/${created.id}/trust`, {
      expectedVersion: 99,
    });
    expect(staleTrust.status).toBe(412);

    // Trust program explicitly
    const trustRes = await h.jsonReq(`/api/programs/${created.id}/trust`, {
      expectedVersion: created.version,
    });
    expect(trustRes.status).toBe(200);
    const trusted = (await trustRes.json()) as {
      trusted: boolean;
      version: number;
      securityVersion: number;
    };
    expect(trusted.trusted).toBe(true);
    expect(trusted.securityVersion).toBe(2);

    // Assistant session now sees program_run
    const r1 = await h.jsonReq(`/api/sessions/${assistantSession.id}/turns`, {
      content: "现在再看",
    });
    await r1.text();
    expect(seenToolNames[1]).toContain("program_run");

    // Forked session defaults off
    const forkDetail = (await (await h.app.request(`/api/sessions/${assistantSession.id}`)).json()) as { session: { activeLeafId: string } };
    const forkRes = await h.jsonReq(`/api/sessions/${assistantSession.id}/loop-fork`, {
      fromNodeId: forkDetail.session.activeLeafId,
      title: "分叉会话",
    });
    expect(forkRes.status).toBe(201);
    const forkedDetail = (await forkRes.json()) as { session: { id: string } };
    const forkListRes = await h.app.request(`/api/sessions/${forkedDetail.session.id}/programs`);
    const forkList = (await forkListRes.json()) as {
      forkOptIn: boolean;
      programs: Array<{ programId: string; effective: boolean; reason: string | null }>;
    };
    expect(forkList.forkOptIn).toBe(true);
    expect(forkList.programs[0]?.effective).toBe(false);
    expect(forkList.programs[0]?.reason).toBe("fork_default_off");

    // Pure RP session is strictly isolated even when trusted
    const { session: rpSession } = createSession(h.db, { greetingIndex: 0,
      characterId: h.character.id,
      title: "纯RP会话",
      assistantProfile: "rp",
    });
    const rRp = await h.jsonReq(`/api/sessions/${rpSession.id}/turns`, {
      content: "继续角色扮演",
    });
    await rRp.text();
    expect(seenToolNames[2]).not.toContain("program_run");

    // Editing args resets trusted to false immediately
    const patchRes = await h.jsonReq(
      `/api/programs/${created.id}`,
      {
        expectedVersion: trusted.version,
        args: ["-e", "console.log('changed')"],
      },
      "PATCH",
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      trusted: boolean;
      securityVersion: number;
    };
    expect(patched.trusted).toBe(false);
    expect(patched.securityVersion).toBe(3);

    await h.shutdown();
  });

  it("runs harmless managed program with smart human approval, blocks arbitrary args, and publishes read-only non-pinnable run record", async () => {
    const cwd = makeTempDir();
    const markerFile = join(cwd, "ran.txt");
    const progScript = `require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'ok'); console.log('PROGRAM_OK_42');`;

    let progId = "";
    const h = await setupHarness((callIdx) => {
      if (callIdx === 0) {
        // First call tries passing unauthorized extra argument — must be rejected!
        return openAiToolCallStream("call_bad_args", "program_run", {
          programId: progId,
          extraCmd: "rm -rf /",
        });
      }
      if (callIdx === 1) {
        return openAiToolCallStream("call_good_prog", "program_run", {
          programId: progId,
        });
      }
      return openAiTextStream("程序已运行完毕 [[ref:1]]。");
    });

    const created = await createProgram(h.db, {
      name: "写入标记脚本",
      executablePath: process.execPath,
      workingDir: cwd,
      args: ["-e", progScript],
      mode: "managed",
      timeoutMs: 5_000,
    });
    progId = created.id;
    await setProgramTrust(h.db, created.id, true, created.version);

    const { session } = createSession(h.db, { greetingIndex: 0,
      characterId: h.character.id,
      title: "程序审批会话",
      assistantProfile: "general",
    });

    // Switch to smart mode and verify execute effect still requires human approval
    const smartPol = (await (await h.app.request(`/api/sessions/${session.id}/tool-policy`)).json()) as { version: number };
    expect((await h.jsonReq(`/api/sessions/${session.id}/tool-policy`, { expectedVersion: smartPol.version, approvalMode: "smart" }, "PATCH")).status).toBe(200);
    const turnPromise = h.jsonReq(`/api/sessions/${session.id}/turns`, {
      content: "帮我运行写入标记脚本",
    });

    // Poll until pending_approval appears, verify preview, then approve
    let approvedExecutionId = "";
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !approvedExecutionId) {
      const listRes = await h.app.request(
        `/api/sessions/${session.id}/tool-executions?pendingOnly=true`,
      );
      const list = v.parse(ToolExecutionListSchema, await listRes.json());
      const item = list.items.find((x) => x.toolId === "program.run" && x.approvalId);
      if (item && item.approvalId) {
        expect(item.reason).toBe("confirm_effects");
        expect(item.preview?.kind).toBe("program_launch");
        if (item.preview?.kind === "program_launch") {
          expect(item.preview.programName).toBe("写入标记脚本");
          expect(item.preview.mode).toBe("managed");
        }
        approvedExecutionId = item.executionId;
        const approveRes = await h.jsonReq(
          `/api/tool-approvals/${item.approvalId}/resolve`,
          {
            sessionId: session.id,
            turnId: item.turnId,
            expectedVersion: item.version,
            decision: "approve",
          },
        );
        expect(approveRes.status).toBe(200);
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(approvedExecutionId).not.toBe("");

    const turnRes = await turnPromise;
    expect(turnRes.status).toBe(200);
    await turnRes.text();

    // Check read-only program_run result record
    const overviewRes = await h.app.request(
      `/api/sessions/${session.id}/tool-results/overview`,
    );
    const overview = v.parse(ToolResultOverviewSchema, await overviewRes.json());
    const runRef = overview.references.find((r) => r.executionId === approvedExecutionId);
    expect(runRef?.kind).toBe("program_run");
    expect(runRef?.runRef?.outcome).toBe("exited");
    expect(runRef?.runRef?.exitCode).toBe(0);

    const detailRes = await h.app.request(
      `/api/sessions/${session.id}/tool-results/${approvedExecutionId}`,
    );
    const detail = v.parse(ToolResultDetailSchema, await detailRes.json());
    expect(detail.content.kind).toBe("program_run");
    if (detail.content.kind === "program_run") {
      expect(detail.content.outputText).toContain("PROGRAM_OK_42");
    }

    // Read-only: pin and delete must return 409
    const pinRes = await h.jsonReq(
      `/api/sessions/${session.id}/tool-results/${approvedExecutionId}/pin`,
      {},
    );
    expect(pinRes.status).toBe(409);
    const delRes = await h.app.request(
      `/api/sessions/${session.id}/tool-results/${approvedExecutionId}`,
      { method: "DELETE" },
    );
    expect(delRes.status).toBe(409);

    await h.shutdown();
  });

  it.each(["timeout", "shutdown"])("reaps managed descendants holding output pipes on %s", async (reason) => {
    const cwd = makeTempDir();
    const ready = join(cwd, "ready");
    writeFileSync(join(cwd, "parent.cjs"), `
      require("node:child_process").spawn(process.execPath, ["child.cjs"], {
        stdio: "inherit", windowsHide: true, detached: process.platform === "win32",
      });
      setTimeout(() => {}, 10000);
    `);
    writeFileSync(join(cwd, "child.cjs"), `
      console.log("child ready");
      require("node:fs").writeFileSync("ready", String(process.pid));
      setTimeout(() => {}, 10000);
    `);
    let programId = "";
    const h = await setupHarness((index) => index === 0
      ? openAiToolCallStream("call_tree", "program_run", { programId })
      : openAiTextStream("运行结束 [[ref:1]]"));
    const created = await createProgram(h.db, {
      name: "进程树测试", executablePath: process.execPath, workingDir: cwd,
      args: ["parent.cjs"], mode: "managed", timeoutMs: reason === "timeout" ? 1_500 : 10_000,
    });
    programId = created.id;
    await setProgramTrust(h.db, programId, true, created.version);
    const { session } = createSession(h.db, {
      characterId: h.character.id, greetingIndex: 0, assistantProfile: "general",
    });
    const base = `/api/sessions/${session.id}`;
    const policy = await (await h.app.request(base + "/tool-policy")).json() as { version: number };
    expect((await h.jsonReq(base + "/tool-policy", {
      expectedVersion: policy.version, approvalMode: "auto", confirmAuto: true,
    }, "PATCH")).status).toBe(200);
    const response = await h.jsonReq(base + "/turns", { content: "运行进程树测试" });
    const transcript = response.text();
    let pid: number | undefined;
    try {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 3000 });
      pid = Number(readFileSync(ready, "utf8"));
      expect(pid).toBeGreaterThan(0);
      expect(process.kill(pid, 0)).toBe(true);
      if (reason === "shutdown") {
        await h.shutdown(2000);
        expect(h.taskTracker.inFlightCount()).toBe(0);
      } else {
        await vi.waitFor(async () => {
          const ledger = v.parse(ToolExecutionListSchema, await (await h.app.request(base + "/tool-executions")).json());
          expect(ledger.items[0]).toMatchObject({ status: "failed", reason: "program_timed_out" });
        }, { timeout: 3500 });
        await transcript;
        const results = v.parse(ToolResultOverviewSchema, await (await h.app.request(base + "/tool-results/overview")).json());
        expect(results.references[0]?.runRef).toMatchObject({ outcome: "timed_out", exitCode: null });
      }
      await vi.waitFor(() => expect(() => process.kill(pid!, 0)).toThrow(
        expect.objectContaining({ code: "ESRCH" }),
      ));
      pid = undefined;
    } finally {
      if (pid && Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
      }
      if (h.db.open) await h.shutdown();
      await transcript;
    }
  }, 12_000);

  it("handles bounded output truncation, timeout kill, secret redaction, and distinct launch mode", async () => {
    const cwd = makeTempDir();

    // 1. Output truncation > 16 KiB
    const truncRes = await runRegisteredProgram(
      {
        id: "prog_trunc",
        name: "大输出脚本",
        executablePath: process.execPath,
        workingDir: cwd,
        args: ["-e", "process.stdout.write('A'.repeat(30000))"],
        mode: "managed",
        timeoutMs: 5_000,
        securityVersion: 1,
      },
      { signal: new AbortController().signal, secretMatcher: () => false },
    );
    expect(truncRes.outcome).toBe("exited");
    expect(truncRes.exitCode).toBe(0);
    expect(truncRes.truncated).toBe(true);
    expect(Buffer.byteLength(truncRes.outputText)).toBeLessThanOrEqual(
      PROGRAM_LIMITS.maxOutputBytes + 128,
    );

    // 2. Timeout kill
    const timeoutRes = await runRegisteredProgram(
      {
        id: "prog_timeout",
        name: "超时脚本",
        executablePath: process.execPath,
        workingDir: cwd,
        args: ["-e", "setTimeout(() => console.log('never'), 10000)"],
        mode: "managed",
        timeoutMs: 1_000,
        securityVersion: 1,
      },
      { signal: new AbortController().signal, secretMatcher: () => false },
    );
    expect(timeoutRes.outcome).toBe("timed_out");
    expect(timeoutRes.exitCode).toBeNull();

    // 3. Secret redaction
    const secretRes = await runRegisteredProgram(
      {
        id: "prog_secret",
        name: "泄漏凭据脚本",
        executablePath: process.execPath,
        workingDir: cwd,
        args: ["-e", `console.log(${JSON.stringify("key=" + TEST_API_KEY)})`],
        mode: "managed",
        timeoutMs: 5_000,
        securityVersion: 1,
      },
      {
        signal: new AbortController().signal,
        secretMatcher: (text) => text.includes(TEST_API_KEY),
      },
    );
    expect(secretRes.secretBlocked).toBe(true);
    expect(secretRes.outputText).not.toContain(TEST_API_KEY);
    expect(secretRes.outputText).toContain("脱敏拦截");

    // 4. Launch mode distinguishes "launched" from "exited"
    const launchedMarker = join(cwd, "launched.ok");
    const launchRes = await runRegisteredProgram(
      {
        id: "prog_launch",
        name: "后台启动程序",
        executablePath: process.execPath,
        workingDir: cwd,
        args: ["-e", `require('fs').writeFileSync(${JSON.stringify(launchedMarker)}, '1')`],
        mode: "launch",
        timeoutMs: 5_000,
        securityVersion: 1,
      },
      { signal: new AbortController().signal, secretMatcher: () => false },
    );
    expect(launchRes.outcome).toBe("launched");
    expect(launchRes.exitCode).toBeNull();
    expect(launchRes.outputText).toContain("不代表目标任务已完成");
    // Wait for detached child to finish before afterEach cleans cwd (prevents Windows EBUSY)
    const waitDeadline = Date.now() + 5_000;
    while (Date.now() < waitDeadline && !existsSync(launchedMarker)) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(existsSync(launchedMarker)).toBe(true);
  });

  it("blocks replay on empty-prose, enforces old-branch confirmation under auto, and marks in-flight running as unknown on restart", async () => {
    const cwd = makeTempDir();
    const countFile = join(cwd, "count.txt");
    writeFileSync(countFile, "0", "utf8");
    const incScript = `const fs=require('fs');const n=Number(fs.readFileSync(${JSON.stringify(countFile)},'utf8'))+1;fs.writeFileSync(${JSON.stringify(countFile)},String(n));console.log('RUN_'+n);`;

    let progId = "";
    let turnModelCalls = 0;
    const h = await setupHarness((callIdx) => {
      turnModelCalls++;
      if (callIdx === 0) {
        return openAiTextStream("首轮回复");
      }
      if (callIdx === 1) {
        // Under auto, trigger program_run then return empty prose!
        return openAiToolCallStream("call_once", "program_run", {
          programId: progId,
        });
      }
      if (callIdx === 2) {
        // Empty prose after side effect — R-B must NOT retry or replay program_run!
        return openAiTextStream("");
      }
      if (callIdx === 3) {
        // Old-branch turn under auto — must require branch_confirmation
        return openAiToolCallStream("call_branch", "program_run", {
          programId: progId,
        });
      }
      return openAiTextStream("历史分支完成");
    });

    const created = await createProgram(h.db, {
      name: "计数器脚本",
      executablePath: process.execPath,
      workingDir: cwd,
      args: ["-e", incScript],
      mode: "managed",
      timeoutMs: 5_000,
    });
    progId = created.id;
    await setProgramTrust(h.db, created.id, true, created.version);

    const { session } = createSession(h.db, { greetingIndex: 0,
      characterId: h.character.id,
      title: "Auto与重启测试",
      assistantProfile: "general",
    });

    // Switch session to auto mode
    const policyGet = await h.app.request(`/api/sessions/${session.id}/tool-policy`);
    const policy = (await policyGet.json()) as { version: number };
    const policyPatch = await h.jsonReq(
      `/api/sessions/${session.id}/tool-policy`,
      { expectedVersion: policy.version, approvalMode: "auto", confirmAuto: true },
      "PATCH",
    );
    expect(policyPatch.status).toBe(200);

    // Turn 1: establish an ancestor node
    const t1 = await h.jsonReq(`/api/sessions/${session.id}/turns`, {
      content: "第一轮",
    });
    await t1.text();
    const detail1 = (await (await h.app.request(`/api/sessions/${session.id}`)).json()) as {
      ancestry: Array<{ id: string; role: string }>;
    };
    const firstAssistantId = detail1.ancestry.find((n) => n.role === "assistant")!.id;

    // Turn 2: auto runs program once, model returns empty prose -> zero replay!
    turnModelCalls = 0;
    const t2 = await h.jsonReq(`/api/sessions/${session.id}/turns`, {
      content: "运行计数器",
    });
    await t2.text();
    expect(turnModelCalls).toBe(2); // 1 tool call + 1 empty-prose response, ZERO retry!
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(countFile, "utf8").trim()).toBe("1");

    // Turn 3: branch from older ancestor under auto -> must require branch_confirmation!
    const t3Promise = h.jsonReq(`/api/sessions/${session.id}/turns`, {
      content: "在旧分支运行计数器",
      parentNodeId: firstAssistantId,
    });

    let sawBranchConfirm = false;
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !sawBranchConfirm) {
      const listRes = await h.app.request(
        `/api/sessions/${session.id}/tool-executions?pendingOnly=true`,
      );
      const list = v.parse(ToolExecutionListSchema, await listRes.json());
      const item = list.items.find((x) => x.toolId === "program.run" && x.approvalId);
      if (item && item.approvalId) {
        expect(item.reason).toBe("branch_confirmation");
        sawBranchConfirm = true;
        // Deny so count stays 1
        await h.jsonReq(`/api/tool-approvals/${item.approvalId}/resolve`, {
          sessionId: session.id,
          turnId: item.turnId,
          expectedVersion: item.version,
          decision: "deny",
        });
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(sawBranchConfirm).toBe(true);
    await (await t3Promise).text();
    expect(readFileSync(countFile, "utf8").trim()).toBe("1");

    // Simulate process restart with an in-flight running program execution
    const now = Date.now();
    h.db
      .prepare(
        `INSERT INTO tool_executions (
          execution_id, session_id, turn_id, call_id, tool_id, tool_display_name,
          effects_json, target_summary, approval_mode, decision_method, approval_id,
          expires_at_ms, status, version, reason, summary, action_digest, fingerprint,
          grant_version, leaf_id, branch_revision, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'running', 1, 'confirm_effects', NULL, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        "exec_0000000000000000000000009999",
        session.id,
        "turn_restart",
        "call_restart",
        "program.run",
        "运行指定程序",
        JSON.stringify(["execute"]),
        "计数器脚本",
        "smart",
        "user",
        "d".repeat(64),
        "f".repeat(64),
        "v1",
        firstAssistantId,
        now,
        now,
      );

    // Constructing a new ExecutionService simulates restart recovery
    const recovered = new ExecutionService(h.db, new TaskTracker(), () => false);
    const row = h.db
      .prepare<[string], { status: string; reason: string | null }>(
        "SELECT status, reason FROM tool_executions WHERE execution_id = ?",
      )
      .get("exec_0000000000000000000000009999");
    expect(row?.status).toBe("unknown");
    expect(row?.reason).toBe("restart");
    recovered.shutdown();

    await h.shutdown();
  });
});
