import {
  type ApprovalMode,
  type AssistantProfile,
  type BootstrapResponse,
  type CharacterDto,
  type MessageNodeDto,
  type SessionDetailDto,
  type SessionMemoriesResponse,
  type ToolCatalogResponse,
  type ToolChoice,
  type ToolDefinition,
  type ToolPolicyEntry,
  type ToolPolicyResponse,
  ToolPolicyResponseSchema,
  UpdateSessionToolPolicyInputSchema,
  type UserPersonaDto,
} from "@parallax/shared";
import {
  buildAuthorizedActionScopeSummary,
} from "../tools/approvalModePresentation.ts";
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
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatStage, type ChatStageProps } from "../chat/ChatStage.tsx";
import { InlineApprovalCard } from "../chat/tools/InlineApprovalCard.tsx";
import {
  bindTurnBucketTurnId,
  createEmptyTurnExecutionBucket,
  mergeExecutionRecord,
  selectOrderedExecutions,
  settleActiveExecutionsOnDisconnect,
} from "../hooks/streamExecutionState.ts";
import {
  type SessionStreamEntry,
  useSessionStreamMap,
} from "../hooks/useSessionStreamMap.ts";
import { parseWorkspaceSearch } from "../navigation.ts";
import { ActionTooltipProvider } from "../shared/ActionTooltip.tsx";
import { AppToastProvider } from "../shared/AppToastProvider.tsx";
import { WorkspaceShell } from "../shell/WorkspaceShell.tsx";

const NOW = 1_767_268_800_000;
const FP_CLOCK = "1".repeat(64);
const FP_READ = "2".repeat(64);
const FP_SEARCH = "3".repeat(64);
const encoder = new TextEncoder();

