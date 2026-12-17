import {
  ApplyMcpGrantsInputSchema,
  type BootstrapResponse,
  type CharacterDto,
  type McpConnection,
  McpConnectionSchema,
  type McpServerDto,
  type McpToolDefinition,
  type OfflineMcpTool,
  type ProviderProfileDto,
  type SessionDetailDto,
  type SessionSummaryDto,
  type ToolCatalogResponse,
  type ToolExecution,
  type ToolPolicyResponse,
  ToolPolicyResponseSchema,
  UpdateToolPolicyInputSchema,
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
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseWorkspaceRouteSearch } from "../navigation.ts";
import { ActionTooltipProvider } from "../shared/ActionTooltip.tsx";
import { AppToastProvider } from "../shared/AppToastProvider.tsx";
import { WorkspaceShell } from "../shell/WorkspaceShell.tsx";

const NOW = 1_769_000_000_000;
const SERVICE_ID = "mcp_docs_p41";
const TOOL_ID = `mcp.${"d".repeat(64)}`;
const FP_TOOL = "e".repeat(64);
const FP_CLOCK = "1".repeat(64);

function assertSchema<T>(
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
    throw new Error(`Payload violated ${label}`);
  }
  return result.value;
}

const CHAR_1: CharacterDto = {
  id: "char_1",
  name: "苏澄",
  description: "旧城档案员",
  personality: "沉稳",
  scenario: "档案馆",
  firstMes: "你好",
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
  createdAtMs: NOW - 50_000,
  updatedAtMs: NOW - 50_000,
};

const PROVIDER_1: ProviderProfileDto = {
  id: "prov_ds",
  name: "DeepSeek 官方",
  kind: "openai-compatible",
  baseUrl: "https://api.deepseek.com/v1",
  apiKeyMask: "sk-d••••1234",
  hasApiKey: true,
  defaultModel: "deepseek-chat",
  useOutboundProxy: false,
  isBuiltin: false,
  version: 1,
  createdAtMs: NOW - 50_000,
  updatedAtMs: NOW - 50_000,
};

const ONLINE_MCP_TOOL: McpToolDefinition = {
  toolId: TOOL_ID,
  source: "mcp",
  serviceId: SERVICE_ID,
  remoteName: "get_document",
  alias: `mcp_${"d".repeat(32)}`,
  displayName: "外部工具 · get_document",
  description: "读取外部文档内容。",
  category: "action",
  resource: "mcp",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
  fingerprint: FP_TOOL,
  effects: ["unknown"],
  trusted: true,
  budget: { maxCalls: 1, maxRounds: 1 },
  status: "ready",
  modelAvailable: true,
};

const OFFLINE_MCP_TOOL: OfflineMcpTool = {
  serviceId: SERVICE_ID,
  toolId: TOOL_ID,
  remoteName: "get_document",
  status: "offline",
  modelAvailable: false,
};

const TRUSTED_SERVER: McpServerDto = {
  id: SERVICE_ID,
  name: "文档服务",
  transport: "stdio",
  command: "C:\\Tools\\docs-mcp.exe",
  cwd: "C:\\Work\\docs",
  args: [],
  envKeys: [],
  version: 2,
  trusted: true,
  autoConnect: false,
  updatedAtMs: NOW - 10_000,
};

class P41MockBackend {
  connected = false;
  globalVersion = 3;
  globalChoice: "inherit" | "enabled" | "disabled" = "inherit";
  charVersion = 4;
  charChoice: "inherit" | "enabled" | "disabled" = "inherit";
  sessionVersions = new Map<string, number>([
    ["sess_rp", 5],
    ["sess_gen", 2],
  ]);
  sessionChoices = new Map<string, "inherit" | "enabled" | "disabled">([
    ["sess_rp", "inherit"],
    ["sess_gen", "inherit"],
  ]);
  sessionApprovalModes = new Map<string, "ask" | "smart" | "auto">([
    ["sess_rp", "ask"],
    ["sess_gen", "ask"],
  ]);

