import {
  type BootstrapResponse,
  type CharacterDto,
  type McpServerDto,
  type McpToolDefinition,
  type SessionDetailDto,
  type ToolCatalogResponse,
  ToolCatalogResponseSchema,
  type ToolChoice,
  type ToolDefinition,
  type ToolPolicyEntry,
  type ToolPolicyResponse,
  ToolPolicyResponseSchema,
  UpdateSessionToolPolicyInputSchema,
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

const NOW = 1_767_600_000_000;
const FP_CLOCK = "1".repeat(64);
const FP_READ = "2".repeat(64);
const FP_MCP_A_V1 = "a".repeat(64);
const FP_MCP_A_V2 = "d".repeat(64);
const FP_MCP_B_V1 = "b".repeat(64);
const FP_MCP_UNSUPPORTED = "c".repeat(64);

const TOOL_MCP_A = `mcp.${"1".repeat(64)}`;
const TOOL_MCP_B = `mcp.${"2".repeat(64)}`;
const TOOL_MCP_UNSUPPORTED = `mcp.${"3".repeat(64)}`;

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
    throw new Error(`Payload violated ${label}`);
  }
  return result.value;
}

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
  {
    toolId: "knowledge.read_entry",
    source: "builtin",
    serviceId: null,
    remoteName: null,
    alias: "read_entry",
    displayName: "精读条目",
    description: "读取世界书与历史轮次正文。",
    category: "knowledge",
    resource: "archive",
    parameters: { type: "object", properties: {} },
    fingerprint: FP_READ,
    effects: ["read"],
    trusted: true,
    budget: { maxCalls: 6, maxRounds: 2 },
    modelAvailable: true,
  },
];

