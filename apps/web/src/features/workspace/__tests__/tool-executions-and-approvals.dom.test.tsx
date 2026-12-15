import {
  type ApprovalMode,
  type BootstrapResponse,
  type CharacterDto,
  ListToolExecutionsQuerySchema,
  type ResolveToolApprovalInput,
  ResolveToolApprovalInputSchema,
  type SessionDetailDto,
  type SessionMemoriesResponse,
  type SseFrame,
  SseFrameSchema,
  type ToolCatalogResponse,
  type ToolChoice,
  type ToolDefinition,
  type ToolExecution,
  ToolExecutionListSchema,
  ToolExecutionSchema,
  type ToolPolicyResponse,
  type UserPersonaDto,
} from "@parallax/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseWorkspaceSearch } from "../navigation.ts";
import { AppToastProvider } from "../shared/AppToastProvider.tsx";
import { WorkspaceShell } from "../shell/WorkspaceShell.tsx";

const NOW = 1_767_268_800_000;
const FP_CLOCK = "a".repeat(64);
const FP_READ = "b".repeat(64);
const FP_SEARCH = "c".repeat(64);
const encoder = new TextEncoder();

function assertValidSchema<T>(
  schema: {
    readonly "~standard": {
      readonly validate: (
        value: unknown,
      ) =>
        | { readonly value: T }
        | { readonly issues: readonly unknown[] }
        | Promise<unknown>;
    };
  },
  payload: unknown,
): T {
  const result = schema["~standard"].validate(payload);
  if (result instanceof Promise || "issues" in result) {
    throw new Error(`Payload violated schema: ${JSON.stringify(payload)}`);
  }
  return result.value;
}

function createControlledSseResponse() {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    }),
    pushFrame(frame: SseFrame) {
      assertValidSchema(SseFrameSchema, frame);
      ctrl.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
    },
    close() {
      try {
        ctrl.close();
      } catch {
        // Already closed on abort.
      }
    },
  };
}

function makeModelReadyCatalog(): ToolDefinition[] {
  return [
    {
      toolId: "builtin.datetime",
      source: "builtin",
      serviceId: null,
      remoteName: null,
      alias: "datetime",
      displayName: "当前日期和时间",
      description: "读取本机当前时间（UTC）。",
      category: "action",
      resource: "clock",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      fingerprint: FP_CLOCK,
      effects: ["read"],
      trusted: true,
      budget: { maxCalls: 1, maxRounds: 1 },
      modelAvailable: true,
    },
    {
      toolId: "knowledge.read_entry",
      source: "builtin",
      serviceId: null,
      remoteName: null,
      alias: "read_entry",
      displayName: "精读条目",
      description: "按编号或标题读取世界书与历史轮次正文。",
      category: "knowledge",
      resource: "archive",
      parameters: { type: "object", properties: {} },
      fingerprint: FP_READ,
      effects: ["read"],
      trusted: true,
      budget: { maxCalls: 6, maxRounds: 2 },
      modelAvailable: true,
    },
    {
      toolId: "knowledge.search_archive",
      source: "builtin",
      serviceId: null,
      remoteName: null,
      alias: "search_archive",
      displayName: "检索档案",
      description: "按关键词检索角色可见的世界书、记忆与历史轮次。",
      category: "knowledge",
      resource: "archive",
      parameters: { type: "object", properties: {} },
      fingerprint: FP_SEARCH,
      effects: ["read"],
      trusted: true,
      budget: { maxCalls: 4, maxRounds: 2 },
      modelAvailable: true,
    },
  ];
}

const CHAR_1: CharacterDto = {
  id: "char_1",
  name: "林暮零",
  description: "守望雾港天文台的观测员",
  personality: "",
  scenario: "",
  firstMes: "「夜潮快涨了。」",
  alternateGreetings: [],
  mesExample: "",
  creatorNotes: "",
  systemPrompt: "",
  postHistoryInstructions: "",
  tags: [],
  creator: "",
  characterVersion: "1.0",
  specVersion: "v3",
  hasAvatar: false,
  avatarUrl: null,
  embeddedBookEntryCount: 0,
  embeddedBook: null,
  version: 1,
  createdAtMs: NOW,
  updatedAtMs: NOW,
};

const PERSONA_1: UserPersonaDto = {
  id: "per_1",
  name: "旅人",
  description: "",
  isDefault: true,
  version: 1,
  createdAtMs: NOW,
  updatedAtMs: NOW,
};

function makeExecution(overrides: Partial<ToolExecution>): ToolExecution {
  const base: ToolExecution = {
    executionId: "exec_0000000000000000000000000001",
    sessionId: "sess_1",
    turnId: "turn_1",
    callId: "call_digest_1",
    toolId: "builtin.datetime",
    toolDisplayName: "当前日期和时间",
    targetSummary: "读取本机当前时间（UTC）",
    effects: ["read"],
    approvalMode: "ask",
    decisionMethod: "pending",
    status: "pending_approval",
    version: 1,
    approvalId: "approval_1",
    expiresAtMs: NOW + 45_000,
    summary: null,
    reason: "ask",
    createdAtMs: NOW - 3_000,
    updatedAtMs: NOW - 1_000,
    ...overrides,
  };
  return assertValidSchema(ToolExecutionSchema, base);
}