  connectCalls = 0;
  connectionGetCalls = 0;
  forceNextConnect409 = false;
  forceNextGrants412 = false;
  grantsCalls: unknown[] = [];
  patchGlobalBodies: unknown[] = [];
  patchCharBodies: unknown[] = [];
  patchSessionBodies: Array<{ sessionId: string; body: unknown }> = [];
  characterPolicyFetches: string[] = [];
  executionListFetches = 0;

  executions: ToolExecution[] = [
    {
      executionId: "exec_1",
      sessionId: "sess_rp",
      turnId: "turn_1",
      callId: "call_1",
      toolId: TOOL_ID,
      toolDisplayName: "外部工具 · get_document",
      effects: ["unknown"],
      approvalMode: "ask",
      decisionMethod: "user",
      status: "succeeded",
      targetSummary:
        "文档服务 (d5d43f) / get_document · 2 项参数 · 发送给 deepseek-chat",
      summary: null,
      reason: null,
      approvalId: null,
      expiresAtMs: null,
      version: 2,
      createdAtMs: NOW - 5_000,
      updatedAtMs: NOW - 2_000,
    },
  ];

  private buildSessions(): SessionSummaryDto[] {
    return [
      {
        id: "sess_rp",
        assistantProfile: "character_assistant",
        characterId: CHAR_1.id,
        personaId: null,
        title: "苏澄对话",
        activeLeafId: null,
        samplingParams: { toolRetrievalArm: "st_keyword" },
        loopCount: 0,
        messageCount: 0,
        version: 1,
        createdAtMs: NOW - 20_000,
        updatedAtMs: NOW - 5_000,
      },
      {
        id: "sess_gen",
        assistantProfile: "general",
        characterId: "char_neutral_internal",
        personaId: null,
        title: "通用助手会话",
        activeLeafId: null,
        samplingParams: { memoryExtractionEnabled: false },
        loopCount: 0,
        messageCount: 0,
        version: 1,
        createdAtMs: NOW - 15_000,
        updatedAtMs: NOW - 4_000,
      },
    ];
  }

  private buildGlobalPolicy(): ToolPolicyResponse {
    const online = this.connected;
    return assertSchema(
      ToolPolicyResponseSchema,
      {
        scope: "global",
        ownerId: null,
        version: this.globalVersion,
        tools: [
          {
            toolId: "builtin.datetime",
            fingerprint: FP_CLOCK,
            choice: "inherit",
            effective: false,
            modelAvailable: false,
            reason: "global_disabled",
          },
          ...(online
            ? [
                {
                  toolId: TOOL_ID,
                  fingerprint: FP_TOOL,
                  choice: this.globalChoice,
                  effective: this.globalChoice === "enabled",
                  modelAvailable: this.globalChoice === "enabled",
                  reason:
                    this.globalChoice === "enabled"
                      ? null
                      : ("global_disabled" as const),
                },
              ]
            : []),
        ],
        offlineMcpTools: online
          ? []
          : [
              {
                ...OFFLINE_MCP_TOOL,
                choice: this.globalChoice,
                effective: false,
              },
            ],
        serverNowMs: NOW,
      },
      "ToolPolicyResponseSchema",
    );
  }

  private buildCharacterPolicy(charId: string): ToolPolicyResponse {
    const online = this.connected;
    const globalOn = this.globalChoice === "enabled";
    const effective = online && globalOn && this.charChoice === "enabled";
    return assertSchema(
      ToolPolicyResponseSchema,
      {
        scope: "character",
        ownerId: charId,
        version: this.charVersion,
        tools: [
          {
            toolId: "builtin.datetime",
            fingerprint: FP_CLOCK,
            choice: "inherit",
            effective: false,
            modelAvailable: false,
            reason: "global_disabled",
          },
          ...(online
            ? [
                {
                  toolId: TOOL_ID,
                  fingerprint: FP_TOOL,
                  choice: this.charChoice,
                  effective,
                  modelAvailable: effective,
                  reason: !globalOn
                    ? ("global_disabled" as const)
                    : this.charChoice === "enabled"
                      ? null
                      : ("character_disabled" as const),
                },
              ]
            : []),
        ],
        offlineMcpTools: online
          ? []
          : [
              {
                ...OFFLINE_MCP_TOOL,
                choice: this.charChoice,
                effective: false,
              },
            ],
        serverNowMs: NOW,
      },
      "ToolPolicyResponseSchema",
    );
  }