function makeMcpTools(fpA = FP_MCP_A_V1, includeB = true): McpToolDefinition[] {
  const list: McpToolDefinition[] = [
    {
      toolId: TOOL_MCP_A,
      source: "mcp",
      serviceId: "mcp_srv_a11111",
      remoteName: "lookup",
      alias: `mcp_${"1".repeat(40)}`,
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
      fingerprint: fpA,
      effects: ["unknown", "external"],
      trusted: true,
      budget: { maxCalls: 1, maxRounds: 1 },
      modelAvailable: true,
    },
    {
      toolId: TOOL_MCP_UNSUPPORTED,
      source: "mcp",
      serviceId: "mcp_srv_a11111",
      remoteName: "complex_action",
      alias: `mcp_${"3".repeat(40)}`,
      displayName: "外部工具 · complex_action",
      description: "暂不支持此工具的定义，无法启用。",
      category: "action",
      resource: "mcp",
      status: "unsupported_schema",
      parameters: null,
      fingerprint: FP_MCP_UNSUPPORTED,
      effects: ["unknown", "external"],
      trusted: true,
      budget: { maxCalls: 1, maxRounds: 1 },
      modelAvailable: false,
    },
  ];
  if (includeB) {
    list.splice(1, 0, {
      toolId: TOOL_MCP_B,
      source: "mcp",
      serviceId: "mcp_srv_b22222",
      remoteName: "lookup",
      alias: `mcp_${"2".repeat(40)}`,
      displayName: "外部工具 · lookup",
      description: "服务提供的工具，实际影响未知。",
      category: "action",
      resource: "mcp",
      status: "ready",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: [],
        properties: {},
      },
      fingerprint: FP_MCP_B_V1,
      effects: ["unknown"],
      trusted: true,
      budget: { maxCalls: 1, maxRounds: 1 },
      modelAvailable: true,
    });
  }
  return list;
}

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
  {
    id: "mcp_srv_b22222",
    version: 2,
    trusted: true,
    updatedAtMs: NOW - 10_000,
    name: "本地工坊",
    transport: "stdio",
    command: "C:\\Tools\\b.exe",
    cwd: "C:\\Work",
    args: [],
    envKeys: [],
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

interface StoredRow {
  choice: ToolChoice;
  fingerprint: string;
}

class StatefulMcpPolicyBackend {
  mcpTools: McpToolDefinition[] = makeMcpTools();
  globalVersion = 1;
  charVersion = 1;
  sessionVersion = 1;
  forkedSession = false;
  globalRows = new Map<string, StoredRow>();
  charRows = new Map<string, StoredRow>();
  sessionRows = new Map<string, StoredRow>();
  lastGlobalPatch: unknown = null;
  lastCharPatch: unknown = null;
  lastSessionPatch: unknown = null;
  nextSessionPatchError: { status: number; code: string; message: string } | null =
    null;

  private allDefinitions() {
    return [...BUILTIN_TOOLS, ...this.mcpTools];
  }

  private resolve(scope: "global" | "character" | "session"): ToolPolicyResponse {
    const defs = scope === "character" ? BUILTIN_TOOLS : this.allDefinitions();
    const tools: ToolPolicyEntry[] = defs.map((def) => {
      const knowledge = def.category === "knowledge";
      const g = this.globalRows.get(def.toolId);
      const c = this.charRows.get(def.toolId);
      const s = this.sessionRows.get(def.toolId);
      const unsupported =
        def.source === "mcp" && def.status === "unsupported_schema";

      const check = (
        row: StoredRow | undefined,
        defaultOn: boolean,
        reason: "global_disabled" | "character_disabled" | "session_disabled",
      ) => {
        if (!row) return defaultOn ? null : reason;
        if (row.choice === "inherit") {
          if (!defaultOn) return reason;
          return def.source === "mcp" && row.fingerprint !== def.fingerprint
            ? ("definition_changed" as const)
            : null;
        }
        if (row.choice !== "enabled") return reason;
        return row.fingerprint === def.fingerprint
          ? null
          : ("definition_changed" as const);
      };

      const defaultOff = def.source === "mcp" && this.forkedSession && !s;
      const blocked =
        check(g, knowledge, "global_disabled") ??
        (scope !== "global" && def.source === "builtin"
          ? check(c, knowledge, "character_disabled")
          : null) ??
        (scope === "session"
          ? check(s, !defaultOff, "session_disabled")
          : null);

      const currentRow = scope === "global" ? g : scope === "character" ? c : s;
      return {
        toolId: def.toolId,
        fingerprint: def.fingerprint,
        choice: currentRow?.choice ?? (defaultOff ? "disabled" : "inherit"),
        effective: !blocked && !unsupported,
        modelAvailable: !blocked && def.modelAvailable,
        reason: blocked,
      };
    });

    return parseSchema(
      ToolPolicyResponseSchema,
      {
        scope,
        ownerId:
          scope === "global" ? null : scope === "character" ? "char_1" : "sess_1",
        ...(scope === "session"
          ? { approvalMode: "ask" as const, branchConfirmationRequired: false }
          : {}),
        version:
          scope === "global"
            ? this.globalVersion
            : scope === "character"
              ? this.charVersion
              : this.sessionVersion,
        tools,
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
          providers: [],
          slots: [],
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
              samplingParams: { toolRetrievalArm: "catalog_plus_search" },
              loopCount: 0,
              messageCount: 1,
              version: 1,
              createdAtMs: NOW - 20_000,
              updatedAtMs: NOW - 10_000,
            },
          ],
          outboundProxyConfigured: false,
          serverNowMs: NOW,
        };
        return Response.json(payload);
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
            samplingParams: { toolRetrievalArm: "catalog_plus_search" },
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
              content: "今晚想聊些什么？",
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

      if (url.pathname === "/api/sessions/sess_1/tool-executions") {
        return Response.json({ items: [], nextCursor: null, serverNowMs: NOW });
      }

      if (url.pathname === "/api/lorebooks") {
        return Response.json({ lorebooks: [], serverNowMs: NOW });
      }

      if (url.pathname === "/api/mcp/servers" && method === "GET") {
        return Response.json({ servers: MCP_SERVERS, serverNowMs: NOW });
      }

      if (url.pathname === "/api/tools" && method === "GET") {
        const payload: ToolCatalogResponse = parseSchema(
          ToolCatalogResponseSchema,
          {
            tools: BUILTIN_TOOLS,
            mcpTools: this.mcpTools,
            serverNowMs: NOW,
          },
          "ToolCatalogResponseSchema",
        );
        return Response.json(payload);
      }

      if (url.pathname === "/api/tools/policy" && method === "GET") {
        return Response.json(this.resolve("global"));
      }
      if (url.pathname === "/api/tools/policy" && method === "PATCH") {
        const raw = JSON.parse(String(init?.body ?? "{}"));
        this.lastGlobalPatch = raw;
        const parsed = parseSchema(
          UpdateToolPolicyInputSchema,
          raw,
          "UpdateToolPolicyInputSchema",
        );
        if (parsed.expectedVersion !== this.globalVersion) {
          return Response.json(
            { error: { code: "TOOL_POLICY_VERSION_CONFLICT", message: "stale" } },
            { status: 412 },
          );
        }
        const defs = new Map(this.allDefinitions().map((d) => [d.toolId, d]));
        for (const change of parsed.changes) {
          const def = defs.get(change.toolId);
          if (!def) {
            return Response.json(
              { error: { code: "UNKNOWN_TOOL", message: "unknown" } },
              { status: 400 },
            );
          }
          if (change.choice === "enabled" && change.fingerprint !== def.fingerprint) {
            return Response.json(
              { error: { code: "TOOL_DEFINITION_CHANGED", message: "changed" } },
              { status: 412 },
            );
          }
          this.globalRows.set(change.toolId, {
            choice: change.choice,
            fingerprint: def.fingerprint,
          });
        }
        this.globalVersion += 1;
        return Response.json(this.resolve("global"));
      }

      if (url.pathname === "/api/characters/char_1/tool-policy" && method === "GET") {
        return Response.json(this.resolve("character"));
      }
      if (url.pathname === "/api/characters/char_1/tool-policy" && method === "PATCH") {
        const raw = JSON.parse(String(init?.body ?? "{}"));
        this.lastCharPatch = raw;
        const parsed = parseSchema(
          UpdateToolPolicyInputSchema,
          raw,
          "UpdateToolPolicyInputSchema",
        );
        const defs = new Map(this.allDefinitions().map((d) => [d.toolId, d]));
        for (const change of parsed.changes) {
          const def = defs.get(change.toolId);
          if (!def) {
            return Response.json(
              { error: { code: "UNKNOWN_TOOL", message: "unknown" } },
              { status: 400 },
            );
          }
          if (change.choice === "enabled" && change.fingerprint !== def.fingerprint) {
            return Response.json(
              { error: { code: "TOOL_DEFINITION_CHANGED", message: "changed" } },
              { status: 412 },
            );
          }
          this.charRows.set(change.toolId, {
            choice: change.choice,
            fingerprint: def.fingerprint,
          });
        }
        this.charVersion += 1;
        return Response.json(this.resolve("character"));
      }

      if (url.pathname === "/api/sessions/sess_1/tool-policy" && method === "GET") {
        return Response.json(this.resolve("session"));
      }
      if (url.pathname === "/api/sessions/sess_1/tool-policy" && method === "PATCH") {
        const raw = JSON.parse(String(init?.body ?? "{}"));
        this.lastSessionPatch = raw;
        if (this.nextSessionPatchError) {
          const err = this.nextSessionPatchError;
          this.nextSessionPatchError = null;
          return Response.json(
            { error: { code: err.code, message: err.message } },
            { status: err.status },
          );
        }
        const parsed = parseSchema(
          UpdateSessionToolPolicyInputSchema,
          raw,
          "UpdateSessionToolPolicyInputSchema",
        );
        if ("approvalMode" in parsed) {
          this.sessionVersion += 1;
          return Response.json(this.resolve("session"));
        }
        const defs = new Map(this.allDefinitions().map((d) => [d.toolId, d]));
        for (const change of parsed.changes) {
          const def = defs.get(change.toolId);
          if (!def) {
            return Response.json(
              { error: { code: "UNKNOWN_TOOL", message: "unknown" } },
              { status: 400 },
            );
          }
          const resumeInherit = def.source === "mcp" && change.choice === "inherit";
          if (
            (change.choice === "enabled" || resumeInherit) &&
            change.fingerprint !== def.fingerprint
          ) {
            return Response.json(
              { error: { code: "TOOL_DEFINITION_CHANGED", message: "changed" } },
              { status: 412 },
            );
          }
          this.sessionRows.set(change.toolId, {
            choice: change.choice,
            fingerprint: def.fingerprint,
          });
        }
        this.sessionVersion += 1;
        return Response.json(this.resolve("session"));
      }

      return Response.json({ error: { code: "NOT_FOUND", message: url.pathname } }, { status: 404 });
    }) as unknown as typeof fetch;
  }
}

