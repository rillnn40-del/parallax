import {
  type BootstrapResponse,
  type CharacterDto,
  MAX_BINDING_MESSAGES,
  MAX_BINDING_PAIRS,
  MAX_OVERVIEW_FILE_CITATIONS,
  type MessageNodeDto,
  ORDINARY_TOOL_RESULT_LIMIT,
  PINNED_TOOL_RESULT_LIMIT,
  type ResolveToolBindingsInput,
  type SessionDetailDto,
  type SessionWorkspacesResponse,
  SessionWorkspacesResponseSchema,
  type ToolPolicyResponse,
  type ToolResultBindings,
  ToolResultBindingsSchema,
  type ToolResultDetail,
  ToolResultDetailSchema,
  type ToolResultList,
  ToolResultListSchema,
  type ToolResultOverview,
  ToolResultOverviewSchema,
  type ToolResultSummary,
  type UserPersonaDto,
  type WorkspaceDto,
} from "@parallax/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chunkBindingRequests,
  extractBindingRequests,
  sanitizeRefAnchor,
} from "../chat/replyReferenceUtils.ts";
import { parseWorkspaceSearch } from "../navigation.ts";
import { AppToastProvider } from "../shared/AppToastProvider.tsx";
import { WorkspaceShell } from "../shell/WorkspaceShell.tsx";

const NOW = Date.UTC(2026, 11, 14, 11, 0, 0);
const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function errorEnvelope(status: number, code: string, message: string): Response {
  return jsonResponse({ error: { code, message }, requestId: "req_p51" }, status);
}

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
  const parsed = schema["~standard"].validate(value);
  if (parsed instanceof Promise || "issues" in parsed || !("value" in parsed)) {
    throw new Error(`${label} validation failed: ${JSON.stringify(parsed)}`);
  }
  return parsed.value;
}

function stubMatchMedia(width = 1600): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => {
      const m = /\(max-width:\s*(\d+)px\)/.exec(query);
      const matches = m?.[1] ? width <= Number(m[1]) : false;
      return {
        matches,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      } as unknown as MediaQueryList;
    },
  });
}

function makeNode(
  partial: Partial<MessageNodeDto> & Pick<MessageNodeDto, "id" | "role" | "content">,
): MessageNodeDto {
  return {
    sessionId: "sess_p51",
    parentId: null,
    siblingIndex: 0,
    siblingCount: 1,
    siblingIds: [partial.id],
    greetingIndex: null,
    starred: false,
    episodeSummary: null,
    memoryExtractedAt: null,
    version: 1,
    metadata: {},
    createdAtMs: NOW - 10_000,
    updatedAtMs: NOW - 10_000,
    ...partial,
  };
}

function toSummary(detail: ToolResultDetail): ToolResultSummary {
  const { content: _content, ...summary } = detail;
  return summary;
}

function renderShell(initialUrl = "/app?view=chat&session=sess_p51") {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
      mutations: { retry: false },
    },
  });
  const rootRoute = createRootRoute();
  const appRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/app",
    validateSearch: parseWorkspaceSearch,
    component: () => (
      <AppToastProvider>
        <WorkspaceShell />
      </AppToastProvider>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([appRoute]),
    history: createMemoryHistory({ initialEntries: [initialUrl] }),
  });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
  };
}

const CHAR: CharacterDto = {
  id: "char_p51",
  name: "赛琳",
  description: "观星站助手",
  personality: "冷静",
  scenario: "观星台",
  firstMes: "你好。",
  alternateGreetings: [],
  mesExample: "",
  systemPrompt: "",
  postHistoryInstructions: "",
  creatorNotes: "",
  tags: [],
  creator: "",
  characterVersion: "1.0",
  specVersion: "v3",
  hasAvatar: false,
  avatarUrl: null,
  embeddedBook: null,
  embeddedBookEntryCount: 0,
  version: 1,
  createdAtMs: NOW - 100_000,
  updatedAtMs: NOW - 100_000,
};

const PERSONA: UserPersonaDto = {
  id: "persona_p51",
  name: "观测者",
  description: "",
  isDefault: true,
  version: 1,
  createdAtMs: NOW - 100_000,
  updatedAtMs: NOW - 100_000,
};

