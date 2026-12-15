import type {
  AssistantProfile,
  BootstrapResponse,
  CharacterDto,
  MessageNodeDto,
  SessionDetailDto,
  SessionSkillDto,
  SessionSkillsResponse,
  SessionSummaryDto,
  SessionWorkspacesResponse,
  ToolCatalogResponse,
  ToolPolicyResponse,
  ToolResultOverview,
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
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerDock } from "../chat/ComposerDock.tsx";
import { parseWorkspaceSearch } from "../navigation.ts";
import { AppToastProvider } from "../shared/AppToastProvider.tsx";
import { WorkspaceShell } from "../shell/WorkspaceShell.tsx";

const NOW = 1_760_700_000_000;
const NEUTRAL_CHAR_ID = "char_neutral_p57";
const FP_CLOCK = "c".repeat(64);

const CHAR_1: CharacterDto = {
  id: "char_1",
  name: "林暮零",
  description: "守望灯塔",
  personality: "",
  scenario: "",
  firstMes: "雨夜安静。",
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

const SKILL_GUIDE: SessionSkillDto = {
  id: "builtin:parallax-guide",
  name: "parallax-guide",
  title: "Parallax 使用指南",
  description: "内置产品指南",
  tags: ["指南"],
  source: "builtin",
  readOnly: true,
  globalEnabled: true,
  choice: "inherit",
  effectiveEnabled: true,
  reason: "enabled",
  referenceCount: 0,
};

function makeSession(
  id: string,
  assistantProfile: AssistantProfile,
  title: string,
): SessionSummaryDto {
  return {
    id,
    characterId: assistantProfile === "general" ? NEUTRAL_CHAR_ID : CHAR_1.id,
    personaId: null,
    assistantProfile,
    title,
    activeLeafId: null,
    samplingParams: {},
    loopCount: 0,
    messageCount: 1,
    version: 1,
    createdAtMs: NOW,
    updatedAtMs: NOW,
  };
}

function makeNode(
  sessionId: string,
  id: string,
  role: "user" | "assistant",
  content: string,
): MessageNodeDto {
  return {
    id,
    sessionId,
    parentId: null,
    role,
    content,
    siblingIndex: 0,
    siblingCount: 1,
    siblingIds: [id],
    greetingIndex: 0,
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
  return {
    session: {
      ...session,
      activeLeafId: ancestry.at(-1)?.id ?? null,
      messageCount: ancestry.length,
    },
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

function doneSseResponse(turnId: string, userNodeId: string, assistantNodeId: string): Response {
  const body =
    `data: ${JSON.stringify({ type: "meta", turnId, userNodeId, assistantNodeId, serverNowMs: NOW })}\n\n` +
    `data: ${JSON.stringify({ type: "delta", delta: "收到。" })}\n\n` +
    `data: ${JSON.stringify({ type: "done", assistantNodeId, promptTokens: 10, completionTokens: 2, finishReason: "stop", serverNowMs: NOW })}\n\n`;
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("P5.7 · Minimal RP composer and assistant session-switch isolation", () => {
  it("keeps ComposerDock strictly minimal in pure RP even if assistant slots or skills are passed, and sends slash input verbatim", async () => {
    const onSend = vi.fn().mockResolvedValue({ ok: true });
    render(
      <AppToastProvider>
        <ComposerDock
          sessionId="sess_rp_unit"
          assistantProfile="rp"
          characterName="林暮零"
          isStreaming={false}
          isAssistStreaming={false}
          canSend={true}
          onSend={onSend}
          onStop={vi.fn()}
          onStartAssist={vi.fn().mockResolvedValue({ ok: true })}
          onStopAssist={vi.fn()}
          toolsSlot={<button type="button" data-testid="composer-tools-btn">工具</button>}
          skillsSlot={<button type="button" data-testid="session-skills-trigger">技能</button>}
          approvalModeSlot={<button type="button" data-testid="composer-approval-mode-btn">请求批准</button>}
          selectedSkills={[SKILL_GUIDE]}
          slashSkills={[SKILL_GUIDE]}
          onSelectSlashSkill={vi.fn()}
          onRemoveSelectedSkill={vi.fn()}
        />
      </AppToastProvider>,
    );

    // Writing controls remain present
    expect(screen.getByTestId("voice-chip-dialogue")).toBeTruthy();
    expect(screen.getByTestId("voice-chip-action")).toBeTruthy();
    expect(screen.getByTestId("voice-chip-thought")).toBeTruthy();
    expect(screen.getByTestId("director-toggle-btn")).toBeTruthy();
    expect(screen.getByTestId("assist-btn")).toBeTruthy();
    expect(screen.getByTestId("composer-send-btn")).toBeTruthy();

    // Assistant controls & skill surfaces never mount in pure RP
    expect(screen.queryByTestId("composer-tools-btn")).toBeNull();
    expect(screen.queryByTestId("session-skills-trigger")).toBeNull();
    expect(screen.queryByTestId("composer-approval-mode-btn")).toBeNull();
    expect(screen.queryByTestId("composer-selected-skills")).toBeNull();

    // Typing slash text does not open slash picker and sends verbatim on Enter
    const textarea = screen.getByTestId("composer-textarea");
    fireEvent.change(textarea, { target: { value: "/parallax-guide" } });
    expect(screen.queryByTestId("composer-slash-skills")).toBeNull();
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => {
      expect(onSend).toHaveBeenCalledWith("/parallax-guide", "");
    });
  });

  it("never mounts action menus, requests RP skills or leaks selected skills/drafts when switching from General Assistant to slow-loading RP, while preserving Character Assistant and General Assistant workflows", async () => {
    const sessGen = makeSession("sess_gen", "general", "通用助手");
    const sessCa = makeSession("sess_ca", "character_assistant", "林暮零 · 助手");
    const sessRp = makeSession("sess_rp", "rp", "雾港夜话");

    const detailMap = new Map<string, SessionDetailDto>([
      [sessGen.id, makeDetail(sessGen, [makeNode(sessGen.id, "msg_gen_1", "assistant", "你好，我是通用助手。")])],
      [sessCa.id, makeDetail(sessCa, [makeNode(sessCa.id, "msg_ca_1", "assistant", "有什么需要我协助？")])],
      [sessRp.id, makeDetail(sessRp, [makeNode(sessRp.id, "msg_rp_1", "assistant", "雨夜安静。")])],
    ]);

    const bootstrap: BootstrapResponse = {
      version: "0.1.0",
      devMode: false,
      outboundProxyConfigured: false,
      providers: [
        {
          id: "prov_1",
          name: "OpenAI",
          kind: "openai-compatible",
          baseUrl: "https://api.example.test/v1",
          apiKeyMask: "sk-****",
          hasApiKey: true,
          defaultModel: "gpt-test",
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
          modelId: "gpt-test",
          updatedAtMs: NOW,
        },
      ],
      effectiveArchivistSlot: null,
      characters: [CHAR_1],
      personas: [],
      sessions: [sessGen, sessCa, sessRp],
      serverNowMs: NOW,
    };

    const requestedUrls: string[] = [];
    const sentTurnBodies: Array<{ readonly url: string; readonly body: Record<string, unknown> }> = [];
    let releaseRpDetail!: () => void;
    const rpDetailGate = new Promise<void>((resolve) => {
      releaseRpDetail = resolve;
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const pathname = new URL(url, "http://localhost").pathname;
      const method = (init?.method ?? "GET").toUpperCase();
      requestedUrls.push(`${method} ${pathname}`);

      if (pathname === "/api/bootstrap") return jsonResponse(bootstrap);
      if (pathname === "/api/tools") {
        const cat: ToolCatalogResponse = {
          tools: [
            {
              toolId: "builtin.datetime",
              source: "builtin",
              serviceId: null,
              remoteName: null,
              alias: "datetime",
              displayName: "当前日期和时间",
              description: "读取时间",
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
          mcpTools: [],
          offlineMcpTools: [],
          serverNowMs: NOW,
        };
        return jsonResponse(cat);
      }
      if (pathname === "/api/mcp/servers") {
        return jsonResponse({ servers: [], serverNowMs: NOW });
      }
      const detailMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (detailMatch && method === "GET") {
        const sid = detailMatch[1]!;
        if (sid === sessRp.id) {
          await rpDetailGate;
        }
        return jsonResponse(detailMap.get(sid)!);
      }
      const memMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/memories$/);
      if (memMatch) {
        return jsonResponse({ memories: [], pendingExtractionCount: 0, serverNowMs: NOW });
      }
      const skillsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/skills$/);
      if (skillsMatch) {
        const sid = skillsMatch[1]!;
        const prof = detailMap.get(sid)?.session.assistantProfile ?? "rp";
        const payload: SessionSkillsResponse = {
          sessionId: sid,
          assistantProfile: prof,
          skills: prof === "rp" ? [] : [SKILL_GUIDE],
          serverNowMs: NOW,
        };
        return jsonResponse(payload);
      }
      const policyMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/tool-policy$/);
      if (policyMatch) {
        const sid = policyMatch[1]!;
        const payload: ToolPolicyResponse = {
          scope: "session",
          ownerId: sid,
          approvalMode: "ask",
          branchConfirmationRequired: false,
          version: 0,
          tools: [
            {
              toolId: "builtin.datetime",
              fingerprint: FP_CLOCK,
              choice: "inherit",
              effective: sid !== sessRp.id,
              modelAvailable: sid !== sessRp.id,
              reason: sid === sessRp.id ? "session_disabled" : null,
            },
          ],
          serverNowMs: NOW,
        };
        return jsonResponse(payload);
      }
      const wsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/workspaces$/);
      if (wsMatch) {
        const payload: SessionWorkspacesResponse = {
          sessionId: wsMatch[1]!,
          version: 0,
          forkOptIn: false,
          workspaces: [],
          serverNowMs: NOW,
        };
        return jsonResponse(payload);
      }
      const execMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/tool-executions$/);
      if (execMatch) {
        return jsonResponse({ items: [], nextCursor: null, serverNowMs: NOW });
      }
      const overviewMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/tool-results\/overview$/);
      if (overviewMatch) {
        const payload: ToolResultOverview = {
          sessionId: overviewMatch[1]!,
          recordCount: 0,
          attentionCount: 0,
          visibleResultCount: 0,
          pinnedCount: 0,
          references: [],
          serverNowMs: NOW,
        };
        return jsonResponse(payload);
      }
      const turnMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/turns$/);
      if (turnMatch && method === "POST") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        sentTurnBodies.push({ url: pathname, body: parsed });
        return doneSseResponse("turn_1", "msg_u_1", "msg_a_1");
      }
      return jsonResponse({});
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const rootRoute = createRootRoute();
    const appRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/app",
      validateSearch: parseWorkspaceSearch,
      component: WorkspaceShell,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([appRoute]),
      history: createMemoryHistory({
        initialEntries: [`/app?view=chat&session=${sessGen.id}`],
      }),
    });

    render(
      <QueryClientProvider client={queryClient}>
        <AppToastProvider>
          <RouterProvider router={router} />
        </AppToastProvider>
      </QueryClientProvider>,
    );

    // 1. General Assistant mounts tools, skills & approval menus and supports slash skill selection
    await screen.findByTestId("composer-tools-btn");
    expect(screen.getByTestId("session-skills-trigger")).toBeTruthy();
    expect(screen.getByTestId("composer-approval-mode-btn")).toBeTruthy();

    const genInput = screen.getByTestId("composer-textarea");
    fireEvent.change(genInput, { target: { value: "/parallax" } });
    await screen.findByTestId("composer-slash-skills");
    fireEvent.click(screen.getByTestId("slash-skill-option-builtin:parallax-guide"));
    expect(screen.getByTestId("selected-skill-chip-builtin:parallax-guide")).toBeTruthy();
    fireEvent.change(genInput, { target: { value: "通用草稿" } });

    // 2. Switch to RP while RP detail is still pending (keepPreviousData holds General Assistant detail!)
    fireEvent.click(screen.getByTestId(`session-item-${sessRp.id}`));

    await waitFor(() => {
      expect(requestedUrls).toContain(`GET /api/sessions/${sessRp.id}`);
    });

    // Even BEFORE RP detail resolves, stale General detail must NOT mount action menus or request RP skills!
    expect(screen.queryByTestId("composer-tools-btn")).toBeNull();
    expect(screen.queryByTestId("session-skills-trigger")).toBeNull();
    expect(screen.queryByTestId("composer-approval-mode-btn")).toBeNull();
    expect(screen.queryByTestId("composer-selected-skills")).toBeNull();
    expect(requestedUrls).not.toContain(`GET /api/sessions/${sessRp.id}/skills`);
    expect(requestedUrls).not.toContain(`GET /api/sessions/${sessRp.id}/tool-policy`);
    expect(requestedUrls).not.toContain(`GET /api/sessions/${sessRp.id}/workspaces`);

    // Resolve RP detail and verify minimal RP composer & clean send without stale skillIds or draft
    await act(async () => {
      releaseRpDetail();
    });
    await waitFor(() => {
      expect(screen.getByTestId("voice-chip-dialogue")).toBeTruthy();
    });
    expect(screen.getByTestId("director-toggle-btn")).toBeTruthy();
    expect(screen.getByTestId("assist-btn")).toBeTruthy();
    expect(screen.queryByTestId("composer-tools-btn")).toBeNull();
    expect(screen.queryByTestId("session-skills-trigger")).toBeNull();
    expect(screen.queryByTestId("composer-approval-mode-btn")).toBeNull();
    expect(screen.queryByTestId("composer-selected-skills")).toBeNull();
    expect((screen.getByTestId("composer-textarea") as HTMLTextAreaElement).value).toBe("");

    fireEvent.change(screen.getByTestId("composer-textarea"), {
      target: { value: "/parallax-guide" },
    });
    expect(screen.queryByTestId("composer-slash-skills")).toBeNull();
    fireEvent.keyDown(screen.getByTestId("composer-textarea"), { key: "Enter" });
    await waitFor(() => {
      expect(sentTurnBodies).toHaveLength(1);
    });
    expect(sentTurnBodies[0]).toEqual({
      url: `/api/sessions/${sessRp.id}/turns`,
      body: { content: "/parallax-guide" },
    });
    expect(requestedUrls).not.toContain(`GET /api/sessions/${sessRp.id}/skills`);
    expect(requestedUrls).not.toContain(`GET /api/sessions/${sessRp.id}/tool-policy`);
    expect(requestedUrls).not.toContain(`GET /api/sessions/${sessRp.id}/workspaces`);

    // 3. Switch to Character Assistant -> full assistant menus and slash skills work cleanly
    fireEvent.click(screen.getByTestId(`session-item-${sessCa.id}`));
    await screen.findByTestId("composer-tools-btn");
    expect(screen.getByTestId("session-skills-trigger")).toBeTruthy();
    expect(screen.getByTestId("composer-approval-mode-btn")).toBeTruthy();
    expect(screen.queryByTestId("voice-chip-dialogue")).toBeNull();
    expect(screen.queryByTestId("director-toggle-btn")).toBeNull();
    expect((screen.getByTestId("composer-textarea") as HTMLTextAreaElement).value).toBe("");
    expect(screen.queryByTestId("composer-selected-skills")).toBeNull();
  });
});