async function renderApp(initialUrl: string, backend: StatefulMcpPolicyBackend) {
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

describe("P4 Batch 3 — dynamic mcpTools catalog, source filtering & two-level authorization", () => {
  it("merges mcpTools distinctly by toolId, disables unsupported_schema, filters by MCP source, and keeps MCP out of character policy", async () => {
    const backend = new StatefulMcpPolicyBackend();
    await renderApp("/app?view=tools", backend);

    await waitFor(() => {
      expect(screen.getByTestId(`tool-row-${TOOL_MCP_A}`)).toBeTruthy();
      expect(screen.getByTestId(`tool-row-${TOOL_MCP_B}`)).toBeTruthy();
      expect(screen.getByTestId(`tool-row-${TOOL_MCP_UNSUPPORTED}`)).toBeTruthy();
    });

    // Duplicate service names & duplicate remoteName ("lookup") remain separate rows with disambiguated service labels
    const rowA = screen.getByTestId(`tool-row-${TOOL_MCP_A}`);
    const rowB = screen.getByTestId(`tool-row-${TOOL_MCP_B}`);
    const rowUnsupported = screen.getByTestId(`tool-row-${TOOL_MCP_UNSUPPORTED}`);
    await waitFor(() => {
      expect(rowA.textContent).toContain("本地工坊 (#a11111)");
      expect(rowB.textContent).toContain("本地工坊 (#b22222)");
    });
    expect(rowA.textContent).toContain("影响未知");
    expect(rowA.textContent).toContain("外部通信");
    expect(rowA.textContent).not.toContain("手动测试");

    // unsupported_schema disables enabling with a SINGLE status badge (zero duplicate) & clear reason
    expect(within(rowUnsupported).getAllByText("定义不兼容")).toHaveLength(1);
    expect(
      screen
        .getByTestId(`tool-unsupported-${TOOL_MCP_UNSUPPORTED}`)
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(screen.queryByTestId(`tool-switch-${TOOL_MCP_UNSUPPORTED}`)).toBeNull();

    // Filter global catalog strictly to MCP source
    fireEvent.click(screen.getByTestId("tools-filter-btn"));
    await screen.findByTestId("tools-filter-popover");
    fireEvent.click(screen.getByTestId("tools-filter-src-mcp"));
    await waitFor(() => {
      expect(screen.queryByTestId("tool-row-builtin.datetime")).toBeNull();
    });
    expect(screen.getByTestId(`tool-row-${TOOL_MCP_A}`)).toBeTruthy();

    // Enable ONLY TOOL_MCP_A globally (leaving duplicate-named TOOL_MCP_B closed)
    fireEvent.click(screen.getByTestId(`tool-switch-${TOOL_MCP_A}`));
    const mark = screen.getByTestId(`tool-read-only-${TOOL_MCP_A}`);
    expect(mark.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(mark);
    expect(mark.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(
      within(screen.getByTestId("dirty-save-bar")).getByRole("button", {
        name: /保存权限/,
      }),
    );
    await waitFor(() => {
      expect(backend.lastGlobalPatch).toEqual({
        expectedVersion: 1,
        changes: [
          {
            toolId: TOOL_MCP_A,
            choice: "enabled",
            fingerprint: FP_MCP_A_V1, readOnly: true,
          },
        ],
      });
    });

    // Character settings contain only built-ins.
    cleanup();
    await renderApp("/app?view=character-edit&id=char_1", backend);
    await waitFor(() => {
      expect(screen.getByTestId("char-tab-capabilities")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("char-tab-capabilities"));
    await screen.findByTestId("char-tool-row-builtin.datetime");
    expect(screen.queryByTestId("char-tools-filter-src-mcp")).toBeNull();
    expect(screen.queryByTestId(`char-tool-choice-${TOOL_MCP_A}-enabled`)).toBeNull();
  });

  it("supports session source filtering, sends fingerprint when resuming MCP inherit in forked session, reconfirms definition_changed, and handles offline UNKNOWN_TOOL cleanup", async () => {
    const backend = new StatefulMcpPolicyBackend();
    backend.globalRows.set(TOOL_MCP_A, {
      choice: "enabled",
      fingerprint: FP_MCP_A_V1,
    });
    // Simulate forked session where MCP tool defaults to disabled until explicitly re-selected
    backend.forkedSession = true;

    await renderApp("/app?view=chat&session=sess_1", backend);

    await waitFor(() => {
      expect(screen.getByTestId("composer-tools-btn")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("composer-tools-btn"));
    await waitFor(() => {
      expect(screen.getByTestId(`session-tool-row-${TOOL_MCP_A}`)).toBeTruthy();
    });

    // Filter strictly to MCP source in session tools menu
    fireEvent.click(screen.getByTestId("session-tools-filter-src-mcp"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("session-tool-row-builtin.datetime"),
      ).toBeNull();
    });

    // MCP tool never displays manual datetime test button
    expect(screen.queryByTestId("session-tool-datetime-test-btn")).toBeNull();
    expect(
      screen.getByTestId(`session-tool-status-${TOOL_MCP_A}`).textContent,
    ).toBe("本会话关闭");

    // Clicking "继承" on an MCP tool in a forked session MUST send the current fingerprint
    fireEvent.click(
      screen.getByTestId(`session-tool-choice-${TOOL_MCP_A}-inherit`),
    );
    await waitFor(() => {
      expect(backend.lastSessionPatch).toEqual({
        expectedVersion: 1,
        changes: [
          {
            toolId: TOOL_MCP_A,
            choice: "inherit",
            fingerprint: FP_MCP_A_V1,
          },
        ],
      });
    });
    await waitFor(() => {
      expect(
        screen.getByTestId(`session-tool-status-${TOOL_MCP_A}`).textContent,
      ).toContain("全局开启 · 本会话继承");
    });

    // Approval mode auto confirmation summarizes MCP tool honestly (NOT "仅支持手动测试")
    fireEvent.click(screen.getByTestId("composer-approval-mode-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("approval-mode-option-auto")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("approval-mode-option-auto"));
    const autoDialog = await screen.findByTestId("confirm-auto-mode-dialog");
    expect(autoDialog.textContent).toContain("外部工具 · lookup");
    expect(autoDialog.textContent).not.toContain("暂未开放调用");
    expect(autoDialog.textContent).not.toContain("仅支持手动测试");
    fireEvent.click(
      within(autoDialog).getByRole("button", { name: "取消" }),
    );

    // Rotate MCP tool fingerprint -> session shows definition_changed and reconfirm sends new fingerprint
    backend.mcpTools = makeMcpTools(FP_MCP_A_V2, false);
    backend.globalRows.set(TOOL_MCP_A, {
      choice: "enabled",
      fingerprint: FP_MCP_A_V2,
    });

    fireEvent.click(screen.getByTestId("composer-tools-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("session-tools-refresh-btn")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("session-tools-refresh-btn"));
    await waitFor(() => {
      expect(
        screen.getByTestId(`session-tool-status-${TOOL_MCP_A}`).textContent,
      ).toBe("需重新确认");
    });

    const inheritReconfirmBtn = screen.getByTestId(
      `session-tool-choice-${TOOL_MCP_A}-inherit`,
    );
    expect(inheritReconfirmBtn.textContent).toBe("重新确认");
    fireEvent.click(inheritReconfirmBtn);
    await waitFor(() => {
      expect(backend.lastSessionPatch).toEqual({
        expectedVersion: 2,
        changes: [
          {
            toolId: TOOL_MCP_A,
            choice: "inherit",
            fingerprint: FP_MCP_A_V2,
          },
        ],
      });
    });

    // Simulate server disconnecting before user clicks -> 400 UNKNOWN_TOOL refreshes catalog and drops offline tool
    backend.mcpTools = [];
    backend.nextSessionPatchError = {
      status: 400,
      code: "UNKNOWN_TOOL",
      message: "Unknown tool ID.",
    };
    fireEvent.click(
      screen.getByTestId(`session-tool-choice-${TOOL_MCP_A}-disabled`),
    );
    await waitFor(() => {
      expect(screen.queryByTestId(`session-tool-row-${TOOL_MCP_A}`)).toBeNull();
    });
  });

  it("renders a single status badge per unsupported MCP tool and shows specific Chinese reasons across ToolsView and SessionToolsMenu", async () => {
    const backend = new StatefulMcpPolicyBackend();
    const TOOL_TASK_REQ = `mcp.${"4".repeat(64)}`;
    const TOOL_OVERSIZED = `mcp.${"5".repeat(64)}`;
    const TOOL_EXT_REF = `mcp.${"6".repeat(64)}`;
    backend.mcpTools = [
      ...makeMcpTools(FP_MCP_A_V1, false),
      {
        toolId: TOOL_TASK_REQ,
        source: "mcp",
        serviceId: "mcp_srv_a11111",
        remoteName: "simulate-research-query",
        alias: `mcp_${"4".repeat(40)}`,
        displayName: "外部工具 · simulate-research-query",
        description: "该工具要求异步任务协议，暂不支持。",
        category: "action",
        resource: "mcp",
        status: "unsupported_schema",
        unsupportedReason: "task_required",
        parameters: null,
        fingerprint: "4".repeat(64),
        effects: ["unknown", "external"],
        trusted: true,
        budget: { maxCalls: 3, maxRounds: 4 },
        modelAvailable: false,
      },
      {
        toolId: TOOL_OVERSIZED,
        source: "mcp",
        serviceId: "mcp_srv_a11111",
        remoteName: "huge_schema",
        alias: `mcp_${"5".repeat(40)}`,
        displayName: "外部工具 · huge_schema",
        description: "该工具定义体积超出 32 KB 上限，暂不支持。",
        category: "action",
        resource: "mcp",
        status: "unsupported_schema",
        unsupportedReason: "definition_too_large",
        parameters: null,
        fingerprint: "5".repeat(64),
        effects: ["unknown"],
        trusted: true,
        budget: { maxCalls: 3, maxRounds: 4 },
        modelAvailable: false,
      },
      {
        toolId: TOOL_EXT_REF,
        source: "mcp",
        serviceId: "mcp_srv_a11111",
        remoteName: "remote_ref_tool",
        alias: `mcp_${"6".repeat(40)}`,
        displayName: "外部工具 · remote_ref_tool",
        description: "该工具定义包含外部引用，暂不支持。",
        category: "action",
        resource: "mcp",
        status: "unsupported_schema",
        unsupportedReason: "external_ref",
        parameters: null,
        fingerprint: "6".repeat(64),
        effects: ["unknown"],
        trusted: true,
        budget: { maxCalls: 3, maxRounds: 4 },
        modelAvailable: false,
      },
    ];

    await renderApp("/app?view=tools", backend);
    await waitFor(() => {
      expect(screen.getByTestId(`tool-row-${TOOL_TASK_REQ}`)).toBeTruthy();
      expect(screen.getByTestId(`tool-row-${TOOL_OVERSIZED}`)).toBeTruthy();
      expect(screen.getByTestId(`tool-row-${TOOL_EXT_REF}`)).toBeTruthy();
    });

    const rowTask = screen.getByTestId(`tool-row-${TOOL_TASK_REQ}`);
    const rowHuge = screen.getByTestId(`tool-row-${TOOL_OVERSIZED}`);
    const rowExt = screen.getByTestId(`tool-row-${TOOL_EXT_REF}`);
    const rowLegacy = screen.getByTestId(`tool-row-${TOOL_MCP_UNSUPPORTED}`);

    // Zero duplicate badges on every unsupported row
    expect(within(rowLegacy).getAllByText("定义不兼容")).toHaveLength(1);
    expect(within(rowTask).getAllByText("需异步协议")).toHaveLength(1);
    expect(within(rowTask).queryByText("定义不兼容")).toBeNull();
    expect(rowTask.textContent).toContain("该工具要求异步任务协议，暂不支持");
    expect(within(rowHuge).getAllByText("定义超限")).toHaveLength(1);
    expect(rowHuge.textContent).toContain("定义体积超出 32 KB 上限，暂不支持");
    expect(within(rowExt).getAllByText("含外部引用")).toHaveLength(1);
    expect(rowExt.textContent).toContain("定义包含外部引用，暂不支持");

    // Verify SessionToolsMenu also deduplicates badges and renders specific reasons
    cleanup();
    await renderApp("/app?view=chat&session=sess_1", backend);
    await waitFor(() => {
      expect(screen.getByTestId("composer-tools-btn")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("composer-tools-btn"));
    await waitFor(() => {
      expect(screen.getByTestId(`session-tool-row-${TOOL_TASK_REQ}`)).toBeTruthy();
    });
    const sessTaskRow = screen.getByTestId(`session-tool-row-${TOOL_TASK_REQ}`);
    const sessLegacyRow = screen.getByTestId(`session-tool-row-${TOOL_MCP_UNSUPPORTED}`);
    expect(within(sessLegacyRow).getAllByText("定义不兼容")).toHaveLength(1);
    expect(within(sessTaskRow).getAllByText("需异步协议")).toHaveLength(1);
    expect(within(sessTaskRow).queryByText("定义不兼容")).toBeNull();
    expect(sessTaskRow.textContent).toContain("该工具要求异步任务协议，暂不支持");
  });

  it("collapses large MCP server groups (>=6 tools) by default in SessionToolsMenu and expands on click", async () => {
    const backend = new StatefulMcpPolicyBackend();
    backend.mcpTools = Array.from({ length: 6 }, (_, idx) => {
      const hex = String(idx + 1).repeat(64);
      const id = `mcp.${hex}`;
      return {
        toolId: id,
        source: "mcp" as const,
        serviceId: "mcp_srv_a11111",
        remoteName: `bulk_tool_${idx + 1}`,
        alias: `mcp_${String(idx + 1).repeat(40)}`,
        displayName: `外部工具 · bulk_tool_${idx + 1}`,
        description: `Bulk tool ${idx + 1}`,
        category: "action" as const,
        resource: "mcp" as const,
        status: "ready" as const,
        parameters: { type: "object", properties: {} },
        fingerprint: hex,
        effects: ["read", "external"] as const,
        trusted: true,
        budget: { maxCalls: 3, maxRounds: 4 },
        modelAvailable: true,
      };
    });

    await renderApp("/app?view=chat&session=sess_1", backend);
    await waitFor(() => {
      expect(screen.getByTestId("composer-tools-btn")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("composer-tools-btn"));

    const toggle = await screen.findByTestId(
      "session-mcp-group-toggle-mcp_srv_a11111",
    );
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const firstId = `mcp.${"1".repeat(64)}`;
    expect(screen.queryByTestId(`session-tool-row-${firstId}`)).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(
      await screen.findByTestId(`session-tool-row-${firstId}`),
    ).toBeTruthy();
  });
});