class P3ExecutionBackend {
  catalog = makeModelReadyCatalog();
  clockAuthorized = true;
  approvalModeBySession = new Map<string, ApprovalMode>([
    ["sess_1", "ask"],
    ["sess_2", "smart"],
  ]);
  executionsBySession = new Map<string, ToolExecution[]>([
    ["sess_1", []],
    ["sess_2", []],
  ]);
  nextStreamBySession = new Map<
    string,
    ReturnType<typeof createControlledSseResponse>
  >();
  resolveCalls: Array<{
    readonly approvalId: string;
    readonly body: ResolveToolApprovalInput;
  }> = [];
  listQueries: Array<{
    readonly sessionId: string;
    readonly cursor: string | null;
    readonly pendingOnly: string | null;
    readonly limit: string | null;
  }> = [];
  resolveHandler?: (
    approvalId: string,
    body: ResolveToolApprovalInput,
  ) => Promise<Response> | Response;
  pageSizeOverride: number | null = null;

  upsertExecution(execution: ToolExecution) {
    const list = this.executionsBySession.get(execution.sessionId) ?? [];
    const idx = list.findIndex((x) => x.executionId === execution.executionId);
    if (idx >= 0) {
      list[idx] = execution;
    } else {
      list.unshift(execution);
    }
    this.executionsBySession.set(execution.sessionId, list);
  }

  getToolPolicy(scope: "global" | "character" | "session", ownerId: string | null): ToolPolicyResponse {
    const tools = this.catalog.map((def) => {
      const effective =
        def.category === "knowledge" ? true : this.clockAuthorized;
      const choice: ToolChoice =
        def.category === "action"
          ? effective
            ? "enabled"
            : "disabled"
          : "inherit";
      return {
        toolId: def.toolId,
        fingerprint: def.fingerprint,
        choice,
        effective,
        modelAvailable: effective && def.modelAvailable,
        reason: effective ? null : ("global_disabled" as const),
      };
    });
    return {
      scope,
      ...(scope === "session" && ownerId
        ? {
            approvalMode: this.approvalModeBySession.get(ownerId) ?? "ask",
            branchConfirmationRequired: false,
          }
        : {}),
      ownerId: scope === "global" ? null : ownerId,
      version: 1,
      tools,
      serverNowMs: NOW,
    };
  }

  makeSessionDetail(sessionId: string): SessionDetailDto {
    return {
      session: {
        id: sessionId,
        characterId: CHAR_1.id,
        assistantProfile: "character_assistant",
        personaId: PERSONA_1.id,
        title: sessionId === "sess_1" ? "观星台主线" : "钟楼侧线",
        activeLeafId: `node_${sessionId}`,
        samplingParams: { toolRetrievalArm: "catalog_plus_search" },
        loopCount: 0,
        messageCount: 1,
        version: 1,
        createdAtMs: NOW,
        updatedAtMs: NOW,
      },
      ancestry: [
        {
          id: `node_${sessionId}`,
          sessionId,
          parentId: null,
          role: "assistant",
          content: "「夜潮快涨了。」",
          siblingIndex: 0,
          siblingCount: 1,
          siblingIds: [`node_${sessionId}`],
          greetingIndex: 0,
          starred: false,
          metadata: {},
          episodeSummary: null,
          memoryExtractedAt: null,
          version: 1,
          createdAtMs: NOW - 10_000,
          updatedAtMs: NOW - 10_000,
        },
      ],
      activeWorldSnapshot: null,
      sleepPending: false,
      serverNowMs: NOW,
    };
  }

  makeBootstrap(): BootstrapResponse {
    return {
      version: "0.1.0",
      devMode: true,
      outboundProxyConfigured: false,
      providers: [
        {
          id: "prov_1",
          name: "Local Faux",
          kind: "faux",
          baseUrl: "http://127.0.0.1:3001",
          apiKeyMask: "••••",
          hasApiKey: true,
          defaultModel: "faux-rp",
          useOutboundProxy: false,
          isBuiltin: true,
          version: 1,
          createdAtMs: NOW,
          updatedAtMs: NOW,
        },
      ],
      slots: [
        {
          slot: "chat",
          providerId: "prov_1",
          modelId: "faux-rp",
          updatedAtMs: NOW,
        },
      ],
      characters: [CHAR_1],
      personas: [PERSONA_1],
      sessions: [
        this.makeSessionDetail("sess_1").session,
        this.makeSessionDetail("sess_2").session,
      ],
      serverNowMs: NOW,
    };
  }

  installFetchMock() {
    const emptyMemories: SessionMemoriesResponse = {
      memories: [],
      pendingExtractionCount: 0,
      serverNowMs: NOW,
    };

    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
        "http://127.0.0.1:5173",
      );
      const method = (init?.method ?? "GET").toUpperCase();
      const pathname = url.pathname;

