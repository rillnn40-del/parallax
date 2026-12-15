import {
  type BootstrapResponse,
  type CharacterDto,
  type McpServerDto,
  type McpToolDefinition,
  type ProviderProfileDto,
  ResolveToolApprovalInputSchema,
  type SessionDetailDto,
  type SseFrame,
  SseFrameSchema,
  type ToolCatalogResponse,
  ToolCatalogResponseSchema,
  type ToolChoice,
  type ToolDefinition,
  type ToolExecution,
  ToolExecutionListSchema,
  ToolExecutionSchema,
  type ToolPolicyResponse,
  ToolPolicyResponseSchema,
  UpdateSessionToolPolicyInputSchema,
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
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseWorkspaceRouteSearch } from "../navigation.ts";
import { ActionTooltipProvider } from "../shared/ActionTooltip.tsx";
import { AppToastProvider } from "../shared/AppToastProvider.tsx";
import { WorkspaceShell } from "../shell/WorkspaceShell.tsx";

const NOW = 1_767_700_000_000;
const FP_CLOCK = "1".repeat(64);
const FP_MCP_TOOL = "a".repeat(64);
const TOOL_MCP_LOOKUP = `mcp.${"9".repeat(64)}`;
const encoder = new TextEncoder();

function parseSchema<T>(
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
  value: unknown,
  label: string,
): T {
  const result = schema["~standard"].validate(value);
  if (result instanceof Promise || "issues" in result) {
    throw new Error(`Payload violated ${label}: ${JSON.stringify(value)}`);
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
    push(frame: SseFrame) {
      parseSchema(SseFrameSchema, frame, "SseFrameSchema");
      ctrl.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
    },
    close() {
      ctrl.close();
    },
  };
}

const PROVIDERS: ProviderProfileDto[] = [
  {
    id: "prov_ds",
    name: "DeepSeek 官方",
    kind: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    apiKeyMask: "sk-••••1111",
    hasApiKey: true,
    defaultModel: "deepseek-chat",
    useOutboundProxy: false,
    isBuiltin: false,
    version: 1,
    createdAtMs: NOW - 100_000,
    updatedAtMs: NOW - 10_000,
  },
  {
    id: "prov_ant",
    name: "Anthropic 官方",
    kind: "anthropic",
    baseUrl: "https://api.anthropic.com",
    apiKeyMask: "sk-••••2222",
    hasApiKey: true,
    defaultModel: "claude-sonnet-4",
    useOutboundProxy: true,
    isBuiltin: false,
    version: 1,
    createdAtMs: NOW - 100_000,
    updatedAtMs: NOW - 10_000,
  },
];

const CHAR_1: CharacterDto = {
  id: "char_1",
  name: "苏澄",
  description: "旧城书店常客。",
  personality: "温和细心",
  scenario: "雨夜书店",
  firstMes: "你好。",
  alternateGreetings: [],
  mesExample: "",
  creatorNotes: "",
  systemPrompt: "",
  postHistoryInstructions: "",
  tags: [],
  creator: "",
  characterVersion: "1.0",
  specVersion: "v2",
  hasAvatar: false,
  avatarUrl: null,
  embeddedBookEntryCount: 0,
  embeddedBook: null,
  version: 1,
  createdAtMs: NOW - 100_000,
  updatedAtMs: NOW - 50_000,
};

const MCP_SERVERS: McpServerDto[] = [
  {
    id: "mcp_srv_a11111",
    version: 2,
    trusted: true,
    updatedAtMs: NOW - 10_000,
    name: "本地工坊",
    transport: "http",
    url: "https://a.example.com/mcp",
    useOutboundProxy: false,
    hasBearerToken: false,
    bearerTokenMask: "",
  },
];

const BUILTIN_TOOLS: ToolDefinition[] = [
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
    parameters: { type: "object", properties: {} },
    fingerprint: FP_CLOCK,
    effects: ["read"],
    trusted: true,
    budget: { maxCalls: 1, maxRounds: 1 },
    modelAvailable: true,
  },
];

