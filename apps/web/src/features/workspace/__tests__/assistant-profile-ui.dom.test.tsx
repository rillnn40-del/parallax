import {
  type BootstrapResponse,
  type CharacterDto,
  CreateMemoryInputSchema,
  CreateSessionInputSchema,
  type PromptInspectorPayload,
  type SessionDetailDto,
  type SessionMemoriesResponse,
  type SessionSummaryDto,
  type ToolCatalogResponse,
  type ToolPolicyResponse,
  UpdateSessionInputSchema,
  UpdateToolPolicyInputSchema,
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
const FP_READ = "a".repeat(64);
const FP_SEARCH = "b".repeat(64);
const FP_CLOCK = "c".repeat(64);
const NEUTRAL_CHAR_ID = "char_neutral_internal";

const TOOL_CATALOG: ToolCatalogResponse = {
  tools: [
    {
      toolId: "knowledge.read_entry",
      source: "builtin",
      serviceId: null,
      remoteName: null,
      alias: "read_entry",
      displayName: "精读条目",
      description: "读取指定世界书或历史对话片段。",
      category: "knowledge",
      resource: "archive",
      parameters: { type: "object" },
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
      description: "检索世界书、记忆与早期对话。",
      category: "knowledge",
      resource: "archive",
      parameters: { type: "object" },
      fingerprint: FP_SEARCH,
      effects: ["read"],
      trusted: true,
      budget: { maxCalls: 4, maxRounds: 2 },
      modelAvailable: true,
    },
    {
      toolId: "builtin.datetime",
      source: "builtin",
      serviceId: null,
      remoteName: null,
      alias: "datetime",
      displayName: "当前日期与时间",
      description: "读取本机当前时间。",
      category: "action",
      resource: "clock",
      parameters: { type: "object" },
      fingerprint: FP_CLOCK,
      effects: ["read"],
      trusted: true,
      budget: { maxCalls: 1, maxRounds: 1 },
      modelAvailable: true,
    },
  ],
  serverNowMs: NOW,
};

const CHAR_1: CharacterDto = {
  id: "char_1",
  name: "林暮零",
  description: "守望雾港天文台的观测员",
  personality: "沉静理性",
  scenario: "雨夜天文台",
  firstMes: "「欢迎回来，{{user}}。」",
  alternateGreetings: ["「今晚的星图偏了一度。」"],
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
  description: "路过雾港的异乡人",
  isDefault: true,
  version: 1,
  createdAtMs: NOW,
  updatedAtMs: NOW,
};

function assertValidSchema(
  schema: { readonly "~standard": { readonly validate: (value: unknown) => unknown } },
  payload: unknown,
) {
  const result = schema["~standard"].validate(payload) as
    | { readonly issues?: readonly unknown[] }
    | undefined;
  expect(result?.issues).toBeUndefined();
}

function makeInspector(session: SessionSummaryDto): PromptInspectorPayload {
  const isGeneral = session.assistantProfile === "general";
  return {
    sessionId: session.id,
    activeLeafId: session.activeLeafId,
    budgetTokens: 65_536,
    usedTokens: 1_200,
    remainingTokens: 64_336,
    calibrationFactor: 1,
    antiGodmoddingEnabled: (session.assistantProfile ?? "rp") === "rp",
    directorsNote: "",
    triggeredLorebookIds: isGeneral ? [] : ["e_1"],
    injectedMemoryIds: [],
    includedEpisodeSummaries: 0,
    includedVerbatimTurns: 1,
    droppedVerbatimTurns: 0,
    mesExampleIncluded: false,
    sections: isGeneral
      ? [
          {
            id: "system-base",
            label: "通用助手基础指令",
            tier: "core",
            role: "system",
            tokens: 120,
            included: true,
            truncated: false,
            reason: null,
            preview: "You are a general-purpose assistant.",
          },
        ]
      : [
          {
            id: "lore-e_1",
            label: "世界书：雾港潮汐",
            tier: "knowledge",
            role: "system",
            tokens: 160,
            included: true,
            truncated: false,
            reason: "keyword",
            preview: "雾港午夜涨潮。",
          },
        ],
    compiledSystemPrompt: isGeneral
      ? "You are a general-purpose assistant."
      : "角色设定正文",
    staticSystemPrefix: isGeneral
      ? "You are a general-purpose assistant."
      : "角色静态前缀",
    dynamicContext: "",
    postHistoryTail: isGeneral ? "" : "后置尾部",
    compiledMessages: [
      { role: "user", content: "你好", tokens: 8 },
      { role: "assistant", content: "请问有什么需要协助？", tokens: 16 },
    ],
    serverNowMs: NOW,
  };
}

interface MockServerState {
  characters: CharacterDto[];
  personas: UserPersonaDto[];
  sessions: SessionSummaryDto[];
  details: Map<string, SessionDetailDto>;
  memories: Map<string, SessionMemoriesResponse>;
  sessionToolChoices: Map<string, Map<string, "inherit" | "enabled" | "disabled">>;
  sessionToolVersions: Map<string, number>;
  createdSessionPayloads: unknown[];
  patchedSessionPayloads: Array<{ readonly id: string; readonly body: unknown }>;
  patchedToolPolicyPayloads: Array<{ readonly id: string; readonly body: unknown }>;
  createdMemoryPayloads: Array<{ readonly id: string; readonly body: unknown }>;
  characterPolicyRequests: string[];
  dateTimeTestCount: number;
}

function createMockServer(init?: {
  readonly characters?: CharacterDto[];
  readonly personas?: UserPersonaDto[];
  readonly sessions?: SessionSummaryDto[];
  readonly details?: Record<string, SessionDetailDto>;
}): MockServerState {
  const sessions = init?.sessions ? [...init.sessions] : [];
  const details = new Map<string, SessionDetailDto>();
  const memories = new Map<string, SessionMemoriesResponse>();
  const sessionToolChoices = new Map<
    string,
    Map<string, "inherit" | "enabled" | "disabled">
  >();
  const sessionToolVersions = new Map<string, number>();

  for (const s of sessions) {
    details.set(
      s.id,
      init?.details?.[s.id] ?? {
        session: s,
        ancestry: [],
        activeWorldSnapshot: null,
        sleepPending: false,
        serverNowMs: NOW,
      },
    );
    memories.set(s.id, {
      memories: [],
      pendingExtractionCount: 0,
      serverNowMs: NOW,
    });
    sessionToolChoices.set(s.id, new Map());
    sessionToolVersions.set(s.id, 0);
  }

  return {
    characters: init?.characters ? [...init.characters] : [CHAR_1],
    personas: init?.personas ? [...init.personas] : [PERSONA_1],
    sessions,
    details,
    memories,
    sessionToolChoices,
    sessionToolVersions,
    createdSessionPayloads: [],
    patchedSessionPayloads: [],
    patchedToolPolicyPayloads: [],
    createdMemoryPayloads: [],
    characterPolicyRequests: [],
    dateTimeTestCount: 0,
  };
}

function buildSessionToolPolicy(
  state: MockServerState,
  sessionId: string,
): ToolPolicyResponse {
  const session = state.sessions.find((s) => s.id === sessionId);
  const isGeneral = session?.assistantProfile === "general";
  const choices = state.sessionToolChoices.get(sessionId) ?? new Map();
  const version = state.sessionToolVersions.get(sessionId) ?? 0;

  return {
    scope: "session",
    ownerId: sessionId,
    version,
    tools: TOOL_CATALOG.tools.map((def) => {
      const choice = choices.get(def.toolId) ?? "inherit";
      if (def.category === "knowledge") {
        if (isGeneral) {
          return {
            toolId: def.toolId,
            fingerprint: def.fingerprint,
            choice,
            effective: false,
            modelAvailable: false,
            reason: "retrieval_arm",
          };
        }
        const arm = session?.samplingParams.toolRetrievalArm ?? "st_keyword";
        const armAllows = arm === "catalog_plus_search";
        const blocked =
          choice === "disabled"
            ? "session_disabled"
            : !armAllows
              ? "retrieval_arm"
              : null;
        return {
          toolId: def.toolId,
          fingerprint: def.fingerprint,
          choice,
          effective: blocked === null,
          modelAvailable: blocked === null,
          reason: blocked,
        };
      }
      // Both assistant profiles can inherit an enabled clock.
      const effective = choice !== "disabled";
      return {
        toolId: def.toolId,
        fingerprint: def.fingerprint,
        choice,
        effective,
        modelAvailable: effective,
        reason: effective ? null : "session_disabled",
      };
    }),
    serverNowMs: NOW,
  };
}

function installFetchMock(state: MockServerState) {
  let seq = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const rawBody =
      typeof init?.body === "string"
        ? init.body
        : input instanceof Request && method !== "GET"
          ? await input.clone().text()
          : "";

    if (url.endsWith("/api/bootstrap") && method === "GET") {
      const bootstrap: BootstrapResponse = {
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
        characters: state.characters,
        personas: state.personas,
        sessions: state.sessions,
        serverNowMs: NOW,
      };
      return Response.json(bootstrap);
    }

    if (url.endsWith("/api/lorebooks") && method === "GET") {
      return Response.json({ lorebooks: [], serverNowMs: NOW });
    }
    if (url.endsWith("/api/presets") && method === "GET") {
      return Response.json({ presets: [], serverNowMs: NOW });
    }
    if (url.endsWith("/api/tools") && method === "GET") {
      return Response.json(TOOL_CATALOG);
    }

    const charPolicyMatch = /\/api\/characters\/([^/]+)\/tool-policy$/.exec(url);
    if (charPolicyMatch) {
      state.characterPolicyRequests.push(charPolicyMatch[1] ?? "");
      return Response.json(
        {
          error: {
            code: "CHARACTER_NOT_FOUND",
            message: "Character not found.",
            requestId: "req_char_pol",
          },
          serverNowMs: NOW,
        },
        { status: 404 },
      );
    }

    if (url.endsWith("/api/sessions") && method === "POST") {
      const parsed = JSON.parse(rawBody || "{}") as Record<string, unknown>;
      assertValidSchema(CreateSessionInputSchema, parsed);
      state.createdSessionPayloads.push(parsed);
      seq += 1;
      const profile =
        (parsed.assistantProfile as "rp" | "character_assistant" | "general" | undefined) ??
        "rp";
      const isGeneral = profile === "general";
      const charId = isGeneral
        ? NEUTRAL_CHAR_ID
        : String(parsed.characterId ?? "char_1");
      const title =
        typeof parsed.title === "string" && parsed.title.trim().length > 0
          ? parsed.title.trim()
          : isGeneral
            ? "通用助手"
            : (state.characters.find((c) => c.id === charId)?.name ?? "新对话");
      const createdId = `sess_created_${String(seq)}`;
      const session: SessionSummaryDto = {
        id: createdId,
        assistantProfile: profile,
        characterId: charId,
        personaId: isGeneral
          ? null
          : typeof parsed.personaId === "string"
            ? parsed.personaId
            : (state.personas[0]?.id ?? null),
        title,
        activeLeafId: null,
        samplingParams: isGeneral ? { memoryExtractionEnabled: false } : {},
        loopCount: 0,
        messageCount: 0,
        version: 1,
        createdAtMs: NOW + seq * 1000,
        updatedAtMs: NOW + seq * 1000,
      };
      const detail: SessionDetailDto = {
        session,
        ancestry: [],
        activeWorldSnapshot: null,
        sleepPending: false,
        serverNowMs: NOW,
      };
      state.sessions.unshift(session);
      state.details.set(createdId, detail);
      state.memories.set(createdId, {
        memories: [],
        pendingExtractionCount: 0,
        serverNowMs: NOW,
      });
      state.sessionToolChoices.set(createdId, new Map());
      state.sessionToolVersions.set(createdId, 0);
      return Response.json(detail, { status: 201 });
    }

    const dtTestMatch = /\/api\/sessions\/([^/]+)\/tools\/datetime\/test$/.exec(
      url,
    );
    if (dtTestMatch && method === "POST") {
      const sessionId = dtTestMatch[1]!;
      const policy = buildSessionToolPolicy(state, sessionId);
      const clock = policy.tools.find((t) => t.toolId === "builtin.datetime");
      if (!clock?.effective) {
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
      state.dateTimeTestCount += 1;
      return Response.json({
        iso: "2026-12-12T08:30:00.000Z",
        serverNowMs: NOW,
      });
    }

    const sessToolPolMatch = /\/api\/sessions\/([^/]+)\/tool-policy$/.exec(url);
    if (sessToolPolMatch) {
      const sessionId = sessToolPolMatch[1]!;
      if (method === "GET") {
        return Response.json(buildSessionToolPolicy(state, sessionId));
      }
      if (method === "PATCH") {
        const body = JSON.parse(rawBody || "{}") as {
          expectedVersion: number;
          changes: Array<{
            toolId: string;
            choice: "inherit" | "enabled" | "disabled";
            fingerprint?: string;
          }>;
        };
        assertValidSchema(UpdateToolPolicyInputSchema, body);
        state.patchedToolPolicyPayloads.push({ id: sessionId, body });
        const choices = state.sessionToolChoices.get(sessionId) ?? new Map();
        for (const change of body.changes) {
          choices.set(change.toolId, change.choice);
        }
        state.sessionToolChoices.set(sessionId, choices);
        state.sessionToolVersions.set(
          sessionId,
          (state.sessionToolVersions.get(sessionId) ?? 0) + 1,
        );
        return Response.json(buildSessionToolPolicy(state, sessionId));
      }
    }

    const inspectorMatch = /\/api\/sessions\/([^/]+)\/prompt-inspector$/.exec(
      url,
    );
    if (inspectorMatch && method === "GET") {
      const session = state.sessions.find((s) => s.id === inspectorMatch[1]);
      if (session) {
        return Response.json(makeInspector(session));
      }
    }

    const memMatch = /\/api\/sessions\/([^/]+)\/memories$/.exec(url);
    if (memMatch) {
      const sessionId = memMatch[1]!;
      if (method === "GET") {
        return Response.json(
          state.memories.get(sessionId) ?? {
            memories: [],
            pendingExtractionCount: 0,
            serverNowMs: NOW,
          },
        );
      }
      if (method === "POST") {
        const body = JSON.parse(rawBody || "{}") as Record<string, unknown>;
        assertValidSchema(CreateMemoryInputSchema, body);
        state.createdMemoryPayloads.push({ id: sessionId, body });
        const created = {
          id: `mem_new_${String(++seq)}`,
          sessionId,
          characterId:
            state.sessions.find((s) => s.id === sessionId)?.characterId ??
            NEUTRAL_CHAR_ID,
          sourceNodeId: null,
          isGlobal: Boolean(body.isGlobal),
          category: (body.category as "fact") ?? "fact",
          content: String(body.content ?? ""),
          salience: Number(body.salience ?? 0.7),
          epistemicType: (body.epistemicType as "fact") ?? "fact",
          holders: (body.holders as ["*"]) ?? ["*"],
          isLoopCarryover: Boolean(body.isLoopCarryover),
          embeddingModel: null,
          embeddingDim: null,
          version: 1,
          createdAtMs: NOW,
          updatedAtMs: NOW,
        };
        const existing = state.memories.get(sessionId) ?? {
          memories: [],
          pendingExtractionCount: 0,
          serverNowMs: NOW,
        };
        state.memories.set(sessionId, {
          ...existing,
          memories: [created, ...existing.memories],
        });
        return Response.json(created, { status: 201 });
      }
    }

    const memGraphMatch = /\/api\/sessions\/([^/]+)\/memory-graph$/.exec(url);
    if (memGraphMatch && method === "GET") {
      return Response.json({
        sessionId: memGraphMatch[1]!,
        projectionMode: "topology-3d",
        nodes: [],
        edges: [],
        serverNowMs: NOW,
      });
    }

    const sessMatch = /\/api\/sessions\/([^/?]+)$/.exec(url);
    if (sessMatch) {
      const sessionId = sessMatch[1]!;
      if (method === "GET") {
        const detail = state.details.get(sessionId);
        if (detail) {
          return Response.json(detail);
        }
      }
      if (method === "PATCH") {
        const body = JSON.parse(rawBody || "{}") as {
          samplingParams?: Record<string, unknown>;
          personaId?: string | null;
          title?: string;
        };
        assertValidSchema(UpdateSessionInputSchema, body);
        state.patchedSessionPayloads.push({ id: sessionId, body });
        const idx = state.sessions.findIndex((s) => s.id === sessionId);
        if (idx >= 0) {
          const prev = state.sessions[idx]!;
          const updated: SessionSummaryDto = {
            ...prev,
            ...(body.title !== undefined ? { title: body.title } : {}),
            ...(body.personaId !== undefined
              ? { personaId: body.personaId }
              : {}),
            samplingParams: {
              ...prev.samplingParams,
              ...body.samplingParams,
            },
            version: prev.version + 1,
            updatedAtMs: NOW + 5000,
          };
          state.sessions[idx] = updated;
          const prevDetail = state.details.get(sessionId);
          if (prevDetail) {
            state.details.set(sessionId, { ...prevDetail, session: updated });
          }
          return Response.json(updated);
        }
      }
    }

    return new Response("Not Found", { status: 404 });
  });
}

