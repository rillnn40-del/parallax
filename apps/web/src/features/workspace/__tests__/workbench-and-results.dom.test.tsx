import {
  type BootstrapResponse,
  type CharacterDto,
  ORDINARY_TOOL_RESULT_LIMIT,
  PINNED_TOOL_RESULT_LIMIT,
  type SessionDetailDto,
  type ToolExecution,
  ToolExecutionSchema,
  type ToolPolicyResponse,
  type ToolResultDetail,
  ToolResultDetailSchema,
  type ToolResultList,
  ToolResultListSchema,
  type ToolResultOverview,
  ToolResultBindingsSchema,
  ToolResultOverviewSchema,
  type ToolResultSummary,
  type UserPersonaDto,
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppToastProvider } from "../shared/AppToastProvider.tsx";
import { WorkspaceShell } from "../shell/WorkspaceShell.tsx";
import { DocumentReaderErrorBoundary } from "../workbench/reader/DocumentReaderErrorBoundary.tsx";

const NOW = 1_760_000_000_000;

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
  if (res instanceof Promise || !("value" in res)) {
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

function errorEnvelope(status: number, code: string, message: string): Response {
  return jsonResponse(
    {
      error: { code, message, requestId: "req_test" },
      serverNowMs: NOW,
    },
    status,
  );
}

function readHeader(
  headers: HeadersInit | undefined,
  name: string,
): string | null {
  if (!headers) {
    return null;
  }
  const lower = name.toLowerCase();
  if (headers instanceof Headers) {
    return headers.get(name);
  }
  if (Array.isArray(headers)) {
    const match = headers.find(([k]) => k.toLowerCase() === lower);
    return match?.[1] ?? null;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return null;
}

function createControlledSseResponse() {
  const encoder = new TextEncoder();
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    }),
    push(payload: Record<string, unknown>) {
      controllerRef?.enqueue(
        encoder.encode(`data: ${JSON.stringify(payload)}\n\n`),
      );
    },
    close() {
      controllerRef?.close();
    },
  };
}

const CHAR_1: CharacterDto = {
  id: "char_1",
  name: "赛琳",
  description: "观星者",
  personality: "克制",
  scenario: "港口",
  firstMes: "「海雾散了。」",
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
  id: "persona_1",
  name: "旅人",
  description: "记录者",
  isDefault: true,
  version: 1,
  createdAtMs: NOW,
  updatedAtMs: NOW,
};

function makeExecution(overrides: Partial<ToolExecution>): ToolExecution {
  return parseSchema(
    ToolExecutionSchema,
    {
      executionId: "exec_default",
      sessionId: "sess_1",
      turnId: "turn_1",
      toolId: "mcp.srv_1.archive",
      toolDisplayName: "档案检索",
      effects: ["network"],
      targetSummary: "本地工坊 · archive",
      approvalMode: "ask",
      decisionMethod: "user",
      status: "succeeded",
      version: 3,
      approvalId: null,
      expiresAtMs: null,
      summary: "已返回跑团档案。",
      reason: null,
      createdAtMs: NOW - 5_000,
      updatedAtMs: NOW - 2_000,
      ...overrides,
    },
    "ToolExecutionSchema",
  );
}

function makeResultDetail(overrides: Partial<ToolResultDetail>): ToolResultDetail {
  return parseSchema(
    ToolResultDetailSchema,
    {
      executionId: "exec_doc_1",
      sessionId: "sess_1",
      turnId: "turn_1",
      sourceNodeId: "node_asst_1",
      toolId: "mcp.srv_1.archive",
      toolDisplayName: "观星站档案",
      serviceId: "srv_1",
      kind: "text",
      createdAtMs: NOW - 4_000,
      saved: false,
      expiresAtMs: null,
      content: {
        kind: "text",
        text: "# 观星站记录\n\n普通正文内容。",
      },
      ...overrides,
    },
    "ToolResultDetailSchema",
  );
}

function toSummary(detail: ToolResultDetail): ToolResultSummary {
  const { content: _content, ...summary } = detail;
  return summary;
}

class P46WorkbenchBackend {
  reply = "「档案和侦查结果都放在桌上了。」";
  secondReply: string | null = null;
  userText = "帮我查一下观星站档案并掷一次侦查。";
  detailReads: string[] = [];
  resultsBySession = new Map<string, ToolResultDetail[]>([
    ["sess_1", []],
    ["sess_2", []],
  ]);
  executionsBySession = new Map<string, ToolExecution[]>([
    ["sess_1", []],
    ["sess_2", []],
  ]);
  activeBranchBySession = new Map<string, string>([
    ["sess_1", "node_asst_1"],
    ["sess_2", "node_s2_1"],
  ]);
  pinCalls: Array<{
    sessionId: string;
    executionId: string;
    contentType: string | null;
    rawBody: string;
  }> = [];
  unpinCalls: Array<{
    sessionId: string;
    executionId: string;
    contentType: string | null;
    rawBody: string;
  }> = [];
  deleteCalls: Array<{ sessionId: string; executionId: string }> = [];
  overviewQueries: Array<{ sessionId: string }> = [];
  executionQueries: Array<{
    sessionId: string;
    limit: number | null;
    pendingOnly: string | null;
    cursor: string | null;
  }> = [];
  searchQueries: Array<{
    sessionId: string;
    q: string | null;
    saved: string | null;
    limit: number | null;
    cursor: string | null;
  }> = [];
  resolvedApprovals: Array<{ approvalId: string; body: unknown }> = [];
  nextPinError: { status: number; code: string; message: string } | null = null;
  nextUnpinError: { status: number; code: string; message: string } | null = null;
  evictOnNextUnpinExecutionId: string | null = null;
  notFoundResultIds = new Set<string>();
  deferredDetailResolvers = new Map<string, (detail: ToolResultDetail) => void>();
  deferredPinResolvers = new Map<string, () => void>();
  nextTurnSse: ReturnType<typeof createControlledSseResponse> | null = null;

  private getBranchScopedResults(sessionId: string): ToolResultDetail[] {
    const activeLeaf = this.activeBranchBySession.get(sessionId);
    const list = [...(this.resultsBySession.get(sessionId) ?? [])];
    if (sessionId === "sess_1" && activeLeaf === "node_asst_alt") {
      return list.filter((item) => item.sourceNodeId === "node_asst_alt");
    }
    return list;
  }