const MCP_TOOLS: McpToolDefinition[] = [
  {
    toolId: TOOL_MCP_LOOKUP,
    source: "mcp",
    serviceId: "mcp_srv_a11111",
    remoteName: "lookup",
    alias: `mcp_${"9".repeat(40)}`,
    displayName: "外部工具 · lookup",
    description: "服务提供的工具，实际影响未知。",
    category: "action",
    resource: "mcp",
    status: "ready",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: { query: { type: "string" } },
    },
    fingerprint: FP_MCP_TOOL,
    effects: ["unknown", "external"],
    trusted: true,
    budget: { maxCalls: 1, maxRounds: 1 },
    modelAvailable: true,
  },
];

function makeExecution(overrides: Partial<ToolExecution>): ToolExecution {
  return parseSchema(
    ToolExecutionSchema,
    {
      executionId: "exec_0001",
      sessionId: "sess_1",
      turnId: "turn_0001",
      callId: "call_0001",
      toolId: TOOL_MCP_LOOKUP,
      toolDisplayName: "外部工具 · lookup",
      targetSummary:
        "本地工坊（a11111）· lookup（发送 1 项参数，文本结果交给 DeepSeek 官方 / deepseek-chat）",
      effects: ["unknown", "external"],
      approvalMode: "ask",
      decisionMethod: "user",
      status: "succeeded",
      version: 3,
      approvalId: null,
      expiresAtMs: null,
      summary: "外部工具已执行。",
      reason: null,
      createdAtMs: NOW - 5_000,
      updatedAtMs: NOW - 2_000,
      ...overrides,
    },
    "ToolExecutionSchema",
  );
}

class StatefulA4Backend {
  chatProviderId: "prov_ds" | "prov_ant" = "prov_ds";
  sessionVersion = 1;
  sessionChoice: ToolChoice = "inherit";
  policyFetchCount = 0;
  policyPatchCount = 0;
  lastSessionPatch: unknown = null;
  executions: ToolExecution[] = [];
  nextTurnSse: ReturnType<typeof createControlledSseResponse> | null = null;
  resolvedApprovals: Array<{ approvalId: string; body: unknown }> = [];

  buildSessionPolicy(): ToolPolicyResponse {
    const effective = this.sessionChoice !== "disabled";
    return parseSchema(
      ToolPolicyResponseSchema,
      {
        scope: "session",
        ownerId: "sess_1",
        ...(effective ? { omittedMcpTools: 2 } : {}),
        approvalMode: "ask",
        branchConfirmationRequired: false,
        version: this.sessionVersion,
        tools: [
          {
            toolId: "builtin.datetime",
            fingerprint: FP_CLOCK,
            choice: "inherit",
            effective: false,
            modelAvailable: false,
            reason: "global_disabled",
          },
          {
            toolId: TOOL_MCP_LOOKUP,
            fingerprint: FP_MCP_TOOL,
            choice: this.sessionChoice,
            effective,
            modelAvailable: effective,
            reason: effective ? null : "session_disabled",
          },
        ],
        serverNowMs: NOW,
      },
      "ToolPolicyResponseSchema",
    );
  }

  createFetch(): typeof fetch {
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const url = new URL(urlStr, "http://127.0.0.1:3000");
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.pathname === "/api/bootstrap" && method === "GET") {
        const currentModel =
          this.chatProviderId === "prov_ds"
            ? "deepseek-chat"
            : "claude-sonnet-4";
        const payload: BootstrapResponse = {
          version: "0.1.0",
          devMode: false,
          providers: PROVIDERS,
          slots: [
            {
              slot: "chat",
              providerId: this.chatProviderId,
              modelId: currentModel,
              updatedAtMs: NOW - 5_000,
            },
          ],
          characters: [CHAR_1],
          personas: [],
          sessions: [
            {
              id: "sess_1",
              assistantProfile: "character_assistant",
              characterId: "char_1",
              personaId: null,
              title: "与苏澄对话",
              activeLeafId: "msg_1",
              samplingParams: { toolRetrievalArm: "st_keyword" },
              loopCount: 0,
              messageCount: 1,
              version: 1,
              createdAtMs: NOW - 20_000,
              updatedAtMs: NOW - 10_000,
            },
          ],
          outboundProxyConfigured: true,
          serverNowMs: NOW,
        };
        return Response.json(payload);
      }

