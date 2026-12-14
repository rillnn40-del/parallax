import type {
  BootstrapResponse,
  CharacterDto,
  SessionDetailDto,
  SessionSkillsResponse,
  SessionSummaryDto,
  SkillDetailResponse,
  SkillListResponse,
  UserPersonaDto,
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
import { parseWorkspaceSearch } from "../navigation.ts";
import { AppToastProvider } from "../shared/AppToastProvider.tsx";
import { WorkspaceShell } from "../shell/WorkspaceShell.tsx";

const NOW = 1_765_000_000_000;
const NEUTRAL_CHAR_ID = "char_neutral_internal";

const CHAR_1: CharacterDto = {
  id: "char_1",
  name: "林暮零",
  description: "守望雾港天文台的观测员",
  personality: "沉静理性",
  scenario: "雨夜天文台",
  firstMes: "「欢迎回来。」",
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

interface MockState {
  sessions: SessionSummaryDto[];
  details: Map<string, SessionDetailDto>;
  skillsList: SkillListResponse;
  skillContents: Map<string, string>;
  sessionSkillChoices: Map<string, Map<string, "inherit" | "enabled" | "disabled">>;
  turnBodies: Array<Record<string, unknown>>;
  sessionSkillRequests: string[];
}

function makeDefaultSkillsList(): SkillListResponse {
  return {
    skills: [
      {
        id: "builtin:parallax-guide",
        name: "parallax-guide",
        title: "Parallax 使用指南",
        description: "解答三模式预设、模型槽位、世界书检索、MCP 与本地工作台的用法。",
        tags: ["内置指南", "使用帮助"],
        source: "builtin",
        sourceLabel: "内置技能",
        readOnly: true,
        globalEnabled: true,
        referenceCount: 0,
        references: [],
        sizeBytes: 3200,
        updatedAtMs: NOW,
      },
      {
        id: "local:小说审校",
        name: "小说审校",
        title: "本地小说目录审校",
        description: "结合授权本地工作区检查章节时间线与人物设定一致性。",
        tags: ["审校", "写作"],
        source: "local",
        sourceLabel: "本机数据目录",
        sourceDir: "/data/skills",
        readOnly: false,
        globalEnabled: true,
        referenceCount: 1,
        references: [{ path: "references/检查清单.md", sizeBytes: 420 }],
        sizeBytes: 1280,
        updatedAtMs: NOW,
      },
      {
        id: "local:disabled-skill",
        name: "disabled-skill",
        title: "全局停用技能",
        description: "用于验证全局禁用硬上限。",
        tags: [],
        source: "local",
        sourceLabel: "本机数据目录",
        sourceDir: "/data/skills",
        readOnly: false,
        globalEnabled: false,
        referenceCount: 0,
        references: [],
        sizeBytes: 512,
        updatedAtMs: NOW,
      },
    ],
    issues: [
      {
        source: "local",
        entryName: "corrupt-fm",
        reason: "YAML frontmatter 未闭合（缺少结束 ---）",
      },
    ],
    defaultLocalDir: "/data/skills",
    extraDirs: [],
    version: 1,
    serverNowMs: NOW,
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function installFetchMock(state: MockState) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(rawUrl, "http://parallax.test");
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.pathname;

    if (path === "/api/bootstrap") {
      const boot: BootstrapResponse = {
        version: "0.1.0",
        devMode: false,
        outboundProxyConfigured: false,
        providers: [
          {
            id: "prov_1",
            name: "Main LLM",
            kind: "openai-compatible",
            baseUrl: "https://example.com/v1",
            defaultModel: "gpt-test",
            apiKeyMask: "sk-***",
            hasApiKey: true,
            useOutboundProxy: false,
            isBuiltin: false,
            version: 1,
            createdAtMs: NOW,
            updatedAtMs: NOW,
          },
        ],
        slots: [
          { slot: "chat", providerId: "prov_1", modelId: "gpt-test", updatedAtMs: NOW },
        ],
        characters: [CHAR_1],
        personas: [PERSONA_1],
        sessions: state.sessions,
        serverNowMs: NOW,
      };
      return jsonResponse(boot);
    }

    if (path === "/api/lorebooks") {
      return jsonResponse({ lorebooks: [], serverNowMs: NOW });
    }
    if (path === "/api/lorebooks/index-status") {
      return jsonResponse({ tasks: [], activeCount: 0, serverNowMs: NOW });
    }
    if (path === "/api/presets") {
      return jsonResponse({ presets: [], serverNowMs: NOW });
    }
    if (path === "/api/tools") {
      return jsonResponse({ tools: [], mcpTools: [], serverNowMs: NOW });
    }
    if (path === "/api/workspaces") {
      return jsonResponse({ workspaces: [], serverNowMs: NOW });
    }

    if (path === "/api/sessions" && method === "POST") {
      const body = init?.body ? (JSON.parse(String(init.body)) as { assistantProfile?: "rp" | "general"; title?: string }) : {};
      const id = `sess_gen_${String(state.sessions.length + 1)}`;
      const profile = body.assistantProfile ?? "general";
      const summary: SessionSummaryDto = {
        id,
        characterId: profile === "general" ? NEUTRAL_CHAR_ID : CHAR_1.id,
        personaId: null,
        assistantProfile: profile,
        title: body.title ?? "通用助手",
        activeLeafId: null,
        samplingParams: {},
        loopCount: 0,
        messageCount: 0,
        version: 1,
        createdAtMs: NOW,
        updatedAtMs: NOW + 1_000,
      };
      const detail: SessionDetailDto = {
        session: summary,
        ancestry: [],
        activeWorldSnapshot: null,
        sleepPending: false,
        serverNowMs: NOW + 1_000,
      };
      state.sessions.unshift(summary);
      state.details.set(id, detail);
      return jsonResponse(detail, 201);
    }

    if (path === "/api/skills" && method === "GET") {
      return jsonResponse(state.skillsList);
    }
    if (path === "/api/skills/refresh" && method === "POST") {
      return jsonResponse(state.skillsList);
    }
    if (path === "/api/skills/settings" && method === "PATCH") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        extraDirs: string[];
        expectedVersion: number;
      };
      state.skillsList = {
        ...state.skillsList,
        extraDirs: body.extraDirs,
        version: state.skillsList.version + 1,
      };
      return jsonResponse(state.skillsList);
    }
    if (path.startsWith("/api/skills/")) {
      const id = decodeURIComponent(path.slice("/api/skills/".length));
      const skill = state.skillsList.skills.find((s) => s.id === id);
      if (!skill) {
        return jsonResponse(
          { error: { code: "SKILL_NOT_FOUND", message: "未找到技能", requestId: "r1" }, serverNowMs: NOW },
          404,
        );
      }
      if (method === "GET") {
        const ref = url.searchParams.get("ref") ?? "SKILL.md";
        const content =
          state.skillContents.get(`${id}:${ref}`) ?? `# ${skill.title}\n只读内容 (${ref})`;
        const detail: SkillDetailResponse = {
          skill,
          activePath: ref,
          content,
          truncated: false,
          serverNowMs: NOW,
        };
        return jsonResponse(detail);
      }
      if (method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { enabled: boolean };
        const updated = { ...skill, globalEnabled: body.enabled };
        state.skillsList = {
          ...state.skillsList,
          skills: state.skillsList.skills.map((s) => (s.id === id ? updated : s)),
        };
        return jsonResponse(updated);
      }
    }

    const sessionSkillsMatch = /^\/api\/sessions\/([^/]+)\/skills$/.exec(path);
    if (sessionSkillsMatch) {
      const sid = decodeURIComponent(sessionSkillsMatch[1]!);
      state.sessionSkillRequests.push(sid);
      const sess = state.sessions.find((s) => s.id === sid);
      const profile = sess?.assistantProfile ?? "rp";
      const overrides = state.sessionSkillChoices.get(sid) ?? new Map();
      if (method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          choices: Array<{ skillId: string; choice: "inherit" | "enabled" | "disabled" }>;
        };
        for (const c of body.choices) {
          overrides.set(c.skillId, c.choice);
        }
        state.sessionSkillChoices.set(sid, overrides);
      }
      const res: SessionSkillsResponse = {
        sessionId: sid,
        assistantProfile: profile,
        skills: state.skillsList.skills.map((s) => {
          const choice = overrides.get(s.id) ?? "inherit";
          let effectiveEnabled = false;
          let reason: SessionSkillsResponse["skills"][number]["reason"] = "profile_default_off";
          if (!s.globalEnabled) {
            effectiveEnabled = false;
            reason = "global_disabled";
          } else if (choice === "disabled") {
            effectiveEnabled = false;
            reason = "session_disabled";
          } else if (choice === "enabled" || profile === "general") {
            effectiveEnabled = true;
            reason = "enabled";
          }
          return {
            id: s.id,
            name: s.name,
            title: s.title,
            description: s.description,
            tags: s.tags,
            source: s.source,
            readOnly: s.readOnly,
            globalEnabled: s.globalEnabled,
            choice,
            effectiveEnabled,
            reason,
            referenceCount: s.referenceCount,
          };
        }),
        serverNowMs: NOW,
      };
      return jsonResponse(res);
    }

    const turnsMatch = /^\/api\/sessions\/([^/]+)\/turns$/.exec(path);
    if (turnsMatch && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      state.turnBodies.push(body);
      const sse = [
        `event: meta\ndata: ${JSON.stringify({ type: "meta", turnId: "t_1", userNodeId: "u_new", assistantNodeId: "a_new", serverNowMs: NOW })}\n\n`,
        `event: delta\ndata: ${JSON.stringify({ type: "delta", delta: "好的，已按技能说明处理。" })}\n\n`,
        `event: done\ndata: ${JSON.stringify({ type: "done", assistantNodeId: "a_new", promptTokens: 100, completionTokens: 20, finishReason: "stop", serverNowMs: NOW })}\n\n`,
      ].join("");
      return new Response(sse, {
        status: 200,
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      });
    }

    const detailMatch = /^\/api\/sessions\/([^/]+)$/.exec(path);
    if (detailMatch && method === "GET") {
      const detail = state.details.get(decodeURIComponent(detailMatch[1]!));
      if (detail) return jsonResponse(detail);
    }

    if (/^\/api\/sessions\/[^/]+\/memories$/.test(path)) {
      return jsonResponse({ memories: [], pendingExtractionCount: 0, serverNowMs: NOW });
    }
    if (/^\/api\/sessions\/[^/]+\/workspaces$/.test(path)) {
      return jsonResponse({ sessionId: "s", workspaces: [], forkOptIn: false, serverNowMs: NOW });
    }
    if (/^\/api\/sessions\/[^/]+\/tool-results\/overview$/.test(path)) {
      return jsonResponse({
        sessionId: "s",
        recordCount: 0,
        attentionCount: 0,
        visibleResultCount: 0,
        pinnedCount: 0,
        references: [],
        serverNowMs: NOW,
      });
    }
    if (/^\/api\/sessions\/[^/]+\/tool-executions$/.test(path)) {
      return jsonResponse({ executions: [], nextCursor: null, serverNowMs: NOW });
    }
    if (/^\/api\/sessions\/[^/]+\/tool-policy$/.test(path)) {
      return jsonResponse({
        scope: "session",
        version: 1,
        approvalMode: "ask",
        branchConfirmationRequired: false,
        tools: [],
        offlineMcpTools: [],
        serverNowMs: NOW,
      });
    }

    return jsonResponse({}, 200);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderShell(state: MockState, initialEntry = "/app") {
  installFetchMock(state);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const appRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/app",
    validateSearch: parseWorkspaceSearch,
    component: WorkspaceShell,
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <div />,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, appRoute]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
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
  window.localStorage.clear();
});

