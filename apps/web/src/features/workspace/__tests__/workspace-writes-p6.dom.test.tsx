import type {
  ExecutionPreviewStatusResponse,
  SessionWorkspacesResponse,
  ToolResultDetail,
  WorkspaceDiffPreview,
  WorkspaceDto,
} from "@parallax/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { InlineApprovalCard } from "../chat/tools/InlineApprovalCard.tsx";
import type { StreamExecutionRecord } from "../hooks/streamExecutionState.ts";
import { SessionWorkspacesSection } from "../local-workspace/SessionWorkspacesSection.tsx";
import { WorkspaceEditFormBody } from "../local-workspace/WorkspaceEditFormBody.tsx";
import { WorkspaceListPane } from "../local-workspace/WorkspaceListPane.tsx";
import { AppToastProvider } from "../shared/AppToastProvider.tsx";
import { WorkbenchResultTab } from "../workbench/reader/WorkbenchResultTab.tsx";
import { WorkspaceDiffView } from "../workbench/reader/WorkspaceDiffView.tsx";
import { WorkspaceFileView } from "../workbench/reader/WorkspaceFileView.tsx";

const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderWithProviders(ui: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={qc}>
      <AppToastProvider>{ui}</AppToastProvider>
    </QueryClientProvider>,
  );
}

const SAMPLE_PREVIEW: WorkspaceDiffPreview = {
  kind: "workspace_diff",
  workspaceId: "ws_story",
  workspaceAlias: "小说草稿",
  relativePath: "chapters/ch01.md",
  operation: "replace",
  baseSha256: "a".repeat(64),
  addedLines: 1,
  removedLines: 1,
  diffText: "--- a/chapters/ch01.md\n+++ b/chapters/ch01.md\n@@ -1,2 +1,2 @@\n # 第一章\n-旧段落\n+新段落",
  truncated: false,
};