      if (url.pathname === "/api/providers/prov_ds" && method === "PATCH") {
        return Response.json({
          ...PROVIDERS[0],
          name: "DeepSeek 官方（改配）",
          version: 2,
        });
      }

      if (url.pathname === "/api/providers/slots/chat" && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          providerId: "prov_ds" | "prov_ant";
          modelId: string;
        };
        this.chatProviderId = body.providerId;
        // Switching destination invalidates prior consent (even switching back later)
        return Response.json({
          slot: "chat",
          providerId: body.providerId,
          modelId: body.modelId,
          updatedAtMs: NOW,
        });
      }

      if (url.pathname === "/api/sessions/sess_1" && method === "GET") {
        const detail: SessionDetailDto = {
          session: {
            id: "sess_1",
            assistantProfile: "character_assistant",
            characterId: "char_1",
            personaId: null,
            title: "与苏澄对话",
            activeLeafId: "msg_1",
            samplingParams: { toolRetrievalArm: "st_keyword" },
            loopCount: 0,
            messageCount: 1,
            version: 1,
            createdAtMs: NOW - 20_000,
            updatedAtMs: NOW - 10_000,
          },
          ancestry: [
            {
              id: "msg_1",
              sessionId: "sess_1",
              parentId: null,
              role: "assistant",
              content: "今晚想查点什么？",
              metadata: {},
              starred: false,
              greetingIndex: 0,
              episodeSummary: null,
              memoryExtractedAt: null,
              version: 1,
              siblingIndex: 0,
              siblingCount: 1,
              siblingIds: ["msg_1"],
              createdAtMs: NOW - 10_000,
              updatedAtMs: NOW - 10_000,
            },
          ],
          activeWorldSnapshot: null,
          sleepPending: false,
          serverNowMs: NOW,
        };
        return Response.json(detail);
      }

      if (url.pathname === "/api/mcp/servers" && method === "GET") {
        return Response.json({ servers: MCP_SERVERS, serverNowMs: NOW });
      }

      if (url.pathname === "/api/tools" && method === "GET") {
        const payload: ToolCatalogResponse = parseSchema(
          ToolCatalogResponseSchema,
          {
            tools: BUILTIN_TOOLS,
            mcpTools: MCP_TOOLS,
            serverNowMs: NOW,
          },
          "ToolCatalogResponseSchema",
        );
        return Response.json(payload);
      }

      if (url.pathname === "/api/sessions/sess_1/tool-policy" && method === "GET") {
        this.policyFetchCount += 1;
        return Response.json(this.buildSessionPolicy());
      }

      if (url.pathname === "/api/sessions/sess_1/tool-policy" && method === "PATCH") {
        this.policyPatchCount += 1;
        const raw = JSON.parse(String(init?.body ?? "{}"));
        this.lastSessionPatch = raw;
        const parsed = parseSchema(
          UpdateSessionToolPolicyInputSchema,
          raw,
          "UpdateSessionToolPolicyInputSchema",
        );
        if ("approvalMode" in parsed) {
          this.sessionVersion += 1;
          return Response.json(this.buildSessionPolicy());
        }
        for (const change of parsed.changes) {
          if (change.toolId === TOOL_MCP_LOOKUP) {
            this.sessionChoice = change.choice;
          }
        }
        this.sessionVersion += 1;
        return Response.json(this.buildSessionPolicy());
      }

      if (url.pathname === "/api/sessions/sess_1/tool-executions" && method === "GET") {
        const pendingOnly = url.searchParams.get("pendingOnly") === "true";
        const items = pendingOnly
          ? this.executions.filter((item) => item.status === "pending_approval")
          : this.executions;
        return Response.json(
          parseSchema(
            ToolExecutionListSchema,
            { items, nextCursor: null, serverNowMs: NOW },
            "ToolExecutionListSchema",
          ),
        );
      }

      if (url.pathname === "/api/sessions/sess_1/turns" && method === "POST") {
        if (!this.nextTurnSse) {
          throw new Error("No SSE response queued");
        }
        return this.nextTurnSse.response;
      }

      const approvalMatch = /^\/api\/tool-approvals\/([^/]+)\/resolve$/.exec(
        url.pathname,
      );
      if (approvalMatch?.[1] && method === "POST") {
        const approvalId = decodeURIComponent(approvalMatch[1]);
        const raw = JSON.parse(String(init?.body ?? "{}"));
        parseSchema(
          ResolveToolApprovalInputSchema,
          raw,
          "ResolveToolApprovalInputSchema",
        );
        this.resolvedApprovals.push({ approvalId, body: raw });
        const approved = makeExecution({
          executionId: "exec_live_1",
          turnId: "turn_live_1",
          approvalId,
          status: "approved",
          decisionMethod: "user",
          version: 2,
          summary: null,
          reason: "ask",
        });
        return Response.json(approved);
      }

      if (url.pathname === "/api/sessions/sess_1/memories") {
        return Response.json({
          memories: [],
          pendingExtractionCount: 0,
          serverNowMs: NOW,
        });
      }

      return Response.json(
        { error: { code: "NOT_FOUND", message: url.pathname } },
        { status: 404 },
      );
    }) as unknown as typeof fetch;
  }
}

