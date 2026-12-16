import {
  type BootstrapResponse,
  type SessionDetailDto,
  type SessionMemoriesResponse,
  type ToolCatalogResponse,
  type ToolChoice,
  type ToolDefinition,
  type ToolPolicyEntry,
  type ToolPolicyReason,
  type ToolPolicyResponse,
  type ToolRetrievalArm,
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
import { ChatStage } from "../chat/ChatStage.tsx";
import { parseWorkspaceSearch } from "../navigation.ts";
import { ActionTooltipProvider } from "../shared/ActionTooltip.tsx";
import { AppToastProvider } from "../shared/AppToastProvider.tsx";
import { WorkspaceShell } from "../shell/WorkspaceShell.tsx";
import { resolveToolDisplay } from "../tools/toolPresentation.ts";

const NOW = 1_767_268_800_000;
const FP_CLOCK = "1".repeat(64);
const FP_READ = "2".repeat(64);
const FP_SEARCH = "3".repeat(64);
const FP_CLOCK_V2 = "4".repeat(64);

function makeCatalog(clockFingerprint = FP_CLOCK): ToolDefinition[] {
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
      fingerprint: clockFingerprint,
      effects: ["read"],
      trusted: true,
      budget: { maxCalls: 1, maxRounds: 1 },
      modelAvailable: false,
    },
    {
      toolId: "knowledge.read_entry",
      source: "builtin",
      serviceId: null,
      remoteName: null,
      alias: "read_entry",
      displayName: "精读条目",
      description: "按条目编号或标题读取世界书与历史轮次正文。",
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

function armAllows(arm: ToolRetrievalArm, toolId: string): boolean {
  if (toolId === "knowledge.read_entry") {
    return (
      arm === "catalog_read" ||
      arm === "catalog_plus_search" ||
      arm === "rewritten_hybrid"
    );
  }
  if (toolId === "knowledge.search_archive") {
    return arm === "catalog_plus_search" || arm === "rewritten_hybrid";
  }
  return false;
}

interface StoredChoice {
  choice: ToolChoice;
  fingerprint: string;
}

class StatefulToolBackend {
  catalog: ToolDefinition[] = makeCatalog();
  globalVersion = 0;
  charVersion = new Map<string, number>([
    ["char_1", 0],
    ["char_2", 0],
  ]);
  sessionVersion = new Map<string, number>([
    ["sess_1", 0],
    ["sess_2", 0],
  ]);

  globalRows = new Map<string, StoredChoice>();
  charRows = new Map<string, Map<string, StoredChoice>>([
    ["char_1", new Map()],
    ["char_2", new Map()],
  ]);
  sessionRows = new Map<string, Map<string, StoredChoice>>([
    ["sess_1", new Map()],
    ["sess_2", new Map()],
  ]);

  sessionArm = new Map<string, ToolRetrievalArm>([
    ["sess_1", "st_keyword"],
    ["sess_2", "catalog_plus_search"],
  ]);
  sessionChar = new Map<string, string>([
    ["sess_1", "char_1"],
    ["sess_2", "char_2"],
  ]);
  sessionDetailVersion = new Map<string, number>([
    ["sess_1", 1],
    ["sess_2", 1],
  ]);

  nextPatchConflict:
    | { readonly scope: "global" | "character" | "session"; readonly code: "TOOL_POLICY_VERSION_CONFLICT" | "TOOL_DEFINITION_CHANGED" }
    | null = null;
  recordedPatches: Array<{ readonly url: string; readonly body: unknown }> = [];
  dateTimeTestCalls: string[] = [];

  private denial(
    def: ToolDefinition,
    row: StoredChoice | undefined,
    defaultOn: boolean,
    reason: "global_disabled" | "character_disabled" | "session_disabled",
  ): ToolPolicyReason | null {
    if (!row || row.choice === "inherit") {
      return defaultOn ? null : reason;
    }
    if (row.choice !== "enabled") {
      return reason;
    }
    return row.fingerprint === def.fingerprint ? null : "definition_changed";
  }

  getPolicy(scope: "global" | "character" | "session", ownerId: string | null): ToolPolicyResponse {
    const characterId =
      scope === "character"
        ? ownerId
        : scope === "session" && ownerId
          ? (this.sessionChar.get(ownerId) ?? "char_1")
          : null;
    const gMap = this.globalRows;
    const cMap = characterId ? (this.charRows.get(characterId) ?? new Map<string, StoredChoice>()) : null;
    const sMap = scope === "session" && ownerId ? (this.sessionRows.get(ownerId) ?? new Map<string, StoredChoice>()) : null;
    const currentMap = sMap ?? cMap ?? gMap;
    const version =
      scope === "global"
        ? this.globalVersion
        : scope === "character" && ownerId
          ? (this.charVersion.get(ownerId) ?? 0)
          : ownerId
            ? (this.sessionVersion.get(ownerId) ?? 0)
            : 0;
    const arm = scope === "session" && ownerId ? (this.sessionArm.get(ownerId) ?? "st_keyword") : null;

    const tools: ToolPolicyEntry[] = this.catalog.map((def) => {
      const knowledge = def.category === "knowledge";
      const blocked =
        this.denial(def, gMap.get(def.toolId), knowledge, "global_disabled") ??
        (cMap
          ? this.denial(def, cMap.get(def.toolId), knowledge, "character_disabled")
          : null) ??
        (sMap ? this.denial(def, sMap.get(def.toolId), true, "session_disabled") : null) ??
        (arm && knowledge && !armAllows(arm, def.toolId) ? "retrieval_arm" : null);

      return {
        toolId: def.toolId,
        fingerprint: def.fingerprint,
        choice: currentMap.get(def.toolId)?.choice ?? "inherit",
        effective: !blocked,
        modelAvailable: !blocked && def.modelAvailable,
        reason: blocked ?? (def.modelAvailable ? null : "manual_only"),
      };
    });

    return {
      scope,
      ownerId: scope === "global" ? null : ownerId,
      version,
      tools,
      serverNowMs: NOW,
    };
  }

  patchPolicy(
    scope: "global" | "character" | "session",
    ownerId: string | null,
    rawBody: unknown,
    url: string,
  ): Response {
    this.recordedPatches.push({ url, body: rawBody });
    const validated = UpdateToolPolicyInputSchema["~standard"].validate(rawBody);
    if (validated instanceof Promise || ("issues" in validated && validated.issues)) {
      throw new Error("PATCH body violated UpdateToolPolicyInputSchema");
    }
    const parsed = validated.value;

    if (this.nextPatchConflict && this.nextPatchConflict.scope === scope) {
      const code = this.nextPatchConflict.code;
      this.nextPatchConflict = null;
      return Response.json(
        {
          error: {
            code,
            message:
              code === "TOOL_DEFINITION_CHANGED"
                ? "Review the current tool definition before enabling it."
                : "Tool policy has changed. Refresh and retry.",
            requestId: "req_conflict",
          },
          serverNowMs: NOW,
        },
        { status: 412 },
      );
    }

    const current = this.getPolicy(scope, ownerId);
    if (parsed.expectedVersion !== current.version) {
      return Response.json(
        {
          error: {
            code: "TOOL_POLICY_VERSION_CONFLICT",
            message: "Tool policy has changed. Refresh and retry.",
            requestId: "req_ver",
          },
          serverNowMs: NOW,
        },
        { status: 412 },
      );
    }

    const targetMap =
      scope === "global"
        ? this.globalRows
        : scope === "character" && ownerId
          ? (this.charRows.get(ownerId) ?? new Map<string, StoredChoice>())
          : (this.sessionRows.get(ownerId!) ?? new Map<string, StoredChoice>());

    const backup = new Map(targetMap);
    for (const change of parsed.changes) {
      const def = this.catalog.find((t) => t.toolId === change.toolId);
      if (!def) {
        return Response.json(
          { error: { code: "UNKNOWN_TOOL", message: "Unknown tool ID.", requestId: "req_unk" }, serverNowMs: NOW },
          { status: 400 },
        );
      }
      if (change.choice === "enabled" && change.fingerprint !== def.fingerprint) {
        targetMap.clear();
        for (const [k, val] of backup) targetMap.set(k, val);
        return Response.json(
          {
            error: {
              code: "TOOL_DEFINITION_CHANGED",
              message: "Review the current tool definition before enabling it.",
              requestId: "req_fp",
            },
            serverNowMs: NOW,
          },
          { status: 412 },
        );
      }
      targetMap.set(change.toolId, { choice: change.choice, fingerprint: def.fingerprint });
    }

    const next = this.getPolicy(scope, ownerId);
    for (const change of parsed.changes) {
      if (change.choice === "enabled" && !next.tools.find((t) => t.toolId === change.toolId)?.effective) {
        targetMap.clear();
        for (const [k, val] of backup) targetMap.set(k, val);
        return Response.json(
          {
            error: {
              code: "TOOL_NOT_ALLOWED",
              message: "Tool is outside the allowed scope.",
              requestId: "req_403",
            },
            serverNowMs: NOW,
          },
          { status: 403 },
        );
      }
    }

    if (scope === "global") {
      this.globalVersion += 1;
    } else if (scope === "character" && ownerId) {
      this.charVersion.set(ownerId, current.version + 1);
    } else if (scope === "session" && ownerId) {
      this.sessionVersion.set(ownerId, current.version + 1);
    }

    return Response.json(this.getPolicy(scope, ownerId));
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
      characters: [
        {
          id: "char_1",
          name: "林暮零",
          description: "守望雾港旧天文台的观测员",
          personality: "",
          scenario: "",
          firstMes: "「今晚的潮声比平时更近。」",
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
        },
        {
          id: "char_2",
          name: "周暮",
          description: "旧书店管理员",
          personality: "",
          scenario: "",
          firstMes: "「茶泡好了。」",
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
        },
      ],
      personas: [
        {
          id: "per_1",
          name: "旅人",
          description: "",
          isDefault: true,
          version: 1,
          createdAtMs: NOW,
          updatedAtMs: NOW,
        },
      ],
      sessions: [
        this.makeSessionSummary("sess_1"),
        this.makeSessionSummary("sess_2"),
      ],
      serverNowMs: NOW,
    };
  }

  makeSessionSummary(sessionId: string) {
    const arm = this.sessionArm.get(sessionId) ?? "st_keyword";
    const charId = this.sessionChar.get(sessionId) ?? "char_1";
    return {
      id: sessionId,
      characterId: charId,
      assistantProfile: "character_assistant" as const,
      personaId: "per_1",
      title: sessionId === "sess_1" ? "初冬粥铺" : "旧书店雨夜",
      activeLeafId: `node_${sessionId}`,
      samplingParams: {
        executionMode: "classic" as const,
        ...(arm !== "st_keyword" ? { toolRetrievalArm: arm } : {}),
      },
      loopCount: 0,
      messageCount: 1,
      version: this.sessionDetailVersion.get(sessionId) ?? 1,
      createdAtMs: NOW,
      updatedAtMs: sessionId === "sess_1" ? NOW : NOW - 5_000,
    };
  }

  makeSessionDetail(sessionId: string): SessionDetailDto {
    const summary = this.makeSessionSummary(sessionId);
    return {
      session: summary,
      ancestry: [
        {
          id: `node_${sessionId}`,
          sessionId,
          parentId: null,
          role: "assistant",
          content:
            sessionId === "sess_1"
              ? "「今晚的潮声比平时更近。」"
              : "「雨滴敲在阁楼窗棂上。」",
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

  installFetchMock() {
    const emptyMemories: SessionMemoriesResponse = {
      memories: [],
      pendingExtractionCount: 0,
      serverNowMs: NOW,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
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
      if (pathname === "/api/programs" && method === "GET") {
        return Response.json({ programs: [], serverNowMs: NOW });
      }
      if (pathname === "/api/tools" && method === "GET") {
        const res: ToolCatalogResponse = {
          tools: this.catalog,
          serverNowMs: NOW,
        };
        return Response.json(res);
      }
      if (pathname === "/api/tools/policy" && method === "GET") {
        return Response.json(this.getPolicy("global", null));
      }
      if (pathname === "/api/tools/policy" && method === "PATCH") {
        const body: unknown = JSON.parse(String(init?.body ?? "{}"));
        return this.patchPolicy("global", null, body, pathname);
      }
      const charPolicyMatch = /^\/api\/characters\/([^/]+)\/tool-policy$/.exec(
        pathname,
      );
      if (charPolicyMatch) {
        const charId = decodeURIComponent(charPolicyMatch[1]!);
        if (method === "GET") {
          return Response.json(this.getPolicy("character", charId));
        }
        if (method === "PATCH") {
          const body: unknown = JSON.parse(String(init?.body ?? "{}"));
          return this.patchPolicy("character", charId, body, pathname);
        }
      }
      const sessPolicyMatch = /^\/api\/sessions\/([^/]+)\/tool-policy$/.exec(
        pathname,
      );
      if (sessPolicyMatch) {
        const sessId = decodeURIComponent(sessPolicyMatch[1]!);
        if (method === "GET") {
          return Response.json(this.getPolicy("session", sessId));
        }
        if (method === "PATCH") {
          const body: unknown = JSON.parse(String(init?.body ?? "{}"));
          return this.patchPolicy("session", sessId, body, pathname);
        }
      }
      const dtTestMatch = /^\/api\/sessions\/([^/]+)\/tools\/datetime\/test$/.exec(
        pathname,
      );
      if (dtTestMatch && method === "POST") {
        const sessId = decodeURIComponent(dtTestMatch[1]!);
        this.dateTimeTestCalls.push(sessId);
        const policy = this.getPolicy("session", sessId);
        const ok = policy.tools.some(
          (t) => t.toolId === "builtin.datetime" && t.effective,
        );
        if (!ok) {
          return Response.json(
            {
              error: {
                code: "TOOL_NOT_ALLOWED",
                message: "Date and time access is disabled.",
                requestId: "req_dt_403",
              },
              serverNowMs: NOW,
            },
            { status: 403 },
          );
        }
        return Response.json({
          iso: "2026-12-12T07:30:00.000Z",
          serverNowMs: NOW,
        });
      }
      const memMatch = /^\/api\/sessions\/([^/]+)\/memories$/.exec(pathname);
      if (memMatch && method === "GET") {
        return Response.json(emptyMemories);
      }
      const sessMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
      if (sessMatch) {
        const sessId = decodeURIComponent(sessMatch[1]!);
        if (method === "GET") {
          return Response.json(this.makeSessionDetail(sessId));
        }
        if (method === "PATCH") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            samplingParams?: { toolRetrievalArm?: ToolRetrievalArm | null };
          };
          if (body.samplingParams && "toolRetrievalArm" in body.samplingParams) {
            const nextArm = body.samplingParams.toolRetrievalArm;
            this.sessionArm.set(sessId, nextArm ?? "st_keyword");
            this.sessionDetailVersion.set(
              sessId,
              (this.sessionDetailVersion.get(sessId) ?? 1) + 1,
            );
          }
          return Response.json(this.makeSessionSummary(sessId));
        }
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

describe("P1 Studio ToolsView — catalog, search/filter, diff-only save, discard & 412 conflicts", () => {
  it("guards the catalog before entering programs and restores its guard after leaving programs", async () => {
    const backend = new StatefulToolBackend();
    backend.installFetchMock();
    const { router } = renderWorkspace("/app?view=tools&tab=catalog");
    const historyLength = router.history.length;
    fireEvent.click(await screen.findByTestId("tool-switch-builtin.datetime"));
    fireEvent.click(screen.getByTestId("tools-tab-programs"));
    const dialog = await screen.findByTestId("dirty-leave-dialog");
    expect(dialog.textContent).toContain("全局工具权限");
    fireEvent.click(within(dialog).getByRole("button", { name: "放弃改动" }));
    fireEvent.click(await screen.findByTestId("program-create-btn"));
    fireEvent.change(screen.getByTestId("program-name-input"), { target: { value: "脚本" } });
    fireEvent.click(screen.getByTestId("tools-tab-catalog"));
    const programDialog = await screen.findByTestId("dirty-leave-dialog");
    expect(programDialog.textContent).toContain("登记指定程序");
    fireEvent.click(within(programDialog).getByRole("button", { name: "放弃改动" }));
    await waitFor(() => expect(screen.queryByTestId("program-edit-form")).toBeNull());
    expect(router.history.length).toBe(historyLength);
    fireEvent.click(screen.getByTestId("tool-switch-builtin.datetime"));
    fireEvent.click(screen.getByTestId("studio-nav-providers"));
    expect((await screen.findByTestId("dirty-leave-dialog")).textContent).toContain("全局工具权限");
  });

  it("lists tools with category/source/search filtering, clearly marks manual-only action tool, supports discard and diff-only save, and recovers from 412 conflict without auto-overwrite", async () => {
    const backend = new StatefulToolBackend();
    backend.installFetchMock();

    renderWorkspace("/app?view=chat&session=sess_1");
    await screen.findByTestId("chat-stage");

    // Navigate to Studio -> Tools via sidebar.
    fireEvent.click(screen.getByTestId("rail-tab-studio"));
    fireEvent.click(screen.getByTestId("studio-nav-tools"));
    await screen.findByTestId("tools-view");
    await screen.findByTestId("tool-row-builtin.datetime");

    // Action tool never masquerades as model-available.
    const clockRow = screen.getByTestId("tool-row-builtin.datetime");
    expect(clockRow.textContent).toContain("当前日期和时间");
    expect(clockRow.textContent).toContain("行动工具");
    expect(clockRow.textContent).toContain("内置");
    expect(clockRow.textContent).toContain("暂不向模型开放");
    expect(
      screen.getByTestId("tool-status-builtin.datetime").textContent,
    ).toContain("默认关闭");

    // FilterPopover category narrowing -> Action only.
    fireEvent.click(screen.getByTestId("tools-filter-btn"));
    fireEvent.click(await screen.findByTestId("tools-filter-cat-action"));
    expect(screen.getByTestId("tool-row-builtin.datetime")).toBeTruthy();
    expect(screen.queryByTestId("tool-row-knowledge.read_entry")).toBeNull();
    expect(screen.getByTestId("tools-chip-category").textContent).toContain(
      "行动工具",
    );

    // Clear filter and test IME search.
    fireEvent.click(screen.getByTestId("tools-filter-clear"));
    const searchInput = screen.getByTestId("tools-search-input");
    fireEvent.change(searchInput, { target: { value: "精读" } });
    await waitFor(() => {
      expect(screen.getByTestId("tool-row-knowledge.read_entry")).toBeTruthy();
      expect(screen.queryByTestId("tool-row-builtin.datetime")).toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: "清空搜索" }));
    await screen.findByTestId("tool-row-builtin.datetime");

    // Toggle switch -> DirtySaveBar appears -> Discard resets cleanly without PATCH.
    fireEvent.click(screen.getByTestId("tool-switch-builtin.datetime"));
    const dirtyBar = await screen.findByTestId("dirty-save-bar");
    fireEvent.click(within(dirtyBar).getByRole("button", { name: "放弃" }));
    await waitFor(() => {
      expect(screen.queryByTestId("dirty-save-bar")).toBeNull();
    });
    expect(backend.recordedPatches).toHaveLength(0);

    // Toggle builtin.datetime ON and knowledge.search_archive OFF -> diff-only PATCH with fingerprint only on enabled.
    fireEvent.click(screen.getByTestId("tool-switch-builtin.datetime"));
    fireEvent.click(screen.getByTestId("tool-switch-knowledge.search_archive"));
    fireEvent.click(
      within(await screen.findByTestId("dirty-save-bar")).getByRole("button", {
        name: /保存权限/,
      }),
    );

    await waitFor(() => {
      expect(screen.queryByTestId("dirty-save-bar")).toBeNull();
    });
    expect(backend.recordedPatches).toHaveLength(1);
    expect(backend.recordedPatches[0]?.body).toEqual({
      expectedVersion: 0,
      changes: [
        {
          toolId: "builtin.datetime",
          choice: "enabled",
          fingerprint: FP_CLOCK,
        },
        {
          toolId: "knowledge.search_archive",
          choice: "disabled",
        },
      ],
    });
    expect(
      screen.getByTestId("tool-status-builtin.datetime").textContent,
    ).toContain("已授权 · 仅手动测试");

    // Simulate 412 TOOL_POLICY_VERSION_CONFLICT: surfaces conflict bar without blind overwrite, reload refreshes latest.
    backend.nextPatchConflict = {
      scope: "global",
      code: "TOOL_POLICY_VERSION_CONFLICT",
    };
    fireEvent.click(screen.getByTestId("tool-reset-knowledge.search_archive"));
    fireEvent.click(
      within(await screen.findByTestId("dirty-save-bar")).getByRole("button", {
        name: /保存权限/,
      }),
    );

    const conflictBar = await screen.findByTestId("version-conflict-bar");
    expect(conflictBar.textContent).toContain("刷新最新策略");
    expect(
      within(conflictBar).queryByRole("button", { name: "保留本地草稿" }),
    ).toBeNull();

    // Update catalog fingerprint to simulate definition_changed on reload.
    backend.catalog = makeCatalog(FP_CLOCK_V2);
    fireEvent.click(
      within(conflictBar).getByRole("button", { name: "刷新最新内容" }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("version-conflict-bar")).toBeNull();
      expect(
        screen.getByTestId("tool-reconfirm-builtin.datetime"),
      ).toBeTruthy();
    });

    // Reconfirming sends the new fingerprint explicitly.
    fireEvent.click(screen.getByTestId("tool-reconfirm-builtin.datetime"));
    fireEvent.click(
      within(await screen.findByTestId("dirty-save-bar")).getByRole("button", {
        name: /保存权限/,
      }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("dirty-save-bar")).toBeNull();
    });
    const lastPatch = backend.recordedPatches.at(-1)?.body as {
      changes: Array<{ toolId: string; choice: string; fingerprint?: string }>;
    };
    expect(lastPatch.changes).toEqual([
      {
        toolId: "builtin.datetime",
        choice: "enabled",
        fingerprint: FP_CLOCK_V2,
      },
    ]);
  });
});

describe("P1 Character capabilities tab — parent ceiling, sub-tab keep-alive & character switching", () => {
  it("disables enabling globally blocked tools with accessible reason, preserves dirty tool edits across sub-tabs, and isolates state when switching characters", async () => {
    const backend = new StatefulToolBackend();
    backend.installFetchMock();

    renderWorkspace("/app?view=character-edit&id=char_1&session=sess_1");
    await screen.findByTestId("character-edit-view");

    // Open 能力与工具 tab once character finishes loading.
    fireEvent.click(await screen.findByTestId("char-tab-capabilities"));
    await screen.findByTestId("character-capabilities-panel");
    await screen.findByTestId("char-tool-row-builtin.datetime");

    // While builtin.datetime is globally disabled, "允许" is aria-disabled with clear reason.
    const charClockEnable = screen.getByTestId(
      "char-tool-choice-builtin.datetime-enabled",
    );
    expect(charClockEnable.getAttribute("aria-disabled")).toBe("true");
    expect(charClockEnable.getAttribute("aria-description")).toContain(
      "全局已关闭",
    );

    // Enable builtin.datetime globally behind the scenes and click refresh.
    backend.globalRows.set("builtin.datetime", {
      choice: "enabled",
      fingerprint: FP_CLOCK,
    });
    backend.globalVersion = 1;
    fireEvent.click(screen.getByTestId("char-tools-refresh-btn"));
    await waitFor(() => {
      expect(
        screen
          .getByTestId("char-tool-choice-builtin.datetime-enabled")
          .getAttribute("aria-disabled"),
      ).not.toBe("true");
    });

    // Select "允许" on builtin.datetime, switch to 基础设定 tab and back -> draft survives (GR-06).
    fireEvent.click(
      screen.getByTestId("char-tool-choice-builtin.datetime-enabled"),
    );
    await screen.findByTestId("dirty-save-bar");

    fireEvent.click(screen.getByTestId("char-tab-basic"));
    expect(screen.getByTestId("dirty-save-bar")).toBeTruthy();

    fireEvent.click(screen.getByTestId("char-tab-capabilities"));
    expect(
      screen
        .getByTestId("char-tool-choice-builtin.datetime-enabled")
        .getAttribute("aria-pressed"),
    ).toBe("true");

    // Save character capabilities -> PATCH /api/characters/char_1/tool-policy.
    fireEvent.click(
      within(screen.getByTestId("dirty-save-bar")).getByRole("button", {
        name: /保存改动/,
      }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("dirty-save-bar")).toBeNull();
    });
    expect(
      screen.getByTestId("char-tool-status-builtin.datetime").textContent,
    ).toContain("已授权 · 仅手动测试");

    // Navigate back to gallery and open char_2 -> char_2 does NOT inherit char_1's authorization.
    fireEvent.click(screen.getByTestId("char-edit-back-btn"));
    await screen.findByTestId("character-gallery-view");
    fireEvent.click(screen.getByTestId("char-card-char_2"));
    await screen.findByTestId("character-edit-view");
    fireEvent.click(screen.getByTestId("char-tab-capabilities"));
    await screen.findByTestId("char-tool-row-builtin.datetime");

    expect(
      screen.getByTestId("char-tool-status-builtin.datetime").textContent,
    ).toContain("默认关闭");
  });

  it("handles 412 TOOL_DEFINITION_CHANGED on character capabilities save without blind overwrite and reloads latest catalog/policy", async () => {
    const backend = new StatefulToolBackend();
    backend.globalRows.set("builtin.datetime", {
      choice: "enabled",
      fingerprint: FP_CLOCK,
    });
    backend.globalVersion = 1;
    backend.installFetchMock();

    renderWorkspace("/app?view=character-edit&id=char_1&session=sess_1");
    fireEvent.click(await screen.findByTestId("char-tab-capabilities"));
    await screen.findByTestId("char-tool-row-builtin.datetime");

    backend.nextPatchConflict = {
      scope: "character",
      code: "TOOL_DEFINITION_CHANGED",
    };
    fireEvent.click(
      screen.getByTestId("char-tool-choice-builtin.datetime-enabled"),
    );
    fireEvent.click(
      within(await screen.findByTestId("dirty-save-bar")).getByRole("button", {
        name: /保存改动/,
      }),
    );

    const conflictBar = await screen.findByTestId("version-conflict-bar");
    expect(conflictBar.textContent).toContain("工具定义已更新");
    expect(
      within(conflictBar).queryByRole("button", { name: "保留本地草稿" }),
    ).toBeNull();

    backend.catalog = makeCatalog(FP_CLOCK_V2);
    backend.globalRows.set("builtin.datetime", {
      choice: "enabled",
      fingerprint: FP_CLOCK_V2,
    });
    fireEvent.click(
      within(conflictBar).getByRole("button", { name: "刷新最新内容" }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("version-conflict-bar")).toBeNull();
      expect(screen.queryByTestId("dirty-save-bar")).toBeNull();
    });
  });
});

describe("P1 Cross-scope propagation, CommandPalette entry & dirty leave guard", () => {
  it("opens Tools via Ctrl+K, guards unsaved toggles with dirty-leave-dialog, propagates global disable to session menu, and restores forked session datetime via inherit", async () => {
    const backend = new StatefulToolBackend();
    backend.sessionArm.set("sess_1", "catalog_plus_search");
    backend.globalRows.set("builtin.datetime", {
      choice: "enabled",
      fingerprint: FP_CLOCK,
    });
    backend.globalVersion = 1;
    backend.charRows.get("char_1")!.set("builtin.datetime", {
      choice: "enabled",
      fingerprint: FP_CLOCK,
    });
    backend.charVersion.set("char_1", 1);
    // Simulate a forked session where action tool was explicitly disabled in session scope.
    backend.sessionRows.get("sess_1")!.set("builtin.datetime", {
      choice: "disabled",
      fingerprint: FP_CLOCK,
    });
    backend.sessionVersion.set("sess_1", 1);
    backend.installFetchMock();

    renderWorkspace("/app?view=chat&session=sess_1");
    await screen.findByTestId("chat-stage");

    // On forked sess_1, datetime is session_disabled -> test button disabled until restored to inherit.
    fireEvent.click(await screen.findByTestId("composer-tools-btn"));
    await screen.findByTestId("session-tools-popover");
    expect(
      screen
        .getByTestId("session-tool-datetime-test-btn")
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      screen
        .getByTestId("session-tool-datetime-test-btn")
        .getAttribute("aria-description"),
    ).toContain("当前会话已关闭");

    // Restoring inherit makes datetime authorized for manual test again (still manual-only).
    fireEvent.click(
      screen.getByTestId("session-tool-choice-builtin.datetime-inherit"),
    );
    await waitFor(() => {
      expect(
        screen
          .getByTestId("session-tool-datetime-test-btn")
          .getAttribute("aria-disabled"),
      ).not.toBe("true");
    });

    // Open Tools via Ctrl+K CommandPalette.
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const paletteInput = await screen.findByTestId("command-palette-input");
    fireEvent.change(paletteInput, { target: { value: "工具" } });
    fireEvent.keyDown(paletteInput, { key: "Enter" });
    await screen.findByTestId("tools-view");
    await screen.findByTestId("tool-switch-knowledge.search_archive");

    // Disable knowledge.search_archive globally, attempt leaving -> dirty-leave-dialog saves and navigates back to chat.
    fireEvent.click(screen.getByTestId("tool-switch-knowledge.search_archive"));
    await screen.findByTestId("dirty-save-bar");
    fireEvent.click(screen.getByTestId("back-to-chat-banner"));
    const leaveDialog = await screen.findByTestId("dirty-leave-dialog");
    fireEvent.click(
      within(leaveDialog).getByRole("button", { name: "保存并离开" }),
    );
    await screen.findByTestId("chat-stage");

    // Reopening session tools popover immediately reflects the global disable ("全局已关闭").
    fireEvent.click(screen.getByTestId("composer-tools-btn"));
    await screen.findByTestId("session-tools-popover");
    await waitFor(() => {
      expect(
        screen.getByTestId("session-tool-status-knowledge.search_archive")
          .textContent,
      ).toContain("全局已关闭");
      expect(
        screen
          .getByTestId("session-tool-choice-knowledge.search_archive-enabled")
          .getAttribute("aria-disabled"),
      ).toBe("true");
    });
  });
});

describe("P1 Session composer tools menu — inheritance, retrieval-arm sync, manual clock test & session isolation", () => {
  it("shows retrieval_arm denial, refreshes on arm change, narrows session policy, runs manual datetime test only when authorized, and isolates across sessions", async () => {
    const backend = new StatefulToolBackend();
    // Authorize builtin.datetime for global + char_1 (sess_1), NOT char_2 (sess_2).
    backend.globalRows.set("builtin.datetime", {
      choice: "enabled",
      fingerprint: FP_CLOCK,
    });
    backend.globalVersion = 1;
    backend.charRows.get("char_1")!.set("builtin.datetime", {
      choice: "enabled",
      fingerprint: FP_CLOCK,
    });
    backend.charVersion.set("char_1", 1);
    backend.installFetchMock();

    renderWorkspace("/app?view=chat&session=sess_1");
    await screen.findByTestId("chat-stage");

    // Open composer tools menu on sess_1 (retrieval arm = st_keyword).
    fireEvent.click(await screen.findByTestId("composer-tools-btn"));
    await screen.findByTestId("session-tools-popover");
    await screen.findByTestId("session-tool-row-knowledge.search_archive");

    // Knowledge tools show retrieval_arm denial and disable "开启".
    expect(
      screen.getByTestId("session-tool-status-knowledge.search_archive")
        .textContent,
    ).toContain("当前检索方式未启用");
    expect(
      screen
        .getByTestId("session-tool-choice-knowledge.search_archive-enabled")
        .getAttribute("aria-disabled"),
    ).toBe("true");

    // Action tool builtin.datetime shows manual-only notice and runs manual test cleanly.
    const clockRow = screen.getByTestId("session-tool-row-builtin.datetime");
    expect(clockRow.textContent).toContain("暂不向模型开放");
    fireEvent.click(screen.getByTestId("session-tool-datetime-test-btn"));
    await waitFor(() => {
      expect(
        screen.getByTestId("session-tool-datetime-result").textContent,
      ).toContain("2026-12-12T07:30:00.000Z");
    });
    expect(backend.dateTimeTestCalls).toEqual(["sess_1"]);

    // Switch retrieval arm via chat header pill to catalog_plus_search -> session tool policy auto-refreshes!
    fireEvent.click(screen.getByTestId("chat-retrieval-pill"));
    fireEvent.click(
      await screen.findByTestId("retrieval-option-catalog_plus_search"),
    );

    // Reopen composer tools popover (dismissed when interacting with header menu) and confirm refreshed state.
    await waitFor(() => {
      expect(screen.getByTestId("chat-retrieval-pill").textContent).toContain(
        "目录组合",
      );
    });
    if (!screen.queryByTestId("session-tools-popover")) {
      fireEvent.click(screen.getByTestId("composer-tools-btn"));
      await screen.findByTestId("session-tools-popover");
    }

    await waitFor(() => {
      expect(
        screen.getByTestId("session-tool-status-knowledge.search_archive")
          .textContent,
      ).toContain("继承可用");
    });

    // Narrow knowledge.search_archive to "关闭" in sess_1.
    fireEvent.click(
      screen.getByTestId(
        "session-tool-choice-knowledge.search_archive-disabled",
      ),
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("session-tool-status-knowledge.search_archive")
          .textContent,
      ).toContain("已关闭");
    });

    // Simulate 412 conflict inside session tools popover -> inline conflict bar + manual refresh.
    backend.nextPatchConflict = {
      scope: "session",
      code: "TOOL_POLICY_VERSION_CONFLICT",
    };
    fireEvent.click(
      screen.getByTestId("session-tool-choice-knowledge.search_archive-inherit"),
    );
    await screen.findByTestId("session-tools-conflict-bar");
    fireEvent.click(screen.getByTestId("session-tools-conflict-reload-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("session-tools-conflict-bar")).toBeNull();
    });

    // Switch to sess_2 -> clears sess_1's datetime test result and reflects char_2's lack of clock permission!
    fireEvent.click(screen.getByTestId("session-item-sess_2"));
    await screen.findByTestId("turn-row-node_sess_2");

    if (!screen.queryByTestId("session-tools-popover")) {
      fireEvent.click(screen.getByTestId("composer-tools-btn"));
      await screen.findByTestId("session-tools-popover");
    }

    await waitFor(() => {
      expect(screen.queryByTestId("session-tool-datetime-result")).toBeNull();
      expect(
        screen.getByTestId("session-tool-status-builtin.datetime").textContent,
      ).toContain("当前角色未授权");
      expect(
        screen
          .getByTestId("session-tool-datetime-test-btn")
          .getAttribute("aria-disabled"),
      ).toBe("true");
    });
  });
});