describe("P5.5 Frontend · Pinned General Assistant, Workshop SkillsView, Composer Selection & Timeline Capsule", () => {
  it("permanently pins General Assistant first even with 0 general sessions, opens new general chat on +, and keeps pure RP zero-overhead", async () => {
    const rpSession: SessionSummaryDto = {
      id: "sess_rp_1",
      characterId: CHAR_1.id,
      assistantProfile: "rp",
      personaId: PERSONA_1.id,
      title: "雨夜开端",
      activeLeafId: "n_rp_1",
      loopCount: 0,
      messageCount: 1,
      samplingParams: {},
      version: 1,
      createdAtMs: NOW,
      updatedAtMs: NOW,
    };
    const state: MockState = {
      sessions: [rpSession],
      details: new Map([
        [
          rpSession.id,
          {
            session: rpSession,
            ancestry: [
              {
                id: "n_rp_1",
                sessionId: rpSession.id,
                parentId: null,
                role: "assistant",
                content: "「欢迎回来。」",
                siblingIndex: 0,
                siblingCount: 1,
                siblingIds: ["n_rp_1"],
                greetingIndex: 0,
                starred: false,
                metadata: {},
                episodeSummary: null,
                memoryExtractedAt: null,
                version: 1,
                createdAtMs: NOW,
                updatedAtMs: NOW,
              },
            ],
            activeWorldSnapshot: null,
            sleepPending: false,
            pendingExtractionCount: 0,
            serverNowMs: NOW,
          },
        ],
      ]),
      skillsList: makeDefaultSkillsList(),
      skillContents: new Map(),
      sessionSkillChoices: new Map(),
      turnBodies: [],
      sessionSkillRequests: [],
    };

    renderShell(state, "/app?view=chat&session=sess_rp_1");

    // 1) General Assistant is pinned FIRST even with 0 general sessions, ahead of character group
    await screen.findByTestId("sidebar-group-char_1");
    const nav = screen.getByRole("navigation", { name: "对话列表" });
    const groups = nav.querySelectorAll('[data-testid^="sidebar-group-"]');
    expect(groups.length).toBe(2);
    expect(groups[0]?.getAttribute("data-testid")).toBe("sidebar-group-general");
    expect(groups[1]?.getAttribute("data-testid")).toBe("sidebar-group-char_1");

    // Pure RP did NOT eagerly request /api/sessions/:id/skills
    expect(state.sessionSkillRequests).toEqual([]);

    // 2) Clicking single-line General Assistant with 0 sessions creates and enters it in 1 click
    const generalEntry = screen.getByTestId("sidebar-general-entry-btn");
    expect(generalEntry.getAttribute("aria-expanded")).toBeNull();
    fireEvent.click(generalEntry);
    await waitFor(() => {
      expect(screen.getByTestId("sidebar-general-entry-btn").getAttribute("aria-current")).toBe("page");
    });

    // 3) Neutral identity never leaks into Workshop -> Characters
    fireEvent.click(screen.getByTestId("rail-tab-studio"));
    fireEvent.click(screen.getByTestId("studio-nav-characters"));
    await screen.findByTestId("character-gallery-view");
    expect(screen.queryByTestId(`char-card-${NEUTRAL_CHAR_ID}`)).toBeNull();
  });

  it("manages built-in and local skills in Workshop SkillsView (filter, toggle, read-only preview, reference tab, fault issues)", async () => {
    const state: MockState = {
      sessions: [],
      details: new Map(),
      skillsList: makeDefaultSkillsList(),
      skillContents: new Map([
        ["local:小说审校:SKILL.md", "# 小说审校规范\n只读 Markdown 原文"],
        ["local:小说审校:references/检查清单.md", "# 检查清单\n- 核对时间线"],
      ]),
      sessionSkillChoices: new Map(),
      turnBodies: [],
      sessionSkillRequests: [],
    };

    renderShell(state, "/app?view=skills");

    await screen.findByTestId("skills-view");
    await screen.findByTestId("skill-row-builtin:parallax-guide");
    expect(screen.getByTestId("skill-row-local:小说审校")).toBeTruthy();
    // Fault-isolated warning banner is visible without hiding valid skills
    const issuesBanner = screen.getByTestId("skills-issues-banner");
    expect(issuesBanner.textContent).toContain("corrupt-fm");

    // Filter to built-in only
    fireEvent.click(screen.getByTestId("skills-filter-builtin"));
    expect(screen.getByTestId("skill-row-builtin:parallax-guide")).toBeTruthy();
    expect(screen.queryByTestId("skill-row-local:小说审校")).toBeNull();

    // Filter back to all and open read-only preview + switch reference tab
    fireEvent.click(screen.getByTestId("skills-filter-all"));
    fireEvent.click(screen.getByTestId("skill-preview-btn-local:小说审校"));
    const preview = await screen.findByTestId("skill-preview-content");
    await waitFor(() => {
      expect(preview.textContent).toContain("小说审校规范");
    });
    fireEvent.click(screen.getByTestId("skill-ref-tab-references/检查清单.md"));
    await waitFor(() => {
      expect(screen.getByTestId("skill-preview-content").textContent).toContain(
        "核对时间线",
      );
    });
    fireEvent.click(screen.getByTestId("skills-preview-back-btn"));
    await screen.findByTestId("skills-view");

    // Toggle global switch on built-in guide (read-only/non-deletable, switchable)
    fireEvent.click(screen.getByTestId("skill-toggle-builtin:parallax-guide"));
    await waitFor(() => {
      expect(
        state.skillsList.skills.find((s) => s.id === "builtin:parallax-guide")
          ?.globalEnabled,
      ).toBe(false);
    });
  });

  it("supports composer skill popover, '/' quick-select sending skillIds, and collapsible timeline SkillTraceCapsule without internal IDs", async () => {
    const genSession: SessionSummaryDto = {
      id: "sess_gen_1",
      characterId: NEUTRAL_CHAR_ID,
      assistantProfile: "general",
      personaId: null,
      title: "通用对话",
      activeLeafId: "n_gen_a1",
      loopCount: 0,
      messageCount: 2,
      samplingParams: {},
      version: 1,
      createdAtMs: NOW,
      updatedAtMs: NOW,
    };
    const state: MockState = {
      sessions: [genSession],
      details: new Map([
        [
          genSession.id,
          {
            session: genSession,
            ancestry: [
              {
                id: "n_gen_u1",
                sessionId: genSession.id,
                parentId: null,
                role: "user",
                content: "怎么配置 MCP？",
                siblingIndex: 0,
                siblingCount: 1,
                siblingIds: ["n_gen_u1"],
                greetingIndex: null,
                starred: false,
                metadata: {},
                episodeSummary: null,
                memoryExtractedAt: null,
                version: 1,
                createdAtMs: NOW,
                updatedAtMs: NOW,
              },
              {
                id: "n_gen_a1",
                sessionId: genSession.id,
                parentId: "n_gen_u1",
                role: "assistant",
                content: "请进入工坊 → 工具 → MCP 服务配置并信任。",
                siblingIndex: 0,
                siblingCount: 1,
                siblingIds: ["n_gen_a1"],
                greetingIndex: null,
                starred: false,
                metadata: {
                  skillTrace: [
                    {
                      name: "parallax-guide",
                      title: "Parallax 使用指南",
                      source: "builtin",
                      mode: "auto",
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
            pendingExtractionCount: 0,
            serverNowMs: NOW,
          },
        ],
      ]),
      skillsList: makeDefaultSkillsList(),
      skillContents: new Map(),
      sessionSkillChoices: new Map(),
      turnBodies: [],
      sessionSkillRequests: [],
    };

    renderShell(state, "/app?view=chat&session=sess_gen_1");

    // 1) Timeline shows collapsed-by-default SkillTraceCapsule without internal IDs
    const trigger = await screen.findByTestId("skill-trace-trigger-n_gen_a1");
    expect(trigger.textContent).toContain("参考了技能 · Parallax 使用指南");
    expect(trigger.textContent).not.toContain("builtin:");
    expect(trigger.textContent).not.toContain("read_skill");
    fireEvent.click(trigger);
    const panel = await screen.findByTestId("skill-trace-panel-n_gen_a1");
    expect(panel.textContent).toContain("内置");
    expect(panel.textContent).toContain("按需读取");

    // 2) Open composer skills popover: verify global_disabled ceiling & explicit attach
    fireEvent.click(screen.getByTestId("session-skills-trigger"));
    const popover = await screen.findByTestId("session-skills-popover");
    const blockedEnableBtn = within(popover).getByTestId(
      "session-skill-choice-local:disabled-skill-enabled",
    );
    expect(blockedEnableBtn.getAttribute("aria-disabled")).toBe("true");

    // Attach via '/' quick-picker in composer
    fireEvent.click(screen.getByTestId("session-skills-trigger"));
    const textarea = screen.getByTestId("composer-textarea");
    fireEvent.change(textarea, { target: { value: "/小说" } });
    const slashList = await screen.findByTestId("composer-slash-skills");
    fireEvent.click(within(slashList).getByTestId("slash-skill-option-local:小说审校"));
    expect(screen.getByTestId("selected-skill-chip-local:小说审校")).toBeTruthy();

    // Send turn -> body carries explicit skillIds
    fireEvent.change(textarea, { target: { value: "审校第一章" } });
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    await waitFor(() => {
      expect(state.turnBodies.length).toBe(1);
    });
    expect(state.turnBodies[0]).toMatchObject({
      content: "审校第一章",
      skillIds: ["local:小说审校"],
    });
  });
});