function renderShell(state: MockServerState, initialUrl = "/app") {
  installFetchMock(state);
  const root = createRootRoute({ component: () => <Outlet /> });
  const landing = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <div>Landing</div>,
  });
  const app = createRoute({
    getParentRoute: () => root,
    path: "/app",
    validateSearch: (raw: Record<string, unknown>) => parseWorkspaceSearch(raw),
    component: () => <WorkspaceShell />,
  });
  const router = createRouter({
    routeTree: root.addChildren([landing, app]),
    history: createMemoryHistory({ initialEntries: [initialUrl] }),
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <AppToastProvider>
        <RouterProvider router={router} />
      </AppToastProvider>
    </QueryClientProvider>,
  );
  return { ...rendered, router, queryClient };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("P2 · Assistant profiles (RP, character_assistant, general)", () => {
  it("allows creating a general chat with zero characters, validates payloads across all 3 entries, and enables immediate sending", async () => {
    const emptyState = createMockServer({
      characters: [],
      personas: [],
      sessions: [],
    });
    renderShell(emptyState, "/app");

    // Connected provider + 0 characters lands on new-chat Step 1 (2 character presets);
    // General Assistant is directly reachable in 1 click from the pinned sidebar entry.
    await screen.findByTestId("new-chat-stage");
    expect(screen.queryByTestId("cold-start-stage")).toBeNull();
    expect(screen.getByTestId("new-chat-step-mode")).toBeTruthy();
    expect(screen.queryByTestId("new-chat-profile-general")).toBeNull();
    expect(screen.getByTestId("new-chat-profile-rp")).toBeTruthy();
    expect(screen.getByTestId("new-chat-profile-character_assistant")).toBeTruthy();

    fireEvent.click(screen.getByTestId("sidebar-general-entry-btn"));

    await screen.findByTestId("chat-stage");
    expect(emptyState.createdSessionPayloads).toEqual([
      { assistantProfile: "general" },
    ]);

    // General session is ready to send with character === null and lands in neutral sidebar group.
    expect(screen.getByTestId("chat-header-general-emblem")).toBeTruthy();
    expect(screen.getByTestId("chat-general-subtitle").textContent).toContain(
      "通用助手",
    );
    expect(screen.queryByTestId("chat-persona-trigger")).toBeNull();
    expect(screen.queryByTestId("chat-character-settings-btn")).toBeNull();
    expect(screen.queryByTestId("chat-character-avatar-btn")).toBeNull();
    expect(screen.queryByTestId("chat-retrieval-pill")).toBeNull();
    expect(screen.queryByTestId("voice-chip-dialogue")).toBeNull();
    expect(screen.queryByTestId("director-toggle-btn")).toBeNull();

    const textarea = screen.getByTestId("composer-textarea");
    fireEvent.change(textarea, { target: { value: "整理今天待办" } });
    expect(
      screen.getByTestId("composer-send-btn").getAttribute("aria-disabled"),
    ).not.toBe("true");

    const generalGroup = await screen.findByTestId("sidebar-group-general");
    const generalEntry = within(generalGroup).getByTestId("sidebar-general-entry-btn");
    expect(generalEntry.textContent).toContain("通用助手");
    expect(generalEntry.getAttribute("aria-current")).toBe("page");
    expect(generalEntry.getAttribute("aria-expanded")).toBeNull();
    expect(screen.queryByText("未命名角色")).toBeNull();

    cleanup();

    // With characters available: Step 1 highlights RP by default; picking character_assistant opens Step 2 gallery.
    const withCharState = createMockServer({
      characters: [CHAR_1],
      personas: [PERSONA_1],
      sessions: [],
    });
    renderShell(withCharState, "/app?view=new-chat");
    await screen.findByTestId("new-chat-step-mode");
    await waitFor(() => {
      expect(
        screen.getByTestId("new-chat-profile-rp").getAttribute("aria-pressed"),
      ).toBe("true");
    });

    fireEvent.click(screen.getByTestId("new-chat-profile-character_assistant"));
    expect(screen.getByTestId("new-chat-step-config")).toBeTruthy();
    expect(screen.getByTestId("new-chat-char-char_1")).toBeTruthy();
    // Always-visible search input even with <= 6 characters.
    expect(screen.getByTestId("new-chat-char-search")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "开场白 2" }));
    fireEvent.click(screen.getByTestId("start-new-chat-btn"));

    await screen.findByTestId("chat-stage");
    expect(withCharState.createdSessionPayloads).toEqual([
      {
        assistantProfile: "character_assistant",
        characterId: "char_1",
        greetingIndex: 1,
      },
    ]);
    expect(screen.getByTestId("chat-profile-badge").textContent).toBe(
      "角色助手",
    );
    expect(screen.getByTestId("chat-persona-trigger")).toBeTruthy();
    expect(screen.getByTestId("chat-character-settings-btn")).toBeTruthy();
    expect(screen.getByTestId("chat-character-avatar-btn")).toBeTruthy();
    expect(screen.getByTestId("chat-retrieval-pill")).toBeTruthy();
    expect(screen.queryByTestId("director-toggle-btn")).toBeNull();
  });

  it("groups neutral sessions separately from character assets, keeps legacy sessions as RP, and preserves literal macros on general", async () => {
    const generalSession: SessionSummaryDto = {
      id: "sess_gen_1",
      assistantProfile: "general",
      characterId: NEUTRAL_CHAR_ID,
      personaId: null,
      title: "通用助手",
      activeLeafId: "n_gen_1",
      samplingParams: { memoryExtractionEnabled: false },
      loopCount: 0,
      messageCount: 1,
      version: 1,
      createdAtMs: NOW - 10_000,
      updatedAtMs: NOW + 2_000,
    };
    const charAssistSession: SessionSummaryDto = {
      id: "sess_ca_1",
      assistantProfile: "character_assistant",
      characterId: CHAR_1.id,
      personaId: PERSONA_1.id,
      title: "排程协助",
      activeLeafId: null,
      samplingParams: {},
      loopCount: 0,
      messageCount: 0,
      version: 1,
      createdAtMs: NOW - 20_000,
      updatedAtMs: NOW + 1_000,
    };
    const legacyRpSession: SessionSummaryDto = {
      id: "sess_rp_legacy",
      // Intentionally omit assistantProfile to verify pre-0014 snapshot fallback to RP.
      characterId: CHAR_1.id,
      personaId: PERSONA_1.id,
      title: "林暮零",
      activeLeafId: null,
      samplingParams: {},
      loopCount: 0,
      messageCount: 0,
      version: 1,
      createdAtMs: NOW - 30_000,
      updatedAtMs: NOW,
    };

    const state = createMockServer({
      sessions: [generalSession, charAssistSession, legacyRpSession],
      details: {
        sess_gen_1: {
          session: generalSession,
          ancestry: [
            {
              id: "n_gen_1",
              sessionId: "sess_gen_1",
              parentId: null,
              role: "assistant",
              content: "模板占位符 {{char}} 与 {{user}} 应原样保留。",
              siblingIndex: 0,
              siblingCount: 1,
              siblingIds: ["n_gen_1"],
              greetingIndex: null,
              starred: false,
              metadata: {},
              episodeSummary: null,
              memoryExtractedAt: null,
              version: 1,
              createdAtMs: NOW - 5_000,
              updatedAtMs: NOW - 5_000,
            },
          ],
          activeWorldSnapshot: null,
          sleepPending: false,
          serverNowMs: NOW,
        },
      },
    });

    renderShell(state, "/app?view=chat&session=sess_gen_1");

    const row = await screen.findByTestId("turn-row-n_gen_1");
    expect(row.textContent).toContain("{{char}}");
    expect(row.textContent).toContain("{{user}}");

    // General turn overflow menu hides RP time-loop fork while keeping normal fork.
    fireEvent.click(within(row).getByRole("button", { name: "更多消息操作" }));
    expect(await screen.findByRole("menuitem", { name: /分叉新对话/ })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /从此轮轮回/ })).toBeNull();

    // Sidebar General Assistant is a single-line direct entry (no dropdown chevron or sub-list);
    // character group holds both RP & character_assistant.
    const generalGroup = screen.getByTestId("sidebar-group-general");
    const generalEntry = within(generalGroup).getByTestId("sidebar-general-entry-btn");
    expect(generalEntry.getAttribute("aria-current")).toBe("page");
    expect(generalEntry.getAttribute("aria-expanded")).toBeNull();
    expect(within(generalGroup).queryByTestId("session-item-sess_gen_1")).toBeNull();
    const charGroup = screen.getByTestId("sidebar-group-char_1");
    expect(within(charGroup).getByTestId("session-item-sess_ca_1").textContent).toContain(
      "助手",
    );
    expect(within(charGroup).getByTestId("session-item-sess_rp_legacy").textContent).toContain(
      "存档 1",
    );
    expect(screen.queryByText("未命名角色")).toBeNull();

    // Clicking top `+` opens Step 1 with the 2 character modes (General Assistant lives in the sidebar).
    fireEvent.click(screen.getByTestId("rail-new-chat-btn"));
    await screen.findByTestId("new-chat-step-mode");
    expect(screen.queryByTestId("new-chat-profile-general")).toBeNull();
    fireEvent.click(screen.getByTestId("new-chat-profile-character_assistant"));
    await screen.findByTestId("new-chat-step-config");
    expect(screen.getByTestId("new-chat-selected-profile-label").textContent).toBe(
      "角色助手",
    );
    // Clicking `重选类型` returns cleanly to Step 1 with character_assistant pressed.
    fireEvent.click(screen.getByTestId("new-chat-back-mode-btn"));
    expect(screen.getByTestId("new-chat-step-mode")).toBeTruthy();
    expect(
      screen
        .getByTestId("new-chat-profile-character_assistant")
        .getAttribute("aria-pressed"),
    ).toBe("true");

    // Neutral identity never shows up in CharacterGalleryView.
    fireEvent.click(screen.getByTestId("rail-tab-studio"));
    fireEvent.click(screen.getByTestId("studio-nav-characters"));
    await screen.findByTestId("character-gallery-view");
    expect(screen.getByTestId("char-card-char_1")).toBeTruthy();
    expect(screen.queryByTestId(`char-card-${NEUTRAL_CHAR_ID}`)).toBeNull();

    // CommandPalette lists general & character_assistant sessions properly.
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const palette = await screen.findByTestId("command-palette");
    fireEvent.change(screen.getByTestId("command-palette-input"), {
      target: { value: "通用助手" },
    });
    expect(within(palette).getByText(/通用助手 · 对话 1/)).toBeTruthy();
  });

  it("inherits the clock in general sessions and isolates local opt-outs without character policy fetches or cross-session leakage", async () => {
    const gen1: SessionSummaryDto = {
      id: "sess_gen_1",
      assistantProfile: "general",
      characterId: NEUTRAL_CHAR_ID,
      personaId: null,
      title: "通用一号",
      activeLeafId: null,
      samplingParams: { memoryExtractionEnabled: false },
      loopCount: 0,
      messageCount: 0,
      version: 1,
      createdAtMs: NOW - 2_000,
      updatedAtMs: NOW + 2_000,
    };
    const gen2: SessionSummaryDto = {
      ...gen1,
      id: "sess_gen_2",
      title: "通用二号",
      createdAtMs: NOW - 1_000,
      updatedAtMs: NOW + 1_000,
    };

    const state = createMockServer({ sessions: [gen1, gen2] });
    renderShell(state, "/app?view=chat&session=sess_gen_1");
    await screen.findByTestId("chat-stage");

    // Open composer tools menu on general session 1: knowledge tools hidden, datetime inherited.
    const toolsBtn = await screen.findByTestId("composer-tools-btn");
    // General assistant hides RP/character-oriented 帮写 (impersonate) button once session loads.
    expect(screen.queryByTestId("assist-btn")).toBeNull();
    fireEvent.click(toolsBtn);
    await screen.findByTestId("session-tool-row-builtin.datetime");
    expect(screen.queryByTestId("session-tool-row-knowledge.read_entry")).toBeNull();
    expect(
      screen.queryByTestId("session-tool-row-knowledge.search_archive"),
    ).toBeNull();
    expect(screen.getByTestId("session-tool-choice-builtin.datetime-inherit")).toBeTruthy();
    expect(screen.getByTestId("session-tool-status-builtin.datetime").textContent).toContain("继承");
    expect(state.patchedToolPolicyPayloads).toEqual([]);
    fireEvent.click(screen.getByTestId("session-tool-datetime-test-btn"));
    expect(
      (await screen.findByTestId("session-tool-datetime-result")).textContent,
    ).toContain("2026-12-12T08:30:00.000Z");
    expect(state.dateTimeTestCount).toBe(1);

    fireEvent.click(screen.getByTestId("session-tool-choice-builtin.datetime-disabled"));
    await waitFor(() => expect(state.patchedToolPolicyPayloads).toEqual([{
      id: "sess_gen_1",
      body: { expectedVersion: 0, changes: [{ toolId: "builtin.datetime", choice: "disabled" }] },
    }]));
    await waitFor(() => expect(screen.getByTestId("session-tool-datetime-test-btn").getAttribute("aria-disabled")).toBe("true"));

    // The second general session still inherits the global setting.
    cleanup();
    renderShell(state, "/app?view=chat&session=sess_gen_2");
    await waitFor(() => {
      expect(
        screen.getByRole("heading", { level: 1 }).textContent,
      ).toContain("通用二号");
    });
    fireEvent.click(screen.getByTestId("composer-tools-btn"));
    await screen.findByTestId("session-tool-row-builtin.datetime");
    expect(
      screen.getByTestId("session-tool-status-builtin.datetime").textContent,
    ).toContain("继承");
    expect(screen.queryByTestId("session-tool-datetime-result")).toBeNull();
    expect(state.characterPolicyRequests).toHaveLength(0);
  });

  it("adapts ContextParamsView, MemoryStage/MemoryEditView, and Persona views per preset without mid-session switching", async () => {
    const genSession: SessionSummaryDto = {
      id: "sess_gen_ctx",
      assistantProfile: "general",
      characterId: NEUTRAL_CHAR_ID,
      personaId: null,
      title: "方案评审",
      activeLeafId: null,
      samplingParams: { memoryExtractionEnabled: false },
      loopCount: 0,
      messageCount: 1,
      version: 2,
      createdAtMs: NOW,
      updatedAtMs: NOW,
    };
    const charAssistSession: SessionSummaryDto = {
      id: "sess_ca_ctx",
      assistantProfile: "character_assistant",
      characterId: CHAR_1.id,
      personaId: PERSONA_1.id,
      title: "星图校对",
      activeLeafId: null,
      samplingParams: {},
      loopCount: 0,
      messageCount: 1,
      version: 1,
      createdAtMs: NOW - 1_000,
      updatedAtMs: NOW - 1_000,
    };

    const state = createMockServer({
      sessions: [genSession, charAssistSession],
    });
    renderShell(state, "/app?view=context&tab=params&session=sess_gen_ctx");

    // 1. General ContextParamsView: read-only preset, no retrieval/RP controls, memory extraction defaults OFF and saves cleanly.
    const profileBanner = await screen.findByTestId("context-profile-readonly");
    expect(profileBanner.textContent).toContain("通用助手");
    expect(profileBanner.textContent).toContain("不支持在对话中途切换");
    expect(screen.queryByTestId("param-select-toolRetrievalArm")).toBeNull();
    expect(screen.queryByTestId("param-textarea-directorsNote")).toBeNull();

    const memSwitch = screen.getByTestId("param-switch-memoryExtraction");
    expect(memSwitch.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(memSwitch);
    expect(memSwitch.getAttribute("aria-checked")).toBe("true");

    // Switch to budget & preview tabs and verify general-specific layout while preserving dirty draft across tabs.
    fireEvent.click(screen.getByTestId("context-tab-budget"));
    expect(await screen.findByTestId("context-general-memory-card")).toBeTruthy();
    expect(screen.queryByTestId("dual-pool-budget-bar")).toBeNull();
    expect(screen.queryByTestId("context-lore-prefs-section")).toBeNull();

    fireEvent.click(screen.getByTestId("context-tab-preview"));
    const hits = await screen.findByTestId("context-hit-breakdown");
    expect(hits.textContent).toContain("本会话召回记忆");
    expect(hits.textContent).not.toContain("世界书词条");

    fireEvent.click(screen.getByTestId("context-tab-params"));
    expect(
      screen.getByTestId("param-switch-memoryExtraction").getAttribute("aria-checked"),
    ).toBe("true");
    fireEvent.click(
      within(screen.getByTestId("dirty-save-bar")).getByRole("button", {
        name: /保存/,
      }),
    );
    await waitFor(() => {
      expect(state.patchedSessionPayloads).toEqual([
        {
          id: "sess_gen_ctx",
          body: {
            samplingParams: { memoryExtractionEnabled: true },
            expectedVersion: 2,
          },
        },
      ]);
    });

    // 2. General MemoryEditView hides global/loop switches and sends isGlobal: false, isLoopCarryover: false.
    fireEvent.click(screen.getByTestId("studio-nav-memory"));
    await screen.findByTestId("memory-stage");
    fireEvent.click(screen.getByTestId("memory-tab-ledger"));
    fireEvent.click(screen.getByTestId("memory-create-btn"));
    await screen.findByTestId("memory-edit-view");
    expect(screen.getByTestId("memory-general-scope-note")).toBeTruthy();
    expect(screen.queryByTestId("memory-edit-global")).toBeNull();
    expect(screen.queryByTestId("memory-edit-loop")).toBeNull();

    fireEvent.change(screen.getByTestId("memory-edit-content"), {
      target: { value: "用户偏好简洁要点输出" },
    });
    fireEvent.click(
      within(screen.getByTestId("dirty-save-bar")).getByRole("button", {
        name: /保存/,
      }),
    );
    await waitFor(() => {
      expect(state.createdMemoryPayloads).toHaveLength(1);
    });
    expect(state.createdMemoryPayloads[0]?.body).toMatchObject({
      content: "用户偏好简洁要点输出",
      isGlobal: false,
      isLoopCarryover: false,
    });

    // 3. Persona view on general session never exposes bind-to-session actions.
    fireEvent.click(screen.getByTestId("studio-nav-personas"));
    const personaList = await screen.findByTestId("persona-list-view");
    expect(personaList.getAttribute("data-pick-mode")).toBe("false");
    fireEvent.click(screen.getByTestId("persona-open-per_1"));
    await screen.findByTestId("persona-edit-view");
    expect(screen.queryByTestId("persona-bind-session-btn")).toBeNull();

    // 4. Character Assistant ContextParamsView keeps retrieval arm & dual-pool budget while hiding RP director's note.
    fireEvent.click(screen.getByTestId("rail-tab-chats"));
    fireEvent.click(screen.getByTestId("session-item-sess_ca_ctx"));
    await screen.findByTestId("chat-stage");
    fireEvent.click(screen.getByTestId("chat-context-btn"));
    await screen.findByTestId("context-params-view");
    expect(screen.getByTestId("context-profile-readonly").textContent).toContain(
      "角色助手",
    );
    expect(screen.getByTestId("param-select-toolRetrievalArm")).toBeTruthy();
    expect(screen.queryByTestId("param-textarea-directorsNote")).toBeNull();
    fireEvent.click(screen.getByTestId("context-tab-budget"));
    expect(await screen.findByTestId("dual-pool-budget-bar")).toBeTruthy();
  });

  it("shows general-session memory notice and persona pick guard, and leaks zero internal preset identifiers in UI copy", async () => {
    const genSession: SessionSummaryDto = {
      id: "sess_gen_guard",
      assistantProfile: "general",
      characterId: NEUTRAL_CHAR_ID,
      personaId: null,
      title: "通用草稿",
      activeLeafId: null,
      samplingParams: { memoryExtractionEnabled: false },
      loopCount: 0,
      messageCount: 0,
      version: 1,
      createdAtMs: NOW,
      updatedAtMs: NOW,
    };

    const state = createMockServer({ sessions: [genSession] });
    const { container, router } = renderShell(
      state,
      "/app?view=memory&tab=ledger&session=sess_gen_guard",
    );

    const banner = await screen.findByTestId("general-memory-disabled-banner");
    expect(banner.textContent).toContain("默认未开启记忆提取与召回");
    fireEvent.click(screen.getByTestId("general-memory-open-context-btn"));
    await screen.findByTestId("context-params-view");
    expect(router.state.location.searchStr).toContain("view=context");

    // Deep-linking to persona picker (?view=personas&pick=1) on a general session disables pick mode cleanly.
    cleanup();
    const { container: pickContainer } = renderShell(
      state,
      "/app?view=personas&pick=1&session=sess_gen_guard",
    );
    const notice = await screen.findByTestId("persona-general-notice");
    expect(notice.textContent).toContain("通用助手对话不使用扮演人设");
    expect(
      screen.getByTestId("persona-list-view").getAttribute("data-pick-mode"),
    ).toBe("false");

    const combinedText = `${container.textContent ?? ""} ${pickContainer.textContent ?? ""}`;
    for (const rawId of [
      "character_assistant",
      "assistantProfile",
      "retrieval_arm",
      "session_disabled",
      "is_neutral",
    ]) {
      expect(combinedText).not.toContain(rawId);
    }
  });
});
