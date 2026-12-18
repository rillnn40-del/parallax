import {
  type BootstrapResponse,
  type CharacterDto,
  type SessionDetailDto,
  type SessionWorkspacesResponse,
  SessionWorkspacesResponseSchema,
  type ToolPolicyResponse,
  type ToolResultDetail,
  ToolResultDetailSchema,
  type ToolResultList,
  ToolResultListSchema,
  type ToolResultOverview,
  ToolResultBindingsSchema,
  ToolResultOverviewSchema,
  type UserPersonaDto,
  type ValidateWorkspacePathResponse,
  ValidateWorkspacePathResponseSchema,
  type WorkspaceDto,
  WorkspaceDtoSchema,
  type WorkspaceListResponse,
  WorkspaceListResponseSchema,
  type WorkspacePreviewResponse,
  WorkspacePreviewResponseSchema,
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
import { WorkspaceEditView } from "../local-workspace/WorkspaceEditView.tsx";
import { SessionWorkspacesSection } from "../local-workspace/SessionWorkspacesSection.tsx";
import { extractReadableJsonDocument } from "../workbench/reader/jsonDocument.ts";
import { splitHighlightedText } from "../workbench/reader/findHighlight.tsx";
import { AppToastProvider } from "../shared/AppToastProvider.tsx";
import { WorkspaceShell } from "../shell/WorkspaceShell.tsx";

const NOW = 1_760_000_000_000;
const HOST_SECRET_PATH = "D:\\Safe\\NovelNotes";
const FILE_HASH =
  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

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
  const res = schema["~standard"].validate(value);
  if (res instanceof Promise || "issues" in res || !("value" in res)) {
    throw new Error(`${label} invalid: ${JSON.stringify(res)}`);
  }
  return res.value;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function errorEnvelope(
  status: number,
  code: string,
  message: string,
): Response {
  return jsonResponse(
    {
      error: { code, message, requestId: "req_ws_test" },
      serverNowMs: NOW,
    },
    status,
  );
}

const CHARACTER: CharacterDto = {
  id: "char_1",
  name: "林岚",
  description: "档案管理员",
  personality: "沉稳",
  scenario: "档案馆",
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
  createdAtMs: NOW - 10_000,
  updatedAtMs: NOW - 10_000,
};

const PERSONA: UserPersonaDto = {
  id: "per_1",
  name: "作者",
  description: "",
  isDefault: true,
  version: 1,
  createdAtMs: NOW - 10_000,
  updatedAtMs: NOW - 10_000,
};

function makeBootstrap(sessions: BootstrapResponse["sessions"]): BootstrapResponse {
  return {
    version: "0.1.0",
    devMode: true,
    outboundProxyConfigured: false,
    providers: [
      {
        id: "prov_1",
        name: "Local Faux",
        kind: "faux",
        baseUrl: "https://parallax.local",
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
    characters: [CHARACTER],
    personas: [PERSONA],
    sessions,
    serverNowMs: NOW,
  };
}

interface WorkspaceMockState {
  workspaces: WorkspaceDto[];
  sessionVersion: Record<string, number>;
  sessionForkOptIn: Record<string, boolean>;
  sessionChoices: Record<string, Record<string, "inherit" | "enabled" | "disabled">>;
  nextWorkspaceConflictOnce: boolean;
  fileCitationState: {
    versionChanged: boolean;
    unavailableReason?: "file_missing" | "binary_file";
    text: string;
    currentTotalLines: number;
  };
  citationAttached: boolean;
}

function createWorkspaceHarness(initial?: Partial<WorkspaceMockState>) {
  const state: WorkspaceMockState = {
    workspaces: initial?.workspaces ?? [],
    sessionVersion: initial?.sessionVersion ?? { sess_a: 0, sess_b: 0 },
    sessionForkOptIn: initial?.sessionForkOptIn ?? { sess_a: false, sess_b: true },
    sessionChoices: initial?.sessionChoices ?? { sess_a: {}, sess_b: {} },
    nextWorkspaceConflictOnce: initial?.nextWorkspaceConflictOnce ?? false,
    fileCitationState: initial?.fileCitationState ?? {
      versionChanged: false,
      text: "第一章\n林岚推开了档案室的门。\n窗外落着细雨。\n第四行设定。",
      currentTotalLines: 12,
    },
    citationAttached: initial?.citationAttached ?? false,
  };

  const sessionDetails: Record<string, SessionDetailDto> = {
    sess_a: {
      session: {
        id: "sess_a",
        title: "主线对话",
        characterId: CHARACTER.id,
        personaId: PERSONA.id,
        assistantProfile: "character_assistant",
        activeLeafId: "node_a2",
        samplingParams: { toolRetrievalArm: "catalog_plus_search" },
        loopCount: 0,
        messageCount: 2,
        version: 1,
        createdAtMs: NOW - 60_000,
        updatedAtMs: NOW - 10_000,
      },
      ancestry: [
        {
          id: "node_a1",
          sessionId: "sess_a",
          parentId: null,
          role: "user",
          content: "帮我看一下第一章设定。",
          siblingIndex: 0,
          siblingCount: 1,
          siblingIds: ["node_a1"],
          greetingIndex: null,
          starred: false,
          metadata: {},
          episodeSummary: null,
          memoryExtractedAt: null,
          version: 1,
          createdAtMs: NOW - 20_000,
          updatedAtMs: NOW - 20_000,
        },
        {
          id: "node_a2",
          sessionId: "sess_a",
          parentId: "node_a1",
          role: "assistant",
          content: state.citationAttached
            ? "根据设定文件，林岚在细雨中推开了档案室的门 [[ref:1]]。"
            : "已准备就绪。",
          siblingIndex: 0,
          siblingCount: 1,
          siblingIds: ["node_a2"],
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
      activeWorldSnapshot: null,
      sleepPending: false,
      serverNowMs: NOW,
    },
    sess_b: {
      session: {
        id: "sess_b",
        title: "分叉对话",
        characterId: CHARACTER.id,
        personaId: PERSONA.id,
        assistantProfile: "character_assistant",
        activeLeafId: "node_b1",
        samplingParams: { toolRetrievalArm: "catalog_plus_search" },
        loopCount: 1,
        messageCount: 1,
        version: 1,
        createdAtMs: NOW - 30_000,
        updatedAtMs: NOW - 5_000,
      },
      ancestry: [
        {
          id: "node_b1",
          sessionId: "sess_b",
          parentId: null,
          role: "assistant",
          content: "新的分叉起点。",
          siblingIndex: 0,
          siblingCount: 1,
          siblingIds: ["node_b1"],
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
      activeWorldSnapshot: null,
      sleepPending: false,
      serverNowMs: NOW,
    },
  };

  const computeSessionWorkspaces = (sessionId: string): SessionWorkspacesResponse => {
    const forkOptIn = state.sessionForkOptIn[sessionId] ?? false;
    const choices = state.sessionChoices[sessionId] ?? {};
    const entries = state.workspaces.map((ws) => {
      const choice = choices[ws.id] ?? "inherit";
      let effective = false;
      let reason: "global_disabled" | "session_disabled" | "fork_default_off" | null =
        null;
      if (!ws.enabled) {
        effective = false;
        reason = "global_disabled";
      } else if (choice === "disabled") {
        effective = false;
        reason = "session_disabled";
      } else if (choice === "enabled") {
        effective = true;
      } else if (forkOptIn) {
        effective = false;
        reason = "fork_default_off";
      } else {
        effective = true;
      }
      return {
        workspaceId: ws.id,
        alias: ws.alias,
        globalEnabled: ws.enabled,
        exists: ws.exists,
        choice,
        effective,
        reason,
      };
    });
    return parseSchema(
      SessionWorkspacesResponseSchema,
      {
        sessionId,
        version: state.sessionVersion[sessionId] ?? 0,
        forkOptIn,
        workspaces: entries,
        serverNowMs: NOW,
      },
      "SessionWorkspacesResponseSchema",
    );
  };

  const isCitationVisibleForSession = (sessionId: string): WorkspaceDto | null => {
    if (!state.citationAttached || sessionId !== "sess_a") return null;
    const sw = computeSessionWorkspaces(sessionId);
    const active = sw.workspaces.find(
      (item) => item.workspaceId === "ws_novel" && item.effective && item.exists,
    );
    if (!active) return null;
    return state.workspaces.find((w) => w.id === "ws_novel") ?? null;
  };

  const buildCitationSummary = (ws: WorkspaceDto) => ({
    executionId: "exec_ws_read_1",
    sessionId: "sess_a",
    sourceNodeId: "node_a2",
    toolId: "workspace.read_file",
    toolDisplayName: "读取工作区文件",
    kind: "workspace_file" as const,
    refNumber: 1,
    refEnd: sessionDetails.sess_a!.ancestry[1]!.content.length,
    saved: false,
    createdAtMs: NOW - 9_000,
    turnId: "turn_1",
    serviceId: ws.id,
    expiresAtMs: null,
    fileRef: {
      workspaceId: ws.id,
      workspaceAlias: ws.alias,
      relativePath: "chapters/ch01.md",
      startLine: 1,
      endLine: 4,
      totalLines: 12,
      truncated: true,
      versionFingerprint: FILE_HASH,
    },
  });

  const calls: Array<{ method: string; path: string; body?: unknown }> = [];

  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
        "https://parallax.local",
      );
      const path = url.pathname;
      const method = (init?.method ?? "GET").toUpperCase();
      let parsedBody: unknown;
      if (typeof init?.body === "string" && init.body.length > 0) {
        parsedBody = JSON.parse(init.body);
      }
      calls.push({ method, path, body: parsedBody });

      if (path === "/api/bootstrap" && method === "GET") {
        return jsonResponse(
          makeBootstrap([
            sessionDetails.sess_a!.session,
            sessionDetails.sess_b!.session,
          ]),
        );
      }

      if (path === "/api/tools" && method === "GET") {
        return jsonResponse({ tools: [], mcpTools: [], serverNowMs: NOW });
      }
      if (path === "/api/tools/policy" && method === "GET") {
        const policy: ToolPolicyResponse = {
          scope: "global",
          ownerId: null,
          version: 0,
          tools: [],
          serverNowMs: NOW,
        };
        return jsonResponse(policy);
      }
      if (path === "/api/mcp/servers" && method === "GET") {
        return jsonResponse({ servers: [], serverNowMs: NOW });
      }

      // --- Workspaces CRUD & validate & preview ---
      if (path === "/api/workspaces" && method === "GET") {
        const payload: WorkspaceListResponse = parseSchema(
          WorkspaceListResponseSchema,
          { workspaces: state.workspaces, serverNowMs: NOW },
          "WorkspaceListResponseSchema",
        );
        return jsonResponse(payload);
      }

      if (path === "/api/workspaces/validate" && method === "POST") {
        const body = parsedBody as { path: string };
        if (body.path.includes(".ssh") || body.path === "C:\\") {
          return errorEnvelope(
            403,
            "WORKSPACE_PATH_DENIED",
            "禁止授权磁盘根目录或系统敏感目录。",
          );
        }
        const payload: ValidateWorkspacePathResponse = parseSchema(
          ValidateWorkspacePathResponseSchema,
          {
            valid: true,
            normalizedPath: HOST_SECRET_PATH,
            suggestedAlias: "NovelNotes",
            entryCountPreview: 3,
            truncated: false,
            serverNowMs: NOW,
          },
          "ValidateWorkspacePathResponseSchema",
        );
        return jsonResponse(payload);
      }

      if (path === "/api/workspaces" && method === "POST") {
        const body = parsedBody as {
          alias: string;
          path: string;
          enabled?: boolean;
          confirmDataDisclosure: true;
        };
        const created: WorkspaceDto = parseSchema(
          WorkspaceDtoSchema,
          {
            id: "ws_created_1",
            alias: body.alias,
            rootPath: body.path,
            enabled: body.enabled ?? true,
            exists: true,
            version: 1,
            securityVersion: 1,
            createdAtMs: NOW,
            updatedAtMs: NOW,
          },
          "WorkspaceDtoSchema",
        );
        state.workspaces = [created, ...state.workspaces];
        return jsonResponse(created, 201);
      }

      const previewMatch = /^\/api\/workspaces\/([^/]+)\/preview$/.exec(path);
      if (previewMatch && method === "GET") {
        const wsId = decodeURIComponent(previewMatch[1]!);
        const ws = state.workspaces.find((item) => item.id === wsId);
        if (!ws) {
          return errorEnvelope(404, "WORKSPACE_NOT_FOUND", "工作区不存在");
        }
        const rel = url.searchParams.get("path") ?? "";
        const entries =
          rel === "chapters"
            ? [
                {
                  name: "ch01.md",
                  relativePath: "chapters/ch01.md",
                  kind: "file" as const,
                  sizeBytes: 512,
                },
              ]
            : [
                {
                  name: "chapters",
                  relativePath: "chapters",
                  kind: "dir" as const,
                },
                {
                  name: "outline.md",
                  relativePath: "outline.md",
                  kind: "file" as const,
                  sizeBytes: 2048,
                },
              ];
        const payload: WorkspacePreviewResponse = parseSchema(
          WorkspacePreviewResponseSchema,
          {
            workspaceId: ws.id,
            alias: ws.alias,
            relativePath: rel,
            entries,
            truncated: false,
            serverNowMs: NOW,
          },
          "WorkspacePreviewResponseSchema",
        );
        return jsonResponse(payload);
      }

      const wsItemMatch = /^\/api\/workspaces\/([^/]+)$/.exec(path);
      if (wsItemMatch && method === "PATCH") {
        const wsId = decodeURIComponent(wsItemMatch[1]!);
        const idx = state.workspaces.findIndex((item) => item.id === wsId);
        if (idx < 0) {
          return errorEnvelope(404, "WORKSPACE_NOT_FOUND", "工作区不存在");
        }
        const current = state.workspaces[idx]!;
        const body = parsedBody as {
          expectedVersion: number;
          alias?: string;
          path?: string;
          enabled?: boolean;
        };
        if (state.nextWorkspaceConflictOnce) {
          state.nextWorkspaceConflictOnce = false;
          state.workspaces[idx] = {
            ...current,
            version: current.version + 1,
            updatedAtMs: NOW + 1000,
          };
          return errorEnvelope(
            412,
            "WORKSPACE_VERSION_CONFLICT",
            "工作区版本已更新",
          );
        }
        if (body.expectedVersion !== current.version) {
          return errorEnvelope(
            412,
            "WORKSPACE_VERSION_CONFLICT",
            "工作区版本已更新",
          );
        }
        const updated: WorkspaceDto = parseSchema(
          WorkspaceDtoSchema,
          {
            ...current,
            alias: body.alias ?? current.alias,
            rootPath: body.path ?? current.rootPath,
            enabled: body.enabled ?? current.enabled,
            version: current.version + 1,
            updatedAtMs: NOW + 2000,
          },
          "WorkspaceDtoSchema",
        );
        state.workspaces = state.workspaces.map((item) =>
          item.id === wsId ? updated : item,
        );
        return jsonResponse(updated);
      }

      if (wsItemMatch && method === "DELETE") {
        const wsId = decodeURIComponent(wsItemMatch[1]!);
        state.workspaces = state.workspaces.filter((item) => item.id !== wsId);
        return jsonResponse({ deleted: true, serverNowMs: NOW });
      }

      // --- Session endpoints ---
      const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(path);
      if (sessionMatch && method === "GET") {
        const sid = decodeURIComponent(sessionMatch[1]!);
        return jsonResponse(sessionDetails[sid] ?? sessionDetails.sess_a);
      }

      const sessionMemoriesMatch = /^\/api\/sessions\/([^/]+)\/memories$/.exec(path);
      if (sessionMemoriesMatch && method === "GET") {
        return jsonResponse({
          memories: [],
          pendingExtractionCount: 0,
          sleepPending: false,
          serverNowMs: NOW,
        });
      }

      const sessionPolicyMatch = /^\/api\/sessions\/([^/]+)\/tools\/policy$/.exec(path);
      if (sessionPolicyMatch && method === "GET") {
        const sid = decodeURIComponent(sessionPolicyMatch[1]!);
        const policy: ToolPolicyResponse = {
          scope: "session",
          ownerId: sid,
          version: 0,
          tools: [],
          serverNowMs: NOW,
        };
        return jsonResponse(policy);
      }

      const sessionApprovalMatch = /^\/api\/sessions\/([^/]+)\/approval-mode$/.exec(path);
      if (sessionApprovalMatch && method === "GET") {
        return jsonResponse({
          mode: "smart",
          branchConfirmationRequired: false,
          version: 0,
          serverNowMs: NOW,
        });
      }

      const sessionWsMatch = /^\/api\/sessions\/([^/]+)\/workspaces$/.exec(path);
      if (sessionWsMatch && method === "GET") {
        const sid = decodeURIComponent(sessionWsMatch[1]!);
        return jsonResponse(computeSessionWorkspaces(sid));
      }
      if (sessionWsMatch && method === "PATCH") {
        const sid = decodeURIComponent(sessionWsMatch[1]!);
        const body = parsedBody as {
          expectedVersion: number;
          changes: Array<{ workspaceId: string; choice: "inherit" | "enabled" | "disabled" }>;
        };
        const currentVer = state.sessionVersion[sid] ?? 0;
        if (body.expectedVersion !== currentVer) {
          return errorEnvelope(
            412,
            "WORKSPACE_POLICY_CONFLICT",
            "本会话工作区授权已变更",
          );
        }
        const map: Record<string, "inherit" | "enabled" | "disabled"> = {
          ...state.sessionChoices[sid],
        };
        for (const change of body.changes) {
          map[change.workspaceId] = change.choice;
        }
        state.sessionChoices[sid] = map;
        state.sessionVersion[sid] = currentVer + 1;
        return jsonResponse(computeSessionWorkspaces(sid));
      }

      const sessionExecMatch = /^\/api\/sessions\/([^/]+)\/tool-executions$/.exec(path);
      if (sessionExecMatch && method === "GET") {
        return jsonResponse({ items: [], nextCursor: null, serverNowMs: NOW });
      }

      const overviewMatch = /^\/api\/sessions\/([^/]+)\/tool-results\/overview$/.exec(path);
      if (overviewMatch && method === "GET") {
        const sid = decodeURIComponent(overviewMatch[1]!);
        const ws = isCitationVisibleForSession(sid);
        const refs = ws ? [buildCitationSummary(ws)] : [];
        const payload: ToolResultOverview = parseSchema(
          ToolResultOverviewSchema,
          {
            sessionId: sid,
            recordCount: refs.length,
            attentionCount: 0,
            visibleResultCount: refs.length,
            pinnedCount: 0,
            references: refs,
            serverNowMs: NOW,
          },
          "ToolResultOverviewSchema",
        );
        return jsonResponse(payload);
      }

      const bindingsMatch = /^\/api\/sessions\/([^/]+)\/tool-results\/bindings$/.exec(path);
      if (bindingsMatch?.[1] && method === "POST") {
        const sid = decodeURIComponent(bindingsMatch[1]!);
        const ws = isCitationVisibleForSession(sid);
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: Array<{ nodeId: string; refNumbers: number[] }>;
        };
        const bindings = [];
        if (ws) {
          const summary = buildCitationSummary(ws);
          const replyText = "根据设定文件，林岚在细雨中推开了档案室的门 [[ref:1]]。";
          const pos = replyText.indexOf("[[ref:1]]");
          for (const reqMsg of body.messages ?? []) {
            if (reqMsg.nodeId === "node_a2" && reqMsg.refNumbers.includes(1) && pos >= 0) {
              bindings.push({
                nodeId: "node_a2",
                refEnd: summary.refEnd ?? replyText.length,
                offsets: [pos],
                source: summary,
              });
            }
          }
        }
        return jsonResponse(
          parseSchema(
            ToolResultBindingsSchema,
            { sessionId: sid, serverNowMs: NOW, bindings },
            "ToolResultBindingsSchema",
          ),
        );
      }

      const listMatch = /^\/api\/sessions\/([^/]+)\/tool-results$/.exec(path);
      if (listMatch && method === "GET") {
        const sid = decodeURIComponent(listMatch[1]!);
        const ws = isCitationVisibleForSession(sid);
        const items = ws ? [buildCitationSummary(ws)] : [];
        const payload: ToolResultList = parseSchema(
          ToolResultListSchema,
          { items, nextCursor: null, serverNowMs: NOW },
          "ToolResultListSchema",
        );
        return jsonResponse(payload);
      }

      const detailMatch = /^\/api\/sessions\/([^/]+)\/tool-results\/([^/]+)$/.exec(path);
      if (detailMatch && method === "GET") {
        const sid = decodeURIComponent(detailMatch[1]!);
        const execId = decodeURIComponent(detailMatch[2]!);
        const ws = isCitationVisibleForSession(sid);
        if (!ws || execId !== "exec_ws_read_1") {
          return errorEnvelope(
            404,
            "TOOL_RESULT_NOT_FOUND",
            "该引用已不可查看（工作区已撤销或不在当前分支）。",
          );
        }
        const summary = buildCitationSummary(ws);
        const fc = state.fileCitationState;
        const payload: ToolResultDetail = parseSchema(
          ToolResultDetailSchema,
          {
            ...summary,
            content: fc.unavailableReason
              ? {
                  kind: "workspace_file",
                  fileRef: summary.fileRef,
                  versionChanged: true,
                  unavailableReason: fc.unavailableReason,
                }
              : {
                  kind: "workspace_file",
                  fileRef: summary.fileRef,
                  text: fc.text,
                  currentStartLine: 1,
                  currentEndLine: 4,
                  currentTotalLines: fc.currentTotalLines,
                  versionChanged: fc.versionChanged,
                },
          },
          "ToolResultDetailSchema",
        );
        return jsonResponse(payload);
      }

      return jsonResponse({});
    },
  );

  return { state, calls, fetchMock };
}

function renderShell(initialUrl: string) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
    },
  });
  const rootRoute = createRootRoute({
    component: () => <WorkspaceShell />,
  });
  const appRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/app",
    component: () => null,
  });
  const routeTree = rootRoute.addChildren([appRoute]);
  const router = createRouter({
    routeTree,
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

describe("P5 Frontend · Authorized Workspaces, Session Scope & File Citation Viewer", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const existing: WorkspaceDto = {
    id: "ws_novel", alias: "小说设定集", rootPath: HOST_SECRET_PATH, enabled: true,
    allowWrite: false,
    exists: true, version: 1, securityVersion: 1, createdAtMs: NOW, updatedAtMs: NOW,
  };

  function renderWorkspace(mode: "edit" | "session") {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const view = (id: string) => (
      <QueryClientProvider client={client}>
        <AppToastProvider>
          {mode === "edit" ? (
            <WorkspaceEditView workspaceId={id} onBack={vi.fn()} onCreatedNavigate={vi.fn()} onRegisterDirtyGuard={vi.fn()} />
          ) : (
            <SessionWorkspacesSection sessionId={id} enabled isStreaming={false} onOpenWorkspaces={vi.fn()} />
          )}
        </AppToastProvider>
      </QueryClientProvider>
    );
    const { rerender } = render(view(mode === "edit" ? existing.id : "sess_a"));
    return (id: string) => rerender(view(id));
  }

  it.each(["edit", "session"] as const)("distinguishes loading and failure from an empty %s query", async mode => {
    const h = createWorkspaceHarness({ workspaces: [existing] });
    h.fetchMock.mockResolvedValueOnce(errorEnvelope(500, "INTERNAL_ERROR", "稍后重试"));
    vi.stubGlobal("fetch", h.fetchMock);
    renderWorkspace(mode);
    expect(screen.queryByText(/尚未登记本机工作区/)).toBeNull();
    const retry = await screen.findByRole("button", { name: "重试" });
    expect(screen.queryByTestId("workspace-alias-input")).toBeNull();
    fireEvent.click(retry);
    await screen.findByTestId(mode === "edit" ? "workspace-alias-input" : "session-workspace-row-ws_novel");
  });

  it("serializes grants per session and isolates a late response after switching", async () => {
    const h = createWorkspaceHarness({ workspaces: [existing, { ...existing, id: "ws_other", alias: "其他" }] });
    let resume!: () => void;
    const waiting = new Promise<void>(resolve => { resume = resolve; });
    let writes = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH" && ++writes === 1) await waiting;
      return h.fetchMock(input, init);
    });
    const switchTo = renderWorkspace("session");
    const choice = (id: string) => screen.findByTestId("session-workspace-choice-" + id + "-disabled");
    fireEvent.click(await choice(existing.id));
    fireEvent.click(await choice("ws_other"));
    expect(writes).toBe(1);
    switchTo("sess_b");
    fireEvent.click(await choice("ws_other"));
    await waitFor(() => expect(writes).toBe(2));
    resume();
    await waitFor(() => expect(h.state.sessionVersion.sess_a).toBe(1));
    expect(screen.queryByTestId("session-workspaces-conflict-bar")).toBeNull();
  });

  it("requires a successful refresh and a new choice after a session version conflict", async () => {
    const h = createWorkspaceHarness({ workspaces: [existing] });
    vi.stubGlobal("fetch", h.fetchMock);
    renderWorkspace("session");
    const choice = await screen.findByTestId("session-workspace-choice-ws_novel-disabled");
    h.state.sessionVersion.sess_a = 1;
    fireEvent.click(choice);
    const reload = await screen.findByTestId("session-workspaces-conflict-reload-btn");
    h.fetchMock.mockResolvedValueOnce(errorEnvelope(500, "INTERNAL_ERROR", "稍后重试"));
    fireEvent.click(reload);
    await waitFor(() => expect(h.fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3));
    expect(screen.getByTestId("session-workspaces-conflict-bar")).toBeTruthy();
    fireEvent.click(reload);
    await waitFor(() => expect(screen.queryByTestId("session-workspaces-conflict-bar")).toBeNull());
    expect(h.calls.filter(call => call.method === "PATCH")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("session-workspace-choice-ws_novel-disabled"));
    await waitFor(() => expect(h.state.sessionVersion.sess_a).toBe(2));
  });

  it("keeps drafts on a failed reload and uses the version from the explicit successful retry", async () => {
    const h = createWorkspaceHarness({ workspaces: [existing], nextWorkspaceConflictOnce: true });
    let fail = false;
    let resume!: () => void;
    const waiting = new Promise<void>(resolve => { resume = resolve; });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH") await waiting;
      if (fail && String(input).endsWith("/workspaces")) return errorEnvelope(500, "INTERNAL_ERROR", "稍后重试");
      return h.fetchMock(input, init);
    });
    renderWorkspace("edit");
    const alias = await screen.findByTestId("workspace-alias-input") as HTMLInputElement;
    fireEvent.change(alias, { target: { value: "本地草稿" } });
    const save = () => fireEvent.click(within(screen.getByTestId("dirty-save-bar")).getByRole("button", { name: /保存更改/ }));
    save();
    expect.soft((screen.getByTestId("workspace-edit-delete-btn") as HTMLButtonElement).disabled).toBe(true);
    resume();
    const reload = await screen.findByRole("button", { name: "刷新最新内容" });
    fail = true;
    fireEvent.click(reload);
    await screen.findByText(/刷新失败/);
    expect(alias.value).toBe("本地草稿");
    fail = false;
    h.state.workspaces[0] = { ...existing, enabled: false, version: 3 };
    fireEvent.click(screen.getByRole("button", { name: "刷新最新内容" }));
    await waitFor(() => expect(screen.queryByTestId("version-conflict-bar")).toBeNull());
    save();
    await waitFor(() => expect(h.state.workspaces[0]).toMatchObject({ alias: "本地草稿", enabled: false, version: 4 }));
  });

  it("does not apply a delayed conflict refresh to a newly selected workspace", async () => {
    const second = { ...existing, id: "ws_other", alias: "另一个工作区" };
    const h = createWorkspaceHarness({ workspaces: [existing, second], nextWorkspaceConflictOnce: true });
    let resume!: () => void;
    const waiting = new Promise<void>(resolve => { resume = resolve; });
    let hold = false;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (hold && String(input).endsWith("/workspaces")) await waiting;
      return h.fetchMock(input, init);
    });
    const switchTo = renderWorkspace("edit");
    fireEvent.change(await screen.findByTestId("workspace-alias-input"), { target: { value: "旧草稿" } });
    fireEvent.click(within(screen.getByTestId("dirty-save-bar")).getByRole("button", { name: /保存更改/ }));
    const reload = await screen.findByRole("button", { name: "刷新最新内容" });
    hold = true;
    fireEvent.click(reload);
    switchTo(second.id);
    const input = await screen.findByTestId("workspace-alias-input") as HTMLInputElement;
    expect(input.value).toBe(second.alias);
    fireEvent.change(input, { target: { value: "新草稿" } });
    const before = h.calls.length;
    resume();
    await waitFor(() => expect(h.calls.length).toBeGreaterThan(before));
    expect(input.value).toBe("新草稿");
    expect(screen.queryByTestId("version-conflict-bar")).toBeNull();
  });

  it("preserves literal metadata keys and highlights by original character offsets", () => {
    const doc = extractReadableJsonDocument('{"data.text":"literal","data":{"text":"body","a":1},"data.a":2}');
    expect(new Set(doc.metadata.map(item => item.id)).size).toBe(3);
    expect(doc.metadata.map(item => item.value)).toEqual(["literal", "1", "2"]);
    const { container } = render(<div>{splitHighlightedText("İX", "x", { count: 0 }, 0)}</div>);
    expect(container.querySelector("mark")?.textContent).toBe("X");
  });

  it("validates paths via server, requires disclosure confirmation, previews subdirectories and removes via confirmation", async () => {
    const harness = createWorkspaceHarness();
    vi.stubGlobal("fetch", harness.fetchMock);

    renderShell("/app?view=tools&tab=workspaces");

    // Empty state -> click create workspace
    await waitFor(() => {
      expect(screen.getByTestId("workspace-empty-state")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("workspace-empty-create-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("workspace-edit-view")).toBeTruthy();
    });

    // Server rejects blocked system path
    const pathInput = screen.getByTestId("workspace-path-input");
    fireEvent.change(pathInput, { target: { value: "C:\\" } });
    fireEvent.click(screen.getByTestId("workspace-validate-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("workspace-validate-error").textContent).toContain(
        "禁止授权磁盘根目录",
      );
    });

    // Server accepts valid local directory and auto-fills alias
    fireEvent.change(pathInput, { target: { value: HOST_SECRET_PATH } });
    fireEvent.click(screen.getByTestId("workspace-validate-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("workspace-validate-result").textContent).toContain(
        "路径验证通过",
      );
    });
    const aliasInput = screen.getByTestId("workspace-alias-input") as HTMLInputElement;
    expect(aliasInput.value).toBe("NovelNotes");
    fireEvent.change(aliasInput, { target: { value: "小说设定集" } });

    // Save button stays disabled until explicit disclosure checkbox is checked
    const saveBar = screen.getByTestId("dirty-save-bar");
    const saveBtn = within(saveBar).getByRole("button", {
      name: /登记工作区/,
    }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    fireEvent.click(screen.getByTestId("workspace-disclosure-checkbox"));
    expect(saveBtn.disabled).toBe(false);

    // Create -> navigates to saved workspace edit view with live bounded directory preview
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(screen.getByTestId("workspace-preview-panel")).toBeTruthy();
      expect(
        screen.getByTestId("workspace-preview-entry-chapters"),
      ).toBeTruthy();
      expect(
        screen.getByTestId("workspace-preview-entry-outline.md"),
      ).toBeTruthy();
    });

    // Descend into subdirectory and return to parent
    fireEvent.click(
      within(screen.getByTestId("workspace-preview-entry-chapters")).getByRole(
        "button",
      ),
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("workspace-preview-entry-chapters/ch01.md"),
      ).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("workspace-preview-up-btn"));
    await waitFor(() => {
      expect(
        screen.getByTestId("workspace-preview-entry-outline.md"),
      ).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("workspace-edit-back-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("workspace-row-ws_created_1")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("workspace-delete-ws_created_1"));
    await waitFor(() => {
      expect(
        screen.getByTestId("workspace-delete-confirm-dialog"),
      ).toBeTruthy();
    });
    fireEvent.click(
      within(screen.getByTestId("workspace-delete-confirm-dialog")).getByRole(
        "button",
        { name: "确认移除" },
      ),
    );
    await waitFor(() => {
      expect(screen.getByTestId("workspace-empty-state")).toBeTruthy();
    });
  });

  it("shows alias-only workspace scope in chat, isolates forked sessions, and opens/re-verifies workspace_file citations without Pin/Delete", async () => {
    const harness = createWorkspaceHarness({
      workspaces: [
        {
          id: "ws_novel",
          alias: "小说设定集",
          rootPath: HOST_SECRET_PATH,
          enabled: true,
          allowWrite: false,
          exists: true,
          version: 1,
          securityVersion: 1,
          createdAtMs: NOW - 30_000,
          updatedAtMs: NOW - 20_000,
        },
      ],
      citationAttached: true,
    });
    vi.stubGlobal("fetch", harness.fetchMock);

    renderShell("/app?view=chat&session=sess_a");

    // Quiet scope badge displays ONLY alias, NEVER host absolute path
    await waitFor(() => {
      expect(screen.getByTestId("composer-workspace-scope-badge")).toBeTruthy();
    });
    const badge = screen.getByTestId("composer-workspace-scope-badge");
    expect(badge.textContent).toContain("小说设定集");
    expect(document.body.textContent ?? "").not.toContain(HOST_SECRET_PATH);

    // Inline [[ref:1]] renders semantic capsule (filename + line range) and opens WorkspaceFileView
    const refBtn = await waitFor(() =>
      screen.getByRole("button", { name: /查看来源 1：小说设定集/ }),
    );
    expect(refBtn.textContent).toContain("ch01.md:1-4");
    expect(refBtn.getAttribute("aria-label") ?? "").toContain("chapters/ch01.md");
    expect(refBtn.getAttribute("aria-label") ?? "").not.toContain(HOST_SECRET_PATH);

    fireEvent.click(refBtn);
    await waitFor(() => {
      expect(screen.getByTestId("doc-workspace-file-view")).toBeTruthy();
    });
    expect(screen.getByTestId("workspace-file-relpath").textContent).toBe(
      "chapters/ch01.md",
    );
    expect(screen.getByTestId("workspace-file-line-range").textContent).toContain(
      "第 1–4 行",
    );
    expect(screen.getByTestId("workspace-file-truncated")).toBeTruthy();
    expect(screen.getByTestId("workspace-file-snippet").textContent).toContain(
      "林岚推开了档案室的门",
    );
    expect(screen.getByTestId("doc-result-retention-label").textContent).toBe(
      "本机工作区按需核验",
    );
    // Strictly no Pin/Unpin/Delete buttons on workspace_file citations
    expect(screen.queryByTestId("doc-pin-result-btn")).toBeNull();
    expect(screen.queryByTestId("doc-unpin-result-btn")).toBeNull();
    expect(screen.queryByTestId("doc-delete-result-btn")).toBeNull();
    expect(screen.queryByTestId("workspace-file-version-changed")).toBeNull();

    // Verify Records tab also omits Pin/Delete for workspace_file
    fireEvent.click(screen.getByTestId("workbench-new-tab-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("workbench-launch-records")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("workbench-launch-records"));
    await waitFor(() => {
      expect(
        screen.getByTestId("workbench-record-row-exec_ws_read_1"),
      ).toBeTruthy();
    });
    expect(screen.queryByTestId("record-pin-result-exec_ws_read_1")).toBeNull();
    expect(
      screen.queryByTestId("record-delete-result-exec_ws_read_1"),
    ).toBeNull();
    fireEvent.click(screen.getByTestId("record-open-result-exec_ws_read_1"));
    await waitFor(() => {
      expect(screen.getByTestId("doc-workspace-file-view")).toBeTruthy();
    });

    // Simulate file updated on disk -> refresh shows amber versionChanged warning
    harness.state.fileCitationState = {
      versionChanged: true,
      text: "第一章（修订版）\n林岚推开了档案室的门。\n雨停了。\n第四行已修改。",
      currentTotalLines: 14,
    };
    fireEvent.click(screen.getByTestId("doc-refresh-result-btn"));
    await waitFor(() => {
      expect(
        screen.getByTestId("workspace-file-version-changed"),
      ).toBeTruthy();
    });
    expect(
      screen.getByTestId("workspace-file-version-changed").textContent,
    ).toContain("源文件已在磁盘上更新");

    // Simulate deleted file on disk -> refresh shows unavailable notice
    harness.state.fileCitationState = {
      versionChanged: true,
      unavailableReason: "file_missing",
      text: "",
      currentTotalLines: 0,
    };
    fireEvent.click(screen.getByTestId("doc-refresh-result-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("workspace-file-unavailable")).toBeTruthy();
    });
    expect(
      screen.getByTestId("workspace-file-unavailable").textContent,
    ).toContain("源文件已不存在");

    // Revoking workspace in current session via independent workspace popover clears scope badge, citation, and viewer
    fireEvent.click(screen.getByTestId("composer-workspace-scope-badge"));
    await waitFor(() => {
      expect(screen.getByTestId("session-workspaces-section")).toBeTruthy();
    });
    expect(
      screen.getByTestId("session-workspace-status-ws_novel").textContent,
    ).toBe("已授权 · 继承");

    fireEvent.click(screen.getByTestId("session-workspace-choice-ws_novel-disabled"));
    await waitFor(() => {
      expect(
        screen.getByTestId("session-workspace-status-ws_novel").textContent,
      ).toBe("本会话关闭");
    });
    await waitFor(() => {
      expect(screen.queryByTestId("composer-workspace-scope-badge")).toBeNull();
      expect(
        screen.queryByRole("button", { name: /查看来源 1：小说设定集/ }),
      ).toBeNull();
      expect(screen.getByTestId("doc-result-not-found")).toBeTruthy();
    });

    // Forked session starts with workspaces off by default without leaking from sess_a
    fireEvent.click(screen.getByTestId("session-item-sess_b"));
    await waitFor(() => {
      expect(screen.queryByTestId("composer-workspace-scope-badge")).toBeNull();
    });
    fireEvent.click(screen.getByTestId("composer-workspace-trigger"));
    await waitFor(() => {
      expect(
        screen.getByTestId("session-workspace-status-ws_novel").textContent,
      ).toBe("分叉默认关闭");
    });
    fireEvent.click(screen.getByTestId("session-workspace-choice-ws_novel-enabled"));
    await waitFor(() => {
      expect(
        screen.getByTestId("session-workspace-status-ws_novel").textContent,
      ).toBe("本会话已开启");
      expect(screen.getByTestId("composer-workspace-scope-badge")).toBeTruthy();
    });
  });

  it("renders semantic MCP inline capsules without redundant prefix and unwraps readable JSON markdown + safe external citations in workbench", async () => {
    const harness = createWorkspaceHarness();
    const mcpReply = "根据外部调研报告 [[ref:1]]，星历观测已进入新周期。";
    const jsonPayload = JSON.stringify({
      status: "completed",
      model: "research-v1",
      markdown: "## 调研结论\n\n核心发现支持**双轨观测**。",
      citations: [
        {
          title: "天文台年报",
          url: "https://observatory.example/report",
          snippet: "全年晴夜观测记录汇总。",
        },
        {
          title: "恶意脚本链接",
          url: "javascript:alert(1)",
        },
        ...Array.from({ length: 1000 }, (_, i) => ({ url: "https://a.test/" + String(i) })),
      ],
    }).slice(0, -1) + ', "n":9007199254740993,"k":1,"k":2, "z":-0}\r\n';

    let invalidDetail = false;
    const baseFetch = harness.fetchMock;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url,
          "https://parallax.local",
        );
        if (url.pathname === "/api/sessions/sess_a" && (!init?.method || init.method === "GET")) {
          const orig = await baseFetch(input, init);
          const data = (await orig.json()) as SessionDetailDto;
          data.ancestry[1]!.content = mcpReply;
          return jsonResponse(data);
        }
        const summary = {
          executionId: "exec_json_agent",
          sessionId: "sess_a",
          sourceNodeId: "node_a2",
          toolId: "mcp.exa.agent_run",
          toolDisplayName: "外部工具 · agent_run",
          kind: "json" as const,
          refNumber: 1,
          refEnd: mcpReply.length,
          saved: false,
          createdAtMs: NOW - 5_000,
          turnId: "turn_1",
          serviceId: "exa",
          expiresAtMs: null,
        };
        if (url.pathname === "/api/sessions/sess_a/tool-results/overview") {
          return jsonResponse(
            parseSchema(
              ToolResultOverviewSchema,
              {
                sessionId: "sess_a",
                recordCount: 1,
                attentionCount: 0,
                visibleResultCount: 1,
                pinnedCount: 0,
                references: [summary],
                serverNowMs: NOW,
              },
              "ToolResultOverviewSchema",
            ),
          );
        }
        if (url.pathname === "/api/sessions/sess_a/tool-results/bindings" && init?.method === "POST") {
          const pos = mcpReply.indexOf("[[ref:1]]");
          return jsonResponse(
            parseSchema(
              ToolResultBindingsSchema,
              {
                sessionId: "sess_a",
                serverNowMs: NOW,
                bindings: pos >= 0
                  ? [{ nodeId: "node_a2", refEnd: mcpReply.length, offsets: [pos], source: summary }]
                  : [],
              },
              "ToolResultBindingsSchema",
            ),
          );
        }
        if (url.pathname === "/api/sessions/sess_a/tool-results/exec_json_agent") {
          if (invalidDetail) return jsonResponse({ ...summary, content: { kind: "future", text: "invalid" } });
          return jsonResponse(
            parseSchema(
              ToolResultDetailSchema,
              {
                ...summary,
                content: { kind: "json", text: jsonPayload },
              },
              "ToolResultDetailSchema",
            ),
          );
        }
        return baseFetch(input, init);
      }),
    );

    renderShell("/app?view=chat&session=sess_a");

    // Inline capsule strips redundant "外部工具 · " prefix
    const capsule = await waitFor(() =>
      screen.getByRole("button", { name: "查看来源 1：agent_run" }),
    );
    expect(capsule.textContent).toBe("agent_run");
    expect(capsule.textContent).not.toContain("外部工具");

    // Clicking opens streamlined tab + reader with unwrapped Markdown & safe clickable external citations
    fireEvent.click(capsule);
    const readerTab = await waitFor(() =>
      screen.getByTestId("workbench-result-tab-exec_json_agent"),
    );
    await screen.findByTestId("doc-rich-content", {}, { timeout: 6000 });
    expect(
      screen.getByTestId("workbench-tab-result:exec_json_agent").textContent,
    ).toBe("agent_run");
    expect(readerTab.textContent).not.toContain("外部工具 ·");
    expect(readerTab.textContent).not.toContain("自动保留在本机");
    expect(screen.getByTestId("doc-rich-content").textContent).toContain(
      "双轨观测",
    );

    const citations = screen.getByTestId("doc-json-citations");
    const safeLink = within(citations).getByRole("link", { name: "天文台年报" });
    expect(safeLink.getAttribute("href")).toBe("https://observatory.example/report");
    expect(safeLink.getAttribute("target")).toBe("_blank");
    expect(within(citations).queryByText("恶意脚本链接")).toBeNull();

    expect.soft(citations.querySelectorAll("li")).toHaveLength(50);
    fireEvent.click(within(citations).getByRole("button", { name: /显示更多/ }));
    expect.soft(citations.querySelectorAll("li")).toHaveLength(100);

    // Extra metadata fields collapse cleanly and Raw tab preserves original JSON
    fireEvent.click(screen.getByTestId("doc-json-meta-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("doc-json-meta-panel").textContent).toContain(
        "research-v1",
      );
    });
    fireEvent.click(screen.getByTestId("doc-mode-raw"));
    const raw = await screen.findByTestId("doc-raw-content");
    expect.soft(raw.textContent === jsonPayload).toBe(true);
    const copy = vi.fn().mockResolvedValue(undefined);
    const old = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
    try {
      fireEvent.click(screen.getByTestId("doc-copy-all-btn"));
      expect(copy.mock.calls[0]?.[0] === jsonPayload).toBe(true);
    } finally {
      if (old) Object.defineProperty(navigator, "clipboard", old);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
    invalidDetail = true;
    fireEvent.click(screen.getByTestId("doc-refresh-result-btn"));
    await screen.findByTestId("doc-result-error");
  });
});