      if (pathname === "/api/bootstrap" && method === "GET") {
        return Response.json(this.makeBootstrap());
      }
      if (pathname === "/api/lorebooks" && method === "GET") {
        return Response.json({ lorebooks: [], serverNowMs: NOW });
      }
      if (pathname === "/api/presets" && method === "GET") {
        return Response.json({ presets: [], serverNowMs: NOW });
      }
      if (pathname === "/api/tools" && method === "GET") {
        const payload: ToolCatalogResponse = {
          tools: this.catalog,
          serverNowMs: NOW,
        };
        return Response.json(payload);
      }
      if (pathname === "/api/tools/policy" && method === "GET") {
        return Response.json(this.getToolPolicy("global", null));
      }
      const charPolicyMatch = /^\/api\/characters\/([^/]+)\/tool-policy$/.exec(
        pathname,
      );
      if (charPolicyMatch && method === "GET") {
        return Response.json(
          this.getToolPolicy("character", decodeURIComponent(charPolicyMatch[1]!)),
        );
      }
      const sessPolicyMatch = /^\/api\/sessions\/([^/]+)\/tool-policy$/.exec(
        pathname,
      );
      if (sessPolicyMatch && method === "GET") {
        return Response.json(
          this.getToolPolicy("session", decodeURIComponent(sessPolicyMatch[1]!)),
        );
      }

      const execListMatch = /^\/api\/sessions\/([^/]+)\/tool-executions$/.exec(
        pathname,
      );
      if (execListMatch && method === "GET") {
        const sessionId = decodeURIComponent(execListMatch[1]!);
        const queryObj: Record<string, string> = {};
        url.searchParams.forEach((value, key) => {
          queryObj[key] = value;
        });
        const validated = assertValidSchema(
          ListToolExecutionsQuerySchema,
          queryObj,
        );
        this.listQueries.push({
          sessionId,
          cursor: url.searchParams.get("cursor"),
          pendingOnly: url.searchParams.get("pendingOnly"),
          limit: url.searchParams.get("limit"),
        });

        let rows = [...(this.executionsBySession.get(sessionId) ?? [])].sort(
          (a, b) => b.executionId.localeCompare(a.executionId),
        );
        if (validated.pendingOnly === "true") {
          rows = rows.filter((r) => r.status === "pending_approval");
        }
        if (validated.cursor) {
          rows = rows.filter((r) => r.executionId < validated.cursor!);
        }
        const effectiveLimit =
          this.pageSizeOverride !== null
            ? Math.min(validated.limit, this.pageSizeOverride)
            : validated.limit;
        const slice = rows.slice(0, effectiveLimit);
        const nextCursor =
          rows.length > effectiveLimit
            ? (slice[slice.length - 1]?.executionId ?? null)
            : null;
        const payload = assertValidSchema(ToolExecutionListSchema, {
          items: slice,
          nextCursor,
          serverNowMs: NOW,
        });
        return Response.json(payload);
      }

      const resolveMatch = /^\/api\/tool-approvals\/([^/]+)\/resolve$/.exec(
        pathname,
      );
      if (resolveMatch && method === "POST") {
        const approvalId = decodeURIComponent(resolveMatch[1]!);
        const rawBody: unknown = JSON.parse(String(init?.body ?? "{}"));
        const parsed = assertValidSchema(ResolveToolApprovalInputSchema, rawBody);
        this.resolveCalls.push({ approvalId, body: parsed });
        if (this.resolveHandler) {
          return this.resolveHandler(approvalId, parsed);
        }
        const rows = this.executionsBySession.get(parsed.sessionId) ?? [];
        const target = rows.find((r) => r.approvalId === approvalId);
        if (!target) {
          return Response.json(
            {
              error: {
                code: "TOOL_APPROVAL_NOT_FOUND",
                message: "No matching live approval.",
                requestId: "req_404",
              },
              serverNowMs: NOW,
            },
            { status: 404 },
          );
        }
        const updated = makeExecution({
          ...target,
          status: parsed.decision === "approve" ? "approved" : "denied",
          decisionMethod: "user",
          reason: parsed.decision === "approve" ? target.reason : "user_denied",
          version: target.version + 1,
          updatedAtMs: NOW + 1_000,
        });
        this.upsertExecution(updated);
        return Response.json(updated);
      }

      const turnsMatch = /^\/api\/sessions\/([^/]+)\/turns$/.exec(pathname);
      if (turnsMatch && method === "POST") {
        const sessionId = decodeURIComponent(turnsMatch[1]!);
        const stream = this.nextStreamBySession.get(sessionId);
        if (!stream) {
          return new Response("Missing test stream", { status: 500 });
        }
        return stream.response;
      }

      const stopMatch = /^\/api\/sessions\/([^/]+)\/stop$/.exec(pathname);
      if (stopMatch && method === "POST") {
        return Response.json({ stopped: true, serverNowMs: NOW });
      }

      const memMatch = /^\/api\/sessions\/([^/]+)\/memories$/.exec(pathname);
      if (memMatch && method === "GET") {
        return Response.json(emptyMemories);
      }

      const sessMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
      if (sessMatch && method === "GET") {
        return Response.json(
          this.makeSessionDetail(decodeURIComponent(sessMatch[1]!)),
        );
      }

      return new Response("Not Found", { status: 404 });
    });
  }
}

