import type {
  BootstrapResponse,
  CharacterDto,
  MessageNodeDto,
  SessionDetailDto,
  SessionSummaryDto,
  SseFrame,
  ToolResultBindings,
  ToolResultDetail,
  ToolResultOverview,
  ToolResultSummary,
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

const NOW = 1_760_600_000_000;
const NEUTRAL_CHAR_ID = "char_neutral_p56";
const FP_A = "a".repeat(64);

const CHAR_1: CharacterDto = {
  id: "char_1",
  name: "林雾",
  description: "档案员",
  personality: "",
  scenario: "",
  firstMes: "你好。",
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

function makeSession(
  id: string,
  assistantProfile: "rp" | "general",
  overrides: Partial<SessionSummaryDto> = {},
): SessionSummaryDto {
  return {
    id,
    characterId: assistantProfile === "general" ? NEUTRAL_CHAR_ID : CHAR_1.id,
    personaId: null,
    assistantProfile,
    title: assistantProfile === "general" ? "通用助手" : "潮汐线",
    activeLeafId: null,
    samplingParams: {},
    loopCount: 0,
    messageCount: 0,
    version: 1,
    createdAtMs: NOW,
    updatedAtMs: NOW,
    ...overrides,
  };
}

function makeNode(
  sessionId: string,
  id: string,
  role: "user" | "assistant",
  content: string,
  parentId: string | null = null,
): MessageNodeDto {
  return {
    id,
    sessionId,
    parentId,
    role,
    content,
    siblingIndex: 0,
    siblingCount: 1,
    siblingIds: [id],
    greetingIndex: null,
    starred: false,
    episodeSummary: null,
    memoryExtractedAt: null,
    metadata: {},
    version: 1,
    createdAtMs: NOW,
    updatedAtMs: NOW,
  };
}

function makeDetail(
  session: SessionSummaryDto,
  ancestry: MessageNodeDto[],
): SessionDetailDto {
  const leaf = ancestry.at(-1)?.id ?? null;
  return {
    session: { ...session, activeLeafId: leaf, messageCount: ancestry.length },
    ancestry,
    activeWorldSnapshot: null,
    sleepPending: false,
    serverNowMs: NOW,
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createControlledSse() {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    }),
    push(frame: SseFrame) {
      controller?.enqueue(
        encoder.encode(
          `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`,
        ),
      );
    },
    close() {
      controller?.close();
    },
  };
}

interface MockP56State {
  sessions: SessionSummaryDto[];
  details: Map<string, SessionDetailDto>;
  deletedSessionIds: string[];
  createdPayloads: Array<Record<string, unknown>>;
  overviewBySession: Map<string, ToolResultOverview>;
  bindingsBySession: Map<string, ToolResultBindings>;
  resultDetails: Map<string, ToolResultDetail>;
  nextTurnSse?: ReturnType<typeof createControlledSse>;
}

function installMockFetch(state: MockP56State) {
  let seq = 1;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const url = new URL(rawUrl, "http://parallax.test");
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "GET" && url.pathname === "/api/bootstrap") {
        const body: BootstrapResponse = {
          version: "0.1.0",
          devMode: true,
          outboundProxyConfigured: false,
          providers: [
            {
              id: "prov_1",
              name: "Mock",
              kind: "faux",
              baseUrl: "http://parallax.test/v1",
              hasApiKey: true,
              apiKeyMask: "sk-***",
              defaultModel: "mock-model",
              useOutboundProxy: false,
              isBuiltin: false,
              version: 1,
              createdAtMs: NOW,
              updatedAtMs: NOW,
            },
          ],
          slots: [
            {
              slot: "chat",
              providerId: "prov_1",
              modelId: "mock-model",
              updatedAtMs: NOW,
            },
          ],
          characters: [CHAR_1],
          personas: [],
          sessions: [...state.sessions],
          serverNowMs: NOW,
        };
        return jsonResponse(body);
      }

      if (method === "POST" && url.pathname === "/api/sessions") {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        state.createdPayloads.push(body);
        const profile = body.assistantProfile === "general" ? "general" : "rp";
        const id = `sess_created_${String(seq++)}`;
        const summary = makeSession(id, profile, {
          title:
            typeof body.title === "string" && body.title.length > 0
              ? body.title
              : profile === "general"
                ? "通用助手"
                : "新对话",
          updatedAtMs: NOW + seq * 1_000,
        });
        const detail = makeDetail(summary, []);
        state.sessions = [summary, ...state.sessions];
        state.details.set(id, detail);
        return jsonResponse(detail, 201);
      }

      const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
      if (sessionMatch && method === "GET") {
        const detail = state.details.get(sessionMatch[1]!);
        return detail
          ? jsonResponse(detail)
          : jsonResponse(
              { error: { code: "NOT_FOUND", message: "missing" } },
              404,
            );
      }
      if (sessionMatch && method === "DELETE") {
        const id = sessionMatch[1]!;
        state.deletedSessionIds.push(id);
        state.sessions = state.sessions.filter((s) => s.id !== id);
        state.details.delete(id);
        return new Response(null, { status: 204 });
      }

      const turnsMatch = /^\/api\/sessions\/([^/]+)\/turns$/.exec(url.pathname);
      if (turnsMatch && method === "POST" && state.nextTurnSse) {
        const sse = state.nextTurnSse;
        state.nextTurnSse = undefined;
        return sse.response;
      }

      const overviewMatch =
        /^\/api\/sessions\/([^/]+)\/tool-results\/overview$/.exec(url.pathname);
      if (overviewMatch && method === "GET") {
        const existing = state.overviewBySession.get(overviewMatch[1]!);
        return jsonResponse(
          existing ?? {
            sessionId: overviewMatch[1]!,
            recordCount: 0,
            visibleResultCount: 0,
            pinnedCount: 0,
            attentionCount: 0,
            references: [],
            serverNowMs: NOW,
          },
        );
      }

      const bindingsMatch =
        /^\/api\/sessions\/([^/]+)\/tool-results\/bindings$/.exec(url.pathname);
      if (bindingsMatch && method === "POST") {
        const existing = state.bindingsBySession.get(bindingsMatch[1]!);
        return jsonResponse(
          existing ?? {
            sessionId: bindingsMatch[1]!,
            bindings: [],
            serverNowMs: NOW,
          },
        );
      }

      const detailResultMatch =
        /^\/api\/sessions\/([^/]+)\/tool-results\/([^/]+)$/.exec(url.pathname);
      if (detailResultMatch && method === "GET") {
        const detail = state.resultDetails.get(detailResultMatch[2]!);
        return detail
          ? jsonResponse(detail)
          : jsonResponse(
              { error: { code: "NOT_FOUND", message: "missing" } },
              404,
            );
      }

      if (method === "GET" && url.pathname.endsWith("/tool-executions")) {
        return jsonResponse({ items: [], nextCursor: null, serverNowMs: NOW });
      }
      if (method === "GET" && url.pathname.endsWith("/tool-policy")) {
        return jsonResponse({
          scope: "session",
          version: 1,
          approvalMode: "ask",
          branchConfirmationRequired: false,
          tools: [],
          offlineMcpTools: [],
          omittedMcpTools: 0,
          serverNowMs: NOW,
        });
      }
      if (method === "GET" && url.pathname.endsWith("/workspaces")) {
        return jsonResponse({ version: 1, workspaces: [], serverNowMs: NOW });
      }
      if (method === "GET" && url.pathname.endsWith("/skills")) {
        return jsonResponse({
          skills: [],
          issues: [],
          userSkillsDir: "/tmp/skills",
          extraDirs: [],
          version: 1,
          serverNowMs: NOW,
        });
      }
      if (method === "GET" && url.pathname === "/api/tools") {
        return jsonResponse({ tools: [], mcpTools: [], serverNowMs: NOW });
      }
      if (method === "GET" && url.pathname === "/api/lorebooks") {
        return jsonResponse({ lorebooks: [], serverNowMs: NOW });
      }
      if (method === "GET" && url.pathname === "/api/presets") {
        return jsonResponse({ presets: [], serverNowMs: NOW });
      }
      if (method === "GET" && url.pathname.endsWith("/memories")) {
        return jsonResponse({ memories: [], serverNowMs: NOW });
      }

      return jsonResponse({});
    }),
  );
}