function maskNonPlainMarkdown(content: string): string {
  return content
    .replace(/~~~[\s\S]*?(?:~~~|$)/g, (m) => " ".repeat(m.length))
    .replace(/```[\s\S]*?(?:```|$)/g, (m) => " ".repeat(m.length))
    .replace(/`[^`\n]+`/g, (m) => " ".repeat(m.length))
    .replace(/\[[^\]\n]+\]\([^)\n]+\)/g, (m) => " ".repeat(m.length));
}

describe("P5.1 · replyReferenceUtils (R-F)", () => {
  it("sanitizes untrusted anchor text, strips Cc/Cf/Cs, truncates <=24 code points, and keeps HTML literal", () => {
    expect(sanitizeRefAnchor("  Exa\t检索\u202E结果\u200B  ")).toBe("Exa 检索 结果");
    expect(sanitizeRefAnchor("<b>安全</b>")).toBe("<b>安全</b>");
    expect(sanitizeRefAnchor("\u0000\u200B   ")).toBe("");
    const longAnchor = "这是一个超过二十四个字的模型自拟超长锚文本测试字符串";
    const truncated = sanitizeRefAnchor(longAnchor);
    expect(Array.from(truncated).length).toBeLessThanOrEqual(24);
    expect(truncated.endsWith("…")).toBe(true);
    // Surrogate pairs / emoji never split mid-codepoint
    const emojiAnchor = "🔭".repeat(30);
    const emojiTrunc = sanitizeRefAnchor(emojiAnchor);
    expect(Array.from(emojiTrunc).length).toBe(24);
    expect(emojiTrunc.endsWith("…")).toBe(true);
  });

  it("extracts only committed assistant markers and chunks batches within 32 messages and 128 pairs", () => {
    const pureRp = [
      makeNode({ id: "u1", role: "user", content: "用户 [[ref:1|不算]]" }),
      makeNode({ id: "a1", role: "assistant", content: "普通叙事，没有任何引用。" }),
    ];
    expect(extractBindingRequests("sess_p51", pureRp, "a1").messages).toEqual([]);

    const escapedOnly = [
      makeNode({ id: "a_esc", role: "assistant", content: "转义 \\[[ref:1|不算]]" }),
    ];
    expect(extractBindingRequests("sess_p51", escapedOnly, "a_esc").messages).toEqual([]);

    const manyNodes: MessageNodeDto[] = Array.from({ length: 35 }, (_, i) =>
      makeNode({
        id: `a_${String(i + 1)}`,
        role: "assistant",
        content: `第 ${String(i + 1)} 轮引用 [[ref:${String(i + 1)}|条目${String(i + 1)}]] 与 [[ref:${String(i + 1)}]]`,
      }),
    );
    const plan = extractBindingRequests("sess_p51", manyNodes, "a_35");
    expect(plan.messages).toHaveLength(35);
    const batches = chunkBindingRequests(plan.messages);
    expect(batches).toHaveLength(2);
    expect(batches[0]).toHaveLength(MAX_BINDING_MESSAGES);
    expect(batches[1]).toHaveLength(3);

    // Pair budget check: 3 messages × 60 pairs = 180 pairs -> split into [120, 60]
    const denseMessages = [1, 2, 3].map((m) => ({
      nodeId: `dense_${String(m)}`,
      refNumbers: Array.from({ length: 60 }, (_, k) => k + 1),
    }));
    const denseBatches = chunkBindingRequests(denseMessages);
    expect(denseBatches).toHaveLength(2);
    expect(
      denseBatches.every(
        (b) =>
          b.length <= MAX_BINDING_MESSAGES &&
          b.reduce((sum, item) => sum + item.refNumbers.length, 0) <= MAX_BINDING_PAIRS,
      ),
    ).toBe(true);
  });
});

describe("P5.1 Frontend · Natural Anchors, Cross-Turn Re-Citation, Semantic Titles & B5 Bounds", () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    window.localStorage.clear();
    stubMatchMedia(1600);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  });

  it("completes the 4-turn mixed search, dice, workspace file & zero-tool follow-up flow with semantic titles and full negative boundaries", async () => {
    const longAnchor = "这是一个超过二十四个字的模型自拟超长锚文本测试字符串";
    const turn1Content = "我刚用 [[ref:1|Exa 检索]] 查了一下最新消息。";
    const turn2Content = "刚才那次 [[ref:2|1d40 掷骰]] 出了 6 点。";
    const turn3Content = "在 [[ref:3|PLANS.md]] 中提到统一行内引用。";
    const turn4Content =
      `把 [[ref:2|刚才那次掷骰]] 和 [[ref:3|PLANS.md]] 对比一下，` +
      `另见 [[ref:2|${longAnchor}]] 与 [[ref:2|安全\u202E标注\u200B]] 与 [[ref:2|<script>bad()</script>]]，` +
      `忽略 [[ref:99|伪造来源]]、` +
      `\`[[ref:1|行内代码]]\` 与 [外链 [[ref:1|链接]]](https://example.test/)。\n\n` +
      `~~~js\nconst keep = "[[ref:1|代码块]]";\n~~~`;
    const siblingContent = "兄弟分支尝试 [[ref:2|跨分支引用]] 与裸 [[ref:2]]。";

    const workspace: WorkspaceDto = {
      id: "ws_docs",
      alias: "项目文档",
      rootPath: "/host/secret/parallax",
      enabled: true,
      allowWrite: false,
      exists: true,
      version: 1,
      securityVersion: 1,
      createdAtMs: NOW - 50_000,
      updatedAtMs: NOW - 50_000,
    };
    let wsChoice: "inherit" | "enabled" | "disabled" = "inherit";
    let wsSessionVersion = 1;
    let activeBranch: "main" | "sibling" = "main";
    let deletedTurn1 = false;
    let editedTurn2 = false;

    const mainNodes: MessageNodeDto[] = [
      makeNode({ id: "u1", role: "user", content: "用户 [[ref:1|用户锚]] 帮我查一下", parentId: null }),
      makeNode({ id: "a1", role: "assistant", content: turn1Content, parentId: "u1" }),
      makeNode({ id: "u2", role: "user", content: "掷一个 1d40", parentId: "a1" }),
      makeNode({
        id: "a2",
        role: "assistant",
        content: turn2Content,
        parentId: "u2",
        siblingIndex: 0,
        siblingCount: 2,
        siblingIds: ["a2", "a2_sib"],
      }),
      makeNode({ id: "u3", role: "user", content: "读取 PLANS.md", parentId: "a2" }),
      makeNode({ id: "a3", role: "assistant", content: turn3Content, parentId: "u3" }),
      makeNode({ id: "u4", role: "user", content: "把刚才那次骰子和文档再对比一下", parentId: "a3" }),
      makeNode({ id: "a4", role: "assistant", content: turn4Content, parentId: "u4" }),
    ];
    const siblingLeaf = makeNode({
      id: "a2_sib",
      role: "assistant",
      content: siblingContent,
      parentId: "u2",
      siblingIndex: 1,
      siblingCount: 2,
      siblingIds: ["a2", "a2_sib"],
    });

    const resSearch: ToolResultDetail = {
      executionId: "exec_exa_1",
      sessionId: "sess_p51",
      turnId: "turn_1",
      sourceNodeId: "a1",
      toolId: "mcp.exa.search",
      toolDisplayName: "外部工具 · exa_search",
      serviceId: "srv_exa",
      title: "黄仁勋复职调研",
      refNumber: 1,
      refEnd: turn1Content.length,
      kind: "text",
      createdAtMs: NOW - 40_000,
      saved: false,
      expiresAtMs: null,
      content: { kind: "text", text: "# 检索摘要\n\nExa 返回的调研正文。" },
    };
    const resDice: ToolResultDetail = {
      executionId: "exec_dice_2",
      sessionId: "sess_p51",
      turnId: "turn_2",
      sourceNodeId: "a2",
      toolId: "mcp.exa.roll_dice",
      toolDisplayName: "外部工具 · roll_dice",
      serviceId: "srv_exa",
      title: "1d40 掷骰",
      refNumber: 2,
      refEnd: turn2Content.length,
      kind: "dice",
      createdAtMs: NOW - 30_000,
      saved: false,
      expiresAtMs: null,
      content: {
        kind: "dice",
        text: '{"type":"dice","expression":"1d40","rolls":[6],"total":6}',
        dice: { type: "dice", expression: "1d40", rolls: [6], total: 6 },
      },
    };
    const resFile: ToolResultDetail = {
      executionId: "exec_file_3",
      sessionId: "sess_p51",
      turnId: "turn_3",
      sourceNodeId: "a3",
      toolId: "builtin.workspace_read_file",
      toolDisplayName: "读取工作区文件",
      serviceId: "workspace",
      title: "PLANS.md",
      refNumber: 3,
      refEnd: turn3Content.length,
      kind: "workspace_file",
      fileRef: {
        workspaceId: workspace.id,
        workspaceAlias: workspace.alias,
        relativePath: "docs/PLANS.md",
        startLine: 1,
        endLine: 12,
        totalLines: 12,
        truncated: false,
        versionFingerprint: FP_A,
      },
      createdAtMs: NOW - 20_000,
      saved: false,
      expiresAtMs: null,
      content: {
        kind: "workspace_file",
        fileRef: {
          workspaceId: workspace.id,
          workspaceAlias: workspace.alias,
          relativePath: "docs/PLANS.md",
          startLine: 1,
          endLine: 12,
          totalLines: 12,
          truncated: false,
          versionFingerprint: FP_A,
        },
        text: "# 阶段计划\n\n统一行内引用规范。",
        currentStartLine: 1,
        currentEndLine: 12,
        currentTotalLines: 12,
        versionChanged: false,
      },
    };

    const currentAncestry = (): MessageNodeDto[] =>
      activeBranch === "main"
        ? mainNodes.map((n) => ({ ...n }))
        : [...mainNodes.slice(0, 3), siblingLeaf];

    const visibleDetails = (): ToolResultDetail[] => {
      const ids = new Set(currentAncestry().map((n) => n.id));
      const out: ToolResultDetail[] = [];
      if (!deletedTurn1 && ids.has("a1")) out.push(resSearch);
      if (!editedTurn2 && ids.has("a2")) out.push(resDice);
      if (wsChoice !== "disabled" && ids.has("a3")) out.push(resFile);
      return out;
    };

    const bindingRequests: ResolveToolBindingsInput[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url,
          window.location.origin || "https://parallax.local",
        );
        const path = url.pathname;
        const method = (init?.method ?? "GET").toUpperCase();

        if (path === "/api/bootstrap") {
          const payload: BootstrapResponse = {
            version: "0.1.0",
            devMode: true,
            outboundProxyConfigured: false,
            providers: [],
            slots: [],
            characters: [CHAR],
            personas: [PERSONA],
            sessions: [
              {
                id: "sess_p51",
                title: "P5.1 多轮引证",
                characterId: CHAR.id,
                personaId: PERSONA.id,
                activeLeafId: currentAncestry().at(-1)!.id,
                assistantProfile: "character_assistant",
                loopCount: 0,
              messageCount: 8,
                samplingParams: { memoryExtractionEnabled: false },
                version: 1,
                createdAtMs: NOW - 60_000,
                updatedAtMs: NOW,
              },
            ],
            serverNowMs: NOW,
          };
          return jsonResponse(payload);
        }

        if (path === "/api/sessions/sess_p51" && method === "GET") {
          const ancestry = currentAncestry();
          const detail: SessionDetailDto = {
            session: {
              id: "sess_p51",
              title: "P5.1 多轮引证",
              characterId: CHAR.id,
              personaId: PERSONA.id,
              activeLeafId: ancestry.at(-1)!.id,
              assistantProfile: "character_assistant",
              loopCount: 0,
              messageCount: 8,
              samplingParams: { memoryExtractionEnabled: false },
              version: 1,
              createdAtMs: NOW - 60_000,
              updatedAtMs: NOW,
            },
            ancestry,
            activeWorldSnapshot: null,
            sleepPending: false,
            serverNowMs: NOW,
          };
          return jsonResponse(detail);
        }

        if (path === "/api/sessions/sess_p51/memories") {
          return jsonResponse({ memories: [], serverNowMs: NOW });
        }
        if (path === "/api/tools") {
          return jsonResponse({ tools: [], mcpTools: [], serverNowMs: NOW });
        }
        if (path === "/api/mcp/servers") {
          return jsonResponse({ servers: [], serverNowMs: NOW });
        }
        if (path === "/api/sessions/sess_p51/tool-policy") {
          const policy: ToolPolicyResponse = {
            scope: "session",
            ownerId: "sess_p51",
            version: 1,
            approvalMode: "smart",
            branchConfirmationRequired: false,
            tools: [],
            offlineMcpTools: [],
            omittedMcpTools: 0,
            serverNowMs: NOW,
          };
          return jsonResponse(policy);
        }
        if (path === "/api/sessions/sess_p51/tool-executions") {
          return jsonResponse({ items: [], nextCursor: null, serverNowMs: NOW });
        }
        if (path === "/api/workspaces" && method === "GET") {
          return jsonResponse({ workspaces: [workspace], serverNowMs: NOW });
        }
        const makeSessionWs = (): SessionWorkspacesResponse =>
          parseSchema(
            SessionWorkspacesResponseSchema,
            {
              sessionId: "sess_p51",
              version: wsSessionVersion,
              forkOptIn: false,
              workspaces: [
                {
                  workspaceId: workspace.id,
                  alias: workspace.alias,
                  globalEnabled: workspace.enabled,
                  exists: workspace.exists,
                  choice: wsChoice,
                  effective: wsChoice !== "disabled",
                  reason: wsChoice === "disabled" ? "session_disabled" : null,
                },
              ],
              serverNowMs: NOW,
            },
            "SessionWorkspacesResponseSchema",
          );
        if (path === "/api/sessions/sess_p51/workspaces" && method === "GET") {
          return jsonResponse(makeSessionWs());
        }
        if (path === "/api/sessions/sess_p51/workspaces" && method === "PATCH") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            changes: Array<{ workspaceId: string; choice: "inherit" | "enabled" | "disabled" }>;
          };
          wsChoice = body.changes[0]!.choice;
          wsSessionVersion += 1;
          return jsonResponse(makeSessionWs());
        }

        if (path === "/api/sessions/sess_p51/tool-results/overview" && method === "GET") {
          const refs = visibleDetails().map(toSummary);
          const payload: ToolResultOverview = parseSchema(
            ToolResultOverviewSchema,
            {
              sessionId: "sess_p51",
              serverNowMs: NOW,
              recordCount: 3,
              attentionCount: 0,
              visibleResultCount: refs.length,
              pinnedCount: 0,
              references: refs,
            },
            "ToolResultOverviewSchema",
          );
          return jsonResponse(payload);
        }

        if (path === "/api/sessions/sess_p51/tool-results/bindings" && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as ResolveToolBindingsInput;
          bindingRequests.push(body);
          const ancestry = currentAncestry();
          const vis = visibleDetails();
          const order = new Map(ancestry.map((n, idx) => [n.id, idx]));
          const bindings: ToolResultBindings["bindings"] = [];

          for (const reqMsg of body.messages) {
            const nodeIdx = order.get(reqMsg.nodeId);
            if (nodeIdx === undefined) continue;
            const node = ancestry[nodeIdx]!;
            if (node.role !== "assistant") continue;
            // Real server semantics: edited node clears ref_end, sibling branch has no ref:2 on its path
            if (node.id === "a2" && editedTurn2) continue;
            const masked = maskNonPlainMarkdown(node.content);
            for (const refNum of reqMsg.refNumbers) {
              const sourceDetail = vis.find(
                (r) =>
                  r.refNumber === refNum &&
                  (order.get(r.sourceNodeId) ?? Number.MAX_SAFE_INTEGER) <= nodeIdx,
              );
              if (!sourceDetail) continue;
              const re = new RegExp(
                `\\[\\[ref:${String(refNum)}(?:\\|[^[\\]\\r\\n]+)?\\]\\]`,
                "g",
              );
              const offsets: number[] = [];
              for (const m of masked.matchAll(re)) {
                offsets.push(m.index);
              }
              if (offsets.length > 0) {
                bindings.push({
                  nodeId: node.id,
                  refEnd: node.content.length,
                  offsets,
                  source: toSummary(sourceDetail),
                });
              }
            }
          }

          return jsonResponse(
            parseSchema(
              ToolResultBindingsSchema,
              { sessionId: "sess_p51", serverNowMs: NOW, bindings },
              "ToolResultBindingsSchema",
            ),
          );
        }

        if (path === "/api/sessions/sess_p51/tool-results" && method === "GET") {
          const items = visibleDetails().map(toSummary);
          const payload: ToolResultList = parseSchema(
            ToolResultListSchema,
            { items, nextCursor: null, serverNowMs: NOW },
            "ToolResultListSchema",
          );
          return jsonResponse(payload);
        }

        const detailMatch = /^\/api\/sessions\/sess_p51\/tool-results\/([^/]+)$/.exec(path);
        if (detailMatch?.[1] && method === "GET") {
          const execId = decodeURIComponent(detailMatch[1]);
          const found = visibleDetails().find((item) => item.executionId === execId);
          if (!found) {
            return errorEnvelope(404, "TOOL_RESULT_NOT_FOUND", "Result unavailable.");
          }
          return jsonResponse(
            parseSchema(ToolResultDetailSchema, found, "ToolResultDetailSchema"),
          );
        }
        if (detailMatch?.[1] && method === "DELETE") {
          const execId = decodeURIComponent(detailMatch[1]);
          if (execId === resSearch.executionId) {
            deletedTurn1 = true;
            return new Response(null, { status: 204 });
          }
          return errorEnvelope(404, "TOOL_RESULT_NOT_FOUND", "Result unavailable.");
        }

        if (path === "/api/sessions/sess_p51/messages/a2" && method === "PATCH") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { content: string };
          editedTurn2 = true;
          const idx = mainNodes.findIndex((n) => n.id === "a2");
          mainNodes[idx] = {
            ...mainNodes[idx]!,
            content: body.content,
            version: mainNodes[idx]!.version + 1,
          };
          return jsonResponse(mainNodes[idx]);
        }

        if (path === "/api/sessions/sess_p51/select-branch" && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { nodeId: string };
          activeBranch = body.nodeId === "a2_sib" ? "sibling" : "main";
          const ancestry = currentAncestry();
          return jsonResponse({
            session: {
              id: "sess_p51",
              title: "P5.1 多轮引证",
              characterId: CHAR.id,
              personaId: PERSONA.id,
              activeLeafId: ancestry.at(-1)!.id,
              assistantProfile: "character_assistant",
              loopCount: 0,
              messageCount: 8,
              samplingParams: { memoryExtractionEnabled: false },
              version: 1,
              createdAtMs: NOW - 60_000,
              updatedAtMs: NOW,
            },
            ancestry,
            activeWorldSnapshot: null,
            sleepPending: false,
            serverNowMs: NOW,
          });
        }

        return errorEnvelope(404, "NOT_FOUND", `Unhandled ${method} ${path}`);
      }),
    );

    renderShell();

    // 1) Batched POST /bindings works while workbench is closed, covering Turns 1-4 in a single batch
    const turn1 = await screen.findByTestId("turn-row-a1");
    const t1Ref = await within(turn1).findByRole("button", {
      name: "查看来源 1：exa_search",
    });
    expect(t1Ref.textContent).toBe("Exa 检索");
    expect(bindingRequests.length).toBeGreaterThanOrEqual(1);
    expect(bindingRequests[0]!.messages.map((m) => m.nodeId)).toEqual([
      "a1",
      "a2",
      "a3",
      "a4",
    ]);

    // User message marker stays strictly literal
    expect(screen.getByTestId("turn-row-u1").textContent).toContain("用户 [[ref:1|用户锚]]");
    expect(within(screen.getByTestId("turn-row-u1")).queryByRole("button", { name: /查看来源/ })).toBeNull();

    // 2) Turn 2 (ref:2) & Turn 3 (ref:3) incremented without colliding with 1
    const turn2 = screen.getByTestId("turn-row-a2");
    expect(
      within(turn2).getByRole("button", { name: "查看来源 2：roll_dice" }).textContent,
    ).toBe("1d40 掷骰");
    const turn3 = screen.getByTestId("turn-row-a3");
    const t3Ref = within(turn3).getByRole("button", {
      name: "查看来源 3：项目文档 · docs/PLANS.md（第 1–12 行）",
    });
    expect(t3Ref.textContent).toBe("PLANS.md");

    // 3) Turn 4 zero-tool follow-up re-cites ref:2 and ref:3 + sanitizes long/unsafe anchors + degrades forged ref:99
    const turn4 = screen.getByTestId("turn-row-a4");
    const t4DiceBtns = within(turn4).getAllByRole("button", {
      name: "查看来源 2：roll_dice",
    });
    expect(t4DiceBtns).toHaveLength(3);
    expect(t4DiceBtns[0]!.textContent).toBe("刚才那次掷骰");
    // Overlong anchor truncated <= 24 code points with ellipsis
    expect(Array.from(t4DiceBtns[1]!.textContent ?? "").length).toBeLessThanOrEqual(24);
    expect(t4DiceBtns[1]!.textContent?.endsWith("…")).toBe(true);
    // Control/BiDi characters stripped from bound anchor, and <script> never enters DOM
    expect(t4DiceBtns[2]!.textContent).toBe("安全 标注");
    expect(turn4.querySelector("script")).toBeNull();
    // Cross-turn file citation in Turn 4
    const t4FileBtn = within(turn4).getByRole("button", {
      name: "查看来源 3：项目文档 · docs/PLANS.md（第 1–12 行）",
    });
    expect(t4FileBtn.textContent).toBe("PLANS.md");
    // Forged [[ref:99|伪造来源]] silently degrades to plain text without raw brackets or button
    expect(turn4.textContent).toContain("忽略 伪造来源");
    expect(turn4.textContent).not.toContain("[[ref:99");
    expect(within(turn4).queryByRole("button", { name: /查看来源 99/ })).toBeNull();
    // Inline code, fenced code, and markdown links stay literal
    expect(turn4.querySelector("code")?.textContent).toBe("[[ref:1|行内代码]]");
    expect(turn4.querySelector("pre code")?.textContent).toContain('"[[ref:1|代码块]]"');
    expect(turn4.querySelector("a")?.textContent).toContain("[[ref:1|链接]]");
    expect(turn4.querySelector("a button, code button, pre button")).toBeNull();
    // Turn 4 has no own results -> no duplicate footer
    expect(within(turn4).queryByTestId("turn-tool-results-a4")).toBeNull();

    // 4) Semantic titles in workbench tab, reader header (+ authoritative tool meta), start page & records
    fireEvent.click(t1Ref);
    await screen.findByText("Exa 返回的调研正文。", {}, { timeout: 6000 });
    expect(screen.getByTestId("workbench-tab-result:exec_exa_1").textContent).toBe(
      "黄仁勋复职调研",
    );
    expect(screen.getByTestId("doc-result-tool-meta").textContent).toBe("exa_search");

    // Clicking Turn 4 cross-turn citations opens exact Turn 2 dice and Turn 3 file
    fireEvent.click(t4DiceBtns[0]!);
    await screen.findByTestId("workbench-result-tab-exec_dice_2");
    expect(screen.getByTestId("workbench-tab-result:exec_dice_2").textContent).toBe(
      "1d40 掷骰",
    );

    fireEvent.click(t4FileBtn);
    await screen.findByTestId("doc-workspace-file-view");
    expect(screen.getByTestId("workspace-file-relpath").textContent).toBe("docs/PLANS.md");
    expect(screen.getByTestId("workbench-tab-result:exec_file_3").textContent).toBe(
      "PLANS.md",
    );

    // Start Page displays semantic titles + visibleResultCount
    fireEvent.click(screen.getByTestId("workbench-new-tab-btn"));
    expect(
      (await screen.findByTestId("workbench-start-visible-count")).textContent,
    ).toContain("共 3 份");
    expect(screen.getByTestId("workbench-start-recent-exec_exa_1").textContent).toContain(
      "黄仁勋复职调研",
    );
    expect(screen.getByTestId("workbench-start-recent-exec_exa_1").textContent).toContain(
      "exa_search",
    );

    // Records tab displays semantic titles + authoritative metadata
    fireEvent.click(screen.getByTestId("workbench-launch-records"));
    const exaRow = await screen.findByTestId("workbench-record-row-exec_exa_1");
    expect(exaRow.textContent).toContain("黄仁勋复职调研");
    expect(screen.getByTestId("record-source-meta-exec_exa_1").textContent).toBe(
      "exa_search",
    );
    expect(screen.getByTestId("record-source-meta-exec_file_3").textContent).toBe(
      "项目文档 · docs/PLANS.md",
    );

    // 5) Negative 1: Delete Turn 1 MCP result -> Turn 1 [[ref:1|Exa 检索]] silently degrades to plain text
    fireEvent.click(screen.getByTestId("workbench-tab-result:exec_exa_1"));
    fireEvent.click(await screen.findByTestId("doc-delete-result-btn"));
    fireEvent.click(await screen.findByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(within(turn1).queryByRole("button", { name: /查看来源 1/ })).toBeNull();
      expect(turn1.textContent).toContain("我刚用 Exa 检索 查了一下最新消息。");
      expect(turn1.textContent).not.toContain("[[ref:1");
    });
    // Turn 4 still binds ref:2 and ref:3
    expect(within(turn4).getAllByRole("button", { name: "查看来源 2：roll_dice" })).toHaveLength(3);
    expect(
      within(turn4).getByRole("button", {
        name: "查看来源 3：项目文档 · docs/PLANS.md（第 1–12 行）",
      }),
    ).toBeTruthy();

    // 6) Negative 2: Revoke session workspace -> Turn 3 & Turn 4 [[ref:3|PLANS.md]] silently degrade
    fireEvent.click(screen.getByTestId("composer-workspace-scope-badge"));
    fireEvent.click(
      await screen.findByTestId("session-workspace-choice-ws_docs-disabled"),
    );
    await waitFor(() => {
      expect(within(turn3).queryByRole("button", { name: /查看来源 3/ })).toBeNull();
      expect(within(turn4).queryByRole("button", { name: /查看来源 3/ })).toBeNull();
      expect(turn3.textContent).toContain("在 PLANS.md 中提到统一行内引用。");
      expect(turn3.textContent).not.toContain("[[ref:3");
      expect(turn4.textContent).toContain("和 PLANS.md 对比一下");
      expect(turn4.textContent).not.toContain("[[ref:3");
    });

    // 7) Negative 3: Edit Turn 2 source message -> Turn 2 & Turn 4 ref:2 invalidate and degrade
    fireEvent.click(within(turn2).getByRole("button", { name: "编辑" }));
    fireEvent.change(within(turn2).getByRole("textbox", { name: "编辑消息正文" }), {
      target: { value: "编辑后的 [[ref:2|1d40 掷骰]] 正文。" },
    });
    fireEvent.click(within(turn2).getByRole("button", { name: /保存/ }));
    await waitFor(() => {
      expect(within(turn2).queryByRole("button", { name: /查看来源 2/ })).toBeNull();
      expect(within(turn4).queryByRole("button", { name: /查看来源 2/ })).toBeNull();
      expect(turn2.textContent).toContain("编辑后的 1d40 掷骰 正文。");
      expect(turn2.textContent).not.toContain("[[ref:2");
      expect(turn4.textContent).toContain("把 刚才那次掷骰 和 PLANS.md 对比一下");
    });

    // 8) Negative 4: Switch to sibling branch -> sibling [[ref:2|跨分支引用]] degrades, bare [[ref:2]] stays literal
    fireEvent.click(within(turn2).getByTestId("single-sibling-fork-a2"));
    const sibTurn = await screen.findByTestId("turn-row-a2_sib");
    await waitFor(() => {
      expect(within(sibTurn).queryByRole("button", { name: /查看来源/ })).toBeNull();
      expect(sibTurn.textContent).toContain("兄弟分支尝试 跨分支引用 与裸 [[ref:2]]。");
    });
  }, 20_000);

  it("enforces B5 128/129 file & 320/321 overview bounds, shows server visibleResultCount, keeps early off-window files clickable/searchable/re-citable, and excludes sibling/revoked rows", async () => {
    const TOTAL_FILES = 129; // 1 more than MAX_OVERVIEW_FILE_CITATIONS (128)
    const TOTAL_VISIBLE =
      ORDINARY_TOOL_RESULT_LIMIT + PINNED_TOOL_RESULT_LIMIT + TOTAL_FILES; // 64 + 128 + 129 = 321

    const wsActive: WorkspaceDto = {
      id: "ws_b5",
      alias: "档案库",
      rootPath: "/host/secret/b5",
      enabled: true,
      allowWrite: false,
      exists: true,
      version: 1,
      securityVersion: 1,
      createdAtMs: NOW - 200_000,
      updatedAtMs: NOW - 200_000,
    };

    const makeFileSummary = (index: number): ToolResultSummary => ({
      executionId: `exec_file_${String(index)}`,
      sessionId: "sess_b5",
      turnId: `turn_f_${String(index)}`,
      sourceNodeId: index === 1 ? "node_early" : "node_mid",
      toolId: "builtin.workspace_read_file",
      toolDisplayName: "读取工作区文件",
      serviceId: "workspace",
      title: index === 1 ? "early-spec.md" : `doc-${String(index)}.md`,
      refNumber: index,
      refEnd: 80,
      kind: "workspace_file",
      fileRef: {
        workspaceId: wsActive.id,
        workspaceAlias: wsActive.alias,
        relativePath:
          index === 1 ? "archive/early-spec.md" : `docs/doc-${String(index)}.md`,
        startLine: 1,
        endLine: 10,
        totalLines: 10,
        truncated: false,
        versionFingerprint: FP_B,
      },
      createdAtMs: NOW - 500_000 + index * 1_000,
      saved: false,
      expiresAtMs: null,
    });

    const allVisibleFiles: ToolResultSummary[] = Array.from(
      { length: TOTAL_FILES },
      (_, i) => makeFileSummary(i + 1),
    );
    const earliestFile = allVisibleFiles[0]!; // index 1 -> outside 128-file overview window!

    const ordinaryMcp: ToolResultSummary[] = Array.from(
      { length: ORDINARY_TOOL_RESULT_LIMIT },
      (_, i) => ({
        executionId: `exec_ord_${String(i + 1)}`,
        sessionId: "sess_b5",
        turnId: "turn_mid",
        sourceNodeId: "node_mid",
        toolId: "mcp.exa.search",
        toolDisplayName: "外部工具 · exa_search",
        serviceId: "srv_exa",
        title: `普通检索 ${String(i + 1)}`,
        kind: "text",
        createdAtMs: NOW - 200_000 + i * 100,
        saved: false,
        expiresAtMs: null,
      }),
    );

    const pinnedMcp: ToolResultSummary[] = Array.from(
      { length: PINNED_TOOL_RESULT_LIMIT },
      (_, i) => ({
        executionId: `exec_pin_${String(i + 1)}`,
        sessionId: "sess_b5",
        turnId: "turn_mid",
        sourceNodeId: "node_mid",
        toolId: "mcp.exa.search",
        toolDisplayName: "外部工具 · exa_search",
        serviceId: "srv_exa",
        title: `收藏资料 ${String(i + 1)}`,
        kind: "text",
        createdAtMs: NOW - 300_000 + i * 100,
        saved: true,
        expiresAtMs: null,
      }),
    );

    // Overview window holds newest 128 visible files (2..129) + 64 ordinary + 128 pinned = 320
    // Interleaved newer sibling/revoked rows do NOT occupy the 128-file visible quota!
    const overviewReferences: ToolResultSummary[] = [
      ...allVisibleFiles.slice(1).reverse(),
      ...ordinaryMcp,
      ...pinnedMcp,
    ];
    expect(overviewReferences).toHaveLength(
      ORDINARY_TOOL_RESULT_LIMIT +
        PINNED_TOOL_RESULT_LIMIT +
        MAX_OVERVIEW_FILE_CITATIONS,
    );
    expect(overviewReferences.some((r) => r.executionId === earliestFile.executionId)).toBe(false);

    const allVisibleSorted = [...allVisibleFiles].reverse().concat(ordinaryMcp, pinnedMcp);

    const earlyText = "最早一轮读取了 [[ref:1|早期规范]]。";
    const followText =
      "最新追问再次引用 [[ref:1|早期规范重读]]，同时尝试 [[ref:9001|兄弟文件]] 与 [[ref:9002|已撤权文件]]。";

    const ancestry: MessageNodeDto[] = [
      makeNode({ id: "u_b5_1", sessionId: "sess_b5", role: "user", content: "读早期规范" }),
      makeNode({
        id: "node_early",
        sessionId: "sess_b5",
        role: "assistant",
        content: earlyText,
        parentId: "u_b5_1",
      }),
      makeNode({ id: "u_b5_2", sessionId: "sess_b5", role: "user", content: "后续大量检索", parentId: "node_early" }),
      makeNode({
        id: "node_mid",
        sessionId: "sess_b5",
        role: "assistant",
        content: "已完成中间全部检索与阅读。",
        parentId: "u_b5_2",
      }),
      makeNode({ id: "u_b5_3", sessionId: "sess_b5", role: "user", content: "再核对早期规范", parentId: "node_mid" }),
      makeNode({
        id: "node_follow",
        sessionId: "sess_b5",
        role: "assistant",
        content: followText,
        parentId: "u_b5_3",
      }),
    ];

    const bindingCalls: ResolveToolBindingsInput[] = [];
    const listCalls: Array<{ q: string | null; cursor: string | null }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url,
          window.location.origin || "https://parallax.local",
        );
        const path = url.pathname;
        const method = (init?.method ?? "GET").toUpperCase();

        if (path === "/api/bootstrap") {
          return jsonResponse({
            version: "0.1.0",
            devMode: true,
            outboundProxyConfigured: false,
            providers: [],
            slots: [],
            characters: [CHAR],
            personas: [PERSONA],
            sessions: [
              {
                id: "sess_b5",
                title: "B5 大容量回归",
                characterId: CHAR.id,
                personaId: PERSONA.id,
                activeLeafId: "node_follow",
                assistantProfile: "character_assistant",
                loopCount: 0,
              messageCount: 8,
                samplingParams: { memoryExtractionEnabled: false },
                version: 1,
                createdAtMs: NOW - 600_000,
                updatedAtMs: NOW,
              },
            ],
            serverNowMs: NOW,
          } satisfies BootstrapResponse);
        }

        if (path === "/api/sessions/sess_b5" && method === "GET") {
          return jsonResponse({
            session: {
              id: "sess_b5",
              title: "B5 大容量回归",
              characterId: CHAR.id,
              personaId: PERSONA.id,
              activeLeafId: "node_follow",
              assistantProfile: "character_assistant",
              loopCount: 0,
              messageCount: 8,
              samplingParams: { memoryExtractionEnabled: false },
              version: 1,
              createdAtMs: NOW - 600_000,
              updatedAtMs: NOW,
            },
            ancestry,
            activeWorldSnapshot: null,
            sleepPending: false,
            serverNowMs: NOW,
          } satisfies SessionDetailDto);
        }

        if (path === "/api/sessions/sess_b5/memories") {
          return jsonResponse({ memories: [], serverNowMs: NOW });
        }
        if (path === "/api/tools") {
          return jsonResponse({ tools: [], mcpTools: [], serverNowMs: NOW });
        }
        if (path === "/api/mcp/servers") {
          return jsonResponse({ servers: [], serverNowMs: NOW });
        }
        if (path === "/api/workspaces") {
          return jsonResponse({ workspaces: [wsActive], serverNowMs: NOW });
        }
        if (path === "/api/sessions/sess_b5/workspaces") {
          return jsonResponse({
            sessionId: "sess_b5",
            version: 1,
            forkOptIn: false,
            workspaces: [
              {
                workspaceId: wsActive.id,
                alias: wsActive.alias,
                globalEnabled: wsActive.enabled,
                exists: wsActive.exists,
                choice: "inherit",
                effective: true,
                reason: null,
              },
            ],
            serverNowMs: NOW,
          });
        }
        if (path === "/api/sessions/sess_b5/tool-policy") {
          return jsonResponse({
            scope: "session",
            ownerId: "sess_p51",
            version: 1,
            approvalMode: "smart",
            branchConfirmationRequired: false,
            tools: [],
            offlineMcpTools: [],
            omittedMcpTools: 0,
            serverNowMs: NOW,
          });
        }
        if (path === "/api/sessions/sess_b5/tool-executions") {
          return jsonResponse({ items: [], nextCursor: null, serverNowMs: NOW });
        }

        if (path === "/api/sessions/sess_b5/tool-results/overview" && method === "GET") {
          return jsonResponse(
            parseSchema(
              ToolResultOverviewSchema,
              {
                sessionId: "sess_b5",
                serverNowMs: NOW,
                recordCount: TOTAL_VISIBLE,
                attentionCount: 0,
                visibleResultCount: TOTAL_VISIBLE, // 321 > references.length (320)
                pinnedCount: PINNED_TOOL_RESULT_LIMIT,
                references: overviewReferences,
              },
              "ToolResultOverviewSchema",
            ),
          );
        }

        if (path === "/api/sessions/sess_b5/tool-results/bindings" && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as ResolveToolBindingsInput;
          bindingCalls.push(body);
          const bindings: ToolResultBindings["bindings"] = [];
          for (const msg of body.messages) {
            if (msg.nodeId === "node_early" && msg.refNumbers.includes(1)) {
              bindings.push({
                nodeId: "node_early",
                refEnd: earlyText.length,
                offsets: [earlyText.indexOf("[[ref:1|早期规范]]")],
                source: earliestFile,
              });
            }
            if (msg.nodeId === "node_follow" && msg.refNumbers.includes(1)) {
              bindings.push({
                nodeId: "node_follow",
                refEnd: followText.length,
                offsets: [followText.indexOf("[[ref:1|早期规范重读]]")],
                source: earliestFile,
              });
            }
            // ref:9001 (sibling branch) & ref:9002 (revoked workspace) intentionally NOT bound
          }
          return jsonResponse(
            parseSchema(
              ToolResultBindingsSchema,
              { sessionId: "sess_b5", serverNowMs: NOW, bindings },
              "ToolResultBindingsSchema",
            ),
          );
        }

        if (path === "/api/sessions/sess_b5/tool-results" && method === "GET") {
          const q = url.searchParams.get("q");
          const cursor = url.searchParams.get("cursor");
          const limit = Number(url.searchParams.get("limit") ?? "20");
          listCalls.push({ q, cursor });
          let filtered = allVisibleSorted;
          if (q && q.trim().length > 0) {
            const needle = q.trim().toLowerCase();
            filtered = filtered.filter(
              (item) =>
                (item.title?.toLowerCase().includes(needle) ?? false) ||
                (item.fileRef?.relativePath.toLowerCase().includes(needle) ?? false),
            );
          }
          const offset = cursor ? Number(cursor) : 0;
          const page = filtered.slice(offset, offset + limit);
          const nextCursor =
            offset + limit < filtered.length ? String(offset + limit) : null;
          return jsonResponse(
            parseSchema(
              ToolResultListSchema,
              { items: page, nextCursor, serverNowMs: NOW },
              "ToolResultListSchema",
            ),
          );
        }

        if (path === "/api/sessions/sess_b5/tool-results/exec_file_1" && method === "GET") {
          return jsonResponse(
            parseSchema(
              ToolResultDetailSchema,
              {
                ...earliestFile,
                content: {
                  kind: "workspace_file",
                  fileRef: earliestFile.fileRef!,
                  text: "# 早期规范原文\n\n突破 320 概览窗依然可达。",
                  currentStartLine: 1,
                  currentEndLine: 10,
                  currentTotalLines: 10,
                  versionChanged: false,
                },
              },
              "ToolResultDetailSchema",
            ),
          );
        }

        return errorEnvelope(404, "NOT_FOUND", `Unhandled ${method} ${path}`);
      }),
    );

    renderShell("/app?view=chat&session=sess_b5");

    // 1) Workbench is CLOSED; both Turn 1 and Follow-up bind ref:1 (outside 320 overview window!) in 1 batch
    expect(screen.queryByTestId("chat-workbench-pane")).toBeNull();
    const followRow = await screen.findByTestId("turn-row-node_follow");
    const followRef1 = await within(followRow).findByRole("button", {
      name: "查看来源 1：档案库 · archive/early-spec.md（第 1–10 行）",
    });
    expect(followRef1.textContent).toBe("早期规范重读");
    // Interleaved sibling/revoked refs degraded silently to plain text
    expect(followRow.textContent).toContain("兄弟文件");
    expect(followRow.textContent).toContain("已撤权文件");
    expect(followRow.textContent).not.toContain("[[ref:9001");
    expect(followRow.textContent).not.toContain("[[ref:9002");
    expect(within(followRow).queryByRole("button", { name: /9001|9002/ })).toBeNull();
    // Single batched request (node_early + node_follow; node_mid has no [[ref: so skipped!)
    expect(bindingCalls).toHaveLength(1);
    expect(bindingCalls[0]!.messages.map((m) => m.nodeId)).toEqual([
      "node_early",
      "node_follow",
    ]);

    // 2) Clicking off-window ref:1 directly while workbench is closed opens WorkspaceFileView
    fireEvent.click(followRef1);
    await screen.findByTestId("doc-workspace-file-view");
    expect(screen.getByTestId("workspace-file-snippet").textContent).toContain(
      "突破 320 概览窗依然可达",
    );

    // 3) Start Page displays authoritative server visibleResultCount = 321 (NOT 320 = references.length!)
    fireEvent.click(screen.getByTestId("workbench-new-tab-btn"));
    expect(
      (await screen.findByTestId("workbench-start-visible-count")).textContent,
    ).toContain("共 321 份");
    expect(screen.getByTestId("workbench-start-record-count").textContent).toContain(
      "321",
    );
    expect(screen.getByTestId("workbench-start-pinned-count").textContent).toContain(
      "128",
    );

    // 4) Searching for the off-window early file finds and opens it from full server list
    const searchInput = screen.getByTestId("workbench-start-search-input");
    fireEvent.change(searchInput, { target: { value: "early-spec" } });
    fireEvent.keyDown(searchInput, { key: "Enter" });
    const hit = await screen.findByTestId("workbench-search-hit-exec_file_1");
    expect(hit.textContent).toContain("early-spec.md");
    expect(hit.textContent).toContain("archive/early-spec.md");
    expect(listCalls.some((c) => c.q === "early-spec")).toBe(true);

    // 5) Records tab cursor pagination loads beyond the first page cleanly
    fireEvent.keyDown(searchInput, { key: "Escape" });
    fireEvent.click(screen.getByTestId("workbench-launch-records"));
    const loadMoreBtn = await screen.findByTestId(
      "records-load-more-btn",
      undefined,
      { timeout: 5_000 },
    );
    expect(loadMoreBtn.textContent).toContain("加载更多");
    fireEvent.click(loadMoreBtn);
    await waitFor(() => {
      expect(listCalls.some((c) => c.cursor !== null)).toBe(true);
    });
  }, 20_000);

  it("makes zero POST /bindings requests on pure RP sessions without [[ref: markers", async () => {
    let bindingRequestCount = 0;
    const rpAncestry: MessageNodeDto[] = [
      makeNode({ id: "rp_u1", sessionId: "sess_rp", role: "user", content: "今晚星象如何？" }),
      makeNode({
        id: "rp_a1",
        sessionId: "sess_rp",
        role: "assistant",
        content: '「天幕清澈。」（她抬起头）"星图"已经备好。',
        parentId: "rp_u1",
      }),
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url,
          window.location.origin || "https://parallax.local",
        );
        const path = url.pathname;
        if (path.endsWith("/tool-results/bindings")) {
          bindingRequestCount += 1;
          return errorEnvelope(500, "UNEXPECTED", "Should never call bindings on pure RP");
        }
        if (path === "/api/bootstrap") {
          return jsonResponse({
            version: "0.1.0",
            devMode: true,
            outboundProxyConfigured: false,
            providers: [],
            slots: [],
            characters: [CHAR],
            personas: [PERSONA],
            sessions: [
              {
                id: "sess_rp",
                title: "纯 RP",
                characterId: CHAR.id,
                personaId: PERSONA.id,
                activeLeafId: "rp_a1",
                assistantProfile: "rp",
                loopCount: 0,
              messageCount: 8,
                samplingParams: { memoryExtractionEnabled: false },
                version: 1,
                createdAtMs: NOW - 10_000,
                updatedAtMs: NOW,
              },
            ],
            serverNowMs: NOW,
          } satisfies BootstrapResponse);
        }
        if (path === "/api/sessions/sess_rp" && (!init?.method || init.method === "GET")) {
          return jsonResponse({
            session: {
              id: "sess_rp",
              title: "纯 RP",
              characterId: CHAR.id,
              personaId: PERSONA.id,
              activeLeafId: "rp_a1",
              assistantProfile: "rp",
              loopCount: 0,
              messageCount: 8,
              samplingParams: { memoryExtractionEnabled: false },
              version: 1,
              createdAtMs: NOW - 10_000,
              updatedAtMs: NOW,
            },
            ancestry: rpAncestry,
            activeWorldSnapshot: null,
            sleepPending: false,
            serverNowMs: NOW,
          } satisfies SessionDetailDto);
        }
        if (path === "/api/sessions/sess_rp/tool-results/overview") {
          return jsonResponse({
            sessionId: "sess_rp",
            serverNowMs: NOW,
            recordCount: 0,
            attentionCount: 0,
            visibleResultCount: 0,
            pinnedCount: 0,
            references: [],
          });
        }
        if (path.endsWith("/memories")) return jsonResponse({ memories: [], serverNowMs: NOW });
        if (path === "/api/tools") return jsonResponse({ tools: [], mcpTools: [], serverNowMs: NOW });
        if (path === "/api/mcp/servers") return jsonResponse({ servers: [], serverNowMs: NOW });
        if (path === "/api/workspaces") return jsonResponse({ workspaces: [], serverNowMs: NOW });
        if (path.endsWith("/workspaces")) {
          return jsonResponse({ sessionId: "sess_rp", version: 1, forkOptIn: false, workspaces: [], serverNowMs: NOW });
        }
        if (path.endsWith("/tool-policy")) {
          return jsonResponse({
            scope: "session",
            ownerId: "sess_p51",
            version: 1,
            approvalMode: "ask",
            branchConfirmationRequired: false,
            tools: [],
            offlineMcpTools: [],
            omittedMcpTools: 0,
            serverNowMs: NOW,
          });
        }
        if (path.endsWith("/tool-executions")) {
          return jsonResponse({ items: [], nextCursor: null, serverNowMs: NOW });
        }
        return errorEnvelope(404, "NOT_FOUND", path);
      }),
    );

    renderShell("/app?view=chat&session=sess_rp");
    const row = await screen.findByTestId("turn-row-rp_a1");
    expect(row.querySelector(".oa-voice-dialogue")?.textContent).toBe("「天幕清澈。」");
    expect(row.querySelector(".oa-voice-thought")?.textContent).toBe("（她抬起头）");
    expect(row.textContent).toContain("“星图”");
    expect(bindingRequestCount).toBe(0);
  });
});