  private buildOverview(sessionId: string): ToolResultOverview {
    const executions = this.executionsBySession.get(sessionId) ?? [];
    const branchResults = this.getBranchScopedResults(sessionId);
    const readableResults = branchResults.filter(
      (item) => item.kind !== "unavailable",
    );
    const references: ToolResultSummary[] = readableResults.map((item) => ({
      ...toSummary(item),
      expiresAtMs: null,
    }));
    const attentionCount = executions.filter(
      (item) =>
        item.status === "pending_approval" || item.status === "unknown",
    ).length;
    const pinnedCount = references.filter((item) => item.saved).length;
    const allRecordIds = new Set<string>();
    for (const exec of executions) {
      allRecordIds.add(exec.executionId);
    }
    for (const res of this.resultsBySession.get(sessionId) ?? []) {
      allRecordIds.add(res.executionId);
    }
    const recordCount = Math.max(
      allRecordIds.size,
      references.length + attentionCount,
    );

    return parseSchema(
      ToolResultOverviewSchema,
      {
        sessionId,
        serverNowMs: NOW,
        recordCount,
        attentionCount,
        visibleResultCount: references.length,
        pinnedCount,
        references,
      },
      "ToolResultOverviewSchema",
    );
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
      characters: [CHAR_1],
      personas: [PERSONA_1],
      sessions: [
        {
          id: "sess_1",
          characterId: CHAR_1.id,
          assistantProfile: "rp",
          personaId: PERSONA_1.id,
          title: "港口跑团主线",
          activeLeafId: this.activeBranchBySession.get("sess_1") ?? "node_asst_1",
          samplingParams: { toolRetrievalArm: "catalog_plus_search" },
          loopCount: 0,
          messageCount: 2,
          version: 1,
          createdAtMs: NOW - 20_000,
          updatedAtMs: NOW - 1_000,
        },
        {
          id: "sess_2",
          characterId: CHAR_1.id,
          assistantProfile: "rp",
          personaId: PERSONA_1.id,
          title: "北塔侧线",
          activeLeafId: "node_s2_1",
          samplingParams: { toolRetrievalArm: "catalog_plus_search" },
          loopCount: 0,
          messageCount: 1,
          version: 1,
          createdAtMs: NOW - 30_000,
          updatedAtMs: NOW - 5_000,
        },
      ],
      serverNowMs: NOW,
    };
  }

  makeSessionDetail(sessionId: string): SessionDetailDto {
    if (sessionId === "sess_2") {
      return {
        session: {
          id: "sess_2",
          characterId: CHAR_1.id,
          assistantProfile: "rp",
          personaId: PERSONA_1.id,
          title: "北塔侧线",
          activeLeafId: "node_s2_1",
          samplingParams: { toolRetrievalArm: "catalog_plus_search" },
          loopCount: 0,
          messageCount: 1,
          version: 1,
          createdAtMs: NOW - 30_000,
          updatedAtMs: NOW - 5_000,
        },
        ancestry: [
          {
            id: "node_s2_1",
            sessionId: "sess_2",
            parentId: null,
            role: "assistant",
            content: "「北塔的风很大。」",
            siblingIndex: 0,
            siblingCount: 1,
            siblingIds: ["node_s2_1"],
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

    const activeLeaf = this.activeBranchBySession.get("sess_1") ?? "node_asst_1";
    const isAltBranch = activeLeaf === "node_asst_alt";
    const extraAncestry: SessionDetailDto["ancestry"] =
      !isAltBranch && this.secondReply !== null
        ? [
            {
              id: "node_user_2",
              sessionId: "sess_1",
              parentId: "node_asst_1",
              role: "user",
              content: "继续核对第二轮资料。",
              siblingIndex: 0,
              siblingCount: 1,
              siblingIds: ["node_user_2"],
              greetingIndex: null,
              starred: false,
              metadata: {},
              episodeSummary: null,
              memoryExtractedAt: null,
              version: 1,
              createdAtMs: NOW - 3_000,
              updatedAtMs: NOW - 3_000,
            },
            {
              id: "node_asst_2",
              sessionId: "sess_1",
              parentId: "node_user_2",
              role: "assistant",
              content: this.secondReply,
              siblingIndex: 0,
              siblingCount: 1,
              siblingIds: ["node_asst_2"],
              greetingIndex: null,
              starred: false,
              metadata: {},
              episodeSummary: null,
              memoryExtractedAt: null,
              version: 1,
              createdAtMs: NOW - 2_000,
              updatedAtMs: NOW - 2_000,
            },
          ]
        : [];
    const effectiveLeaf =
      extraAncestry.length > 0 ? "node_asst_2" : activeLeaf;
    return {
      session: {
        id: "sess_1",
        characterId: CHAR_1.id,
        assistantProfile: "rp",
        personaId: PERSONA_1.id,
        title: "港口跑团主线",
        activeLeafId: effectiveLeaf,
        samplingParams: { toolRetrievalArm: "catalog_plus_search" },
        loopCount: 0,
        messageCount: 2 + extraAncestry.length,
        version: 1,
        createdAtMs: NOW - 20_000,
        updatedAtMs: NOW - 1_000,
      },
      ancestry: [
        {
          id: "node_user_1",
          sessionId: "sess_1",
          parentId: null,
          role: "user",
          content: this.userText,
          siblingIndex: 0,
          siblingCount: 1,
          siblingIds: ["node_user_1"],
          greetingIndex: null,
          starred: false,
          metadata: {},
          episodeSummary: null,
          memoryExtractedAt: null,
          version: 1,
          createdAtMs: NOW - 9_000,
          updatedAtMs: NOW - 9_000,
        },
        {
          id: activeLeaf,
          sessionId: "sess_1",
          parentId: "node_user_1",
          role: "assistant",
          content: isAltBranch
            ? "「另一条分支里，潮声沉寂无声。」"
            : this.reply,
          siblingIndex: isAltBranch ? 1 : 0,
          siblingCount: 2,
          siblingIds: ["node_asst_1", "node_asst_alt"],
          greetingIndex: null,
          starred: false,
          metadata: {},
          episodeSummary: null,
          memoryExtractedAt: null,
          version: 1,
          createdAtMs: NOW - 4_000,
          updatedAtMs: NOW - 4_000,
        },
        ...extraAncestry,
      ],
      activeWorldSnapshot: null,
      sleepPending: false,
      serverNowMs: NOW,
    };
  }

  installFetchMock() {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const rawUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const url = new URL(rawUrl, "https://parallax.local");
      const method = (
        init?.method ??
        (typeof input === "object" && "method" in input ? input.method : "GET")
      ).toUpperCase();
      const path = url.pathname;

      if (path === "/api/bootstrap" && method === "GET") {
        return jsonResponse(this.makeBootstrap());
      }
      if (path === "/api/tools" && method === "GET") {
        return jsonResponse({
          tools: [],
          serverNowMs: NOW,
        });
      }
      if (path === "/api/tools/policy" && method === "GET") {
        const policy: ToolPolicyResponse = {
          scope: "global",
          ownerId: null,
          version: 1,
          tools: [],
          serverNowMs: NOW,
        };
        return jsonResponse(policy);
      }
      if (path === "/api/mcp/servers" && method === "GET") {
        return jsonResponse({ servers: [], serverNowMs: NOW });
      }
      if (path === "/api/lorebooks" && method === "GET") {
        return jsonResponse({ lorebooks: [], serverNowMs: NOW });
      }
      if (path === "/api/presets" && method === "GET") {
        return jsonResponse({ presets: [], serverNowMs: NOW });
      }

      const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(path);
      if (sessionMatch?.[1] && method === "GET") {
        return jsonResponse(this.makeSessionDetail(sessionMatch[1]));
      }

      const memMatch = /^\/api\/sessions\/([^/]+)\/memories$/.exec(path);
      if (memMatch?.[1] && method === "GET") {
        return jsonResponse({ memories: [], serverNowMs: NOW });
      }

      const policyMatch = /^\/api\/sessions\/([^/]+)\/tool-policy$/.exec(path);
      if (policyMatch?.[1] && method === "GET") {
        const policy: ToolPolicyResponse = {
          scope: "session",
          ownerId: policyMatch[1],
          approvalMode: "ask",
          branchConfirmationRequired: false,
          version: 1,
          tools: [],
          serverNowMs: NOW,
        };
        return jsonResponse(policy);
      }

      const selectBranchMatch = /^\/api\/sessions\/([^/]+)\/select-branch$/.exec(path);
      if (selectBranchMatch?.[1] && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { nodeId: string };
        this.activeBranchBySession.set(selectBranchMatch[1], body.nodeId);
        return jsonResponse(this.makeSessionDetail(selectBranchMatch[1]));
      }

      const turnMatch = /^\/api\/sessions\/([^/]+)\/turns$/.exec(path);
      if (turnMatch?.[1] && method === "POST" && this.nextTurnSse) {
        const sse = this.nextTurnSse;
        this.nextTurnSse = null;
        return sse.response;
      }

      const approvalResolveMatch = /^\/api\/tool-approvals\/([^/]+)\/resolve$/.exec(path);
      if (approvalResolveMatch?.[1] && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          sessionId: string;
          decision: "approve" | "deny";
        };
        this.resolvedApprovals.push({
          approvalId: approvalResolveMatch[1],
          body,
        });
        const list = this.executionsBySession.get(body.sessionId) ?? [];
        const target = list.find((e) => e.approvalId === approvalResolveMatch[1]);
        if (!target) {
          return errorEnvelope(404, "TOOL_APPROVAL_NOT_FOUND", "Not found");
        }
        const updated: ToolExecution = {
          ...target,
          status: body.decision === "approve" ? "approved" : "denied",
          decisionMethod: "user",
          version: target.version + 1,
        };
        this.executionsBySession.set(
          body.sessionId,
          list.map((e) => (e.executionId === target.executionId ? updated : e)),
        );
        return jsonResponse(updated);
      }

      const execsMatch = /^\/api\/sessions\/([^/]+)\/tool-executions$/.exec(path);
      if (execsMatch?.[1] && method === "GET") {
        const sid = execsMatch[1];
        const limitParam = url.searchParams.get("limit");
        const limit = limitParam ? Number(limitParam) : 50;
        const pendingOnly = url.searchParams.get("pendingOnly");
        const cursor = url.searchParams.get("cursor");
        this.executionQueries.push({
          sessionId: sid,
          limit: limitParam ? limit : null,
          pendingOnly,
          cursor,
        });
        let all = [...(this.executionsBySession.get(sid) ?? [])];
        if (pendingOnly === "true") {
          all = all.filter((item) => item.status === "pending_approval");
        }
        const offset = cursor ? Number(cursor) : 0;
        const page = all.slice(offset, offset + limit);
        const nextCursor =
          offset + limit < all.length ? String(offset + limit) : null;
        return jsonResponse({ items: page, nextCursor, serverNowMs: NOW });
      }

      const overviewMatch = /^\/api\/sessions\/([^/]+)\/tool-results\/overview$/.exec(
        path,
      );
      if (overviewMatch?.[1] && method === "GET") {
        const sid = overviewMatch[1];
        this.overviewQueries.push({ sessionId: sid });
        return jsonResponse(this.buildOverview(sid));
      }

      const bindingsMatch = /^\/api\/sessions\/([^/]+)\/tool-results\/bindings$/.exec(
        path,
      );
      if (bindingsMatch?.[1] && method === "POST") {
        const sid = bindingsMatch[1];
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: Array<{ nodeId: string; refNumbers: number[] }>;
        };
        const detail = this.makeSessionDetail(sid);
        const byNode = new Map(detail.ancestry.map((n) => [n.id, n]));
        const visible = this.getBranchScopedResults(sid).filter(
          (item) => item.kind !== "unavailable" && item.refNumber !== undefined && item.refEnd !== undefined,
        );
        const bindings: Array<{
          nodeId: string;
          refEnd: number;
          offsets: number[];
          source: ToolResultSummary;
        }> = [];
        for (const reqMsg of body.messages ?? []) {
          const node = byNode.get(reqMsg.nodeId);
          if (!node || node.role !== "assistant") continue;
          const own = visible.filter((r) => r.sourceNodeId === node.id);
          const masked = node.content
            .replace(/~~~[\s\S]*?(?:~~~|$)/g, (m) => " ".repeat(m.length))
            .replace(/```[\s\S]*?(?:```|$)/g, (m) => " ".repeat(m.length))
            .replace(/`[^`\n]+`/g, (m) => " ".repeat(m.length))
            .replace(/\[[^\]\n]+\]\([^)\n]+\)/g, (m) => " ".repeat(m.length));
          for (const refNum of reqMsg.refNumbers) {
            const matched = own.find((r) => r.refNumber === refNum);
            if (!matched || matched.refEnd === undefined) continue;
            const prefix = masked.slice(0, matched.refEnd);
            const offsets: number[] = [];
            const re = new RegExp(`\\[\\[ref:${String(refNum)}(?:\\|[^[\\]\\r\\n]+)?\\]\\]`, "g");
            for (const m of prefix.matchAll(re)) {
              offsets.push(m.index);
            }
            if (offsets.length > 0) {
              bindings.push({
                nodeId: node.id,
                refEnd: matched.refEnd,
                offsets,
                source: { ...toSummary(matched), expiresAtMs: null },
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

      const resultsListMatch = /^\/api\/sessions\/([^/]+)\/tool-results$/.exec(path);
      if (resultsListMatch?.[1] && method === "GET") {
        const sid = resultsListMatch[1];
        const q = url.searchParams.get("q");
        const saved = url.searchParams.get("saved");
        const limitParam = url.searchParams.get("limit");
        const limit = limitParam ? Number(limitParam) : 20;
        const cursor = url.searchParams.get("cursor");
        this.searchQueries.push({
          sessionId: sid,
          q,
          saved,
          limit: limitParam ? limit : null,
          cursor,
        });
        let list = this.getBranchScopedResults(sid);
        if (saved === "true") {
          list = list.filter((item) => item.saved);
        } else if (saved === "false") {
          list = list.filter((item) => !item.saved);
        }
        if (q && q.trim().length > 0) {
          const needle = q.trim().toLowerCase();
          list = list.filter((item) => {
            const text =
              item.content.kind === "unavailable"
                ? ""
                : item.content.kind === "workspace_diff"
                  ? (item.content.diffText ?? "")
                  : item.content.kind === "program_run"
                    ? (item.content.outputText ?? "")
                    : item.content.kind === "document_excerpt"
                      ? (item.content.segments?.map((s) => s.text).join("\n") ?? "")
                      : (item.content.text ?? "");
            return (
              item.toolDisplayName.toLowerCase().includes(needle) ||
              text.toLowerCase().includes(needle)
            );
          });
        }
        const offset = cursor ? Number(cursor) : 0;
        const page = list.slice(offset, offset + limit);
        const nextCursor =
          offset + limit < list.length ? String(offset + limit) : null;
        const payload: ToolResultList = parseSchema(
          ToolResultListSchema,
          {
            items: page.map(toSummary),
            nextCursor,
            serverNowMs: NOW,
          },
          "ToolResultListSchema",
        );
        return jsonResponse(payload);
      }

      const pinMatch = /^\/api\/sessions\/([^/]+)\/tool-results\/([^/]+)\/(pin|save)$/.exec(
        path,
      );
      if (pinMatch?.[1] && pinMatch[2] && method === "POST") {
        const sid = pinMatch[1];
        const eid = pinMatch[2];
        const contentType = readHeader(init?.headers, "content-type");
        const rawBody = String(init?.body ?? "");
        this.pinCalls.push({ sessionId: sid, executionId: eid, contentType, rawBody });
        const deferKey = `${sid}:${eid}`;
        if (this.deferredPinResolvers.has(deferKey)) {
          await new Promise<void>((resolve) => {
            this.deferredPinResolvers.set(deferKey, resolve);
          });
        }
        if (this.nextPinError) {
          const err = this.nextPinError;
          this.nextPinError = null;
          return errorEnvelope(err.status, err.code, err.message);
        }
        const list = this.resultsBySession.get(sid) ?? [];
        const idx = list.findIndex((item) => item.executionId === eid);
        if (idx < 0) {
          return errorEnvelope(404, "TOOL_RESULT_NOT_FOUND", "Result not found");
        }
        const target = list[idx]!;
        if (target.kind === "unavailable") {
          return errorEnvelope(409, "TOOL_RESULT_UNAVAILABLE", "Unavailable");
        }
        const updated: ToolResultDetail = {
          ...target,
          saved: true,
          expiresAtMs: null,
        };
        this.resultsBySession.set(
          sid,
          list.map((item) => (item.executionId === eid ? updated : item)),
        );
        return new Response(null, { status: 204 });
      }

      const unpinMatch = /^\/api\/sessions\/([^/]+)\/tool-results\/([^/]+)\/unpin$/.exec(
        path,
      );
      if (unpinMatch?.[1] && unpinMatch[2] && method === "POST") {
        const sid = unpinMatch[1];
        const eid = unpinMatch[2];
        const contentType = readHeader(init?.headers, "content-type");
        const rawBody = String(init?.body ?? "");
        this.unpinCalls.push({ sessionId: sid, executionId: eid, contentType, rawBody });
        if (this.nextUnpinError) {
          const err = this.nextUnpinError;
          this.nextUnpinError = null;
          return errorEnvelope(err.status, err.code, err.message);
        }
        const list = this.resultsBySession.get(sid) ?? [];
        const idx = list.findIndex((item) => item.executionId === eid);
        if (idx < 0) {
          return errorEnvelope(404, "TOOL_RESULT_NOT_FOUND", "Result not found");
        }
        const target = list[idx]!;
        const updated: ToolResultDetail = {
          ...target,
          saved: false,
          expiresAtMs: null,
        };
        const evictId = this.evictOnNextUnpinExecutionId;
        this.evictOnNextUnpinExecutionId = null;
        const nextList = list
          .map((item) => (item.executionId === eid ? updated : item))
          .filter((item) => (evictId ? item.executionId !== evictId : true));
        this.resultsBySession.set(sid, nextList);
        return new Response(null, { status: 204 });
      }

      const resultDetailMatch = /^\/api\/sessions\/([^/]+)\/tool-results\/([^/]+)$/.exec(
        path,
      );
      if (resultDetailMatch?.[1] && resultDetailMatch[2]) {
        const sid = resultDetailMatch[1];
        const eid = resultDetailMatch[2];
        if (method === "DELETE") {
          this.deleteCalls.push({ sessionId: sid, executionId: eid });
          const list = this.resultsBySession.get(sid) ?? [];
          this.resultsBySession.set(
            sid,
            list.filter((item) => item.executionId !== eid),
          );
          return new Response(null, { status: 204 });
        }
        if (method === "GET") {
          this.detailReads.push(eid);
          if (this.notFoundResultIds.has(eid)) {
            return errorEnvelope(
              404,
              "TOOL_RESULT_NOT_FOUND",
              "Result deleted or unavailable",
            );
          }
          const deferKey = `${sid}:${eid}`;
          if (this.deferredDetailResolvers.has(deferKey)) {
            return new Promise<Response>((resolve) => {
              this.deferredDetailResolvers.set(deferKey, (detail) => {
                resolve(jsonResponse(detail));
              });
            });
          }
          const list = this.getBranchScopedResults(sid);
          const found = list.find((item) => item.executionId === eid);
          if (!found) {
            return errorEnvelope(404, "TOOL_RESULT_NOT_FOUND", "Result not found");
          }
          return jsonResponse(found);
        }
      }

      return jsonResponse({}, 200);
    });
  }
}

function createControllableMatchMedia(
  initialWidth: number,
  initialReducedMotion = false,
) {
  let width = initialWidth;
  let reducedMotion = initialReducedMotion;
  const listeners = new Map<string, Set<() => void>>();

  const evaluate = (query: string): boolean => {
    if (query.includes("prefers-reduced-motion: reduce")) {
      return reducedMotion;
    }
    const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query);
    if (maxMatch?.[1]) {
      return width <= Number(maxMatch[1]);
    }
    const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query);
    if (minMatch?.[1]) {
      return width >= Number(minMatch[1]);
    }
    return false;
  };

  const mock = vi.fn((query: string): MediaQueryList => {
    let set = listeners.get(query);
    if (!set) {
      set = new Set();
      listeners.set(query, set);
    }
    return {
      get matches() {
        return evaluate(query);
      },
      media: query,
      onchange: null,
      addEventListener: (_event: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === "function") {
          set?.add(cb as () => void);
        }
      },
      removeEventListener: (_event: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === "function") {
          set?.delete(cb as () => void);
        }
      },
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    };
  });

  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: mock,
  });

  return {
    setWidth(nextWidth: number) {
      width = nextWidth;
      for (const set of listeners.values()) {
        for (const cb of set) {
          cb();
        }
      }
    },
    setReducedMotion(nextReduced: boolean) {
      reducedMotion = nextReduced;
      for (const set of listeners.values()) {
        for (const cb of set) {
          cb();
        }
      }
    },
  };
}

function renderWorkspace(initialUrl = "/app?view=chat&session=sess_1") {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  const rootRoute = createRootRoute();
  const appRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/app",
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

describe("P4.5 & P4.6 Frontend · Workbench, Persistent Results, Favorites & Main-Stage FLIP", () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.localStorage.clear();
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: originalMatchMedia,
    });
  });

  it("renders only bound reply markers, preserves Markdown boundaries and reuses a result tab", async () => {
    createControllableMatchMedia(1600);
    const backend = new P46WorkbenchBackend();
    const original = '「星图 [[ref:2]]」 **再看 [[ref:2]]** 假 [[ref:9]]\n\n' +
      '[链接 [[ref:1]]](https://example.test/) `[[ref:1]]`\n\n~~~js\nconst msg = "[[ref:1]]";\n~~~';
    backend.userText = "用户 [[ref:2]]";
    backend.reply = original + "\n\n续写 [[ref:1]]";
    const first = makeResultDetail({ refNumber: 1, refEnd: original.length });
    const second = makeResultDetail({ executionId: "exec_two", toolDisplayName: "星图", refNumber: 2,
      refEnd: original.length, content: { kind: "text", text: "第二份原文" } });
    backend.resultsBySession.set("sess_1", [second, first]);
    const requests = backend.installFetchMock();
    renderWorkspace();
    const turn = await screen.findByTestId("turn-row-node_asst_1");
    const refs = await within(turn).findAllByRole("button", { name: "查看来源 2：星图" });
    expect(refs).toHaveLength(2);
    expect(refs[0]!.closest(".oa-voice-dialogue")).toBeTruthy();
    expect(refs[1]!.closest("strong")).toBeTruthy();
    expect(turn.textContent).toContain("假 [[ref:9]]");
    expect(turn.textContent).toContain("续写 [[ref:1]]");
    expect(screen.getByTestId("turn-row-node_user_1").textContent).toContain("用户 [[ref:2]]");
    expect(turn.querySelector("a")?.textContent).toContain("[[ref:1]]");
    expect(turn.querySelector("a button, code button")).toBeNull();
    expect(turn.querySelector("pre code")?.textContent).toContain('"[[ref:1]]"');
    expect(within(turn).getByTestId("turn-tool-result-ref-exec_doc_1")).toBeTruthy();
    expect(within(turn).queryByTestId("turn-tool-result-ref-exec_two")).toBeNull();
    expect(backend.detailReads).toEqual([]);
    refs[0]!.focus();
    expect(document.activeElement).toBe(refs[0]);
    fireEvent.click(refs[0]!);
    await screen.findByText("第二份原文", {}, { timeout: 6000 });
    fireEvent.click(refs[1]!);
    expect(screen.getAllByTestId("workbench-tab-result:exec_two")).toHaveLength(1);
    expect(backend.detailReads.every(id => id === "exec_two")).toBe(true);
    expect(requests.mock.calls.some(([url]) => /\/(turns|connect|refresh)$/.test(String(url)))).toBe(false);
    fireEvent.click(screen.getByTestId("single-sibling-fork-node_asst_1"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "查看来源 2：星图" })).toBeNull());
  }, 15000);

  it("matches literal source tokens after name expansion and Markdown entity decoding without binding continuations", async () => {
    createControllableMatchMedia(1600);
    const backend = new P46WorkbenchBackend();
    const original = "{{char}} &amp; A [[ref:1]] · \u0026#91;[ref:2]]";
    backend.reply = original + " 续写 [[ref:2]]";
    backend.resultsBySession.set("sess_1", [
      makeResultDetail({ refNumber: 1, refEnd: original.length }),
      makeResultDetail({ executionId: "two", refNumber: 2, refEnd: original.length }),
    ]);
    backend.installFetchMock();
    renderWorkspace();
    await screen.findByRole("button", { name: "查看来源 1：观星站档案" });
    expect(screen.queryByRole("button", { name: "查看来源 2：观星站档案" })).toBeNull();
    expect(screen.getByTestId("turn-tool-result-ref-two")).toBeTruthy();
    expect(backend.detailReads).toEqual([]);
  });

  it("keeps legacy markers literal, removes deleted bindings without renumbering and returns on narrow screens", async () => {
    createControllableMatchMedia(390);
    const backend = new P46WorkbenchBackend();
    backend.reply = "失效 [[ref:1]] 保留 [[ref:2]]";
    backend.resultsBySession.set("sess_1", [makeResultDetail({ executionId: "survivor", refNumber: 2,
      refEnd: backend.reply.length, toolDisplayName: "保留来源" }), makeResultDetail({ executionId: "legacy" })]);
    backend.installFetchMock();
    renderWorkspace();
    const inline = await screen.findByRole("button", { name: "查看来源 2：保留来源" });
    expect(screen.getByTestId("turn-row-node_asst_1").textContent).toContain("失效 [[ref:1]]");
    expect(screen.getByTestId("turn-tool-result-ref-legacy")).toBeTruthy();
    fireEvent.click(inline);
    await screen.findByTestId("workbench-result-tab-survivor");
    fireEvent.click(screen.getByTestId("workbench-mobile-back-btn"));
    await waitFor(() => expect(screen.queryByTestId("chat-workbench-pane")).toBeNull());
    expect(screen.getByRole("button", { name: "查看来源 2：保留来源" })).toBeTruthy();
  });

  it("isolates same-numbered citations across replies, reverts only a deleted source to literal text, preserves inline strong quotes, and keeps chunked streaming markers literal until done", async () => {
    createControllableMatchMedia(1600);
    const backend = new P46WorkbenchBackend();
    backend.reply = '首轮要点 [[ref:1]] 与 **"星图" [[ref:2]]**。';
    const turn1Doc1 = makeResultDetail({
      executionId: "exec_t1_r1",
      sourceNodeId: "node_asst_1",
      toolDisplayName: "首轮档案甲",
      refNumber: 1,
      refEnd: backend.reply.length,
      content: { kind: "text", text: "首轮甲正文" },
    });
    const turn1Doc2 = makeResultDetail({
      executionId: "exec_t1_r2",
      sourceNodeId: "node_asst_1",
      toolDisplayName: "首轮星图乙",
      refNumber: 2,
      refEnd: backend.reply.length,
      content: { kind: "text", text: "首轮乙正文" },
    });
    backend.resultsBySession.set("sess_1", [turn1Doc2, turn1Doc1]);
    backend.installFetchMock();

    renderWorkspace();

    const turn1 = await screen.findByTestId("turn-row-node_asst_1");
    const t1Ref1 = await within(turn1).findByRole("button", {
      name: "查看来源 1：首轮档案甲",
    });
    const t1Ref2 = within(turn1).getByRole("button", {
      name: "查看来源 2：首轮星图乙",
    });
    // Paired straight quotes inside <strong> alongside inline [[ref:2]] still render as RP curly quotes
    expect(t1Ref2.closest("strong")?.textContent).toContain("“星图”");

    // 1) Chunked SSE streaming: split `[[` + `ref:1]]` stays literal plain text during streaming
    const sse = createControlledSseResponse();
    backend.nextTurnSse = sse;
    fireEvent.change(screen.getByTestId("composer-textarea"), {
      target: { value: "继续核对第二轮资料。" },
    });
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    await act(async () => {
      sse.push({ type: "delta", delta: "次轮结论 [[" });
      sse.push({ type: "delta", delta: "ref:1]] 待发布" });
      await new Promise((r) => setTimeout(r, 30));
    });
    const streamRow = await screen.findByTestId("active-stream-row");
    expect(streamRow.textContent).toContain("次轮结论 [[ref:1]] 待发布");
    expect(within(streamRow).queryByRole("button", { name: /查看来源/ })).toBeNull();
    expect(backend.detailReads).toEqual([]);

    // Commit turn 2 with its own refNumber=1 bound to node_asst_2
    const turn2Text = "次轮结论 [[ref:1]] 待发布";
    const turn2Doc1 = makeResultDetail({
      executionId: "exec_t2_r1",
      sourceNodeId: "node_asst_2",
      toolDisplayName: "次轮日志丙",
      refNumber: 1,
      refEnd: turn2Text.length,
      content: { kind: "text", text: "次轮丙正文" },
    });
    await act(async () => {
      backend.secondReply = turn2Text;
      backend.resultsBySession.set("sess_1", [turn2Doc1, turn1Doc2, turn1Doc1]);
      sse.push({
        type: "done",
        assistantNodeId: "node_asst_2",
        promptTokens: 12,
        completionTokens: 8,
        serverNowMs: NOW + 1_000,
      });
      sse.close();
    });

    // 2) Cross-reply isolation: both Turn 1 and Turn 2 bind [[ref:1]] to their own distinct sources
    const turn2 = await screen.findByTestId("turn-row-node_asst_2");
    const t2Ref1 = await within(turn2).findByRole("button", {
      name: "查看来源 1：次轮日志丙",
    });
    fireEvent.click(t2Ref1);
    await screen.findByText("次轮丙正文", {}, { timeout: 6000 });

    fireEvent.click(t1Ref1);
    await screen.findByText("首轮甲正文", {}, { timeout: 6000 });

    // 3) Deleting Turn 1's ref 1 reverts ONLY [[ref:1]] on Turn 1 to plain text; ref 2 & Turn 2 ref 1 stay valid
    fireEvent.click(await screen.findByTestId("doc-delete-result-btn"));
    fireEvent.click(await screen.findByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(
        within(turn1).queryByRole("button", { name: "查看来源 1：首轮档案甲" }),
      ).toBeNull();
      expect(turn1.textContent).toContain("首轮要点 [[ref:1]]");
    });
    expect(
      within(turn1).getByRole("button", { name: "查看来源 2：首轮星图乙" }),
    ).toBeTruthy();
    expect(
      within(turn2).getByRole("button", { name: "查看来源 1：次轮日志丙" }),
    ).toBeTruthy();

    fireEvent.click(
      within(turn1).getByRole("button", { name: "查看来源 2：首轮星图乙" }),
    );
    await screen.findByText("首轮乙正文", {}, { timeout: 6000 });
  }, 15_000);

  it("supports default-collapsed shell, optical centering offset, divider resize, draft-preserving maximize, medium auto-collapse, and narrow full-screen with inline pending/unknown", async () => {
    const media = createControllableMatchMedia(1600);
    const backend = new P46WorkbenchBackend();
    backend.executionsBySession.set("sess_1", [
      makeExecution({
        executionId: "exec_pend_1",
        approvalId: "appr_pend_1",
        status: "pending_approval",
        decisionMethod: "pending",
        expiresAtMs: NOW + 60_000,
        summary: null,
        reason: "ask",
      }),
      makeExecution({
        executionId: "exec_unk_1",
        status: "unknown",
        decisionMethod: "user",
        summary: null,
        reason: "result_unverified",
      }),
    ]);
    backend.installFetchMock();

    renderWorkspace("/app?view=chat&session=sess_1");

    const shell = await screen.findByTestId("workspace-shell");
    expect(shell.getAttribute("data-workbench-open")).toBe("false");
    expect(screen.queryByTestId("chat-workbench-pane")).toBeNull();
    expect(shell.style.getPropertyValue("--oa-right-w")).toBe("0px");

    // Subtle attention indicator dot appears on far-right toggle icon while workbench is closed
    const indicator = await screen.findByTestId("chat-workbench-indicator-dot");
    expect(indicator.getAttribute("data-kind")).toBe("attention");

    // Pending approval & unknown stay immediately visible & actionable inline while workbench is closed
    const strip = await screen.findByTestId("session-execution-ledger-strip");
    expect(strip.textContent).toContain("等待批准");
    expect(strip.textContent).toContain("结果待核实");
    expect(screen.getByTestId("inline-approval-approve-exec_pend_1")).toBeTruthy();

    // Type draft into composer before opening/maximizing workbench
    const composer = screen.getByTestId("composer-textarea") as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "保留草稿不丢失" } });
    expect(composer.value).toBe("保留草稿不丢失");

    // Open right workbench via minimal topbar icon toggle
    fireEvent.click(screen.getByTestId("chat-workbench-toggle-btn"));
    const pane = await screen.findByTestId("chat-workbench-pane");
    expect(shell.getAttribute("data-workbench-open")).toBe("true");
    expect(shell.style.getPropertyValue("--oa-right-w")).toBe("320px");
    expect(pane.getAttribute("data-maximized")).toBe("false");
    expect(pane.getAttribute("data-surface")).toBe("rail");
    expect(pane.getAttribute("data-compact")).toBe("true");

    // Resize via tonal divider keyboard interaction updates --oa-right-w & persists width only
    const divider = screen.getByTestId("workbench-resize-divider");
    fireEvent.keyDown(divider, { key: "ArrowLeft" });
    expect(shell.style.getPropertyValue("--oa-right-w")).toBe("344px");
    expect(window.localStorage.getItem("parallax.workbenchWidth")).toBe("344");

    // Double-click resets width cleanly to default 320px
    fireEvent.doubleClick(divider);
    expect(shell.style.getPropertyValue("--oa-right-w")).toBe("320px");
    expect(window.localStorage.getItem("parallax.workbenchWidth")).toBe("320");

    // Tier-1 wide split mode expands side-by-side without overwriting saved 320px wing preference
    fireEvent.click(screen.getByTestId("workbench-split-btn"));
    expect(pane.getAttribute("data-size-tier")).toBe("split");
    expect(pane.getAttribute("data-surface")).toBe("rail");
    expect(pane.getAttribute("data-compact")).toBe("false");
    expect(shell.style.getPropertyValue("--oa-right-w")).toBe(
      "clamp(480px, 48vw, 920px)",
    );
    expect(window.localStorage.getItem("parallax.workbenchWidth")).toBe("320");

    // Tier-2 maximize from split uses optical centering & restores back to split on exit
    fireEvent.click(screen.getByTestId("workbench-maximize-btn"));
    expect(pane.getAttribute("data-size-tier")).toBe("maximized");
    expect(pane.getAttribute("data-maximized")).toBe("true");
    expect(pane.getAttribute("data-surface")).toBe("canvas");
    expect(shell.style.getPropertyValue("--oa-right-w")).toBe("0px");
    expect(
      screen
        .getByTestId("workbench-start-page")
        .querySelector(".oa-optical-col"),
    ).toBeTruthy();

    fireEvent.click(screen.getByTestId("workbench-maximize-btn"));
    expect(pane.getAttribute("data-size-tier")).toBe("split");
    expect(pane.getAttribute("data-maximized")).toBe("false");
    expect(pane.getAttribute("data-surface")).toBe("rail");
    expect(
      (screen.getByTestId("composer-textarea") as HTMLTextAreaElement).value,
    ).toBe("保留草稿不丢失");

    // Compact-wide viewport (1360px–1599px): split tier auto-collapses left rail; expanding rail drops to docked 320px
    await act(async () => {
      media.setWidth(1440);
    });
    expect(shell.getAttribute("data-rail-collapsed")).toBe("true");
    fireEvent.click(screen.getByTestId("expand-rail-btn"));
    expect(shell.getAttribute("data-workbench-open")).toBe("true");
    expect(shell.getAttribute("data-rail-collapsed")).toBe("false");
    expect(pane.getAttribute("data-size-tier")).toBe("docked");
    expect(shell.style.getPropertyValue("--oa-right-w")).toBe("320px");

    // Medium viewport (901px–1359px): workbench auto-collapses left rail; expanding rail closes workbench
    await act(async () => {
      media.setWidth(1180);
    });
    expect(shell.getAttribute("data-rail-collapsed")).toBe("true");
    fireEvent.click(screen.getByTestId("expand-rail-btn"));
    expect(shell.getAttribute("data-workbench-open")).toBe("false");
    expect(shell.getAttribute("data-rail-collapsed")).toBe("false");

    // Narrow viewport (<=900px): full-screen overlay layer with return-to-chat button
    await act(async () => {
      media.setWidth(760);
    });
    // Pending approval remains actionable inline on narrow viewport while workbench is closed
    expect(screen.getByTestId("inline-approval-deny-exec_pend_1")).toBeTruthy();

    fireEvent.click(screen.getByTestId("chat-workbench-toggle-btn"));
    const narrowPane = await screen.findByTestId("chat-workbench-pane");
    expect(narrowPane.getAttribute("data-narrow")).toBe("true");
    fireEvent.click(screen.getByTestId("workbench-mobile-back-btn"));
    expect(screen.queryByTestId("chat-workbench-pane")).toBeNull();
  });

  it("handles browser-style dynamic tabs, DSH start search, antique-brass turn refs from overview, per-tab scroll, non-stealing new results, and zero DELETE on tab close", async () => {
    createControllableMatchMedia(1600);
    const backend = new P46WorkbenchBackend();
    const doc1 = makeResultDetail({
      executionId: "exec_doc_1",
      toolDisplayName: "观星站日志",
      kind: "text",
      content: { kind: "text", text: "# 观星站日志\n\n今夜星象清晰。🎲\n…（已截断）" },
    });
    const doc2 = makeResultDetail({
      executionId: "exec_dice_1",
      toolDisplayName: "侦查检定",
      kind: "dice",
      saved: true,
      expiresAtMs: null,
      content: {
        kind: "dice",
        text: '{"type":"dice","expression":"1d100","rolls":[28],"total":28,"verdict":"困难成功"}',
        dice: {
          type: "dice",
          expression: "1d100",
          rolls: [28],
          total: 28,
          verdict: "困难成功",
        },
      },
    });
    backend.resultsBySession.set("sess_1", [doc1, doc2]);
    backend.installFetchMock();

    renderWorkspace("/app?view=chat&session=sess_1");

    // Antique-brass inline result references attached to assistant turn via /overview
    const turnRefs = await screen.findByTestId("turn-tool-results-node_asst_1");
    expect(turnRefs.textContent).toContain("观星站日志");
    expect(turnRefs.textContent).toContain("侦查检定");

    // Clicking first antique-brass ref opens workbench & result tab 1
    fireEvent.click(screen.getByTestId("turn-tool-result-ref-exec_doc_1"));
    await screen.findByTestId("workbench-result-tab-exec_doc_1");
    await screen.findByTestId("doc-rich-content", {}, { timeout: 6000 });

    const reader = screen.getByTestId("doc-rich-content");
    expect(reader.textContent).toContain("今夜星象清晰。🎲");
    expect(reader.textContent).toContain("已截断");

    // Persist scrollTop on tab 1
    const scroll1 = screen.getByTestId("workbench-scroll-result:exec_doc_1");
    scroll1.scrollTop = 180;
    fireEvent.scroll(scroll1);

    // Clicking second ref opens second tab without overwriting first tab
    fireEvent.click(screen.getByTestId("turn-tool-result-ref-exec_dice_1"));
    await screen.findByTestId("workbench-result-tab-exec_dice_1");
    expect(screen.getByTestId("workbench-tab-result:exec_doc_1")).toBeTruthy();
    expect(screen.getByTestId("workbench-tab-result:exec_dice_1")).toBeTruthy();

    // Switching back to tab 1 restores its independent reading scrollTop
    fireEvent.click(screen.getByTestId("workbench-tab-result:exec_doc_1"));
    await screen.findByTestId("doc-rich-content");
    await waitFor(() => {
      expect(
        screen.getByTestId("workbench-scroll-result:exec_doc_1").scrollTop,
      ).toBe(180);
    });

    // Jumping to source node flashes the assistant turn row
    fireEvent.click(await screen.findByTestId("doc-jump-source-btn"));
    await waitFor(() => {
      expect(
        screen
          .getByTestId("turn-row-node_asst_1")
          .className.includes("oa-turn-flash"),
      ).toBe(true);
    });

    // New result arriving after SSE done does NOT steal focus from open doc_1 tab
    const sse = createControlledSseResponse();
    backend.nextTurnSse = sse;
    fireEvent.change(screen.getByTestId("composer-textarea"), {
      target: { value: "继续查询" },
    });
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    const doc3 = makeResultDetail({
      executionId: "exec_new_3",
      toolDisplayName: "新潮汐表",
      kind: "text",
      content: { kind: "text", text: "高潮 21:30" },
    });
    await act(async () => {
      backend.resultsBySession.set("sess_1", [doc3, doc1, doc2]);
      sse.push({ type: "delta", delta: "潮汐表已查好。" });
      sse.push({
        type: "done",
        assistantNodeId: "node_asst_1",
        promptTokens: 10,
        completionTokens: 8,
        serverNowMs: NOW + 1_000,
      });
      sse.close();
    });
    // Still reading exec_doc_1 — never stolen!
    expect(screen.getByTestId("workbench-result-tab-exec_doc_1")).toBeTruthy();
    expect(
      screen
        .getByTestId("workbench-tab-item-result:exec_doc_1")
        .getAttribute("data-active"),
    ).toBe("true");

    // Closing workbench shows subtle gold indicator dot for unseen new result
    fireEvent.click(screen.getByTestId("workbench-close-btn"));
    const newDot = await screen.findByTestId("chat-workbench-indicator-dot");
    expect(newDot.getAttribute("data-kind")).toBe("new");

    // Reopen workbench -> open Start page via `+` -> verify DSH search & real launch cards only
    fireEvent.click(screen.getByTestId("chat-workbench-toggle-btn"));
    // Overflow belongs to the tab list, not the row containing the fixed + button.
    const tabList = screen.getByRole("tablist", { name: "工作台标签页" });
    expect(tabList.classList.contains("overflow-x-auto")).toBe(true);
    expect(tabList.contains(screen.getByTestId("workbench-new-tab-btn"))).toBe(false);
    fireEvent.click(screen.getByTestId("workbench-new-tab-btn"));
    const startPage = await screen.findByTestId("workbench-start-page");
    expect(within(startPage).getByTestId("workbench-launch-records")).toBeTruthy();
    expect(within(startPage).getByTestId("workbench-launch-saved")).toBeTruthy();
    // Unified search hits backend `?q=星象&limit=20`
    fireEvent.change(screen.getByTestId("workbench-start-search-input"), {
      target: { value: "星象" },
    });
    fireEvent.keyDown(screen.getByTestId("workbench-start-search-input"), {
      key: "Enter",
    });
    await screen.findByTestId("workbench-search-hit-exec_doc_1");
    expect(
      backend.searchQueries.some(
        (entry) =>
          entry.sessionId === "sess_1" &&
          entry.q === "星象" &&
          entry.limit === 20,
      ),
    ).toBe(true);

    // Closing every tab NEVER fires DELETE and closing the last tab falls back to Start page
    fireEvent.click(screen.getByTestId("workbench-tab-close-result:exec_doc_1"));
    fireEvent.click(screen.getByTestId("workbench-tab-close-result:exec_dice_1"));
    fireEvent.click(screen.getByTestId("workbench-tab-close-start"));
    await screen.findByTestId("workbench-start-page");
    expect(backend.deleteCalls).toHaveLength(0);
  }, 15_000);

  it("enforces pin ({}), 409 limit/conflict & 500 write-failed without retry, permanent delete without losing ledger/chat, 404 unavailable view, branch invalidation, cross-session isolation, and zero localStorage body persistence", async () => {
    createControllableMatchMedia(1600);
    const backend = new P46WorkbenchBackend();
    const secretBody = "CONFIDENTIAL_TOOL_RESULT_BODY_DO_NOT_PERSIST";
    const doc1 = makeResultDetail({
      executionId: "exec_pin_1",
      toolDisplayName: "港口清单",
      kind: "text",
      saved: false,
      content: { kind: "text", text: secretBody },
    });
    const doc2 = makeResultDetail({
      executionId: "exec_limit_2",
      toolDisplayName: "备选报告",
      kind: "text",
      saved: false,
      content: { kind: "text", text: "备选正文" },
    });
    const docS2 = makeResultDetail({
      executionId: "exec_s2_1",
      sessionId: "sess_2",
      sourceNodeId: "node_s2_1",
      toolDisplayName: "北塔记录",
      kind: "text",
      content: { kind: "text", text: "北塔专属内容" },
    });
    backend.resultsBySession.set("sess_1", [doc1, doc2]);
    backend.resultsBySession.set("sess_2", [docS2]);
    backend.executionsBySession.set("sess_1", [
      makeExecution({
        executionId: "exec_pin_1",
        toolDisplayName: "港口清单",
      }),
      makeExecution({
        executionId: "exec_limit_2",
        toolDisplayName: "备选报告",
      }),
    ]);
    backend.installFetchMock();

    renderWorkspace("/app?view=chat&session=sess_1");

    // Open doc1 -> streamlined subtitle omits redundant "自动保留在本机" & expiry countdown -> pin sends strict `{}`
    fireEvent.click(await screen.findByTestId("turn-tool-result-ref-exec_pin_1"));
    await screen.findByTestId("doc-rich-content", {}, { timeout: 6000 });
    expect(
      screen.getByTestId("workbench-result-tab-exec_pin_1").textContent,
    ).not.toContain("自动保留在本机");
    expect(
      screen.getByTestId("workbench-result-tab-exec_pin_1").textContent,
    ).not.toContain("后过期");

    fireEvent.click(screen.getByTestId("doc-pin-result-btn"));
    await screen.findByTestId("doc-unpin-result-btn");
    expect(backend.pinCalls).toHaveLength(1);
    expect(backend.pinCalls[0]?.rawBody).toBe("{}");
    expect(backend.pinCalls[0]?.contentType).toContain("application/json");
    expect(
      screen.getByTestId("workbench-result-tab-exec_pin_1").textContent,
    ).toContain("已收藏资料");

    // Pin doc2 with 409 TOOL_RESULT_LIMIT -> surfaces clear Chinese message, no blind retry, stays unpinned
    backend.nextPinError = {
      status: 409,
      code: "TOOL_RESULT_LIMIT",
      message: "Limit reached",
    };
    fireEvent.click(screen.getByTestId("turn-tool-result-ref-exec_limit_2"));
    await screen.findByTestId("workbench-result-tab-exec_limit_2");
    fireEvent.click(await screen.findByTestId("doc-pin-result-btn"));
    await waitFor(() => {
      expect(backend.pinCalls).toHaveLength(2);
    });
    expect(document.body.textContent).toContain("收藏资料已达上限");
    expect(screen.queryByTestId("doc-unpin-result-btn")).toBeNull();
    expect(screen.getByTestId("doc-pin-result-btn")).toBeTruthy();

    // Pin doc2 with 409 TOOL_RESULT_CONFLICT -> refreshes & reports conflict, no blind retry
    backend.nextPinError = {
      status: 409,
      code: "TOOL_RESULT_CONFLICT",
      message: "Conflict",
    };
    fireEvent.click(screen.getByTestId("doc-pin-result-btn"));
    await waitFor(() => {
      expect(backend.pinCalls).toHaveLength(3);
      expect(document.body.textContent).toContain("该结果状态已在别处更新");
    });

    // Pin doc2 with 500 TOOL_RESULT_WRITE_FAILED -> reports local save error, no blind retry
    await screen.findByTestId("doc-pin-result-btn");
    backend.nextPinError = {
      status: 500,
      code: "TOOL_RESULT_WRITE_FAILED",
      message: "SQLite write failed",
    };
    fireEvent.click(screen.getByTestId("doc-pin-result-btn"));
    await waitFor(() => {
      expect(backend.pinCalls).toHaveLength(4);
      expect(document.body.textContent).toContain("本机保存操作失败");
    });

    // Permanent delete of pinned doc1 via ConfirmDialog does NOT delete chat message or execution ledger
    fireEvent.click(screen.getByTestId("workbench-tab-result:exec_pin_1"));
    await screen.findByTestId("workbench-result-tab-exec_pin_1");
    fireEvent.click(await screen.findByTestId("doc-delete-result-btn"));
    const confirmBtn = await screen.findByRole("button", { name: "确认删除" });
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(backend.deleteCalls).toHaveLength(1);
      expect(backend.deleteCalls[0]?.executionId).toBe("exec_pin_1");
    });
    expect(screen.getByTestId("turn-row-node_asst_1")).toBeTruthy();
    expect(screen.queryByTestId("workbench-tab-result:exec_pin_1")).toBeNull();

    // Opening 404 TOOL_RESULT_NOT_FOUND renders calm unavailable state with no retry-tool or pin button
    fireEvent.click(screen.getByTestId("workbench-tab-result:exec_limit_2"));
    await screen.findByTestId("doc-rich-content");
    backend.notFoundResultIds.add("exec_limit_2");
    await waitFor(() => {
      expect(
        (screen.getByTestId("doc-refresh-result-btn") as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    });
    fireEvent.click(screen.getByTestId("doc-refresh-result-btn"));
    const notFound = await screen.findByTestId("doc-result-not-found");
    expect(notFound.textContent).toContain("该结果已不可查看");
    expect(notFound.textContent).not.toContain("重新执行");
    expect(screen.queryByTestId("doc-pin-result-btn")).toBeNull();
    expect(screen.queryByTestId("doc-unpin-result-btn")).toBeNull();

    // Switching branch invalidates tool results for old branch
    fireEvent.click(screen.getByTestId("single-sibling-fork-node_asst_1"));
    await waitFor(() => {
      expect(screen.queryByTestId("turn-tool-results-node_asst_1")).toBeNull();
    });

    // Session switch isolates tabs & discards late responses from previous session
    let capturedLateResolve: ((detail: ToolResultDetail) => void) | null = null;
    backend.notFoundResultIds.delete("exec_limit_2");
    backend.deferredDetailResolvers.set("sess_1:exec_limit_2", () => {});
    fireEvent.click(screen.getByTestId("doc-refresh-result-btn"));
    await waitFor(() => {
      const fn = backend.deferredDetailResolvers.get("sess_1:exec_limit_2");
      if (fn) {
        capturedLateResolve = fn;
      }
      expect(capturedLateResolve).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("session-item-sess_2"));
    await screen.findByTestId("turn-tool-results-node_s2_1");
    // Resolve delayed sess_1 detail after already switched to sess_2 -> must not leak into sess_2
    await act(async () => {
      capturedLateResolve?.(doc2);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByTestId("workbench-tab-result:exec_limit_2")).toBeNull();
    expect(screen.getByTestId("workbench-start-page")).toBeTruthy();
    expect(document.body.textContent).not.toContain("备选正文");

    // Verify ZERO result body content was ever written to localStorage
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      const val = k ? window.localStorage.getItem(k) ?? "" : "";
      expect(val).not.toContain(secretBody);
      expect(val).not.toContain("北塔专属内容");
    }
  }, 15_000);

  it("uses server overview counts across >50 records, isolates 20/30/50 paginated query keys, exposes early-turn chat refs while workbench is closed, keeps unavailable rows reason-only, and preserves recordCount on delete", async () => {
    createControllableMatchMedia(1600);
    const backend = new P46WorkbenchBackend();

    // Seed 65 executions (descending by time); 2 pending approvals + early result beyond page 1 (index 60)
    const executions: ToolExecution[] = [];
    for (let i = 0; i < 65; i += 1) {
      const id =
        i === 0
          ? "exec_ord_latest"
          : i === 1
            ? "exec_pin_latest"
            : i === 2
              ? "exec_unavail_row"
              : i === 60
                ? "exec_early_pinned"
                : `exec_hist_${String(i).padStart(2, "0")}`;
      const isPending = i === 3 || i === 4;
      executions.push(
        makeExecution({
          executionId: id,
          toolDisplayName: isPending ? `待审批工具 ${String(i)}` : `档案检索 ${String(i)}`,
          status: isPending ? "pending_approval" : "succeeded",
          decisionMethod: isPending ? "pending" : "user",
          approvalId: isPending ? `appr_${String(i)}` : null,
          expiresAtMs: isPending ? NOW + 60_000 : null,
          summary: isPending ? null : `记录摘要 #${String(i)}`,
          createdAtMs: NOW - (i + 1) * 1_000,
          updatedAtMs: NOW - (i + 1) * 1_000,
        }),
      );
    }

    const latestOrdinary = makeResultDetail({
      executionId: "exec_ord_latest",
      toolDisplayName: "最新潮汐记录",
      kind: "text",
      saved: false,
      createdAtMs: NOW - 1_000,
      content: { kind: "text", text: "普通本地保留正文" },
    });
    const latestPinned = makeResultDetail({
      executionId: "exec_pin_latest",
      toolDisplayName: "灯塔值守手册",
      kind: "text",
      saved: true,
      createdAtMs: NOW - 2_000,
      content: { kind: "text", text: "已收藏灯塔正文" },
    });
    const unavailableRow = makeResultDetail({
      executionId: "exec_unavail_row",
      toolDisplayName: "超长原始输出",
      kind: "unavailable",
      saved: false,
      createdAtMs: NOW - 3_000,
      content: { kind: "unavailable", reason: "limit" },
    });
    const earlyPinned = makeResultDetail({
      executionId: "exec_early_pinned",
      toolDisplayName: "早期港务星历",
      kind: "text",
      saved: true,
      createdAtMs: NOW - 61_000,
      content: { kind: "text", text: "早期回合的星历档案" },
    });

    backend.executionsBySession.set("sess_1", executions);
    backend.resultsBySession.set("sess_1", [
      latestOrdinary,
      latestPinned,
      unavailableRow,
      earlyPinned,
    ]);
    backend.installFetchMock();

    renderWorkspace("/app?view=chat&session=sess_1");

    // 1) Before workbench is ever opened, early-turn chat reference renders from /overview
    //    and unavailable reason-only result is strictly excluded from chat turn refs.
    const earlyRef = await screen.findByTestId(
      "turn-tool-result-ref-exec_early_pinned",
    );
    expect(earlyRef.textContent).toContain("早期港务星历");
    expect(
      screen.queryByTestId("turn-tool-result-ref-exec_unavail_row"),
    ).toBeNull();
    expect(
      backend.executionQueries.some(
        (q) => q.sessionId === "sess_1" && q.limit === 20,
      ),
    ).toBe(true);

    // 2) Open workbench Start page -> displays authoritative 65 records, 2 pinned, 2 attention + retention notice
    fireEvent.click(screen.getByTestId("chat-workbench-toggle-btn"));
    await screen.findByTestId("workbench-start-page");
    expect(screen.getByTestId("workbench-start-record-count").textContent).toBe(
      "65 条",
    );
    expect(screen.getByTestId("workbench-start-pinned-count").textContent).toBe(
      "2 份",
    );
    expect(
      screen.getByTestId("workbench-start-attention-count").textContent,
    ).toBe("待处理 2");
    const notice = screen.getByTestId("workbench-retention-notice");
    expect(notice.textContent).toContain(String(ORDINARY_TOOL_RESULT_LIMIT));
    expect(notice.textContent).toContain(String(PINNED_TOOL_RESULT_LIMIT));
    expect(notice.textContent).not.toContain("30 分钟");

    // 3) Searching in Start page uses limit=20 without distorting authoritative overview count
    fireEvent.change(screen.getByTestId("workbench-start-search-input"), {
      target: { value: "灯塔" },
    });
    fireEvent.keyDown(screen.getByTestId("workbench-start-search-input"), {
      key: "Enter",
    });
    await screen.findByTestId("workbench-search-hit-exec_pin_latest");
    expect(
      backend.searchQueries.some(
        (q) => q.sessionId === "sess_1" && q.q === "灯塔" && q.limit === 20,
      ),
    ).toBe(true);
    fireEvent.click(screen.getByLabelText("清空搜索"));
    expect(screen.getByTestId("workbench-start-record-count").textContent).toBe(
      "65 条",
    );

    // 4) Open Records tab -> issues independent limit=30 queries for executions & results (distinct from limit=20)
    fireEvent.click(screen.getByTestId("workbench-launch-records"));
    const recordsTab = await screen.findByTestId("workbench-records-tab");
    await waitFor(() => {
      expect(
        backend.executionQueries.some(
          (q) => q.sessionId === "sess_1" && q.limit === 30,
        ),
      ).toBe(true);
      expect(
        backend.searchQueries.some(
          (q) => q.sessionId === "sess_1" && q.limit === 30,
        ),
      ).toBe(true);
      expect(recordsTab.textContent).toContain("超长原始输出");
    });

    // Unavailable row renders reason-only in Records tab without open/pin/delete actions
    const unavailRowEl = screen.getByTestId("workbench-record-row-exec_unavail_row");
    expect(unavailRowEl.textContent).toContain("仅摘要");
    expect(
      screen.queryByTestId("record-open-result-exec_unavail_row"),
    ).toBeNull();
    expect(
      screen.queryByTestId("record-pin-result-exec_unavail_row"),
    ).toBeNull();
    expect(
      screen.queryByTestId("record-unpin-result-exec_unavail_row"),
    ).toBeNull();
    expect(
      screen.queryByTestId("record-delete-result-exec_unavail_row"),
    ).toBeNull();

    // 5) Delete latestOrdinary body from Records tab -> confirm dialog -> recordCount stays 65!
    fireEvent.click(screen.getByTestId("record-delete-result-exec_ord_latest"));
    fireEvent.click(await screen.findByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(backend.deleteCalls).toHaveLength(1);
      expect(backend.deleteCalls[0]?.executionId).toBe("exec_ord_latest");
    });
    // Navigate back to Start tab -> authoritative recordCount is still 65
    fireEvent.click(screen.getByTestId("workbench-tab-start"));
    await screen.findByTestId("workbench-start-page");
    await waitFor(() => {
      expect(
        screen.getByTestId("workbench-start-record-count").textContent,
      ).toBe("65 条");
      expect(
        screen.getByTestId("workbench-start-pinned-count").textContent,
      ).toBe("2 份");
    });

    // 6) Opening full Tools -> 执行记录 issues limit=50 without colliding with limit=20/30 caches
    fireEvent.click(screen.getByTestId("workbench-launch-records"));
    await screen.findByTestId("workbench-records-tab");
    fireEvent.click(screen.getByTestId("records-open-full-ledger-btn"));
    await screen.findByTestId("tool-executions-view");
    await waitFor(() => {
      expect(
        backend.executionQueries.some(
          (q) => q.sessionId === "sess_1" && q.limit === 50,
        ),
      ).toBe(true);
    });
  }, 15_000);

  it("handles unpin without deletion, evicts stale open reader tab after ordinary eviction, blocks cross-tab duplicate pin submissions, and surfaces SSE TOOL_RESULT_WRITE_FAILED warning cleanly", async () => {
    createControllableMatchMedia(1600);
    const backend = new P46WorkbenchBackend();

    const pinnedA = makeResultDetail({
      executionId: "exec_pin_a",
      toolDisplayName: "核心星图",
      kind: "text",
      saved: true,
      content: { kind: "text", text: "核心星图正文，取消收藏后仍保留" },
    });
    const oldOrdinary = makeResultDetail({
      executionId: "exec_ord_old",
      toolDisplayName: "旧潮位摘要",
      kind: "text",
      saved: false,
      content: { kind: "text", text: "旧潮位正文，将被普通区淘汰" },
    });
    const ordinaryB = makeResultDetail({
      executionId: "exec_ord_b",
      toolDisplayName: "备忘航道",
      kind: "text",
      saved: false,
      content: { kind: "text", text: "航道正文" },
    });

    backend.resultsBySession.set("sess_1", [pinnedA, ordinaryB, oldOrdinary]);
    backend.executionsBySession.set("sess_1", [
      makeExecution({ executionId: "exec_pin_a", toolDisplayName: "核心星图" }),
      makeExecution({ executionId: "exec_ord_b", toolDisplayName: "备忘航道" }),
      makeExecution({ executionId: "exec_ord_old", toolDisplayName: "旧潮位摘要" }),
    ]);
    backend.installFetchMock();

    renderWorkspace("/app?view=chat&session=sess_1");

    // 1) Open oldOrdinary in Reader tab first
    fireEvent.click(
      await screen.findByTestId("turn-tool-result-ref-exec_ord_old"),
    );
    await screen.findByTestId("doc-rich-content", {}, { timeout: 6000 });
    expect(document.body.textContent).toContain("旧潮位正文，将被普通区淘汰");

    // Open ordinaryB in a second Reader tab so we can test cross-tab lock
    fireEvent.click(screen.getByTestId("turn-tool-result-ref-exec_ord_b"));
    await screen.findByTestId("workbench-result-tab-exec_ord_b");
    await screen.findByTestId("doc-pin-result-btn");

    // 2) Open Records tab & unpin pinnedA while simulating ordinary-pool eviction of oldOrdinary
    fireEvent.click(screen.getByTestId("workbench-new-tab-btn"));
    fireEvent.click(await screen.findByTestId("workbench-launch-records"));
    await screen.findByTestId("record-unpin-result-exec_pin_a");

    backend.evictOnNextUnpinExecutionId = "exec_ord_old";
    fireEvent.click(screen.getByTestId("record-unpin-result-exec_pin_a"));
    await waitFor(() => {
      expect(backend.unpinCalls).toHaveLength(1);
      expect(backend.unpinCalls[0]?.rawBody).toBe("{}");
      expect(backend.unpinCalls[0]?.contentType).toContain("application/json");
    });
    // Unpinning does NOT delete pinnedA — its action transitions back to 收藏
    expect(backend.deleteCalls).toHaveLength(0);
    await screen.findByTestId("record-pin-result-exec_pin_a");

    // Switching back to oldOrdinary Reader tab re-verifies -> gets 404 -> hides evicted body
    fireEvent.click(screen.getByTestId("workbench-tab-result:exec_ord_old"));
    await screen.findByTestId("doc-result-not-found");
    expect(document.body.textContent).not.toContain("旧潮位正文，将被普通区淘汰");

    // 3) Cross-tab duplicate-submit guard: start deferred pin from Records tab, switch to Reader tab
    fireEvent.click(screen.getByTestId("workbench-tab-records"));
    await screen.findByTestId("record-pin-result-exec_ord_b");
    const deferKey = "sess_1:exec_ord_b";
    const initialPlaceholder = () => {};
    backend.deferredPinResolvers.set(deferKey, initialPlaceholder);

    fireEvent.click(screen.getByTestId("record-pin-result-exec_ord_b"));
    await waitFor(() => {
      expect(backend.deferredPinResolvers.get(deferKey)).not.toBe(
        initialPlaceholder,
      );
      expect(
        (screen.getByTestId("record-pin-result-exec_ord_b") as HTMLButtonElement)
          .disabled,
      ).toBe(true);
    });

    // Switch immediately to Reader tab for exec_ord_b while /pin is still in-flight
    fireEvent.click(screen.getByTestId("workbench-tab-result:exec_ord_b"));
    const readerPinBtn = (await screen.findByTestId(
      "doc-pin-result-btn",
    )) as HTMLButtonElement;
    expect(readerPinBtn.disabled).toBe(true);
    fireEvent.click(readerPinBtn);
    expect(backend.pinCalls).toHaveLength(1);

    // Resolve deferred pin -> Reader tab updates to 取消收藏 without duplicate call
    await act(async () => {
      backend.deferredPinResolvers.get(deferKey)?.();
      backend.deferredPinResolvers.delete(deferKey);
    });
    await screen.findByTestId("doc-unpin-result-btn");
    expect(backend.pinCalls).toHaveLength(1);

    // 4) SSE done frame with toolResultWarning === "TOOL_RESULT_WRITE_FAILED" surfaces non-retry notice
    const sse = createControlledSseResponse();
    backend.nextTurnSse = sse;
    fireEvent.change(screen.getByTestId("composer-textarea"), {
      target: { value: "再查一次潮汐" },
    });
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    await act(async () => {
      sse.push({ type: "delta", delta: "潮汐情况已为你整理好。" });
      sse.push({
        type: "done",
        assistantNodeId: "node_asst_1",
        promptTokens: 12,
        completionTokens: 10,
        toolArgumentsRejected: true,
        toolResultWarning: "TOOL_RESULT_WRITE_FAILED",
        serverNowMs: NOW + 2_000,
      });
      sse.close();
    });
    await waitFor(() => {
      expect(document.body.textContent).toContain(
        "回复已保留，但工具结果未能保存到本机",
      );
      expect(document.body.textContent).toContain(
        "有工具请求的参数不符合要求，已在本机拦下",
      );
    });
    expect(document.body.textContent).not.toContain("工具执行失败");
  }, 15_000);

  it("animates <main> with synchronous pure-translate3d GPU FLIP on docked <-> split and exiting maximized, safely swallows WAAPI AbortError, and honors prefers-reduced-motion (UI Issue #9)", async () => {
    const media = createControllableMatchMedia(1600, false);
    const backend = new P46WorkbenchBackend();
    backend.installFetchMock();

    const mainAnimateCalls: Array<{
      keyframes: Keyframe[];
      options: KeyframeAnimationOptions;
      cancelSpy: ReturnType<typeof vi.fn>;
    }> = [];

    const originalAnimate = Element.prototype.animate;
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      writable: true,
      value: vi.fn(function (
        this: Element,
        keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
        options?: number | KeyframeAnimationOptions,
      ) {
        let rejectFinished: ((reason?: unknown) => void) | null = null;
        const finished = new Promise<Animation>((_resolve, reject) => {
          rejectFinished = reject;
        });
        const cancelSpy = vi.fn(() => {
          rejectFinished?.(new DOMException("Animation aborted", "AbortError"));
        });
        if (this.tagName === "MAIN" && Array.isArray(keyframes)) {
          mainAnimateCalls.push({
            keyframes,
            options:
              typeof options === "object" && options !== null ? options : {},
            cancelSpy,
          });
        }
        return {
          cancel: cancelSpy,
          finished,
        } as unknown as Animation;
      }),
    });

    try {
      renderWorkspace("/app?view=chat&session=sess_1");
      await screen.findByTestId("workspace-shell");

      // Open workbench (docked 320px)
      fireEvent.click(screen.getByTestId("chat-workbench-toggle-btn"));
      const pane = await screen.findByTestId("chat-workbench-pane");
      const mainEl = document.querySelector("main") as HTMLElement;
      expect(mainEl).toBeTruthy();

      // Mock optical column rect so docked left=320px and split left=154px (Δx = 166px)
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
        function (this: HTMLElement) {
          if (this.classList.contains("oa-optical-col") && mainEl.contains(this)) {
            const currentPane = document.querySelector(
              '[data-testid="chat-workbench-pane"]',
            );
            const tier = currentPane?.getAttribute("data-size-tier");
            const left = tier === "split" ? 154 : 320;
            return {
              x: left,
              y: 0,
              left,
              top: 0,
              right: left + 740,
              bottom: 600,
              width: 740,
              height: 600,
              toJSON: () => ({}),
            } as DOMRect;
          }
          return {
            x: 0,
            y: 0,
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            width: 0,
            height: 0,
            toJSON: () => ({}),
          } as DOMRect;
        },
      );

      mainAnimateCalls.length = 0;

      // 1) docked -> split: pure translate3d(166px, 0, 0) -> translate3d(0, 0, 0), 230ms, zero scaleX
      fireEvent.click(screen.getByTestId("workbench-split-btn"));
      expect(pane.getAttribute("data-size-tier")).toBe("split");
      expect(mainAnimateCalls).toHaveLength(1);
      const expandCall = mainAnimateCalls[0]!;
      expect(expandCall.keyframes[0]?.transform).toBe("translate3d(166px, 0, 0)");
      expect(expandCall.keyframes[1]?.transform).toBe("translate3d(0, 0, 0)");
      expect(JSON.stringify(expandCall.keyframes)).not.toContain("scaleX");
      expect(expandCall.options.duration).toBe(230);
      expect(expandCall.options.easing).toBe("cubic-bezier(0.22, 1, 0.36, 1)");
      expect(expandCall.options.fill).toBeUndefined();
      expect(mainEl.style.transform).toBe("");

      // 2) split -> docked: cancels prior animation safely (no unhandled AbortError), runs 210ms return
      fireEvent.click(screen.getByTestId("workbench-split-btn"));
      expect(pane.getAttribute("data-size-tier")).toBe("docked");
      expect(expandCall.cancelSpy).toHaveBeenCalledTimes(1);
      expect(mainAnimateCalls).toHaveLength(2);
      const returnCall = mainAnimateCalls[1]!;
      expect(returnCall.keyframes[0]?.transform).toBe("translate3d(-166px, 0, 0)");
      expect(returnCall.keyframes[1]?.transform).toBe("translate3d(0, 0, 0)");
      expect(returnCall.options.duration).toBe(210);
      expect(mainEl.style.transform).toBe("");

      // 3) Enter maximized then exit maximized -> triggers 180ms reveal transition on <main>
      fireEvent.click(screen.getByTestId("workbench-maximize-btn"));
      expect(pane.getAttribute("data-size-tier")).toBe("maximized");
      expect(mainAnimateCalls).toHaveLength(2);

      fireEvent.click(screen.getByTestId("workbench-maximize-btn"));
      expect(pane.getAttribute("data-size-tier")).toBe("docked");
      expect(mainAnimateCalls).toHaveLength(3);
      const revealCall = mainAnimateCalls[2]!;
      expect(revealCall.options.duration).toBe(180);
      expect(revealCall.keyframes[0]?.transform).toBe("translate3d(-14px, 0, 0)");
      expect(revealCall.keyframes[1]?.transform).toBe("translate3d(0, 0, 0)");

      // 4) prefers-reduced-motion: reduce suppresses <main>.animate completely
      media.setReducedMotion(true);
      fireEvent.click(screen.getByTestId("workbench-split-btn"));
      expect(pane.getAttribute("data-size-tier")).toBe("split");
      expect(mainAnimateCalls).toHaveLength(3);
    } finally {
      Object.defineProperty(Element.prototype, "animate", {
        configurable: true,
        writable: true,
        value: originalAnimate,
      });
    }
  });

  it("discards an initial detail response that arrives after a sibling switch in the same session", async () => {
    createControllableMatchMedia(1600);
    const backend = new P46WorkbenchBackend();
    const doc = makeResultDetail({ content: { kind: "text", text: "Old branch note" } });
    backend.resultsBySession.set("sess_1", [doc]);
    const key = "sess_1:exec_doc_1";
    const initial = () => {};
    backend.deferredDetailResolvers.set(key, initial);
    backend.installFetchMock();
    renderWorkspace();
    fireEvent.click(await screen.findByTestId("turn-tool-result-ref-exec_doc_1"));
    await waitFor(() => expect(backend.deferredDetailResolvers.get(key)).not.toBe(initial));
    const late = backend.deferredDetailResolvers.get(key)!;
    backend.notFoundResultIds.add(doc.executionId);
    fireEvent.click(screen.getByTestId("single-sibling-fork-node_asst_1"));
    await waitFor(() => expect(screen.queryByTestId("turn-tool-results-node_asst_1")).toBeNull());
    await act(async () => { late(doc); });
    await screen.findByTestId("doc-result-not-found");
    expect(document.body.textContent).not.toContain("Old branch note");
  });

  it("hides the old body and zoom while access is being rechecked and on failure", async () => {
    createControllableMatchMedia(1600);
    const backend = new P46WorkbenchBackend();
    const doc = makeResultDetail({ content: { kind: "text", text: "Restricted note\n\n![map](/media/map.png)" } });
    backend.resultsBySession.set("sess_1", [doc]);
    backend.installFetchMock();
    renderWorkspace();
    fireEvent.click(await screen.findByTestId("turn-tool-result-ref-exec_doc_1"));
    fireEvent.click(await screen.findByTestId("doc-safe-image-trigger", {}, { timeout: 6000 }));
    expect(screen.getByTestId("doc-image-zoom-overlay")).toBeTruthy();
    const key = "sess_1:exec_doc_1";
    const initial = () => {};
    backend.deferredDetailResolvers.set(key, initial);
    fireEvent.click(screen.getByTestId("doc-refresh-result-btn"));
    await waitFor(() => expect(backend.deferredDetailResolvers.get(key)).not.toBe(initial));
    await waitFor(() => expect(document.body.textContent).not.toContain("Restricted note"));
    expect(screen.queryByTestId("doc-image-zoom-overlay")).toBeNull();
    expect(screen.queryByTestId("doc-pin-result-btn")).toBeNull();
    await act(async () => { backend.deferredDetailResolvers.get(key)!(doc); });
    await screen.findByTestId("doc-rich-content");
    backend.notFoundResultIds.add(doc.executionId);
    fireEvent.click(screen.getByTestId("doc-refresh-result-btn"));
    await screen.findByTestId("doc-result-not-found");
    expect(document.body.textContent).not.toContain("Restricted note");
  });

  it("renders offline lazy Markdown/GFM/KaTeX/code/JSON/exact-dice/unavailable-in-records, TOC, Find, Read/Raw, controlled image zoom, XSS safety, zero RP quote conversion, and ErrorBoundary fallback", async () => {
    createControllableMatchMedia(1600);
    const backend = new P46WorkbenchBackend();

    const richMarkdown = [
      "# 第一章 总览",
      "",
      '普通文档保留直引号 "exact-key" 与关键词星图。',
      "",
      "## 数据表与公式",
      "",
      "| 名称 | 数值 |",
      "| --- | --- |",
      "| 潮位 | 42 |",
      "",
      "行内公式 $E = mc^2$ 与块级公式：",
      "",
      "$$",
      "\\sum_{i=1}^n i",
      "$$",
      "",
      "损坏公式 $$\\nonexistentcommand{$$ 不会崩页。",
      "",
      "```ts",
      "const starLevel = 42;",
      "```",
      "",
      "<script>window.__p45Xss = true;</script>",
      "[危险链接](javascript:alert(1))",
      "![外部拦截图](https://evil.example/track.png)",
      "![本地星图](/media/star-map.png)",
    ].join("\n");

    const richDoc = makeResultDetail({
      executionId: "exec_rich_1",
      toolDisplayName: "天文文档",
      kind: "text",
      content: { kind: "text", text: richMarkdown },
    });
    const jsonDoc = makeResultDetail({
      executionId: "exec_json_1",
      toolDisplayName: "配置快照",
      kind: "json",
      content: { kind: "json", text: '{"sector":"north","stars":3}' },
    });
    const dicePartial = makeResultDetail({
      executionId: "exec_dice_partial",
      toolDisplayName: "双骰检定",
      kind: "dice",
      content: {
        kind: "dice",
        text: '{"type":"dice","expression":"2d6","rolls":[4,5]}',
        dice: { type: "dice", expression: "2d6", rolls: [4, 5] },
      },
    });
    const unavailableDoc = makeResultDetail({
      executionId: "exec_unavail_1",
      toolDisplayName: "超长输出",
      kind: "unavailable",
      content: { kind: "unavailable", reason: "limit" },
    });

    backend.resultsBySession.set("sess_1", [
      richDoc,
      jsonDoc,
      dicePartial,
      unavailableDoc,
    ]);
    backend.installFetchMock();

    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextSpy },
    });

    renderWorkspace("/app?view=chat&session=sess_1");

    // 1) Rich Markdown document reader
    fireEvent.click(await screen.findByTestId("turn-tool-result-ref-exec_rich_1"));
    const richHost = await screen.findByTestId(
      "doc-rich-content",
      {},
      { timeout: 6000 },
    );
    expect(richHost.className).toContain("oa-doc-prose");
    // Independent sans-serif document typography: zero RP voice classes and zero curly-quote conversion
    expect(richHost.querySelector(".oa-voice-dialogue")).toBeNull();
    expect(richHost.textContent).toContain('"exact-key"');
    expect(richHost.textContent).not.toContain("“exact-key”");
    // GFM table rendered
    expect(richHost.querySelector("table")).toBeTruthy();
    expect(richHost.textContent).toContain("潮位");
    // KaTeX math rendered offline without crashing on broken formula
    expect(richHost.querySelector(".katex")).toBeTruthy();
    expect(richHost.textContent).toContain("不会崩页");
    // XSS payloads inert: zero script elements, zero javascript: links
    expect(richHost.querySelector("script")).toBeNull();
    expect(
      Array.from(richHost.querySelectorAll("a")).some((a) =>
        (a.getAttribute("href") ?? "").toLowerCase().startsWith("javascript:"),
      ),
    ).toBe(false);
    // Code block copy copies source text cleanly
    fireEvent.click(within(richHost).getByTestId("doc-code-copy-btn"));
    await waitFor(() => {
      expect(writeTextSpy).toHaveBeenCalledWith("const starLevel = 42;");
    });
    // External https image blocked; local /media image allowed with controlled zoom overlay
    expect(within(richHost).getByTestId("doc-blocked-image")).toBeTruthy();
    expect(
      Array.from(richHost.querySelectorAll("img")).some((img) =>
        (img.getAttribute("src") ?? "").startsWith("https://"),
      ),
    ).toBe(false);
    const trigger = within(richHost).getByTestId("doc-safe-image-trigger");
    trigger.focus();
    fireEvent.click(trigger);
    await screen.findByTestId("doc-image-zoom-overlay");
    await waitFor(() => expect(document.activeElement === screen.getByTestId("doc-image-zoom-close")).toBe(true));
    expect(trigger.closest('[aria-hidden="true"], [inert]')).not.toBeNull();
    fireEvent.click(screen.getByTestId("doc-image-zoom-in"));
    expect(screen.getByTestId("doc-image-zoom-level").textContent).toBe("125%");
    fireEvent.click(screen.getByTestId("doc-image-zoom-reset"));
    expect(screen.getByTestId("doc-image-zoom-level").textContent).toBe("100%");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("doc-image-zoom-overlay")).toBeNull());
    await waitFor(() => expect(document.activeElement === trigger).toBe(true));

    // TOC outline popover lists extracted headings
    fireEvent.click(screen.getByTestId("doc-toc-btn"));
    const toc = await screen.findByTestId("doc-toc-popover");
    expect(toc.textContent).toContain("第一章 总览");
    expect(toc.textContent).toContain("数据表与公式");
    fireEvent.click(screen.getByTestId("doc-toc-item-doc-h-1"));

    // In-page Find counts matches and steps across them
    fireEvent.click(screen.getByTestId("doc-find-toggle-btn"));
    fireEvent.change(screen.getByTestId("doc-find-input"), {
      target: { value: "星图" },
    });
    await waitFor(() => {
      expect(screen.getByTestId("doc-find-count").textContent).toMatch(/^1\/\d+$/);
    });

    // Read / Raw toggle switches cleanly to raw monospace view
    fireEvent.click(screen.getByTestId("doc-mode-raw"));
    const rawPre = await screen.findByTestId("doc-raw-content");
    expect(rawPre.textContent).toContain("# 第一章 总览");
    fireEvent.click(screen.getByTestId("doc-mode-read"));
    await screen.findByTestId("doc-rich-content");

    // 2) JSON result pretty-printed
    fireEvent.click(screen.getByTestId("turn-tool-result-ref-exec_json_1"));
    const jsonRich = await screen.findByTestId("doc-rich-content");
    expect(jsonRich.textContent).toContain('"sector": "north"');

    // 3) Dice result renders ONLY returned fields (never computes missing total/verdict)
    fireEvent.click(
      screen.getByTestId("turn-tool-result-ref-exec_dice_partial"),
    );
    const diceView = await screen.findByTestId("doc-dice-view");
    expect(diceView.textContent).toContain("2d6");
    expect(screen.getByTestId("doc-dice-rolls").textContent).toContain("4");
    expect(screen.getByTestId("doc-dice-rolls").textContent).toContain("5");
    expect(screen.queryByTestId("doc-dice-total")).toBeNull();
    expect(screen.queryByTestId("doc-dice-verdict")).toBeNull();

    // 4) Unavailable result never appears in chat turn refs and renders reason-only in Records tab
    expect(
      screen.queryByTestId("turn-tool-result-ref-exec_unavail_1"),
    ).toBeNull();
    fireEvent.click(screen.getByTestId("workbench-new-tab-btn"));
    fireEvent.click(await screen.findByTestId("workbench-launch-records"));
    const unavailRow = await screen.findByTestId(
      "workbench-record-row-exec_unavail_1",
    );
    expect(unavailRow.textContent).toContain("仅摘要");
    expect(screen.queryByTestId("record-open-result-exec_unavail_1")).toBeNull();
    expect(screen.queryByTestId("record-pin-result-exec_unavail_1")).toBeNull();

    // 5) ErrorBoundary catches renderer crash and falls back safely to plain text
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ThrowingChild = (): never => {
      throw new Error("Simulated renderer crash");
    };
    render(
      <DocumentReaderErrorBoundary
        fallbackText="SAFE_FALLBACK_RAW_CONTENT"
        resetKey="test-crash"
      >
        <ThrowingChild />
      </DocumentReaderErrorBoundary>,
    );
    const fallback = screen.getByTestId("doc-reader-error-fallback");
    expect(fallback.textContent).toContain("SAFE_FALLBACK_RAW_CONTENT");
    consoleErrSpy.mockRestore();
  }, 15_000);
});