  private buildSessionPolicy(sessionId: string): ToolPolicyResponse {
    const online = this.connected;
    const globalOn = this.globalChoice === "enabled";
    const sessChoice = this.sessionChoices.get(sessionId) ?? "inherit";
    const effective = online && globalOn && sessChoice !== "disabled";
    const reason = !globalOn ? "global_disabled" : !effective ? "session_disabled" : null;

    return assertSchema(
      ToolPolicyResponseSchema,
      {
        scope: "session",
        ownerId: sessionId,
        approvalMode: this.sessionApprovalModes.get(sessionId) ?? "ask",
        branchConfirmationRequired: false,
        version: this.sessionVersions.get(sessionId) ?? 1,
        tools: [
          {
            toolId: "builtin.datetime",
            fingerprint: FP_CLOCK,
            choice: "inherit",
            effective: false,
            modelAvailable: false,
            reason: "global_disabled",
          },
          ...(online
            ? [
                {
                  toolId: TOOL_ID,
                  fingerprint: FP_TOOL,
                  choice: sessChoice,
                  effective,
                  modelAvailable: effective,
                  reason,
                },
              ]
            : []),
        ],
        offlineMcpTools: online
          ? []
          : [
              {
                ...OFFLINE_MCP_TOOL,
                choice: sessChoice,
                effective: false,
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
        const payload: BootstrapResponse = {
          version: "0.1.0",
          devMode: false,
          outboundProxyConfigured: false,
          providers: [PROVIDER_1],
          slots: [
            {
              slot: "chat",
              providerId: PROVIDER_1.id,
              modelId: PROVIDER_1.defaultModel,
              updatedAtMs: NOW - 5_000,
            },
          ],
          characters: [CHAR_1],
          personas: [],
          sessions: this.buildSessions(),
          serverNowMs: NOW,
        };
        return Response.json(payload);
      }

      if (url.pathname === "/api/lorebooks" && method === "GET") {
        return Response.json({ lorebooks: [], serverNowMs: NOW });
      }
      if (url.pathname === "/api/presets" && method === "GET") {
        return Response.json({ presets: [], serverNowMs: NOW });
      }

      if (url.pathname === "/api/mcp/servers" && method === "GET") {
        return Response.json({ servers: [TRUSTED_SERVER], serverNowMs: NOW });
      }

      if (
        url.pathname === `/api/mcp/servers/${SERVICE_ID}/connection` &&
        method === "GET"
      ) {
        this.connectionGetCalls += 1;
        const snap: McpConnection = assertSchema(
          McpConnectionSchema,
          {
            serverId: SERVICE_ID,
            version: TRUSTED_SERVER.version,
            state: this.connected ? "connected" : "disconnected",
            tools: this.connected ? [{ name: "get_document" }] : [],
          },
          "McpConnectionSchema",
        );
        return Response.json(snap);
      }

      if (
        url.pathname === `/api/mcp/servers/${SERVICE_ID}/connect` &&
        method === "POST"
      ) {
        this.connectCalls += 1;
        if (this.forceNextConnect409) {
          this.forceNextConnect409 = false;
          // Another tab already connected it before our POST arrived
          this.connected = true;
          return Response.json(
            {
              error: {
                code: "MCP_CONNECTION_CONFLICT",
                message: "Review the current service connection.",
                requestId: "req_409",
              },
              serverNowMs: NOW,
            },
            { status: 409 },
          );
        }
        this.connected = true;
        return Response.json({
          serverId: SERVICE_ID,
          version: TRUSTED_SERVER.version,
          state: "connected",
          tools: [{ name: "get_document" }],
        });
      }

      if (url.pathname === "/api/tools" && method === "GET") {
        const payload: ToolCatalogResponse = {
          tools: [
            {
              toolId: "builtin.datetime",
              source: "builtin",
              serviceId: null,
              remoteName: null,
              alias: "datetime",
              displayName: "当前日期和时间",
              description: "读取当前标准时间。",
              category: "action",
              resource: "clock",
              parameters: { type: "object", properties: {} },
              fingerprint: FP_CLOCK,
              effects: ["read"],
              trusted: true,
              budget: { maxCalls: 1, maxRounds: 1 },
              modelAvailable: true,
            },
          ],
          mcpTools: this.connected ? [ONLINE_MCP_TOOL] : [],
          offlineMcpTools: this.connected ? [] : [OFFLINE_MCP_TOOL],
          serverNowMs: NOW,
        };
        return Response.json(payload);
      }

      if (url.pathname === "/api/tools/policy") {
        if (method === "GET") {
          return Response.json(this.buildGlobalPolicy());
        }
        if (method === "PATCH") {
          const raw = JSON.parse(String(init?.body ?? "{}"));
          const parsed = assertSchema(
            UpdateToolPolicyInputSchema,
            raw,
            "UpdateToolPolicyInputSchema",
          );
          this.patchGlobalBodies.push(raw);
          for (const ch of parsed.changes) {
            if (ch.toolId === TOOL_ID) {
              this.globalChoice = ch.choice;
            }
          }
          this.globalVersion += 1;
          return Response.json(this.buildGlobalPolicy());
        }
      }

      const charPolMatch = /^\/api\/characters\/([^/]+)\/tool-policy$/.exec(
        url.pathname,
      );
      if (charPolMatch?.[1]) {
        const charId = decodeURIComponent(charPolMatch[1]);
        this.characterPolicyFetches.push(`${method} ${charId}`);
        if (method === "GET") {
          return Response.json(this.buildCharacterPolicy(charId));
        }
        if (method === "PATCH") {
          const raw = JSON.parse(String(init?.body ?? "{}"));
          const parsed = assertSchema(
            UpdateToolPolicyInputSchema,
            raw,
            "UpdateToolPolicyInputSchema",
          );
          this.patchCharBodies.push(raw);
          for (const ch of parsed.changes) {
            if (ch.toolId === TOOL_ID) {
              this.charChoice = ch.choice;
            }
          }
          this.charVersion += 1;
          return Response.json(this.buildCharacterPolicy(charId));
        }
      }

      if (url.pathname === "/api/tools/mcp-grants" && method === "POST") {
        const raw = JSON.parse(String(init?.body ?? "{}"));
        const parsed = assertSchema(
          ApplyMcpGrantsInputSchema,
          raw,
          "ApplyMcpGrantsInputSchema",
        );
        this.grantsCalls.push(raw);
        if (this.forceNextGrants412) {
          this.forceNextGrants412 = false;
          this.globalVersion += 1;
          return Response.json(
            {
              error: {
                code: "TOOL_POLICY_VERSION_CONFLICT",
                message: "Policy changed.",
                requestId: "req_412",
              },
              serverNowMs: NOW,
            },
            { status: 412 },
          );
        }
        if (parsed.global) {
          for (const ch of parsed.global.changes) {
            if (ch.toolId === TOOL_ID) {
              this.globalChoice = ch.choice;
            }
          }
          this.globalVersion += 1;
        }
        if (parsed.session) {
          for (const ch of parsed.session.changes) {
            if (ch.toolId === TOOL_ID) {
              this.sessionChoices.set(parsed.session.id, ch.choice);
            }
          }
          this.sessionVersions.set(
            parsed.session.id,
            (this.sessionVersions.get(parsed.session.id) ?? 1) + 1,
          );
        }
        return new Response(null, { status: 204 });
      }

      const sessPolMatch = /^\/api\/sessions\/([^/]+)\/tool-policy$/.exec(
        url.pathname,
      );
      if (sessPolMatch?.[1]) {
        const sessionId = decodeURIComponent(sessPolMatch[1]);
        if (method === "GET") {
          return Response.json(this.buildSessionPolicy(sessionId));
        }
        if (method === "PATCH") {
          const raw = JSON.parse(String(init?.body ?? "{}"));
          const parsed = assertSchema(
            UpdateToolPolicyInputSchema,
            raw,
            "UpdateToolPolicyInputSchema",
          );
          this.patchSessionBodies.push({ sessionId, body: raw });
          for (const ch of parsed.changes) {
            if (ch.toolId === TOOL_ID) {
              this.sessionChoices.set(sessionId, ch.choice);
            }
          }
          this.sessionVersions.set(
            sessionId,
            (this.sessionVersions.get(sessionId) ?? 1) + 1,
          );
          return Response.json(this.buildSessionPolicy(sessionId));
        }
      }

      const execMatch = /^\/api\/sessions\/([^/]+)\/tool-executions$/.exec(
        url.pathname,
      );
      if (execMatch?.[1] && method === "GET") {
        this.executionListFetches += 1;
        const sessionId = decodeURIComponent(execMatch[1]);
        return Response.json({
          items: this.executions.filter((item) => item.sessionId === sessionId),
          nextCursor: null,
          serverNowMs: NOW,
        });
      }

      const sessMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
      if (sessMatch?.[1] && method === "GET") {
        const session = this.buildSessions().find(
          (s) => s.id === decodeURIComponent(sessMatch[1]!),
        );
        if (session) {
          const detail: SessionDetailDto = {
            session,
            ancestry: [],
            activeWorldSnapshot: null,
            sleepPending: false,
            serverNowMs: NOW,
          };
          return Response.json(detail);
        }
      }

      if (
        /^\/api\/sessions\/[^/]+\/memories$/.test(url.pathname) &&
        method === "GET"
      ) {
        return Response.json({
          memories: [],
          pendingExtractionCount: 0,
          serverNowMs: NOW,
        });
      }

      return new Response("Not Found", { status: 404 });
    });
  }
}

async function renderApp(initialUrl: string, backend: P41MockBackend) {
  vi.spyOn(globalThis, "fetch").mockImplementation(backend.createFetch());
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
    },
  });
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const appRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/app",
    validateSearch: parseWorkspaceRouteSearch,
    component: () => <WorkspaceShell />,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([appRoute]),
    history: createMemoryHistory({ initialEntries: [initialUrl] }),
  });

  render(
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
  return { queryClient, router };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("P4.1 Workflow & UI Issue #4 — Offline MCP tools, in-chat reconnect/backfill & unified Tools surface", () => {
  it("shows offline MCP tools across global/session, revokes strictly without fingerprint, and reconnects in place with 409 reuse", async () => {
    const backend = new P41MockBackend();
    backend.connected = false;
    backend.globalChoice = "enabled";
    backend.charChoice = "enabled";
    backend.sessionChoices.set("sess_rp", "enabled");

    // 1) Global ToolsView shows offline tool and revokes via DirtySaveBar without fingerprint
    await renderApp("/app?view=tools&tab=catalog", backend);
    const offlineRow = await screen.findByTestId(
      `global-tools-offline-row-${TOOL_ID}`,
    );
    expect(offlineRow.textContent).toContain("get_document");
    expect(offlineRow.textContent).toContain("文档服务");
    expect(offlineRow.textContent).toContain("服务离线");
    fireEvent.click(screen.getByTestId("tools-filter-btn"));
    expect((await screen.findByTestId("tools-filter-cat-all")).textContent).toContain("2");
    expect(screen.getByTestId("tools-filter-cat-action").textContent).toContain("2");
    expect(screen.getByTestId("tools-filter-status-disabled").textContent).toContain("2");
    fireEvent.click(screen.getByTestId("tools-filter-src-mcp"));
    expect(await screen.findByText("显示 1 / 2 项")).toBeTruthy();
    fireEvent.click(screen.getByTestId("tools-filter-btn"));

    fireEvent.click(
      screen.getByTestId(`global-tools-offline-revoke-${TOOL_ID}`),
    );
    const saveBar = await screen.findByTestId("dirty-save-bar");
    fireEvent.click(within(saveBar).getByRole("button", { name: /保存权限/ }));
    await waitFor(() => {
      expect(backend.patchGlobalBodies).toHaveLength(1);
    });
    expect(backend.patchGlobalBodies[0]).toEqual({
      expectedVersion: 3,
      changes: [{ toolId: TOOL_ID, choice: "disabled" }],
    });

    cleanup();

    // 2) In-chat SessionToolsMenu revokes offline session choice without fingerprint AND reconnects on 409 reuse
    backend.globalChoice = "enabled";
    backend.sessionChoices.set("sess_rp", "enabled");
    backend.forceNextConnect409 = true;

    await renderApp("/app?view=chat&session=sess_rp", backend);
    fireEvent.click(await screen.findByTestId("composer-tools-btn"));

    const sessOfflineRow = await screen.findByTestId(
      `session-tools-offline-row-${TOOL_ID}`,
    );
    expect(sessOfflineRow.textContent).toContain("get_document");

    fireEvent.click(
      screen.getByTestId(`session-tools-offline-revoke-${TOOL_ID}`),
    );
    await waitFor(() => {
      expect(backend.patchSessionBodies).toHaveLength(1);
    });
    expect(backend.patchSessionBodies[0]).toEqual({
      sessionId: "sess_rp",
      body: {
        expectedVersion: 5,
        changes: [{ toolId: TOOL_ID, choice: "disabled" }],
      },
    });

    // Reconnect in place -> server returns 409 MCP_CONNECTION_CONFLICT -> client inspects GET /connection and reuses live session without looping POST /connect
    fireEvent.click(
      screen.getByTestId(`session-tools-offline-reconnect-${SERVICE_ID}`),
    );
    await waitFor(() => {
      expect(
        screen.getByTestId(`session-tool-row-${TOOL_ID}`),
      ).toBeTruthy();
    });
    expect(backend.connectCalls).toBe(1);
    expect(backend.connectionGetCalls).toBeGreaterThanOrEqual(1);
  });

  it("backfills only global and session scopes, with explicit review after a conflict", async () => {
    const backend = new P41MockBackend();
    backend.connected = true;
    backend.globalChoice = "inherit";
    backend.charChoice = "inherit";
    backend.sessionChoices.set("sess_rp", "inherit");

    await renderApp("/app?view=chat&session=sess_rp", backend);
    fireEvent.click(await screen.findByTestId("composer-tools-btn"));

    // Click quick-enable on blocked MCP tool
    fireEvent.click(
      await screen.findByTestId(`session-tool-quick-enable-${TOOL_ID}`),
    );

    const dialog = await screen.findByTestId("session-mcp-quick-enable-dialog");
    expect(
      await within(dialog).findByTestId("quick-enable-scope-global"),
    ).toBeTruthy();
    expect(within(dialog).queryByTestId("quick-enable-scope-character")).toBeNull();
    expect(
      within(dialog).getByTestId("quick-enable-scope-session"),
    ).toBeTruthy();

    expect(within(dialog).queryByTestId("quick-enable-confirm-exchange-checkbox")).toBeNull();
    expect(dialog.textContent).toContain("当前对话模型");
    expect(backend.characterPolicyFetches).toEqual([]);

    // First attempt hits 412 -> zero automatic retry, surfaces reload button
    backend.forceNextGrants412 = true;
    fireEvent.click(within(dialog).getByTestId("quick-enable-confirm-btn"));
    await within(dialog).findByTestId("quick-enable-dialog-error");
    expect(backend.grantsCalls).toHaveLength(1);
    expect(within(dialog).getByTestId("quick-enable-reload-btn")).toBeTruthy();

    // Explicit review & resubmit succeeds with refreshed globalVersion (4) without approvalMode
    fireEvent.click(within(dialog).getByTestId("quick-enable-reload-btn"));
    await waitFor(() => {
      expect(
        within(dialog).queryByTestId("quick-enable-dialog-error"),
      ).toBeNull();
    });
    fireEvent.click(within(dialog).getByTestId("quick-enable-confirm-btn"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("session-mcp-quick-enable-dialog"),
      ).toBeNull();
    });
    expect(backend.grantsCalls).toHaveLength(2);
    expect(backend.grantsCalls[1]).toEqual({
      serviceId: SERVICE_ID,
      global: {
        expectedVersion: 4,
        changes: [
          { toolId: TOOL_ID, choice: "enabled", fingerprint: FP_TOOL },
        ],
      },
      session: {
        id: "sess_rp",
        expectedVersion: 5,
        changes: [
          {
            toolId: TOOL_ID,
            choice: "enabled",
            fingerprint: FP_TOOL,
          },
        ],
      },
    });
    expect(backend.sessionApprovalModes.get("sess_rp")).toBe("ask");

    cleanup();

    // General assistant session: NEVER fetches character policy and strictly OMITS `characters`
    const genBackend = new P41MockBackend();
    genBackend.connected = true;
    genBackend.globalChoice = "inherit";
    await renderApp("/app?view=chat&session=sess_gen", genBackend);
    fireEvent.click(await screen.findByTestId("composer-tools-btn"));
    fireEvent.click(
      await screen.findByTestId(`session-tool-quick-enable-${TOOL_ID}`),
    );
    const genDialog = await screen.findByTestId(
      "session-mcp-quick-enable-dialog",
    );
    await within(genDialog).findByTestId("quick-enable-scope-global");
    expect(
      within(genDialog).queryByTestId("quick-enable-scope-character"),
    ).toBeNull();
    fireEvent.click(within(genDialog).getByTestId("quick-enable-confirm-btn"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("session-mcp-quick-enable-dialog"),
      ).toBeNull();
    });
    expect(genBackend.characterPolicyFetches).toEqual([]);
    expect(genBackend.grantsCalls).toHaveLength(1);
    expect(genBackend.grantsCalls[0]).toEqual({
      serviceId: SERVICE_ID,
      global: {
        expectedVersion: 3,
        changes: [
          { toolId: TOOL_ID, choice: "enabled", fingerprint: FP_TOOL },
        ],
      },
      session: {
        id: "sess_gen",
        expectedVersion: 2,
        changes: [
          { toolId: TOOL_ID, choice: "enabled", fingerprint: FP_TOOL },
        ],
      },
    });
  });

  it("enforces Issue #4 Observatory Almanac visual unity: clean tool titles without prefix, unified header refresh on Executions, and clean collapsed subtitle with full details on expand", async () => {
    const backend = new P41MockBackend();
    backend.connected = true;

    await renderApp("/app?view=tools&tab=catalog&session=sess_rp", backend);
    const toolRow = await screen.findByTestId(`tool-row-${TOOL_ID}`);
    // Title strips redundant "外部工具 · " prefix
    expect(toolRow.textContent).toContain("get_document");
    expect(toolRow.textContent).not.toContain("外部工具 · get_document");
    // Repetitive per-row consent disclaimer prose is removed
    expect(toolRow.textContent).not.toContain("才会向模型开放");

    // Switch to Executions tab: unified StageHeader refresh button exists and refetches ledger
    fireEvent.click(screen.getByTestId("tools-tab-executions"));
    const row = await screen.findByTestId("execution-history-row-exec_1");
    expect(row.textContent).toContain("get_document");
    expect(row.textContent).not.toContain("外部工具 · get_document");
    // Collapsed subtitle hides raw short hex tag, arg count, and model ID
    expect(row.textContent).toContain("文档服务 / get_document");
    expect(row.textContent).not.toContain("(d5d43f)");
    expect(row.textContent).not.toContain("2 项参数");
    expect(row.textContent).not.toContain("deepseek-chat");

    // Expanding detail panel reveals full server target summary verbatim
    fireEvent.click(screen.getByTestId("execution-history-toggle-exec_1"));
    const detail = await screen.findByTestId("execution-detail-exec_1");
    expect(detail.textContent).toContain("(d5d43f)");
    expect(detail.textContent).toContain("2 项参数");
    expect(detail.textContent).toContain("deepseek-chat");

    // Unified StageHeader top-right refresh triggers refetch
    const beforeRefresh = backend.executionListFetches;
    fireEvent.click(screen.getByTestId("executions-refresh-btn"));
    await waitFor(() => {
      expect(backend.executionListFetches).toBeGreaterThan(beforeRefresh);
    });
  });
});