beforeAll(async () => {
  // Keep the lazy renderer's cold import outside the preview assertions' waitFor budget.
  await import("../workbench/reader/RichDocumentRenderer.tsx");
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("P6 Batch 1B — controlled workspace text edits UI", () => {
  it("renders allowWrite switch in WorkspaceEditFormBody and writable badge in WorkspaceListPane", async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse({ workspaceId: "ws_1", relativePath: "", entries: [], truncated: false })) as typeof fetch;
    const ws: WorkspaceDto = {
      id: "ws_1",
      alias: "小说草稿",
      rootPath: "/tmp/story",
      enabled: true,
      allowWrite: false,
      exists: true,
      version: 1,
      securityVersion: 1,
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
    };

    const updateSpy = vi.fn().mockResolvedValue({
      ok: true as const,
      data: { ...ws, allowWrite: true, version: 2, securityVersion: 2 },
    });

    const mutations = {
      busyIds: new Set<string>(),
      validatePath: vi.fn(),
      create: vi.fn(),
      update: updateSpy,
      remove: vi.fn(),
    };

    renderWithProviders(
      <WorkspaceEditFormBody
        initialWorkspace={ws}
        latestWorkspace={ws}
        isCreate={false}
        onCreatedNavigate={vi.fn()}
        onRegisterDirtyGuard={vi.fn()}
        onReloadWorkspaces={vi.fn().mockResolvedValue(ws)}
        mutations={mutations}
      />,
    );

    const writeSwitch = screen.getByTestId("workspace-allow-write-switch");
    fireEvent.click(writeSwitch);

    const saveBtn = screen.getByRole("button", { name: /保存更改/ });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith("ws_1", {
        expectedVersion: 1,
        allowWrite: true,
      });
    });

    cleanup();

    renderWithProviders(
      <WorkspaceListPane
        workspaces={[
          ws,
          { ...ws, id: "ws_2", alias: "可写工作区", allowWrite: true },
        ]}
        isInitialLoading={false}
        isError={false}
        onRetry={vi.fn()}
        onCreateWorkspace={vi.fn()}
        onEditWorkspace={vi.fn()}
      />,
    );

    expect(screen.getByTestId("workspace-status-ws_1").textContent).toContain("只读");
    expect(screen.getByTestId("workspace-status-ws_2").textContent).toContain("可写入");
  });

  it("shows per-session write scope toggle only when globalAllowWrite and effective are true", async () => {
    const initialState: SessionWorkspacesResponse = {
      sessionId: "sess_1",
      version: 3,
      forkOptIn: true,
      serverNowMs: 1_700_000_000_000,
      workspaces: [
        {
          workspaceId: "ws_writable",
          alias: "手稿目录",
          globalEnabled: true,
          globalAllowWrite: true,
          exists: true,
          choice: "enabled",
          effective: true,
          reason: null,
          writeChoice: "inherit",
          effectiveWrite: false,
          writeReason: "fork_default_off",
        },
        {
          workspaceId: "ws_ro",
          alias: "只读参考",
          globalEnabled: true,
          globalAllowWrite: false,
          exists: true,
          choice: "enabled",
          effective: true,
          reason: null,
          writeChoice: "inherit",
          effectiveWrite: false,
          writeReason: "global_disabled",
        },
      ],
    };

    const patchPayloads: unknown[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/sessions/sess_1/workspaces") && (!init?.method || init.method === "GET")) {
        return jsonResponse(initialState);
      }
      if (url.endsWith("/api/sessions/sess_1/workspaces") && init?.method === "PATCH") {
        patchPayloads.push(JSON.parse(String(init.body)));
        return jsonResponse({
          ...initialState,
          version: 4,
          workspaces: [
            {
              ...initialState.workspaces[0]!,
              writeChoice: "enabled",
              effectiveWrite: true,
              writeReason: null,
            },
            initialState.workspaces[1]!,
          ],
        });
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    renderWithProviders(
      <SessionWorkspacesSection
        sessionId="sess_1"
        enabled={true}
        isStreaming={false}
        onOpenWorkspaces={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("session-workspace-write-row-ws_writable")).toBeTruthy();
    });
    expect(screen.queryByTestId("session-workspace-write-row-ws_ro")).toBeNull();
    expect(screen.getByTestId("session-workspace-write-status-ws_writable").textContent).toContain("分叉默认只读");

    fireEvent.click(screen.getByTestId("session-workspace-write-choice-ws_writable-enabled"));

    await waitFor(() => {
      expect(patchPayloads).toEqual([
        {
          expectedVersion: 3,
          changes: [
            { workspaceId: "ws_writable", choice: "enabled", writeChoice: "enabled" },
          ],
        },
      ]);
    });
    await waitFor(() => {
      expect(screen.getByTestId("session-workspace-write-status-ws_writable").textContent).toContain("可写入");
    });
  });

  it("renders workspace_diff preview on InlineApprovalCard, supports conflict re-check, branch notice, and post-execution inspection", async () => {
    const conflictResponse: ExecutionPreviewStatusResponse = {
      executionId: "exec_diff_1",
      conflictDetected: true,
      fileExists: true,
      baseSha256: "a".repeat(64),
      currentSha256: "c".repeat(64),
      serverNowMs: Date.now(),
    };
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/sessions/sess_1/tool-executions/exec_diff_1/preview-status")) {
        return jsonResponse(conflictResponse);
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    const approveSpy = vi.fn();
    const denySpy = vi.fn();
    const pendingRecord: StreamExecutionRecord = {
      executionId: "exec_diff_1",
      sessionId: "sess_1",
      turnId: "turn_1",
      callId: "call_1",
      toolId: "workspace.replace_text",
      toolDisplayName: "局部替换工作区文本",
      targetSummary: "小说草稿 / chapters/ch01.md",
      effects: ["write"],
      approvalMode: "smart",
      decisionMethod: "pending",
      status: "pending_approval",
      version: 1,
      approvalId: "appr_1",
      expiresAtMs: Date.now() + 120_000,
      summary: null,
      reason: "branch_confirmation",
      preview: SAMPLE_PREVIEW,
      updatedAtMs: Date.now(),
    };

    renderWithProviders(
      <InlineApprovalCard
        record={pendingRecord}
        serverOffsetMs={0}
        onApprove={approveSpy}
        onDeny={denySpy}
      />,
    );

    expect(screen.getByTestId("approval-diff-preview").textContent).toContain("小说草稿 / chapters/ch01.md");
    expect(screen.getByTestId("approval-diff-preview").textContent).toContain("+1 / -1 行");
    expect(screen.getByTestId("approval-branch-disk-notice")).toBeTruthy();

    fireEvent.click(screen.getByTestId("approval-recheck-conflict-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("approval-diff-conflict-banner")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("inline-approval-deny-exec_diff_1"));
    expect(denySpy).toHaveBeenCalledTimes(1);

    cleanup();

    // Auto-executed/completed write remains inspectable in details panel without approve/deny buttons
    const autoRecord: StreamExecutionRecord = {
      ...pendingRecord,
      executionId: "exec_diff_auto",
      status: "succeeded",
      approvalMode: "auto",
      decisionMethod: "auto",
      approvalId: null,
      expiresAtMs: null,
      reason: null,
      summary: "已修改 小说草稿 / chapters/ch01.md（+1 / -1 行）",
    };

    renderWithProviders(
      <InlineApprovalCard record={autoRecord} serverOffsetMs={0} />,
    );
    expect(screen.queryByTestId("inline-approval-approve-exec_diff_auto")).toBeNull();
    fireEvent.click(screen.getByTestId("inline-execution-detail-toggle-exec_diff_auto"));
    await waitFor(() => {
      expect(screen.getByTestId("execution-diff-details-exec_diff_auto")).toBeTruthy();
    });
  });

  it("renders committed workspace_diff in WorkbenchResultTab strictly read-only with zero pin/delete/replay buttons", async () => {
    const detail: ToolResultDetail = {
      executionId: "exec_diff_committed",
      sessionId: "sess_1",
      turnId: "turn_1",
      sourceNodeId: "node_1",
      toolId: "workspace.replace_text",
      toolDisplayName: "局部替换工作区文本",
      serviceId: "workspace",
      title: "局部替换 · 小说草稿 / chapters/ch01.md",
      kind: "workspace_diff",
      diffRef: {
        workspaceId: "ws_story",
        workspaceAlias: "小说草稿",
        relativePath: "chapters/ch01.md",
        operation: "replace",
        baseSha256: "a".repeat(64),
        afterSha256: "b".repeat(64),
        addedLines: 1,
        removedLines: 1,
        truncated: false,
      },
      saved: false,
      expiresAtMs: null,
      createdAtMs: 1_700_000_000_000,
      content: {
        kind: "workspace_diff",
        diffRef: {
          workspaceId: "ws_story",
          workspaceAlias: "小说草稿",
          relativePath: "chapters/ch01.md",
          operation: "replace",
          baseSha256: "a".repeat(64),
          afterSha256: "b".repeat(64),
          addedLines: 1,
          removedLines: 1,
          truncated: false,
        },
        diffText: SAMPLE_PREVIEW.diffText,
        versionChanged: true,
      },
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/sessions/sess_1/tool-results/exec_diff_committed")) {
        return jsonResponse(detail);
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    renderWithProviders(
      <WorkbenchResultTab
        sessionId="sess_1"
        tabId="tab_diff_1"
        executionId="exec_diff_committed"
        fallbackTitle="工作区差异"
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
      expect(screen.getByTestId("doc-workspace-diff-view")).toBeTruthy();
    });
    expect(screen.getByTestId("workspace-diff-version-changed")).toBeTruthy();
    expect(screen.queryByTestId("workbench-result-save-toggle")).toBeNull();
    expect(screen.queryByTestId("workbench-result-delete")).toBeNull();
    expect(screen.queryByRole("button", { name: /重放|重新执行|批准|提交/ })).toBeNull();
  });

  it("renders newly created .md diffs and .md workspace files with Markdown preview and raw/source toggle", async () => {
    const createdDiff = [
      "--- /dev/null",
      "+++ b/notes/xiaolongbao.md",
      "@@ -0,0 +1,3 @@",
      "+# 小笼包美食指南",
      "+",
      "+这里有**皮薄汁多**的江南风味。",
    ].join("\n");

    const { unmount } = render(
      <WorkspaceDiffView
        isDocked={true}
        content={{
          kind: "workspace_diff",
          diffRef: {
            workspaceId: "ws_1",
            workspaceAlias: "Test",
            relativePath: "notes/xiaolongbao.md",
            operation: "create",
            baseSha256: null,
            afterSha256: "b".repeat(64),
            addedLines: 3,
            removedLines: 0,
            truncated: false,
          },
          diffText: createdDiff,
          versionChanged: false,
        }}
      />,
    );

    await waitFor(() => {
      const heading = screen.getByTestId("workspace-diff-preview").querySelector("h1");
      expect(heading?.textContent).toContain("小笼包美食指南");
    });
    expect(screen.getByTestId("workspace-diff-preview").querySelector("strong")?.textContent).toBe("皮薄汁多");
    expect(screen.getByTestId("workspace-diff-body").textContent).not.toContain("--- /dev/null");

    fireEvent.click(screen.getByTestId("workspace-diff-mode-diff"));
    expect(screen.queryByTestId("workspace-diff-preview")).toBeNull();
    expect(screen.getByTestId("workspace-diff-body").textContent).toContain("--- /dev/null");
    expect(screen.getByTestId("workspace-diff-body").textContent).toContain("+# 小笼包美食指南");
    unmount();

    render(
      <WorkspaceFileView
        isDocked={true}
        content={{
          kind: "workspace_file",
          fileRef: {
            workspaceId: "ws_1",
            workspaceAlias: "Test",
            relativePath: "notes/xiaolongbao.md",
            startLine: 1,
            endLine: 3,
            totalLines: 3,
            versionFingerprint: "c".repeat(64),
            truncated: false,
          },
          text: "# 小笼包美食指南\n\n这里有**皮薄汁多**的江南风味。",
          versionChanged: false,
        }}
      />,
    );

    await waitFor(() => {
      const heading = screen.getByTestId("workspace-file-preview").querySelector("h1");
      expect(heading?.textContent).toContain("小笼包美食指南");
    });
    fireEvent.click(screen.getByTestId("workspace-file-mode-source"));
    expect(screen.queryByTestId("workspace-file-preview")).toBeNull();
    expect(screen.getByTestId("workspace-file-snippet").textContent).toContain("# 小笼包美食指南");
  });
});