function assertValidSchema<T>(
  schema: {
    readonly "~standard": {
      readonly validate: (
        value: unknown,
      ) => { readonly value: T } | { readonly issues: readonly unknown[] } | Promise<unknown>;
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
    pushFrame(frame: unknown) {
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

function makeCatalog(): ToolDefinition[] {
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
      modelAvailable: false,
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
  description: "",
  isDefault: true,
  version: 1,
  createdAtMs: NOW,
  updatedAtMs: NOW,
};

interface SessionPolicyState {
  profile: AssistantProfile;
  characterId: string;
  title: string;
  approvalMode: ApprovalMode;
  branchConfirmationRequired: boolean;
  version: number;
  choices: Map<string, ToolChoice>;
  nodes: MessageNodeDto[];
  activeLeafId: string | null;
}

class ApprovalModeBackend {
  catalog = makeCatalog();
  globalClockEnabled = false;
  char1ClockEnabled = false;
  sessions = new Map<string, SessionPolicyState>();
  recordedPatches: Array<{ readonly sessionId: string; readonly body: unknown }> = [];
  characterPolicyRequests: string[] = [];
  nextSessionConflictFor: string | null = null;
  onNextSessionConflict?: () => void;
  delayNextPatchMs = 0;
  private forkCounter = 0;

  constructor() {
    this.sessions.set("sess_rp", {
      profile: "character_assistant",
      characterId: CHAR_1.id,
      title: "观星台夜谈",
      approvalMode: "ask",
      branchConfirmationRequired: false,
      version: 0,
      choices: new Map(),
      activeLeafId: "n_rp_2",
      nodes: [
        {
          id: "n_rp_1",
          sessionId: "sess_rp",
          parentId: null,
          role: "assistant",
          content: "「夜潮快涨了。」",
          siblingIndex: 0,
          siblingCount: 2,
          siblingIds: ["n_rp_1", "n_rp_1b"],
          greetingIndex: 0,
          starred: false,
          metadata: {},
          episodeSummary: null,
          memoryExtractedAt: null,
          version: 1,
          createdAtMs: NOW - 20_000,
          updatedAtMs: NOW - 20_000,
        },
        {
          id: "n_rp_2",
          sessionId: "sess_rp",
          parentId: "n_rp_1",
          role: "assistant",
          content: "她推开观测窗。",
          siblingIndex: 1,
          siblingCount: 2,
          siblingIds: ["n_rp_2a", "n_rp_2"],
          greetingIndex: null,
          starred: false,
          metadata: {},
          episodeSummary: null,
          memoryExtractedAt: null,
          version: 1,
          createdAtMs: NOW - 10_000,
          updatedAtMs: NOW - 10_000,
        },
      ],
    });

    this.sessions.set("sess_other", {
      profile: "character_assistant",
      characterId: CHAR_1.id,
      title: "钟楼归档",
      approvalMode: "ask",
      branchConfirmationRequired: false,
      version: 0,
      choices: new Map(),
      activeLeafId: "n_other_1",
      nodes: [
        {
          id: "n_other_1",
          sessionId: "sess_other",
          parentId: null,
          role: "assistant",
          content: "「另一条存档线。」",
          siblingIndex: 0,
          siblingCount: 1,
          siblingIds: ["n_other_1"],
          greetingIndex: 0,
          starred: false,
          metadata: {},
          episodeSummary: null,
          memoryExtractedAt: null,
          version: 1,
          createdAtMs: NOW - 5_000,
          updatedAtMs: NOW - 5_000,
        },
      ],
    });

    this.sessions.set("sess_gen", {
      profile: "general",
      characterId: "char_neutral_internal",
      title: "日常问答",
      approvalMode: "ask",
      branchConfirmationRequired: false,
      version: 0,
      choices: new Map(),
      activeLeafId: null,
      nodes: [],
    });
  }

  getSessionPolicy(sessionId: string): ToolPolicyResponse {
    const sess = this.sessions.get(sessionId);
    if (!sess) {
      throw new Error(`Missing session ${sessionId}`);
    }
    const isGeneral = sess.profile === "general";
    const tools: ToolPolicyEntry[] = this.catalog.map((def) => {
      const choice = sess.choices.get(def.toolId) ?? "inherit";
      const isKnowledge = def.category === "knowledge";
      if (isKnowledge) {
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
        const effective = choice !== "disabled";
        return {
          toolId: def.toolId,
          fingerprint: def.fingerprint,
          choice,
          effective,
          modelAvailable: effective,
          reason: effective ? null : "session_disabled",
        };
      }
      // builtin.datetime (action)
      if (!this.globalClockEnabled) {
        return {
          toolId: def.toolId,
          fingerprint: def.fingerprint,
          choice,
          effective: false,
          modelAvailable: false,
          reason: "global_disabled",
        };
      }
      if (!isGeneral && !this.char1ClockEnabled) {
        return {
          toolId: def.toolId,
          fingerprint: def.fingerprint,
          choice,
          effective: false,
          modelAvailable: false,
          reason: "character_disabled",
        };
      }
      const effective = isGeneral
        ? choice === "enabled"
        : choice !== "disabled";
      return {
        toolId: def.toolId,
        fingerprint: def.fingerprint,
        choice,
        effective,
        modelAvailable: false,
        reason: effective ? "manual_only" : "session_disabled",
      };
    });

    const response: ToolPolicyResponse = {
      scope: "session",
      approvalMode: sess.approvalMode,
      branchConfirmationRequired: sess.branchConfirmationRequired,
      ownerId: sessionId,
      version: sess.version,
      tools,
      serverNowMs: NOW,
    };
    return assertValidSchema(ToolPolicyResponseSchema, response);
  }

  makeSessionSummary(sessionId: string) {
    const sess = this.sessions.get(sessionId)!;
    return {
      id: sessionId,
      characterId: sess.characterId,
      assistantProfile: sess.profile,
      personaId: sess.profile === "general" ? null : PERSONA_1.id,
      title: sess.title,
      activeLeafId: sess.activeLeafId,
      samplingParams:
        sess.profile === "general"
          ? { memoryExtractionEnabled: false }
          : { toolRetrievalArm: "catalog_plus_search" as const },
      loopCount: 0,
      messageCount: sess.nodes.length,
      version: 1,
      createdAtMs: NOW,
      updatedAtMs: NOW,
    };
  }

  makeSessionDetail(sessionId: string): SessionDetailDto {
    const sess = this.sessions.get(sessionId)!;
    return {
      session: this.makeSessionSummary(sessionId),
      ancestry: sess.nodes,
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
      sessions: Array.from(this.sessions.keys(), (id) =>
        this.makeSessionSummary(id),
      ),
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
        const res: ToolCatalogResponse = {
          tools: this.catalog,
          serverNowMs: NOW,
        };
        return Response.json(res);
      }

      const charPolicyMatch = /^\/api\/characters\/([^/]+)\/tool-policy$/.exec(
        pathname,
      );
      if (charPolicyMatch) {
        this.characterPolicyRequests.push(decodeURIComponent(charPolicyMatch[1]!));
        return new Response("Not Found", { status: 404 });
      }

      const sessPolicyMatch = /^\/api\/sessions\/([^/]+)\/tool-policy$/.exec(
        pathname,
      );
      if (sessPolicyMatch) {
        const sessId = decodeURIComponent(sessPolicyMatch[1]!);
        if (!this.sessions.has(sessId)) {
          return Response.json(
            {
              error: {
                code: "SESSION_NOT_FOUND",
                message: "Session not found.",
                requestId: "req_404",
              },
              serverNowMs: NOW,
            },
            { status: 404 },
          );
        }
        if (method === "GET") {
          return Response.json(this.getSessionPolicy(sessId));
        }
        if (method === "PATCH") {
          if (this.delayNextPatchMs > 0) {
            const ms = this.delayNextPatchMs;
            this.delayNextPatchMs = 0;
            await new Promise((r) => setTimeout(r, ms));
          }
          const rawBody: unknown = JSON.parse(String(init?.body ?? "{}"));
          this.recordedPatches.push({ sessionId: sessId, body: rawBody });
          const parsed = assertValidSchema(
            UpdateSessionToolPolicyInputSchema,
            rawBody,
          );
          const sess = this.sessions.get(sessId)!;

          if (this.nextSessionConflictFor === sessId) {
            this.nextSessionConflictFor = null;
            sess.version += 1;
            this.onNextSessionConflict?.();
            this.onNextSessionConflict = undefined;
            return Response.json(
              {
                error: {
                  code: "TOOL_POLICY_VERSION_CONFLICT",
                  message: "Tool policy has changed. Refresh and retry.",
                  requestId: "req_412",
                },
                serverNowMs: NOW,
              },
              { status: 412 },
            );
          }

          if (parsed.expectedVersion !== sess.version) {
            return Response.json(
              {
                error: {
                  code: "TOOL_POLICY_VERSION_CONFLICT",
                  message: "Tool policy has changed. Refresh and retry.",
                  requestId: "req_412_ver",
                },
                serverNowMs: NOW,
              },
              { status: 412 },
            );
          }

          if ("approvalMode" in parsed) {
            sess.approvalMode = parsed.approvalMode;
            sess.version += 1;
            return Response.json(this.getSessionPolicy(sessId));
          }

          for (const change of parsed.changes) {
            sess.choices.set(change.toolId, change.choice);
          }
          sess.version += 1;
          return Response.json(this.getSessionPolicy(sessId));
        }
      }

      const selectBranchMatch = /^\/api\/sessions\/([^/]+)\/select-branch$/.exec(
        pathname,
      );
      if (selectBranchMatch && method === "POST") {
        const sessId = decodeURIComponent(selectBranchMatch[1]!);
        const sess = this.sessions.get(sessId)!;
        sess.branchConfirmationRequired = true;
        return Response.json(this.makeSessionDetail(sessId));
      }

      const forkMatch = /^\/api\/sessions\/([^/]+)\/fork$/.exec(pathname);
      if (forkMatch && method === "POST") {
        const parentId = decodeURIComponent(forkMatch[1]!);
        const parent = this.sessions.get(parentId)!;
        this.forkCounter += 1;
        const childId = `sess_fork_${String(this.forkCounter)}`;
        this.sessions.set(childId, {
          profile: parent.profile,
          characterId: parent.characterId,
          title: `${parent.title} (分支)`,
          approvalMode: "ask",
          branchConfirmationRequired: false,
          version: 0,
          choices: new Map([["builtin.datetime", "disabled"]]),
          activeLeafId: parent.nodes[0]?.id ?? null,
          nodes: parent.nodes.slice(0, 1).map((n) => ({
            ...n,
            sessionId: childId,
          })),
        });
        return Response.json(this.makeSessionDetail(childId), { status: 201 });
      }

      const memMatch = /^\/api\/sessions\/([^/]+)\/memories$/.exec(pathname);
      if (memMatch && method === "GET") {
        return Response.json(emptyMemories);
      }

      const sessMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
      if (sessMatch && method === "GET") {
        const sessId = decodeURIComponent(sessMatch[1]!);
        return Response.json(this.makeSessionDetail(sessId));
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

describe("P3 R-F · Stream state consolidation by (sessionId, turnId, executionId) & separated InlineApprovalCard", () => {
  it("scopes execution records by session/turn/executionId, rejects stale or regressive patches, tracks pendingApprovalSessionIds, and settles active executions on disconnect", async () => {
    // 1. Pure reducer invariants
    let bucket = createEmptyTurnExecutionBucket("sess_a", null, NOW);
    bucket = mergeExecutionRecord(
      bucket,
      {
        executionId: "exec_1",
        sessionId: "sess_a",
        toolId: "builtin.datetime",
        toolDisplayName: "当前日期和时间",
        targetSummary: "读取当前 UTC 时间",
        effects: ["read"],
        status: "pending_approval",
        version: 1,
        approvalId: "appr_1",
        expiresAtMs: NOW + 30_000,
      },
      NOW,
    );
    bucket = bindTurnBucketTurnId(bucket, "turn_1");
    expect(bucket.turnId).toBe("turn_1");
    expect(bucket.executionsById.exec_1?.turnId).toBe("turn_1");

    // Cross-session and stale-turn updates are ignored.
    const unchangedCross = mergeExecutionRecord(bucket, {
      executionId: "exec_1",
      sessionId: "sess_b",
      turnId: "turn_1",
      status: "running",
      version: 99,
    });
    expect(unchangedCross).toBe(bucket);

    const unchangedStaleTurn = mergeExecutionRecord(bucket, {
      executionId: "exec_1",
      sessionId: "sess_a",
      turnId: "turn_old",
      status: "running",
      version: 99,
    });
    expect(unchangedStaleTurn).toBe(bucket);

    // Advance exec_1 to running (v2) then reject lower version & same-version regression.
    bucket = mergeExecutionRecord(bucket, {
      executionId: "exec_1",
      sessionId: "sess_a",
      turnId: "turn_1",
      status: "running",
      version: 2,
    });
    expect(
      mergeExecutionRecord(bucket, {
        executionId: "exec_1",
        sessionId: "sess_a",
        turnId: "turn_1",
        status: "pending_approval",
        version: 1,
      }),
    ).toBe(bucket);
    expect(
      mergeExecutionRecord(bucket, {
        executionId: "exec_1",
        sessionId: "sess_a",
        turnId: "turn_1",
        status: "pending_approval",
        version: 2,
      }),
    ).toBe(bucket);

    // Add exec_2 (pending_approval) and exec_3 (succeeded), then simulate disconnect settlement.
    bucket = mergeExecutionRecord(bucket, {
      executionId: "exec_2",
      sessionId: "sess_a",
      turnId: "turn_1",
      toolDisplayName: "示例写入",
      effects: ["write"],
      status: "pending_approval",
      version: 1,
      approvalId: "appr_2",
    });
    bucket = mergeExecutionRecord(bucket, {
      executionId: "exec_3",
      sessionId: "sess_a",
      turnId: "turn_1",
      toolDisplayName: "已完成只读",
      effects: ["read"],
      status: "succeeded",
      version: 3,
    });
    const settled = settleActiveExecutionsOnDisconnect(bucket, NOW + 5_000);
    expect(settled.executionsById.exec_1?.status).toBe("unknown");
    expect(settled.executionsById.exec_2?.status).toBe("cancelled");
    expect(settled.executionsById.exec_3?.status).toBe("succeeded");
    expect(selectOrderedExecutions(settled).map((r) => r.executionId)).toEqual([
      "exec_1",
      "exec_2",
      "exec_3",
    ]);

    // 2. Hook integration with useSessionStreamMap
    const controlled = createControlledSseResponse();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/turns")) {
        return controlled.response;
      }
      if (url.endsWith("/stop")) {
        return Response.json({ stopped: true, serverNowMs: NOW });
      }
      return new Response("Not Found", { status: 404 });
    });

    const { result } = renderHook(() => useSessionStreamMap());
    let streamPromise!: ReturnType<typeof result.current.startStream>;
    await act(async () => {
      streamPromise = result.current.startStream({
        sessionId: "sess_exec",
        kind: "turn",
        url: "/api/sessions/sess_exec/turns",
        body: { content: "查一下时间" },
      });
      await Promise.resolve();
    });

    await act(async () => {
      controlled.pushFrame({
        type: "meta",
        turnId: "turn_exec_1",
        userNodeId: "u_exec_1",
        assistantNodeId: "pending_exec_1",
        serverNowMs: NOW,
      });
      await new Promise((r) => setTimeout(r, 15));
    });

    act(() => {
      const applied = result.current.reconcileSessionExecution("sess_exec", {
        executionId: "exec_live_1",
        sessionId: "sess_exec",
        turnId: "turn_exec_1",
        toolDisplayName: "当前日期和时间",
        targetSummary: "读取当前 UTC 时间",
        effects: ["read"],
        status: "pending_approval",
        version: 1,
        approvalId: "appr_live_1",
        expiresAtMs: Date.now() + 20_000,
      });
      expect(applied).toBe(true);
    });
    expect(result.current.pendingApprovalSessionIds.has("sess_exec")).toBe(true);

    // Stopping stream settles pending_approval -> cancelled and retains the aborted overlay.
    await act(async () => {
      result.current.stopStream("sess_exec", true);
      controlled.close();
      await streamPromise;
    });

    expect(result.current.pendingApprovalSessionIds.has("sess_exec")).toBe(false);
    const aborted = result.current.streamMap.get("sess_exec");
    expect(aborted?.status).toBe("aborted");
    expect(aborted?.executions?.executionsById.exec_live_1?.status).toBe(
      "cancelled",
    );
  });

  it("renders InlineApprovalCard cleanly with calibrated countdown, double-click lock, unknown-outcome notice, and zero fabricated buttons when not pending", () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    const now = Date.now();

    const { rerender } = render(
      <InlineApprovalCard
        record={{
          executionId: "exec_card_1",
          sessionId: "sess_1",
          turnId: "turn_1",
          callId: "call_1",
          toolId: "builtin.datetime",
          toolDisplayName: "当前日期和时间",
          targetSummary: "读取本机当前时间",
          effects: ["read", "external"],
          status: "pending_approval",
          version: 1,
          approvalId: "appr_1",
          expiresAtMs: now + 15_000,
          summary: null,
          reason: null,
          updatedAtMs: now,
        }}
        serverOffsetMs={-10_000}
        onApprove={onApprove}
        onDeny={onDeny}
      />,
    );

    const card = screen.getByTestId("inline-execution-card-exec_card_1");
    expect(card.textContent).toContain("当前日期和时间");
    expect(card.textContent).toContain("等待批准");
    expect(card.textContent).toContain("只读 / 外部通信");
    expect(
      screen.getByTestId("inline-execution-countdown-exec_card_1").textContent,
    ).toMatch(/^剩余 \d+ 秒$/);

    fireEvent.click(screen.getByTestId("inline-approval-approve-exec_card_1"));
    expect(onApprove).toHaveBeenCalledTimes(1);

    // When status becomes unknown, approval buttons disappear and unverified warning shows.
    rerender(
      <InlineApprovalCard
        record={{
          executionId: "exec_card_1",
          sessionId: "sess_1",
          turnId: "turn_1",
          callId: "call_1",
          toolId: "builtin.datetime",
          toolDisplayName: "当前日期和时间",
          targetSummary: "读取本机当前时间",
          effects: ["write"],
          status: "unknown",
          version: 2,
          approvalId: "appr_1",
          expiresAtMs: null,
          summary: null,
          reason: "连接已中断，实际执行结果待核实",
          updatedAtMs: now,
        }}
        serverOffsetMs={0}
        onApprove={onApprove}
        onDeny={onDeny}
      />,
    );

    expect(screen.queryByTestId("inline-approval-approve-exec_card_1")).toBeNull();
    expect(screen.queryByTestId("inline-approval-deny-exec_card_1")).toBeNull();
    expect(
      screen.getByTestId("inline-execution-card-exec_card_1").textContent,
    ).toContain("结果待核实");
    expect(
      screen.getByTestId("inline-execution-card-exec_card_1").textContent,
    ).toContain("不会自动重放");

    // ChatStage composes TurnExecutionList purely from streamEntry.executions (0 nodes when empty).
    const baseStream: SessionStreamEntry = {
      sessionId: "s_1",
      kind: "turn",
      status: "streaming",
      turnId: "turn_1",
      userNodeId: "u_1",
      assistantNodeId: "pending_1",
      targetNodeId: null,
      optimisticUserText: "请执行",
      thinking: "",
      content: "",
      sceneBrief: null,
      usedPrewarmedBrief: false,
      activeToolLabel: null,
      executions: mergeExecutionRecord(
        createEmptyTurnExecutionBucket("s_1", "turn_1", NOW),
        {
          executionId: "exec_stage_1",
          sessionId: "s_1",
          turnId: "turn_1",
          toolDisplayName: "当前日期和时间",
          targetSummary: "读取当前时间",
          effects: ["read"],
          status: "running",
          version: 2,
        },
        NOW,
      ),
      startedAtMs: NOW,
    };

    const props: ChatStageProps = {
      sessionId: "s_1",
      sessionDetail: {
        session: {
          id: "s_1",
          characterId: CHAR_1.id,
          personaId: PERSONA_1.id,
          title: "测试对话",
          activeLeafId: null,
          samplingParams: {},
          loopCount: 0,
          messageCount: 0,
          version: 1,
          createdAtMs: NOW,
          updatedAtMs: NOW,
        },
        ancestry: [],
        activeWorldSnapshot: null,
        sleepPending: false,
        serverNowMs: NOW,
      },
      isInitialLoading: false,
      isError: false,
      onRetryLoad: vi.fn(),
      character: CHAR_1,
      persona: PERSONA_1,
      hasConnectedProvider: true,
      memories: [],
      pendingExtractionCount: 0,
      serverOffsetMs: 0,
      streamEntry: baseStream,
      isAssistStreaming: false,
      showMarginNotes: false,
      onToggleMarginNotes: vi.fn(),
      flashNodeId: null,
      onOpenContext: vi.fn(),
      onOpenPersonaPicker: vi.fn(),
      onSendTurn: vi.fn(async () => ({ ok: true })),
      onStopTurn: vi.fn(),
      onStartAssist: vi.fn(async () => ({ ok: true, text: "" })),
      onStopAssist: vi.fn(),
      onSwipeNode: vi.fn(),
      onContinueNode: vi.fn(),
      onEditNode: vi.fn(async () => true),
      onToggleStar: vi.fn(),
      onSelectBranch: vi.fn(),
      onSwitchGreeting: vi.fn(),
      onForkFromNode: vi.fn(),
      onLoopForkFromNode: vi.fn(async () => true),
      onDeleteSubtree: vi.fn(async () => true),
      onDismissAborted: vi.fn(),
    };

    render(
      <AppToastProvider>
        <ActionTooltipProvider>
          <ChatStage {...props} />
        </ActionTooltipProvider>
      </AppToastProvider>,
    );

    expect(screen.getByTestId("turn-execution-list")).toBeTruthy();
    expect(
      screen.getByTestId("inline-execution-card-exec_stage_1").textContent,
    ).toContain("执行中");
  });
});

describe("P3 B (Part 1) · Session Approval Mode Menu, Auto Confirmation & Persistent Indicator", () => {
  it("defaults to ask, switches ask -> smart without enabling tools, requires 4-point confirmation for auto, and keeps per-tool approval absent", async () => {
    const backend = new ApprovalModeBackend();
    backend.installFetchMock();

    renderWorkspace("/app?view=chat&session=sess_rp");
    await screen.findByTestId("chat-stage");

    // Default mode is "请求批准" with no persistent auto banner.
    const modeBtn = await screen.findByTestId("composer-approval-mode-btn");
    expect(modeBtn.textContent).toContain("请求批准");
    expect(screen.queryByTestId("approval-auto-banner")).toBeNull();

    // Open mode popover and verify all 3 modes & asking-condition copy.
    fireEvent.click(modeBtn);
    const popover = await screen.findByTestId("session-approval-mode-popover");
    expect(popover.textContent).toContain("请求批准");
    expect(popover.textContent).toContain("角色每次采取行动前都询问我。");
    expect(popover.textContent).toContain("自动批准");
    expect(popover.textContent).toContain(
      "安全的只读操作自动通过，其他操作先询问我。",
    );
    expect(popover.textContent).toContain("完全访问");
    expect(popover.textContent).toContain(
      "角色可在已授权范围内自动修改文件、启动程序或使用付费服务。",
    );
    // No per-tool approval overrides inside the mode menu.
    expect(popover.textContent).not.toContain("当前日期和时间");

    // Switch ask -> smart.
    fireEvent.click(screen.getByTestId("approval-mode-option-smart"));
    await waitFor(() => {
      expect(
        screen.getByTestId("composer-approval-mode-btn").textContent,
      ).toContain("自动批准");
    });
    expect(backend.recordedPatches).toEqual([
      {
        sessionId: "sess_rp",
        body: { expectedVersion: 0, approvalMode: "smart" },
      },
    ]);
    // Switching mode never enables tools.
    expect(
      backend.getSessionPolicy("sess_rp").tools.find(
        (t) => t.toolId === "builtin.datetime",
      )?.effective,
    ).toBe(false);

    // Click "完全访问" -> opens confirmation dialog without sending any PATCH yet.
    fireEvent.click(screen.getByTestId("composer-approval-mode-btn"));
    await screen.findByTestId("session-approval-mode-popover");
    fireEvent.click(screen.getByTestId("approval-mode-option-auto"));
    const dialog = await screen.findByTestId("confirm-auto-mode-dialog");
    expect(backend.recordedPatches).toHaveLength(1);

    // Dialog discloses all 4 mandatory points: scope, persistence, cost, real-world impact.
    expect(dialog.textContent).toContain("授权范围");
    expect(dialog.textContent).toContain("尚未授权任何行动工具");
    expect(dialog.textContent).toContain("会话持久性");
    expect(dialog.textContent).toContain("重启应用后仍会保持");
    expect(dialog.textContent).toContain("可能产生的费用");
    expect(dialog.textContent).toContain("现实影响");
    expect(dialog.textContent).toContain("切回旧分支后的首次现实副作用");

    // Cancelling leaves mode at smart and sends 0 additional PATCHes.
    fireEvent.click(screen.getByTestId("confirm-auto-cancel-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("confirm-auto-mode-dialog")).toBeNull();
    });
    expect(backend.recordedPatches).toHaveLength(1);
    expect(
      screen.getByTestId("composer-approval-mode-btn").textContent,
    ).toContain("自动批准");

    // Confirming "完全访问" sends confirmAuto: true, keeps the bottom mode pill in auto state, and renders no top banner.
    fireEvent.click(screen.getByTestId("composer-approval-mode-btn"));
    await screen.findByTestId("session-approval-mode-popover");
    fireEvent.click(screen.getByTestId("approval-mode-option-auto"));
    await screen.findByTestId("confirm-auto-mode-dialog");
    fireEvent.click(screen.getByTestId("confirm-auto-submit-btn"));

    await waitFor(() => {
      const btn = screen.getByTestId("composer-approval-mode-btn");
      expect(btn.getAttribute("data-approval-mode")).toBe("auto");
      expect(btn.textContent).toContain("完全访问");
    });
    expect(screen.queryByTestId("approval-auto-banner")).toBeNull();
    expect(backend.recordedPatches[1]).toEqual({
      sessionId: "sess_rp",
      body: { expectedVersion: 1, approvalMode: "auto", confirmAuto: true },
    });

    // Zero raw internal identifiers leaked into visible UI text.
    const visibleText = document.body.textContent ?? "";
    for (const forbidden of [
      "confirmAuto",
      "branchConfirmationRequired",
      "TOOL_POLICY_VERSION_CONFLICT",
      "R-F",
      "P3",
    ]) {
      expect(visibleText).not.toContain(forbidden);
    }
  });

  it("persists auto mode across remount from server truth, shares version with tool toggles, prevents duplicate revert clicks, and handles 412 without blind retry", async () => {
    const backend = new ApprovalModeBackend();
    backend.globalClockEnabled = true;
    backend.char1ClockEnabled = true;
    const sess = backend.sessions.get("sess_rp")!;
    sess.approvalMode = "auto";
    sess.version = 3;
    backend.installFetchMock();

    // Fresh mount (simulating page reload with empty QueryClient & empty localStorage).
    renderWorkspace("/app?view=chat&session=sess_rp");
    await waitFor(() => {
      const btn = screen.getByTestId("composer-approval-mode-btn");
      expect(btn.getAttribute("data-approval-mode")).toBe("auto");
      expect(btn.textContent).toContain("完全访问");
    });
    expect(screen.queryByTestId("approval-auto-banner")).toBeNull();
    expect(window.localStorage.length).toBe(0);

    // 1. Toggle a tool inside SessionToolsMenu (bumps shared version 3 -> 4), then test 412 on menu revert to ask.
    fireEvent.click(screen.getByTestId("composer-tools-btn"));
    await screen.findByTestId("session-tools-popover");
    fireEvent.click(
      await screen.findByTestId(
        "session-tool-choice-knowledge.search_archive-disabled",
      ),
    );
    await waitFor(() => {
      expect(sess.version).toBe(4);
    });

    // Inject 412 conflict on reverting auto -> ask via mode menu (server bumps version 4 -> 5 while remaining auto).
    backend.nextSessionConflictFor = "sess_rp";
    fireEvent.click(screen.getByTestId("composer-approval-mode-btn"));
    await screen.findByTestId("session-approval-mode-popover");
    const beforeConflictCount = backend.recordedPatches.length;
    fireEvent.click(screen.getByTestId("approval-mode-option-ask"));

    const conflictBar = await screen.findByTestId("approval-mode-conflict-bar");
    expect(conflictBar.textContent).toContain("已重新读取最新状态");
    // Strictly 1 PATCH attempted (no blind retry!).
    expect(backend.recordedPatches.length).toBe(beforeConflictCount + 1);
    expect(sess.approvalMode).toBe("auto");

    // Second explicit click (with rapid double-click) uses refreshed expectedVersion=5 and fires only once.
    backend.delayNextPatchMs = 40;
    const askOption = screen.getByTestId("approval-mode-option-ask");
    fireEvent.click(askOption);
    fireEvent.click(askOption);

    await waitFor(() => {
      const btn = screen.getByTestId("composer-approval-mode-btn");
      expect(btn.getAttribute("data-approval-mode")).toBe("ask");
      expect(btn.textContent).toContain("请求批准");
    });
    expect(backend.recordedPatches.length).toBe(beforeConflictCount + 2);
    expect(backend.recordedPatches.at(-1)).toEqual({
      sessionId: "sess_rp",
      body: { expectedVersion: 5, approvalMode: "ask" },
    });
    expect(sess.version).toBe(6);

    // 2. 412 inside "完全访问" confirmation dialog keeps dialog open, refetches latest scope, and never blindly retries.
    backend.nextSessionConflictFor = "sess_rp";
    backend.onNextSessionConflict = () => {
      // Simulate concurrent grant of builtin.datetime on server while dialog was open.
      sess.choices.set("builtin.datetime", "enabled");
    };

    fireEvent.click(screen.getByTestId("composer-approval-mode-btn"));
    await screen.findByTestId("session-approval-mode-popover");
    fireEvent.click(screen.getByTestId("approval-mode-option-auto"));
    await screen.findByTestId("confirm-auto-mode-dialog");

    const beforeAutoConflict = backend.recordedPatches.length;
    fireEvent.click(screen.getByTestId("confirm-auto-submit-btn"));

    const dialogConflict = await screen.findByTestId("confirm-auto-conflict-bar");
    expect(dialogConflict.textContent).toContain("已重新读取最新状态");
    expect(screen.getByTestId("confirm-auto-mode-dialog")).toBeTruthy();
    expect(backend.recordedPatches.length).toBe(beforeAutoConflict + 1);
    expect(sess.approvalMode).toBe("ask");

    // Dialog now reflects the freshly read authorized scope ("当前日期和时间") and succeeds on explicit retry.
    await waitFor(() => {
      expect(
        screen.getByTestId("confirm-auto-mode-dialog").textContent,
      ).toContain("当前日期和时间");
    });

    fireEvent.click(screen.getByTestId("confirm-auto-submit-btn"));
    await waitFor(() => {
      const btn = screen.getByTestId("composer-approval-mode-btn");
      expect(btn.getAttribute("data-approval-mode")).toBe("auto");
    });
    expect(screen.queryByTestId("approval-auto-banner")).toBeNull();
    expect(backend.recordedPatches.at(-1)).toEqual({
      sessionId: "sess_rp",
      body: { expectedVersion: 7, approvalMode: "auto", confirmAuto: true },
    });
  });

  it("isolates auto state across sessions, uses neutral copy on general chat without querying character policy, resets on fork, and refreshes branch confirmation notice", async () => {
    const backend = new ApprovalModeBackend();
    backend.sessions.get("sess_rp")!.approvalMode = "auto";
    backend.installFetchMock();

    renderWorkspace("/app?view=chat&session=sess_rp");
    await waitFor(() => {
      expect(
        screen
          .getByTestId("composer-approval-mode-btn")
          .getAttribute("data-approval-mode"),
      ).toBe("auto");
    });
    expect(screen.queryByTestId("approval-auto-banner")).toBeNull();

    // Switch to sess_other (ask) -> auto indicator resets immediately without leaking across sessions.
    fireEvent.click(screen.getByTestId("session-item-sess_other"));
    await waitFor(() => {
      const btn = screen.getByTestId("composer-approval-mode-btn");
      expect(btn.getAttribute("data-approval-mode")).toBe("ask");
      expect(btn.textContent).toContain("请求批准");
    });

    // Switch to general session -> neutral "助手" copy, never queries character policy for neutral identity.
    fireEvent.click(screen.getByTestId("sidebar-general-entry-btn"));
    await screen.findByTestId("chat-general-subtitle");
    fireEvent.click(screen.getByTestId("composer-approval-mode-btn"));
    const genPopover = await screen.findByTestId(
      "session-approval-mode-popover",
    );
    expect(genPopover.textContent).toContain("助手每次采取行动前都询问我。");
    expect(genPopover.textContent).not.toContain("角色每次采取行动");
    expect(backend.characterPolicyRequests).toEqual([]);

    // Switch back to sess_rp (auto) and trigger branch switch -> branchConfirmationRequired refreshes into button aria-label/title & popover.
    fireEvent.click(screen.getByTestId("session-item-sess_rp"));
    await waitFor(() => {
      const btn = screen.getByTestId("composer-approval-mode-btn");
      expect(btn.getAttribute("data-approval-mode")).toBe("auto");
      expect(btn.getAttribute("title") ?? "").not.toContain("切回旧分支");
    });

    // Trigger sibling branch switch via ArrowLeft keyboard shortcut (outside inputs).
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    await waitFor(() => {
      expect(
        screen
          .getByTestId("composer-approval-mode-btn")
          .getAttribute("title") ?? "",
      ).toContain("切回旧分支后首次现实改动仍须人工确认");
    });

    // Mode popover also displays the persistent old-branch confirmation notice.
    fireEvent.click(screen.getByTestId("composer-approval-mode-btn"));
    const rpPopover = await screen.findByTestId("session-approval-mode-popover");
    expect(
      within(rpPopover).getByTestId("approval-branch-confirmation-notice")
        .textContent,
    ).toContain("刷新或切换审批模式不会清除此保护");

    // Switching mode auto -> smart does NOT clear branchConfirmationRequired.
    fireEvent.click(screen.getByTestId("approval-mode-option-smart"));
    await waitFor(() => {
      expect(
        screen.getByTestId("composer-approval-mode-btn").textContent,
      ).toContain("自动批准");
    });
    fireEvent.click(screen.getByTestId("composer-approval-mode-btn"));
    await screen.findByTestId("approval-branch-confirmation-notice");

    // Forking from a node resets the new forked session to ask with branchConfirmationRequired=false.
    fireEvent.click(screen.getByTestId("composer-approval-mode-btn"));
    const turnRow = screen.getByTestId("turn-row-n_rp_2");
    fireEvent.click(
      within(turnRow).getByRole("button", { name: "更多消息操作" }),
    );
    fireEvent.click(await screen.findByText("分叉新对话"));

    await waitFor(() => {
      expect(screen.queryByTestId("approval-auto-banner")).toBeNull();
      expect(
        screen.getByTestId("composer-approval-mode-btn").textContent,
      ).toContain("请求批准");
    });
    fireEvent.click(screen.getByTestId("composer-approval-mode-btn"));
    await screen.findByTestId("session-approval-mode-popover");
    expect(screen.queryByTestId("approval-branch-confirmation-notice")).toBeNull();
  });

  it("summarizes 4+ enabled action tools into one concise sentence without enumerating every tool name", () => {
    const mkMcp = (i: number) => ({
      toolId: `mcp.${String(i).padStart(64, "0")}`,
      alias: `mcp_${String(i).padStart(40, "0")}`,
      source: "mcp" as const,
      serviceId: "mcp_srv_1",
      remoteName: `tool_${String(i)}`,
      displayName: `外部工具 · tool_${String(i)}`,
      description: "测试工具",
      category: "action" as const,
      resource: "mcp" as const,
      effects: ["unknown" as const],
      trusted: true as const,
      modelAvailable: true as const,
      status: "ready" as const,
      parameters: { type: "object", properties: {}, required: [] },
      fingerprint: "a".repeat(64),
      budget: { maxCalls: 3, maxRounds: 4 },
    });
    const catalog = [mkMcp(1), mkMcp(2), mkMcp(3), mkMcp(4)];
    const policy: ToolPolicyResponse = {
      scope: "session",
      ownerId: "sess_rp",
      approvalMode: "ask",
      branchConfirmationRequired: false,
      version: 1,
      serverNowMs: Date.now(),
      tools: catalog.map((def) => ({
        toolId: def.toolId,
        fingerprint: def.fingerprint,
        choice: "inherit",
        effective: true,
        modelAvailable: true,
        reason: null,
      })),
    };
    const summary = buildAuthorizedActionScopeSummary(catalog, policy);
    expect(summary.authorizedCount).toBe(4);
    expect(summary.authorizedNames).toHaveLength(4);
    expect(summary.summaryText).toContain("当前会话已启用 4 项行动工具（含 4 项外部工具）");
    expect(summary.summaryText).not.toContain("tool_1");
  });
});