async function renderApp(initialUrl: string, backend: StatefulA4Backend) {
  vi.stubGlobal("fetch", backend.createFetch());
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  const rootRoute = createRootRoute({ component: Outlet });
  const appRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/app",
    validateSearch: (raw: Record<string, unknown>) =>
      parseWorkspaceRouteSearch(raw),
    component: WorkspaceShell,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([appRoute]),
    history: createMemoryHistory({ initialEntries: [initialUrl] }),
  });

  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <AppToastProvider>
        <ActionTooltipProvider>
          <RouterProvider router={router} />
        </ActionTooltipProvider>
      </AppToastProvider>
    </QueryClientProvider>,
  );

  await waitFor(() => {
    expect(screen.getByTestId("workspace-shell")).toBeTruthy();
  });

  return { ...rendered, router, queryClient };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("MCP session overrides and execution cards", () => {
  it("inherits without model consent and supports local disable and resume", async () => {
    const backend = new StatefulA4Backend();
    await renderApp("/app?view=chat&session=sess_1", backend);

    await waitFor(() => {
      expect(screen.getByTestId("composer-tools-btn")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("composer-tools-btn"));

    const status = await screen.findByTestId(`session-tool-status-${TOOL_MCP_LOOKUP}`);
    expect(status.textContent).toBe("全局开启 · 本会话继承");
    expect(screen.getByRole("status", { name: "工具数量提示" }).textContent).toContain("2 项");
    expect(screen.queryByTestId(`session-tool-exchange-${TOOL_MCP_LOOKUP}`)).toBeNull();
    fireEvent.click(screen.getByTestId(`session-tool-choice-${TOOL_MCP_LOOKUP}-disabled`));
    await waitFor(() => expect(status.textContent).toBe("本会话关闭"));
    expect(screen.queryByRole("status", { name: "工具数量提示" })).toBeNull();
    expect(backend.lastSessionPatch).toEqual({ expectedVersion: 1,
      changes: [{ toolId: TOOL_MCP_LOOKUP, choice: "disabled" }] });
    fireEvent.click(screen.getByTestId(`session-tool-choice-${TOOL_MCP_LOOKUP}-inherit`));
    await waitFor(() => expect(status.textContent).toBe("全局开启 · 本会话继承"));
    expect(backend.lastSessionPatch).toEqual({ expectedVersion: 2,
      changes: [{ toolId: TOOL_MCP_LOOKUP, choice: "inherit", fingerprint: FP_MCP_TOOL }] });
    expect(backend.policyPatchCount).toBe(2);
  });
  it("renders sanitized MCP execution summaries with default-collapsed details across live SSE and ledger outcomes without leaking internal codes", async () => {
    const backend = new StatefulA4Backend();
    backend.sessionChoice = "enabled";
    backend.executions = [
      makeExecution({
        executionId: "exec_err_1",
        status: "failed",
        reason: "mcp_tool_error",
        summary: "外部工具报告失败。",
      }),
      makeExecution({
        executionId: "exec_unk_1",
        status: "unknown",
        reason: "result_unverified",
        summary: null,
      }),
      makeExecution({
        executionId: "exec_lim_1",
        status: "succeeded",
        reason: "mcp_result_limit",
        summary: "工具已执行，结果过长，未转发。",
      }),
      makeExecution({
        executionId: "exec_hid_1",
        status: "succeeded",
        reason: "mcp_result_hidden",
        summary: "工具已执行，结果已隐藏。",
      }),
    ];

    await renderApp("/app?view=chat&session=sess_1", backend);

    // 1) Chat-bottom attention strip surfaces recovered `unknown` immediately while workbench is closed,
    //    without cluttering chat bottom with completed/failed historical cards (UI Issue #3).
    const strip = await screen.findByTestId("session-execution-ledger-strip");
    expect(strip.textContent).toContain("结果待核实");
    expect(strip.textContent).toContain("系统不会自动重放");
    expect(strip.textContent).not.toContain("外部工具报告失败。");
    expect(strip.textContent).not.toContain("工具已执行，结果过长，未转发。");

    // Opening the right workbench Records tab displays all historical MCP executions with default-collapsed details
    fireEvent.click(
      screen.getByTestId("recovered-executions-open-workbench-btn"),
    );
    const recordsTab = await screen.findByTestId("workbench-records-tab");
    await waitFor(() => {
      expect(recordsTab.textContent).toContain("结果待核实");
      expect(recordsTab.textContent).toContain("系统不会自动重放");
      expect(recordsTab.textContent).toContain("外部工具报告失败。");
      expect(recordsTab.textContent).toContain("工具已执行，结果过长，未转发。");
      expect(recordsTab.textContent).toContain("结果未转发");
      expect(recordsTab.textContent).toContain("请勿重复触发");
    });

    // Zero raw internal reason codes in visible text
    expect(recordsTab.textContent).not.toContain("mcp_tool_error");
    expect(recordsTab.textContent).not.toContain("mcp_result_limit");
    expect(recordsTab.textContent).not.toContain("result_unverified");

    // Details panel is collapsed by default, and expands on click to reveal full target & effects
    const limitToggle = screen.getByTestId("record-detail-toggle-exec_lim_1");
    expect(limitToggle.getAttribute("aria-expanded")).toBe("false");
    expect(
      screen.queryByTestId("record-execution-detail-exec_lim_1"),
    ).toBeNull();

    fireEvent.click(limitToggle);
    const details = await screen.findByTestId(
      "record-execution-detail-exec_lim_1",
    );
    expect(limitToggle.getAttribute("aria-expanded")).toBe("true");
    expect(details.textContent).toContain("本地工坊（a11111）· lookup");
    expect(details.textContent).toContain("影响未知 / 外部通信");
    expect(details.textContent).toContain("仅展示服务端脱敏摘要");

    // Close right workbench before testing live SSE flow
    fireEvent.click(screen.getByTestId("workbench-close-btn"));

    // 2) Live SSE MCP approval -> running -> succeeded(mcp_unsupported_result) updates single card by executionId
    const sse = createControlledSseResponse();
    backend.nextTurnSse = sse;
    fireEvent.change(screen.getByTestId("composer-textarea"), {
      target: { value: "帮我查一下这份档案" },
    });
    fireEvent.click(screen.getByTestId("composer-send-btn"));

    const pendingExec = makeExecution({
      executionId: "exec_live_1",
      turnId: "turn_live_1",
      approvalId: "approval_live_1",
      status: "pending_approval",
      decisionMethod: "pending",
      version: 1,
      expiresAtMs: NOW + 60_000,
      summary: null,
      reason: "ask",
    });

    await act(async () => {
      sse.push({
        type: "tool_approval_required",
        execution: pendingExec,
        serverNowMs: NOW,
      });
    });

    const liveCard = await screen.findByTestId(
      "inline-execution-card-exec_live_1",
    );
    expect(liveCard.textContent).toContain("等待批准");
    expect(liveCard.textContent).toContain("影响未知 / 外部通信");

    fireEvent.click(screen.getByTestId("inline-approval-approve-exec_live_1"));
    await waitFor(() => {
      expect(backend.resolvedApprovals).toHaveLength(1);
    });

    const liveSucceeded = makeExecution({
      executionId: "exec_live_1",
      turnId: "turn_live_1",
      approvalId: "approval_live_1",
      status: "succeeded",
      decisionMethod: "user",
      version: 4,
      summary: "工具已执行，暂不支持此类非文本结果。",
      reason: "mcp_unsupported_result",
    });

    await act(async () => {
      backend.executions = [liveSucceeded, ...backend.executions];
      sse.push({
        type: "tool_execution_update",
        execution: liveSucceeded,
        serverNowMs: NOW + 500,
      });
    });

    await waitFor(() => {
      const updated = screen.getByTestId("inline-execution-card-exec_live_1");
      expect(updated.textContent).toContain("工具已执行，暂不支持此类非文本结果。");
      expect(updated.textContent).toContain("结果未转发");
      expect(updated.textContent).not.toContain("mcp_unsupported_result");
    });

    await act(async () => {
      sse.push({
        type: "delta",
        delta: "外部工具已执行，但未返回文本内容。",
      });
      sse.push({
        type: "done",
        assistantNodeId: "msg_asst_2",
        promptTokens: 20,
        completionTokens: 12,
        serverNowMs: NOW + 600,
      });
      sse.close();
    });

    // After stream finishes, completed record lives in workbench Records tab, not bottom chat strip
    fireEvent.click(screen.getByTestId("chat-workbench-toggle-btn"));
    const completedRow = await screen.findByTestId(
      "workbench-record-row-exec_live_1",
    );
    expect(completedRow.textContent).toContain("工具已执行，暂不支持此类非文本结果。");
    expect(completedRow.textContent).toContain("结果未转发");
    expect(completedRow.textContent).not.toContain("mcp_unsupported_result");
    fireEvent.click(screen.getByTestId("workbench-close-btn"));

    // 3) Full-stage ToolExecutionsView renders suppressed-result notice cleanly for mcp_result_hidden
    fireEvent.click(
      screen.getByTestId("recovered-executions-open-history-btn"),
    );
    await screen.findByTestId("tool-executions-view");
    fireEvent.click(
      await screen.findByTestId("execution-history-toggle-exec_hid_1"),
    );
    const hidNotice = await screen.findByTestId(
      "execution-suppressed-notice-exec_hid_1",
    );
    expect(hidNotice.textContent).toContain("请勿为此重复触发");
    expect(
      screen.getByTestId("execution-detail-exec_hid_1").textContent,
    ).not.toContain("mcp_result_hidden");
  });
});