function renderShell(state: MockP56State, initialUrl: string) {
  installMockFetch(state);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const rootRoute = createRootRoute();
  const appRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/app",
    validateSearch: parseWorkspaceSearch,
    component: () => <WorkspaceShell />,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([appRoute]),
    history: createMemoryHistory({ initialEntries: [initialUrl] }),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AppToastProvider>
        <RouterProvider router={router} />
      </AppToastProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("P5.6 · Single-session General Assistant, borderless starlight-gold citations & pre-dispatch diagnostics", () => {
  it("renders General Assistant as a single-line direct entry, handles legacy multi-session reset cleanup, disables reset while streaming, and reuses replacement from '+' new-chat", async () => {
    const rpSession = makeSession("sess_rp_1", "rp", {
      title: "林雾 · 潮汐线",
      updatedAtMs: NOW - 10_000,
    });
    const oldGen1 = makeSession("sess_gen_old_1", "general", {
      title: "旧通用 1",
      messageCount: 2,
      updatedAtMs: NOW - 5_000,
    });
    const oldGen2 = makeSession("sess_gen_old_2", "general", {
      title: "旧通用 2（最新）",
      messageCount: 4,
      updatedAtMs: NOW - 1_000,
    });

    const state: MockP56State = {
      sessions: [oldGen2, oldGen1, rpSession],
      details: new Map([
        [
          rpSession.id,
          makeDetail(rpSession, [
            makeNode(rpSession.id, "n_rp_1", "assistant", "你好。"),
          ]),
        ],
        [
          oldGen1.id,
          makeDetail(oldGen1, [
            makeNode(oldGen1.id, "n_g1_u", "user", "旧问题1"),
            makeNode(oldGen1.id, "n_g1_a", "assistant", "旧回答1", "n_g1_u"),
          ]),
        ],
        [
          oldGen2.id,
          makeDetail(oldGen2, [
            makeNode(oldGen2.id, "n_g2_u", "user", "最新问题"),
            makeNode(oldGen2.id, "n_g2_a", "assistant", "最新回答", "n_g2_u"),
          ]),
        ],
      ]),
      deletedSessionIds: [],
      createdPayloads: [],
      overviewBySession: new Map(),
      bindingsBySession: new Map(),
      resultDetails: new Map(),
    };

    renderShell(state, "/app?view=chat&session=sess_rp_1");

    // 1) General Assistant is first, has bottom divider, NO dropdown chevron, NO sub-list items
    const generalGroup = await screen.findByTestId("sidebar-group-general");
    expect(generalGroup.className).toContain("border-b");
    expect(within(generalGroup).queryByRole("list")).toBeNull();
    expect(
      within(generalGroup).queryByTestId("session-item-sess_gen_old_1"),
    ).toBeNull();
    expect(
      within(generalGroup).queryByTestId("session-item-sess_gen_old_2"),
    ).toBeNull();
    const entryBtn = within(generalGroup).getByTestId(
      "sidebar-general-entry-btn",
    );
    expect(entryBtn.getAttribute("aria-expanded")).toBeNull();

    // Search non-matching query hides General Assistant cleanly
    const filterInput = screen.getByLabelText("筛选对话");
    fireEvent.change(filterInput, { target: { value: "潮汐" } });
    await waitFor(() => {
      expect(screen.queryByTestId("sidebar-group-general")).toBeNull();
    });
    fireEvent.change(filterInput, { target: { value: "" } });
    await screen.findByTestId("sidebar-group-general");

    // 2) Clicking General Assistant enters the MOST RECENT legacy general session (oldGen2)
    fireEvent.click(screen.getByTestId("sidebar-general-entry-btn"));
    await waitFor(() => {
      expect(
        screen
          .getByTestId("sidebar-general-entry-btn")
          .getAttribute("aria-current"),
      ).toBe("page");
    });
    expect(await screen.findByText("最新回答")).toBeTruthy();

    // 3) Clicking Reset button opens lightweight confirmation, then creates 1 fresh general session & deletes BOTH old general sessions (leaving RP untouched)
    fireEvent.click(screen.getByTestId("sidebar-reset-general-btn"));
    const dialog = await screen.findByTestId("reset-general-session-dialog");
    expect(dialog.textContent).toContain("不会影响任何角色对话");
    fireEvent.click(within(dialog).getByRole("button", { name: "开启新对话" }));

    await waitFor(() => {
      expect(state.createdPayloads).toHaveLength(1);
      expect(state.deletedSessionIds).toContain("sess_gen_old_1");
      expect(state.deletedSessionIds).toContain("sess_gen_old_2");
    });
    expect(state.deletedSessionIds).not.toContain("sess_rp_1");
    expect(
      state.sessions.filter((s) => s.assistantProfile === "general"),
    ).toHaveLength(1);

    // 4) Clicking Reset again when the single general session is empty does NOT create a duplicate or open dialog
    fireEvent.click(screen.getByTestId("sidebar-reset-general-btn"));
    expect(screen.queryByTestId("reset-general-session-dialog")).toBeNull();
    expect(state.createdPayloads).toHaveLength(1);

    // 5) While streaming, Reset button is disabled
    const sse = createControlledSse();
    state.nextTurnSse = sse;
    fireEvent.change(screen.getByTestId("composer-textarea"), {
      target: { value: "帮我检查设置" },
    });
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    await waitFor(() => {
      expect(
        screen
          .getByTestId("sidebar-reset-general-btn")
          .getAttribute("aria-disabled"),
      ).toBe("true");
    });

    // 6) Finish stream with pre-dispatch toolPolicyChanged & toolArgumentsRejected notices
    await act(async () => {
      sse.push({
        type: "meta",
        turnId: "turn_p56_1",
        userNodeId: "n_u_p56",
        assistantNodeId: "n_a_p56",
        serverNowMs: NOW + 5_000,
      });
      sse.push({ type: "delta", delta: "本次工具未执行。" });
      sse.push({
        type: "done",
        assistantNodeId: "n_a_p56",
        promptTokens: 10,
        completionTokens: 8,
        toolPolicyChanged: true,
        toolArgumentsRejected: true,
        serverNowMs: NOW + 5_500,
      });
      sse.close();
    });

    await waitFor(() => {
      expect(document.body.textContent).toContain(
        "本轮期间权限配置已变更，请重新发送",
      );
      expect(document.body.textContent).toContain(
        "有工具请求的参数不符合要求，已在本机拦下",
      );
    });

    // 7) Top '+' New Chat -> General Assistant reuses the same single-session replacement logic
    fireEvent.click(screen.getByTestId("rail-new-chat-btn"));
    await screen.findByTestId("new-chat-step-mode");
    fireEvent.click(screen.getByTestId("new-chat-profile-general"));
    const genPanel = await screen.findByTestId("new-chat-general-panel");
    expect(genPanel.textContent).toContain("替换并清除现有通用对话记录");
    fireEvent.click(screen.getByTestId("start-new-chat-btn"));

    await waitFor(() => {
      expect(state.createdPayloads).toHaveLength(2);
      expect(state.deletedSessionIds).toContain("sess_created_1");
    });
    expect(
      state.sessions.filter((s) => s.assistantProfile === "general"),
    ).toHaveLength(1);
    expect(state.sessions.some((s) => s.id === "sess_rp_1")).toBe(true);
  });

  it("renders borderless same-size starlight-gold underlined inline citations without {} icon, cleanly distinguished from external links", async () => {
    const gen = makeSession("sess_cite", "general", {
      title: "引用样式测试",
      messageCount: 2,
    });
    const content =
      "我刚用 [[ref:1|Exa 检索]] 查了资料，也在 [[ref:2|PLANS.md]] 里核对过，详见 [外部网页](https://example.org/docs)。";
    const userNode = makeNode(gen.id, "n_u", "user", "帮我查一下");
    const asstNode = makeNode(
      gen.id,
      "n_a",
      "assistant",
      content,
      userNode.id,
    );

    const ref1: ToolResultSummary = {
      executionId: "exec_exa_1",
      sessionId: gen.id,
      sourceNodeId: asstNode.id,
      turnId: "turn_cite_1",
      toolId: "mcp.exa.search",
      toolDisplayName: "外部工具 · Exa Search",
      serviceId: "srv_exa_1",
      title: "Exa · 检索结果",
      kind: "json",
      refNumber: 1,
      refEnd: content.length,
      saved: false,
      expiresAtMs: null,
      createdAtMs: NOW,
    };
    const ref2: ToolResultSummary = {
      executionId: "exec_ws_2",
      sessionId: gen.id,
      sourceNodeId: asstNode.id,
      turnId: "turn_cite_1",
      toolId: "workspace.read_file",
      toolDisplayName: "读取授权文件",
      serviceId: "ws_1",
      title: "PLANS.md",
      kind: "workspace_file",
      refNumber: 2,
      refEnd: content.length,
      saved: false,
      expiresAtMs: null,
      createdAtMs: NOW,
      fileRef: {
        workspaceId: "ws_1",
        workspaceAlias: "项目根目录",
        relativePath: "PLANS.md",
        startLine: 1,
        endLine: 40,
        totalLines: 80,
        truncated: false,
        versionFingerprint: FP_A,
      },
    };

    const state: MockP56State = {
      sessions: [gen],
      details: new Map([[gen.id, makeDetail(gen, [userNode, asstNode])]]),
      deletedSessionIds: [],
      createdPayloads: [],
      overviewBySession: new Map([
        [
          gen.id,
          {
            sessionId: gen.id,
            recordCount: 2,
            visibleResultCount: 2,
            pinnedCount: 0,
            attentionCount: 0,
            references: [ref1, ref2],
            serverNowMs: NOW,
          },
        ],
      ]),
      bindingsBySession: new Map([
        [
          gen.id,
          {
            sessionId: gen.id,
            bindings: [
              {
                nodeId: asstNode.id,
                refEnd: content.length,
                offsets: [content.indexOf("[[ref:1|Exa 检索]]")],
                source: ref1,
              },
              {
                nodeId: asstNode.id,
                refEnd: content.length,
                offsets: [content.indexOf("[[ref:2|PLANS.md]]")],
                source: ref2,
              },
            ],
            serverNowMs: NOW,
          },
        ],
      ]),
      resultDetails: new Map([
        [
          ref1.executionId,
          {
            ...ref1,
            content: {
              kind: "json",
              text: JSON.stringify({ answer: "已检索到最新资料。" }),
            },
          },
        ],
      ]),
    };

    renderShell(state, `/app?view=chat&session=${gen.id}`);

    const inline1 = await screen.findByTestId("reply-inline-ref-1");
    const inline2 = screen.getByTestId("reply-inline-ref-2");
    const extLink = screen.getByRole("link", { name: "外部网页" });

    // Borderless, same-size, starlight-gold underlined phrase, ZERO {} / icon svg inside inline citations
    for (const el of [inline1, inline2]) {
      expect(el.querySelector("svg")).toBeNull();
      expect(el.className).toContain("underline");
      expect(el.className).toContain("decoration-[var(--oa-gold-line)]");
      expect(el.className).toContain("underline-offset-4");
      expect(el.className).toContain("text-[var(--oa-gold)]");
      expect(el.className).not.toContain("border ");
      expect(el.className).not.toContain("bg-[var(--oa-fill-soft)]");
      expect(el.className).not.toContain("text-oa-micro");
    }
    expect(inline1.textContent).toBe("Exa 检索");
    expect(inline1.getAttribute("aria-label")).toContain("Exa Search");
    expect(inline2.textContent).toBe("PLANS.md");
    expect(inline2.getAttribute("aria-label")).toContain(
      "项目根目录 · PLANS.md",
    );

    // External link uses ordinary light underline, distinct from starlight-gold workbench citation
    expect(extLink.className).toContain("decoration-[var(--oa-line-hover)]");
    expect(extLink.className).not.toContain("decoration-[var(--oa-gold-line)]");

    // Clicking the inline starlight-gold citation still opens the workbench reader
    fireEvent.click(inline1);
    expect(await screen.findByText("已检索到最新资料。")).toBeTruthy();
  });
});
