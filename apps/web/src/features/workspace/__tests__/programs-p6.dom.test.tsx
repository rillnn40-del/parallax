import type {
  ProgramDto,
  SessionProgramsResponse,
  ToolResultDetail,
} from "@parallax/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InlineApprovalCard } from "../chat/tools/InlineApprovalCard.tsx";
import type { StreamExecutionRecord } from "../hooks/streamExecutionState.ts";
import { ProgramsTabPane } from "../programs/ProgramsTabPane.tsx";
import { SessionProgramsSection } from "../programs/SessionProgramsSection.tsx";
import { AppToastProvider } from "../shared/AppToastProvider.tsx";
import { WorkbenchResultTab } from "../workbench/reader/WorkbenchResultTab.tsx";

const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderWithProviders(ui: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <AppToastProvider>{ui}</AppToastProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("P6 Batch 2B — minimal registered programs UI", () => {
  it("supports registering, explicit trust confirmation dialog, revoking trust, and removing in ProgramsTabPane", async () => {
    const prog: ProgramDto = {
      id: "prog_1",
      name: "节点版本检查",
      executablePath: "/usr/bin/node",
      workingDir: "/tmp/work",
      args: ["--version"],
      mode: "managed",
      timeoutMs: 15_000,
      enabled: true,
      trusted: false,
      exists: true,
      version: 1,
      securityVersion: 1,
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
    };

    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.endsWith("/api/programs") && method === "POST") {
        return jsonResponse(prog, 201);
      }
      if (url.endsWith("/api/programs/prog_1/trust") && method === "POST") {
        return jsonResponse({ ...prog, trusted: true, version: 2, securityVersion: 2 });
      }
      if (url.endsWith("/api/programs/prog_1/revoke-trust") && method === "POST") {
        return jsonResponse({ ...prog, trusted: false, version: 3, securityVersion: 3 });
      }
      if (url.endsWith("/api/programs/prog_1") && method === "DELETE") {
        return jsonResponse({ deleted: true });
      }
      return jsonResponse({ programs: [], serverNowMs: Date.now() });
    }) as typeof fetch;

    // 1. Register flow from empty state
    renderWithProviders(
      <ProgramsTabPane
        programs={[]}
        onRequestLeave={vi.fn()}
        isInitialLoading={false}
        isError={false}
        onRetry={vi.fn()}
        onRegisterDirtyGuard={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("program-empty-create-btn"));
    fireEvent.change(screen.getByTestId("program-name-input"), { target: { value: "节点版本检查" } });
    fireEvent.change(screen.getByTestId("program-exec-input"), { target: { value: "/usr/bin/node" } });
    fireEvent.change(screen.getByTestId("program-cwd-input"), { target: { value: "/tmp/work" } });
    fireEvent.change(screen.getByTestId("program-args-input"), { target: { value: "--version" } });
    fireEvent.click(within(screen.getByTestId("dirty-save-bar")).getByRole("button", { name: /登记程序/ }));

    await waitFor(() => {
      expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/api/programs"))).toBe(true);
    });

    cleanup();

    // 2. Trust dialog shows exact executable/cwd/args and submits trust
    renderWithProviders(
      <ProgramsTabPane
        programs={[prog]}
        onRequestLeave={vi.fn()}
        isInitialLoading={false}
        isError={false}
        onRetry={vi.fn()}
        onRegisterDirtyGuard={vi.fn()}
      />,
    );
    expect(screen.getByTestId("program-status-prog_1").textContent).toContain("待信任确认");
    fireEvent.click(screen.getByTestId("program-trust-btn-prog_1"));
    const trustDialog = await screen.findByTestId("program-trust-confirm-dialog");
    expect(trustDialog.textContent).toContain("/usr/bin/node");
    expect(trustDialog.textContent).toContain("/tmp/work");
    fireEvent.click(within(trustDialog).getByRole("button", { name: "确认信任" }));

    await waitFor(() => {
      expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/api/programs/prog_1/trust"))).toBe(true);
    });

    cleanup();

    // 3. Revoke trust & delete on trusted row
    renderWithProviders(
      <ProgramsTabPane
        programs={[{ ...prog, trusted: true, version: 2 }]}
        onRequestLeave={vi.fn()}
        isInitialLoading={false}
        isError={false}
        onRetry={vi.fn()}
        onRegisterDirtyGuard={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("program-revoke-trust-prog_1"));
    await waitFor(() => {
      expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/api/programs/prog_1/revoke-trust"))).toBe(true);
    });

    fireEvent.click(screen.getByTestId("program-delete-prog_1"));
    const delDialog = await screen.findByTestId("program-delete-confirm-dialog");
    fireEvent.click(within(delDialog).getByRole("button", { name: "确认移除" }));
    await waitFor(() => {
      expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/api/programs/prog_1"))).toBe(true);
    });
  });

  it("renders alias-only session scope in SessionProgramsSection, blocks untrusted enable, and supports fork opt-in", async () => {
    const initial: SessionProgramsResponse = {
      sessionId: "sess_p",
      version: 2,
      forkOptIn: true,
      serverNowMs: Date.now(),
      programs: [
        {
          programId: "prog_trusted",
          name: "构建校验",
          mode: "managed",
          argsCount: 1,
          timeoutMs: 15_000,
          globalEnabled: true,
          trusted: true,
          exists: true,
          choice: "inherit",
          effective: false,
          reason: "fork_default_off",
        },
        {
          programId: "prog_untrusted",
          name: "未信任脚本",
          mode: "launch",
          argsCount: 0,
          timeoutMs: 15_000,
          globalEnabled: true,
          trusted: false,
          exists: true,
          choice: "inherit",
          effective: false,
          reason: "untrusted",
        },
      ],
    };

    const patches: unknown[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/sessions/sess_p/programs") && (!init?.method || init.method === "GET")) {
        return jsonResponse(initial);
      }
      if (url.endsWith("/api/sessions/sess_p/programs") && init?.method === "PATCH") {
        patches.push(JSON.parse(String(init.body)));
        return jsonResponse({
          ...initial,
          version: 3,
          programs: [
            { ...initial.programs[0]!, choice: "enabled", effective: true, reason: null },
            initial.programs[1]!,
          ],
        });
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    renderWithProviders(
      <SessionProgramsSection
        sessionId="sess_p"
        enabled={true}
        isStreaming={false}
        onOpenPrograms={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("session-program-row-prog_trusted")).toBeTruthy();
    });
    expect(screen.getByTestId("session-program-status-prog_trusted").textContent).toContain("分叉默认关闭");
    expect(screen.getByTestId("session-program-status-prog_untrusted").textContent).toContain("待信任确认");
    expect(screen.getByTestId("session-program-choice-prog_untrusted-enabled").getAttribute("aria-disabled")).toBe("true");

    fireEvent.click(screen.getByTestId("session-program-choice-prog_trusted-enabled"));
    await waitFor(() => {
      expect(patches).toEqual([
        { expectedVersion: 2, changes: [{ programId: "prog_trusted", choice: "enabled" }] },
      ]);
    });
  });

  it("renders program_launch preview on InlineApprovalCard and zero default replay button on terminal/unknown cards", () => {
    const pending: StreamExecutionRecord = {
      executionId: "exec_prog_1",
      sessionId: "sess_1",
      turnId: "turn_1",
      callId: "call_1",
      toolId: "program.run",
      toolDisplayName: "运行指定程序",
      targetSummary: "运行指定程序「打开草稿编辑器」（分离启动）",
      effects: ["execute"],
      approvalMode: "smart",
      decisionMethod: "pending",
      status: "pending_approval",
      version: 1,
      approvalId: "appr_prog_1",
      expiresAtMs: Date.now() + 120_000,
      summary: null,
      reason: "branch_confirmation",
      preview: {
        kind: "program_launch",
        programId: "prog_ed",
        programName: "打开草稿编辑器",
        mode: "launch",
        argsCount: 0,
        timeoutMs: 15_000,
      },
      updatedAtMs: Date.now(),
    };

    renderWithProviders(
      <InlineApprovalCard
        record={pending}
        serverOffsetMs={0}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );

    expect(screen.getByTestId("approval-program-preview").textContent).toContain("分离启动（发出请求不代表完成）");
    expect(screen.getByTestId("approval-branch-disk-notice")).toBeTruthy();

    cleanup();

    // Unknown status card has zero default replay button
    renderWithProviders(
      <InlineApprovalCard
        record={{
          ...pending,
          executionId: "exec_prog_unknown",
          status: "unknown",
          approvalId: null,
          expiresAtMs: null,
          reason: "program_interrupted_unknown",
        }}
        serverOffsetMs={0}
      />,
    );
    expect(screen.queryByRole("button", { name: /重放|重试|重新运行|重新执行/ })).toBeNull();
  });

  it("renders ProgramRunView in WorkbenchResultTab distinguishing launch vs exit and offering zero pin/delete/replay buttons", async () => {
    const detail: ToolResultDetail = {
      executionId: "exec_prog_run",
      sessionId: "sess_1",
      turnId: "turn_1",
      sourceNodeId: "node_1",
      toolId: "program.run",
      toolDisplayName: "运行指定程序",
      serviceId: "program",
      title: "程序 · 打开草稿编辑器（已启动）",
      kind: "program_run",
      runRef: {
        programId: "prog_ed",
        programName: "打开草稿编辑器",
        mode: "launch",
        outcome: "launched",
        exitCode: null,
        durationMs: 14,
        truncated: false,
      },
      saved: false,
      expiresAtMs: null,
      createdAtMs: 1_700_000_000_000,
      content: {
        kind: "program_run",
        runRef: {
          programId: "prog_ed",
          programName: "打开草稿编辑器",
          mode: "launch",
          outcome: "launched",
          exitCode: null,
          durationMs: 14,
          truncated: false,
        },
        outputText: "已发出启动请求（分离启动模式，不代表目标任务已完成）。",
      },
    };

    globalThis.fetch = vi.fn(async () => jsonResponse(detail)) as typeof fetch;

    renderWithProviders(
      <WorkbenchResultTab
        sessionId="sess_1"
        tabId="tab_prog_1"
        executionId="exec_prog_run"
        fallbackTitle="指定程序输出"
        isDocked={true}
        isCompact={false}
        isMaximized={false}
        serverOffsetMs={0}
        savedScrollTop={0}
        onScrollTopChange={vi.fn()}
        onJumpToSourceNode={vi.fn()}
        onCloseTab={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("doc-program-run-view")).toBeTruthy();
    });
    expect(screen.getByTestId("doc-program-run-view").textContent).toContain("已发出启动请求（不代表任务已完成）");
    expect(screen.queryByTestId("doc-pin-result-btn")).toBeNull();
    expect(screen.queryByTestId("doc-delete-result-btn")).toBeNull();
    expect(screen.queryByRole("button", { name: /重放|重新运行|重新执行/ })).toBeNull();
  });
});