describe("P1 Unified tool display model & legacy lookup trace compatibility", () => {
  it("resolves catalog displayName by toolId or alias and preserves legacy 5-tool trace labels in TurnRow", () => {
    const customCatalog = makeCatalog().map((item) =>
      item.toolId === "knowledge.read_entry"
        ? { ...item, displayName: "精读档案条目" }
        : item,
    );

    expect(
      resolveToolDisplay("knowledge.read_entry", customCatalog).displayName,
    ).toBe("精读档案条目");
    expect(resolveToolDisplay("read_entry", customCatalog).displayName).toBe(
      "精读档案条目",
    );
    expect(resolveToolDisplay("search_lorebook", customCatalog).displayName).toBe(
      "世界书",
    );
    expect(resolveToolDisplay("investigate_entity", customCatalog).displayName).toBe(
      "综合查档",
    );

    const detail: SessionDetailDto = {
      session: {
        id: "s_trace",
        characterId: "char_1",
        personaId: "per_1",
        title: "旧查档兼容",
        activeLeafId: "n_1",
        samplingParams: {},
        loopCount: 0,
        messageCount: 1,
        version: 1,
        createdAtMs: NOW,
        updatedAtMs: NOW,
      },
      ancestry: [
        {
          id: "n_1",
          sessionId: "s_trace",
          parentId: null,
          role: "assistant",
          content: "她合上了旧星历。",
          siblingIndex: 0,
          siblingCount: 1,
          siblingIds: ["n_1"],
          greetingIndex: null,
          starred: false,
          metadata: {
            retrievedTrace: [
              {
                toolName: "read_entry",
                query: "灯塔",
                hitCount: 1,
                round: 1,
                refs: [
                  {
                    kind: "lorebook",
                    id: "e_1",
                    title: "雾港灯塔",
                    snippet: "建于百年之前。",
                  },
                ],
              },
              {
                toolName: "investigate_entity",
                query: "守塔人",
                hitCount: 1,
                round: 1,
                nestedTools: [
                  { toolName: "search_memory", query: "守塔人", hitCount: 1 },
                ],
                refs: [],
              },
            ],
          },
          episodeSummary: null,
          memoryExtractedAt: null,
          version: 1,
          createdAtMs: NOW,
          updatedAtMs: NOW,
        },
      ],
      activeWorldSnapshot: null,
      sleepPending: false,
      serverNowMs: NOW,
    };

    render(
      <AppToastProvider>
        <ActionTooltipProvider>
          <ChatStage
            sessionId="s_trace"
            sessionDetail={detail}
            isInitialLoading={false}
            isError={false}
            onRetryLoad={vi.fn()}
            character={null}
            persona={null}
            hasConnectedProvider
            memories={[]}
            pendingExtractionCount={0}
            serverOffsetMs={0}
            streamEntry={null}
            isAssistStreaming={false}
            showMarginNotes={false}
            onToggleMarginNotes={vi.fn()}
            flashNodeId={null}
            onOpenContext={vi.fn()}
            onOpenPersonaPicker={vi.fn()}
            toolCatalog={customCatalog}
            onSendTurn={vi.fn(async () => ({ ok: true }))}
            onStopTurn={vi.fn()}
            onStartAssist={vi.fn(async () => ({ ok: true, text: "" }))}
            onStopAssist={vi.fn()}
            onSwipeNode={vi.fn()}
            onContinueNode={vi.fn()}
            onEditNode={vi.fn(async () => true)}
            onToggleStar={vi.fn()}
            onSelectBranch={vi.fn()}
            onSwitchGreeting={vi.fn()}
            onForkFromNode={vi.fn()}
            onLoopForkFromNode={vi.fn(async () => true)}
            onDeleteSubtree={vi.fn(async () => true)}
            onDismissAborted={vi.fn()}
          />
        </ActionTooltipProvider>
      </AppToastProvider>,
    );

    fireEvent.click(screen.getByTestId("lookup-capsule-n_1"));
    const panel = screen.getByTestId("lookup-capsule-panel-n_1");
    expect(panel.textContent).toContain("精读档案条目");
    expect(panel.textContent).toContain("综合查档");
    expect(panel.textContent).toContain("相关记忆 1");
  });
});