function renderWorkspace(initialUrl: string) {
  const root = createRootRoute({ component: () => <Outlet /> });
  const app = createRoute({
    getParentRoute: () => root,
    path: "/app",
    validateSearch: (raw: Record<string, unknown>) => parseWorkspaceSearch(raw),
    component: () => <WorkspaceShell />,
  });
  const router = createRouter({
    routeTree: root.addChildren([app]),
    history: createMemoryHistory({ initialEntries: [initialUrl] }),
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <AppToastProvider>
        <RouterProvider router={router} />
      </AppToastProvider>
    </QueryClientProvider>,
  );
  return { ...view, router, queryClient };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("P3 B (Part 2) · SSE Execution Events, Inline Approvals, Background Pending, History & Refresh Recovery", () => {
  it("streams 3 execution SSE frames, approves once on double-click via approvalId, distinguishes approved from succeeded, and handles smart rule-pass", async () => {
    const backend = new P3ExecutionBackend();
    const sse1 = createControlledSseResponse();
    backend.nextStreamBySession.set("sess_1", sse1);

    const execId = "exec_00000000000000000000000000a1";
    const pendingExec = makeExecution({
      executionId: execId,
      sessionId: "sess_1",
      turnId: "turn_p3_1",
      approvalId: "approval_live_1",
      status: "pending_approval",
      decisionMethod: "pending",
      version: 1,
      reason: "ask",
    });

    let resolveGate!: () => void;
    backend.resolveHandler = async (_approvalId, body) => {
      await new Promise<void>((r) => {
        resolveGate = r;
      });
      const approved = makeExecution({
        ...pendingExec,
        status: body.decision === "approve" ? "approved" : "denied",
        decisionMethod: "user",
        version: 2,
      });
      backend.upsertExecution(approved);
      return Response.json(approved);
    };
    backend.installFetchMock();

    renderWorkspace("/app?view=chat&session=sess_1");
    await screen.findByTestId("turn-row-node_sess_1");

    // Send a fresh turn -> triggers SSE stream.
    const textarea = screen.getByTestId("composer-textarea");
    fireEvent.change(textarea, { target: { value: "现在几点了？" } });
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    await screen.findByTestId("active-stream-row");

    // Server emits meta + tool_approval_required.
    await act(async () => {
      sse1.pushFrame({
        type: "meta",
        turnId: "turn_p3_1",
        userNodeId: "u_1",
        assistantNodeId: "pending_a1",
        serverNowMs: NOW,
      });
      backend.upsertExecution(pendingExec);
      sse1.pushFrame({
        type: "tool_approval_required",
        execution: pendingExec,
        serverNowMs: NOW,
      });
      await new Promise((r) => setTimeout(r, 20));
    });

    const card = await screen.findByTestId(`inline-execution-card-${execId}`);
    expect(card.textContent).toContain("当前日期和时间");
    expect(card.textContent).toContain("等待批准");
    expect(card.textContent).toContain("读取本机当前时间（UTC）");
    expect(card.textContent).toContain("只读");
    expect(
      screen.getByTestId(`inline-execution-countdown-${execId}`).textContent,
    ).toMatch(/^剩余 \d+ 秒$/);

    // Rapid double-click on "允许本次" fires strictly 1 POST addressing approvalId (not executionId).
    const approveBtn = screen.getByTestId(`inline-approval-approve-${execId}`);
    fireEvent.click(approveBtn);
    fireEvent.click(approveBtn);

    await waitFor(() => {
      expect(backend.resolveCalls).toHaveLength(1);
    });
    expect(backend.resolveCalls[0]).toEqual({
      approvalId: "approval_live_1",
      body: {
        sessionId: "sess_1",
        turnId: "turn_p3_1",
        expectedVersion: 1,
        decision: "approve",
      },
    });

    // Release resolve -> transitions to "已批准 · 待启动" (NOT "已完成"!) and removes buttons.
    await act(async () => {
      resolveGate();
      await new Promise((r) => setTimeout(r, 20));
    });
    await waitFor(() => {
      const updatedCard = screen.getByTestId(`inline-execution-card-${execId}`);
      expect(updatedCard.textContent).toContain("已批准 · 待启动");
      expect(updatedCard.textContent).not.toContain("已完成");
      expect(screen.queryByTestId(`inline-approval-approve-${execId}`)).toBeNull();
    });

    // Server emits tool_approval_resolved(v2) + tool_execution_update(running v3) + succeeded(v4) + done.
    const runningExec = makeExecution({
      ...pendingExec,
      status: "running",
      decisionMethod: "user",
      version: 3,
    });
    const succeededExec = makeExecution({
      ...pendingExec,
      status: "succeeded",
      decisionMethod: "user",
      version: 4,
      summary: "2026-12-12T11:50:00.000Z",
    });
    await act(async () => {
      backend.upsertExecution(runningExec);
      sse1.pushFrame({
        type: "tool_execution_update",
        execution: runningExec,
        serverNowMs: NOW + 1_000,
      });
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(
      screen.getByTestId(`inline-execution-card-${execId}`).textContent,
    ).toContain("执行中");

    await act(async () => {
      backend.upsertExecution(succeededExec);
      sse1.pushFrame({
        type: "tool_execution_update",
        execution: succeededExec,
        serverNowMs: NOW + 2_000,
      });
      sse1.pushFrame({ type: "delta", delta: "现在是 UTC 11:50。" });
      sse1.pushFrame({
        type: "done",
        assistantNodeId: "a_final_1",
        promptTokens: 20,
        completionTokens: 8,
        serverNowMs: NOW + 2_500,
      });
      sse1.close();
      await new Promise((r) => setTimeout(r, 30));
    });

    // After stream finishes, chat bottom stays clean of completed history (UI Issue #3);
    // opening the right workbench Records tab displays the read-only completed record with summary.
    expect(screen.queryByTestId("session-execution-ledger-strip")).toBeNull();
    fireEvent.click(screen.getByTestId("chat-workbench-toggle-btn"));
    fireEvent.click(await screen.findByTestId("workbench-launch-records"));
    const recordsTab = await screen.findByTestId("workbench-records-tab");
    await waitFor(() => {
      expect(recordsTab.textContent).toContain("已完成");
      expect(recordsTab.textContent).toContain("2026-12-12T11:50:00.000Z");
    });
    fireEvent.click(screen.getByTestId(`record-detail-toggle-${execId}`));
    const recordDetail = await screen.findByTestId(
      `record-execution-detail-${execId}`,
    );
    expect(recordDetail.textContent).toContain("人工裁决");
    expect(screen.queryByTestId(`inline-approval-approve-${execId}`)).toBeNull();
    expect(screen.queryByTestId(`record-approval-approve-${execId}`)).toBeNull();
    fireEvent.click(screen.getByTestId("workbench-close-btn"));

    // Switch to sess_2 (smart mode) -> rule-pass direct tool_execution_update(approved) shows no buttons.
    const sse2 = createControlledSseResponse();
    backend.nextStreamBySession.set("sess_2", sse2);
    fireEvent.click(screen.getByTestId("session-item-sess_2"));
    await waitFor(() => {
      expect(
        screen.getByTestId("composer-approval-mode-btn").textContent,
      ).toContain("自动批准");
    });

    fireEvent.change(screen.getByTestId("composer-textarea"), {
      target: { value: "查时间" },
    });
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    await screen.findByTestId("active-stream-row");

    const smartExecId = "exec_00000000000000000000000000b1";
    const smartApproved = makeExecution({
      executionId: smartExecId,
      sessionId: "sess_2",
      turnId: "turn_smart_1",
      approvalMode: "smart",
      decisionMethod: "smart",
      approvalId: null,
      expiresAtMs: null,
      status: "approved",
      version: 1,
      reason: "trusted_read",
    });
    await act(async () => {
      sse2.pushFrame({
        type: "meta",
        turnId: "turn_smart_1",
        userNodeId: "u_s2",
        assistantNodeId: "pending_s2",
        serverNowMs: NOW,
      });
      sse2.pushFrame({
        type: "tool_execution_update",
        execution: smartApproved,
        serverNowMs: NOW,
      });
      await new Promise((r) => setTimeout(r, 20));
    });

    const smartCard = await screen.findByTestId(
      `inline-execution-card-${smartExecId}`,
    );
    expect(smartCard.textContent).toContain("自动批准（规则放行）");
    expect(smartCard.textContent).toContain("可信只读操作");
    expect(screen.queryByTestId(`inline-approval-approve-${smartExecId}`)).toBeNull();
    sse2.close();
  });

  it("handles 409 TOOL_APPROVAL_STALE and 412 TOOL_APPROVAL_VERSION_CONFLICT without automatic retry and reconciles from server ledger", async () => {
    const backend = new P3ExecutionBackend();
    const sse = createControlledSseResponse();
    backend.nextStreamBySession.set("sess_1", sse);

    const execId = "exec_00000000000000000000000000c1";
    const pendingExec = makeExecution({
      executionId: execId,
      sessionId: "sess_1",
      turnId: "turn_stale_1",
      approvalId: "approval_stale_1",
      status: "pending_approval",
      version: 1,
      reason: "branch_confirmation",
    });

    backend.resolveHandler = () => {
      // Server moved record to cancelled (v2) before resolving.
      backend.upsertExecution(
        makeExecution({
          ...pendingExec,
          status: "cancelled",
          version: 2,
          reason: "approval_stale",
        }),
      );
      return Response.json(
        {
          error: {
            code: "TOOL_APPROVAL_STALE",
            message: "Approval is no longer valid.",
            requestId: "req_409",
          },
          serverNowMs: NOW,
        },
        { status: 409 },
      );
    };
    backend.installFetchMock();

    renderWorkspace("/app?view=chat&session=sess_1");
    await screen.findByTestId("turn-row-node_sess_1");

    fireEvent.change(screen.getByTestId("composer-textarea"), {
      target: { value: "旧分支操作" },
    });
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    await screen.findByTestId("active-stream-row");

    await act(async () => {
      sse.pushFrame({
        type: "meta",
        turnId: "turn_stale_1",
        userNodeId: "u_st1",
        assistantNodeId: "pending_st1",
        serverNowMs: NOW,
      });
      backend.upsertExecution(pendingExec);
      sse.pushFrame({
        type: "tool_approval_required",
        execution: pendingExec,
        serverNowMs: NOW,
      });
      await new Promise((r) => setTimeout(r, 20));
    });

    const card = await screen.findByTestId(`inline-execution-card-${execId}`);
    expect(card.textContent).toContain("切回剧情不会撤销外部改动");

    fireEvent.click(screen.getByTestId(`inline-approval-approve-${execId}`));

    // Strictly 1 resolve attempt (no auto-retry) and card reconciles to server cancelled state.
    await waitFor(() => {
      const reconciled = screen.getByTestId(`inline-execution-card-${execId}`);
      expect(reconciled.textContent).toContain("已取消");
      expect(reconciled.textContent).toContain("审批上下文已变更，请求已失效");
      expect(screen.queryByTestId(`inline-approval-approve-${execId}`)).toBeNull();
    });
    expect(backend.resolveCalls).toHaveLength(1);
    sse.close();

    // Also verify 412 TOOL_APPROVAL_VERSION_CONFLICT on sess_2 does not auto-retry and reconciles ledger.
    const sse412 = createControlledSseResponse();
    backend.nextStreamBySession.set("sess_2", sse412);
    const exec412Id = "exec_00000000000000000000000000c2";
    const pending412 = makeExecution({
      executionId: exec412Id,
      sessionId: "sess_2",
      turnId: "turn_412_1",
      approvalId: "approval_412_1",
      status: "pending_approval",
      version: 1,
      reason: "confirm_effects",
    });
    backend.resolveHandler = () => {
      backend.upsertExecution(
        makeExecution({
          ...pending412,
          status: "denied",
          decisionMethod: "user",
          version: 2,
          reason: "user_denied",
        }),
      );
      return Response.json(
        {
          error: {
            code: "TOOL_APPROVAL_VERSION_CONFLICT",
            message: "Approval has changed.",
            requestId: "req_412",
          },
          serverNowMs: NOW,
        },
        { status: 412 },
      );
    };

    fireEvent.click(screen.getByTestId("session-item-sess_2"));
    await screen.findByTestId("turn-row-node_sess_2");
    fireEvent.change(screen.getByTestId("composer-textarea"), {
      target: { value: "并发版本冲突" },
    });
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    await screen.findByTestId("active-stream-row");

    await act(async () => {
      sse412.pushFrame({
        type: "meta",
        turnId: "turn_412_1",
        userNodeId: "u_412",
        assistantNodeId: "pending_412",
        serverNowMs: NOW,
      });
      backend.upsertExecution(pending412);
      sse412.pushFrame({
        type: "tool_approval_required",
        execution: pending412,
        serverNowMs: NOW,
      });
      await new Promise((r) => setTimeout(r, 20));
    });

    fireEvent.click(await screen.findByTestId(`inline-approval-approve-${exec412Id}`));
    await waitFor(() => {
      const reconciled412 = screen.getByTestId(`inline-execution-card-${exec412Id}`);
      expect(reconciled412.textContent).toContain("已拒绝");
      expect(reconciled412.textContent).toContain("你已拒绝本次操作");
      expect(screen.queryByTestId(`inline-approval-approve-${exec412Id}`)).toBeNull();
    });
    expect(backend.resolveCalls).toHaveLength(2);
    sse412.close();
  });

  it("shows background session pending approval indicators across expanded row, collapsed group, and studio rail tab, clearing after deny", async () => {
    const backend = new P3ExecutionBackend();
    const sse1 = createControlledSseResponse();
    backend.nextStreamBySession.set("sess_1", sse1);
    backend.installFetchMock();

    renderWorkspace("/app?view=chat&session=sess_1");
    await screen.findByTestId("turn-row-node_sess_1");

    // Start stream on sess_1, then switch to sess_2, collapse char_1 group, and switch rail to studio.
    fireEvent.change(screen.getByTestId("composer-textarea"), {
      target: { value: "后台审批测试" },
    });
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    await screen.findByTestId("active-stream-row");

    fireEvent.click(screen.getByTestId("session-item-sess_2"));
    await waitFor(() => {
      expect(
        screen.getByTestId("session-item-sess_2").getAttribute("aria-current"),
      ).toBe("page");
    });

    // Collapse char_1 group and switch left rail to Studio.
    const groupEl = screen.getByTestId("sidebar-group-char_1");
    fireEvent.click(within(groupEl).getByRole("button", { expanded: true }));
    fireEvent.click(screen.getByTestId("rail-tab-studio"));

    const execId = "exec_00000000000000000000000000d1";
    const bgPending = makeExecution({
      executionId: execId,
      sessionId: "sess_1",
      turnId: "turn_bg_1",
      approvalId: "approval_bg_1",
      status: "pending_approval",
      version: 1,
    });

    await act(async () => {
      sse1.pushFrame({
        type: "meta",
        turnId: "turn_bg_1",
        userNodeId: "u_bg1",
        assistantNodeId: "pending_bg1",
        serverNowMs: NOW,
      });
      backend.upsertExecution(bgPending);
      sse1.pushFrame({
        type: "tool_approval_required",
        execution: bgPending,
        serverNowMs: NOW,
      });
      await new Promise((r) => setTimeout(r, 25));
    });

    // While in Studio rail tab, "对话" tab shows amber warning dot.
    await screen.findByTestId("rail-tab-chats-warn-dot");

    // Switch back to Chats rail -> collapsed group header shows "待审批" badge.
    fireEvent.click(screen.getByTestId("rail-tab-chats"));
    await screen.findByTestId("group-pending-approval-char_1");

    // Expand group -> sess_1 row displays "待审批" badge.
    fireEvent.click(
      within(screen.getByTestId("sidebar-group-char_1")).getByRole("button", {
        expanded: false,
      }),
    );
    await screen.findByTestId("pending-approval-badge-sess_1");

    // Jump back to sess_1 and deny -> badge clears cleanly.
    fireEvent.click(screen.getByTestId("session-item-sess_1"));
    const denyBtn = await screen.findByTestId(`inline-approval-deny-${execId}`);
    fireEvent.click(denyBtn);

    await waitFor(() => {
      expect(screen.queryByTestId("pending-approval-badge-sess_1")).toBeNull();
      expect(
        screen.getByTestId(`inline-execution-card-${execId}`).textContent,
      ).toContain("已拒绝");
    });
    expect(backend.resolveCalls[0]).toEqual({
      approvalId: "approval_bg_1",
      body: {
        sessionId: "sess_1",
        turnId: "turn_bg_1",
        expectedVersion: 1,
        decision: "deny",
      },
    });
    sse1.close();
  });

  it("recovers terminal and unknown records from server ledger after refresh without reviving disconnected cards as valid approvals", async () => {
    const backend = new P3ExecutionBackend();
    const sse1 = createControlledSseResponse();
    backend.nextStreamBySession.set("sess_1", sse1);
    backend.installFetchMock();

    const cancelledId = "exec_00000000000000000000000000e1";
    const unknownId = "exec_00000000000000000000000000e2";

    // Mount 1: live stream gets pending_approval, then user refreshes page (unmount).
    const firstMount = renderWorkspace("/app?view=chat&session=sess_1");
    await screen.findByTestId("turn-row-node_sess_1");

    fireEvent.change(screen.getByTestId("composer-textarea"), {
      target: { value: "刷新前请求" },
    });
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    await screen.findByTestId("active-stream-row");

    await act(async () => {
      sse1.pushFrame({
        type: "meta",
        turnId: "turn_rf_1",
        userNodeId: "u_rf1",
        assistantNodeId: "pending_rf1",
        serverNowMs: NOW,
      });
      sse1.pushFrame({
        type: "tool_approval_required",
        execution: makeExecution({
          executionId: cancelledId,
          sessionId: "sess_1",
          turnId: "turn_rf_1",
          approvalId: "approval_rf_1",
          status: "pending_approval",
          version: 1,
        }),
        serverNowMs: NOW,
      });
      await new Promise((r) => setTimeout(r, 20));
    });
    await screen.findByTestId(`inline-approval-approve-${cancelledId}`);

    // Simulate page refresh: disconnect & unmount; server records cancelled + unknown after disconnect/restart.
    sse1.close();
    firstMount.unmount();

    backend.upsertExecution(
      makeExecution({
        executionId: cancelledId,
        sessionId: "sess_1",
        turnId: "turn_rf_1",
        approvalId: "approval_rf_1",
        status: "cancelled",
        version: 2,
        reason: "stopped",
      }),
    );
    backend.upsertExecution(
      makeExecution({
        executionId: unknownId,
        sessionId: "sess_1",
        turnId: "turn_rf_0",
        approvalId: "approval_rf_0",
        effects: ["write"],
        decisionMethod: "user",
        status: "unknown",
        version: 4,
        reason: "result_unverified",
      }),
    );

    // Mount 2 (fresh QueryClient, simulating F5 reload): no approval persisted in localStorage.
    expect(window.localStorage.length).toBe(0);
    renderWorkspace("/app?view=chat&session=sess_1");

    const strip = await screen.findByTestId("session-execution-ledger-strip");
    expect(strip.textContent).toContain("结果待核实");
    expect(strip.textContent).toContain("系统不会自动重放");
    // Cancelled historical execution does not clutter chat bottom; it lives in workbench Records tab.
    expect(strip.textContent).not.toContain("已取消");

    // Open workbench Records tab to inspect cancelled record alongside unknown outcome.
    fireEvent.click(
      screen.getByTestId("recovered-executions-open-workbench-btn"),
    );
    const recordsTab = await screen.findByTestId("workbench-records-tab");
    await waitFor(() => {
      expect(recordsTab.textContent).toContain("已取消");
    });
    fireEvent.click(screen.getByTestId(`record-detail-toggle-${cancelledId}`));
    const cancelledDetail = await screen.findByTestId(
      `record-execution-detail-${cancelledId}`,
    );
    expect(cancelledDetail.textContent).toContain("对话已停止或连接中断，未启动执行");

    // Neither recovered card has approve/deny or replay buttons.
    expect(screen.queryByTestId(`inline-approval-approve-${cancelledId}`)).toBeNull();
    expect(screen.queryByTestId(`inline-approval-deny-${cancelledId}`)).toBeNull();
    expect(screen.queryByTestId(`record-approval-approve-${cancelledId}`)).toBeNull();
    expect(screen.queryByTestId(`inline-approval-approve-${unknownId}`)).toBeNull();
    expect(screen.queryByTestId(`record-approval-approve-${unknownId}`)).toBeNull();

    // Clicking "详情" navigates to full-stage Tools -> 执行记录 with that record focused & expanded.
    fireEvent.click(screen.getByTestId(`inline-execution-inspect-${unknownId}`));
    await screen.findByTestId("tool-executions-view");
    const detailPanel = await screen.findByTestId(`execution-detail-${unknownId}`);
    expect(
      within(detailPanel).getByTestId(`execution-unknown-notice-${unknownId}`)
        .textContent,
    ).toContain("结果待核实");
  });

  it("removes fixed manual-only datetime hints when modelAvailable=true, supports cursor pagination & pendingOnly filter, preserves dirty catalog edits across tabs, and leaks zero internal jargon", async () => {
    const backend = new P3ExecutionBackend();
    backend.pageSizeOverride = 2;

    const e1 = makeExecution({
      executionId: "exec_0000000000000000000000000001",
      status: "succeeded",
      decisionMethod: "smart",
      approvalMode: "smart",
      approvalId: null,
      expiresAtMs: null,
      version: 3,
      reason: "trusted_read",
      summary: "2026-12-12T10:00:00.000Z",
    });
    const e2 = makeExecution({
      executionId: "exec_0000000000000000000000000002",
      status: "denied",
      decisionMethod: "user",
      approvalMode: "ask",
      approvalId: "approval_e2",
      expiresAtMs: null,
      version: 2,
      reason: "user_denied",
      summary: null,
    });
    const e3 = makeExecution({
      executionId: "exec_0000000000000000000000000003",
      status: "pending_approval",
      decisionMethod: "pending",
      approvalMode: "ask",
      approvalId: "approval_e3",
      version: 1,
      reason: "ask",
      summary: null,
    });
    backend.upsertExecution(e1);
    backend.upsertExecution(e2);
    backend.upsertExecution(e3);
    backend.installFetchMock();

    // 1. Check SessionToolsMenu on ChatStage -> no fixed "暂不向模型开放" or "不会向模型开放".
    renderWorkspace("/app?view=chat&session=sess_1");
    await screen.findByTestId("turn-row-node_sess_1");
    fireEvent.click(screen.getByTestId("composer-tools-btn"));
    const toolsPopover = await screen.findByTestId("session-tools-popover");
    await screen.findByTestId("session-tool-row-builtin.datetime");
    expect(toolsPopover.textContent).not.toContain("暂不向模型开放");
    expect(toolsPopover.textContent).not.toContain("不会向模型开放");
    expect(toolsPopover.textContent).toContain("已向新发送消息开放");

    // 2. Navigate to ToolsView via global tools button -> check no fixed "暂不向模型开放", dirty keep-alive across tabs.
    fireEvent.click(screen.getByTestId("session-tools-open-global-btn"));
    const toolsView = await screen.findByTestId("tools-view");
    await screen.findByTestId("tool-row-builtin.datetime");
    expect(toolsView.textContent).not.toContain("暂不向模型开放");

    // Toggle a switch to create dirty draft, then switch to "执行记录" tab (GR-06 keep-alive).
    fireEvent.click(screen.getByTestId("tool-switch-builtin.datetime"));
    await screen.findByTestId("dirty-save-bar");

    fireEvent.click(screen.getByTestId("tools-tab-executions"));
    await screen.findByTestId("tool-executions-view");
    // Dirty save bar stays mounted across tab switches.
    expect(screen.getByTestId("dirty-save-bar")).toBeTruthy();

    // Page 1 returns e3 & e2 (descending), with "加载更多记录" button.
    await screen.findByTestId(`execution-history-row-${e3.executionId}`);
    await screen.findByTestId(`execution-history-row-${e2.executionId}`);
    expect(
      screen.queryByTestId(`execution-history-row-${e1.executionId}`),
    ).toBeNull();

    // Load page 2 via cursor pagination.
    fireEvent.click(screen.getByTestId("executions-load-more-btn"));
    await screen.findByTestId(`execution-history-row-${e1.executionId}`);
    expect(
      backend.listQueries.some(
        (q) => q.cursor === e2.executionId && q.pendingOnly === "false",
      ),
    ).toBe(true);

    // Expand e1 detail panel and verify translated reason + result summary.
    fireEvent.click(
      screen.getByTestId(`execution-history-toggle-${e1.executionId}`),
    );
    const e1Detail = await screen.findByTestId(
      `execution-detail-${e1.executionId}`,
    );
    expect(e1Detail.textContent).toContain("2026-12-12T10:00:00.000Z");
    expect(e1Detail.textContent).toContain("可信只读操作");

    // Filter to pendingOnly=true.
    fireEvent.click(screen.getByTestId("executions-filter-pending"));
    await waitFor(() => {
      expect(
        backend.listQueries.some((q) => q.pendingOnly === "true"),
      ).toBe(true);
      expect(
        screen.queryByTestId(`execution-history-row-${e2.executionId}`),
      ).toBeNull();
      expect(
        screen.getByTestId(`execution-history-row-${e3.executionId}`),
      ).toBeTruthy();
    });

    // Zero raw internal identifiers leaked into visible text.
    const visibleText = document.body.textContent ?? "";
    for (const forbidden of [
      "branch_confirmation",
      "result_unverified",
      "approval_stale",
      "trusted_read",
      "within_grant",
      "user_denied",
      "TOOL_APPROVAL_STALE",
      "pending_approval",
    ]) {
      expect(visibleText).not.toContain(forbidden);
    }

    // Switch back to "工具清单" -> dirty draft is still intact!
    fireEvent.click(screen.getByTestId("tools-tab-catalog"));
    expect(screen.getByTestId("dirty-save-bar")).toBeTruthy();

    // Discard dirty draft and verify CharacterEditView capabilities tab also removes fixed "暂不向模型开放" copy.
    fireEvent.click(
      within(screen.getByTestId("dirty-save-bar")).getByRole("button", {
        name: "放弃",
      }),
    );
    fireEvent.click(screen.getByTestId("studio-nav-characters"));
    await screen.findByTestId("character-gallery-view");
    fireEvent.click(screen.getByTestId("char-card-char_1"));
    await screen.findByTestId("character-edit-scroll");
    fireEvent.click(screen.getByTestId("char-tab-capabilities"));
    const capPanel = await screen.findByTestId("character-capabilities-panel");
    await screen.findByTestId("char-tool-row-builtin.datetime");
    expect(capPanel.textContent).not.toContain("暂不向模型开放");
  });
});
