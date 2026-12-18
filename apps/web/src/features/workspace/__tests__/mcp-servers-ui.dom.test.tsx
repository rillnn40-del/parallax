import {
  ApplyMcpGrantsInputSchema,
  type BootstrapResponse,
  type CharacterDto,
  type CreateMcpServerInput,
  CreateMcpServerInputSchema,
  DeleteMcpServerInputSchema,
  type McpConnection,
  McpConnectionInputSchema,
  McpConnectionSchema,
  type McpServerDto,
  McpServerDtoSchema,
  McpServerListSchema,
  type McpToolDefinition,
  SetMcpTrustInputSchema,
  type ToolCatalogResponse,
  type ToolPolicyResponse,
  UpdateMcpPreferencesInputSchema,
  UpdateMcpServerInputSchema,
} from "@parallax/shared";
import { ApiHttpError } from "../../../lib/api.ts";
import { formatMcpError } from "../mcp/mcpPresentation.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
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
import { formatCommandPreview, suggestScriptInterpreter } from "../mcp/McpServerEditView.tsx";
import { ActionTooltipProvider } from "../shared/ActionTooltip.tsx";
import { AppToastProvider } from "../shared/AppToastProvider.tsx";
import { WorkspaceShell } from "../shell/WorkspaceShell.tsx";

const NOW = 1_767_500_000_000;
const FP_CLOCK = "1".repeat(64);
const FP_READ = "2".repeat(64);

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

function maskSecret(secret: string): string {
  if (!secret) {
    return "";
  }
  if (secret.length <= 8) {
    return "••••";
  }
  return `${secret.slice(0, 4)}••••${secret.slice(-4)}`;
}

const FP_MCP_TOOL = "3".repeat(64);
const TEST_CHARACTER: CharacterDto = {
  id: "char_alpha",
  name: "艾尔莎",
  description: "档案管理员",
  personality: "严谨",
  scenario: "图书馆",
  firstMes: "你好",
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

interface StoredServer {
  id: string;
  version: number;
  securityVersion: number;
  trustedVersion: number | null;
  autoConnect: boolean;
  updatedAtMs: number;
  config: CreateMcpServerInput;
}

function toDto(entry: StoredServer): McpServerDto {
  const base = {
    id: entry.id,
    version: entry.version,
    trusted: entry.trustedVersion === entry.version,
    autoConnect: entry.autoConnect,
    updatedAtMs: entry.updatedAtMs,
    name: entry.config.name,
  };
  if (entry.config.transport === "stdio") {
    return parseSchema(
      McpServerDtoSchema,
      {
        ...base,
        transport: "stdio",
        command: entry.config.command,
        cwd: entry.config.cwd,
        args: entry.config.args,
        envKeys: Object.keys(entry.config.env).sort(),
      },
      "McpServerDtoSchema",
    );
  }
  const token = entry.config.bearerToken ?? null;
  return parseSchema(
    McpServerDtoSchema,
    {
      ...base,
      transport: "http",
      url: entry.config.url,
      useOutboundProxy: entry.config.useOutboundProxy,
      hasBearerToken: Boolean(token),
      headerKeys: Object.keys(entry.config.headers ?? {}),
      bearerTokenMask: token ? maskSecret(token) : "",
    },
    "McpServerDtoSchema",
  );
}

class StatefulMcpBackend {
  servers = new Map<string, StoredServer>();
  connectionError: number | null = null;
  testPending?: Promise<void>;
  connections = new Map<string, McpConnection>();
  discoveredToolsByServerId = new Map<string, Array<{ name: string }>>();
  characters: CharacterDto[] = [TEST_CHARACTER];
  toolFingerprint = FP_MCP_TOOL;
  globalPolicyVersion = 1;
  globalChoices = new Map<string, "inherit" | "enabled" | "disabled">();
  characterPolicyVersions = new Map<string, number>([["char_alpha", 2]]);
  characterChoices = new Map<
    string,
    Map<string, "inherit" | "enabled" | "disabled">
  >();
  nextId = 1;
  putCount = 0;
  patchCount = 0;
  trustCount = 0;
  deleteCount = 0;
  testCount = 0;
  connectCount = 0;
  refreshCount = 0;
  disconnectCount = 0;
  mcpGrantsCount = 0;
  lastCreateBody: unknown = null;
  lastPutBody: unknown = null;
  lastPatchBody: unknown = null;
  lastTrustBody: unknown = null;
  lastDeleteBody: unknown = null;
  lastConnectionBody: unknown = null;
  lastMcpGrantsBody: unknown = null;
  forceNextCreateError: { status: number; code: string; message: string } | null =
    null;
  forceNextPatchError: { status: number; code: string; message: string } | null =
    null;
  forceNextConnectionError: {
    status: number;
    code: string;
    message: string;
  } | null = null;
  deferNextConnect: {
    promise: Promise<void>;
    resolve: () => void;
  } | null = null;
  unexpectedPaths: string[] = [];

  buildLiveMcpTools(): McpToolDefinition[] {
    const out: McpToolDefinition[] = [];
    for (const [id, conn] of this.connections) {
      const server = this.servers.get(id);
      if (!server || conn.state !== "connected") {
        continue;
      }
      for (const tool of conn.tools) {
        const suffix = `${id}_${tool.name}`
          .toLowerCase()
          .replace(/[^a-z0-9]/g, "")
          .padEnd(64, "a")
          .slice(0, 64);
        out.push({
          toolId: `mcp.${suffix}`,
          source: "mcp",
          serviceId: id,
          remoteName: tool.name,
          alias: `mcp_${suffix.slice(0, 32)}`,
          displayName: `外部工具 · ${tool.name}`,
          description: "服务提供的工具，实际影响未知。",
          category: "action",
          resource: "mcp",
          parameters: { type: "object", properties: {} },
          fingerprint: this.toolFingerprint,
          effects: server.config.transport === "http" ? ["unknown", "external"] : ["unknown"],
          trusted: true,
          budget: { maxCalls: 1, maxRounds: 1 },
          status: "ready",
          modelAvailable: true,
        });
      }
    }
    return out;
  }

  getConnectionSnapshot(id: string): McpConnection | null {
    const existing = this.servers.get(id);
    if (!existing) {
      return null;
    }
    const stored = this.connections.get(id);
    if (!stored) {
      return parseSchema(
        McpConnectionSchema,
        {
          serverId: id,
          version: existing.version,
          state: "disconnected",
          tools: [],
        },
        "McpConnectionSchema",
      );
    }
    return parseSchema(
      McpConnectionSchema,
      {
        ...stored,
        version: existing.version,
      },
      "McpConnectionSchema",
    );
  }

  seedServer(
    config: CreateMcpServerInput,
    options?: {
      id?: string;
      version?: number;
      trusted?: boolean;
      autoConnect?: boolean;
    },
  ): McpServerDto {
    const id = options?.id ?? `mcp_${String(this.nextId++).padStart(4, "0")}`;
    const version = options?.version ?? 1;
    const entry: StoredServer = {
      id,
      version,
      securityVersion: version,
      trustedVersion: options?.trusted ? version : null,
      autoConnect: Boolean(options?.trusted && options?.autoConnect),
      updatedAtMs: NOW - 30_000,
      config:
        config.transport === "http"
          ? { ...config, url: new URL(config.url).href }
          : config,
    };
    this.servers.set(id, entry);
    return toDto(entry);
  }

  bumpVersionExternally(id: string, patchName?: string): void {
    const existing = this.servers.get(id);
    if (!existing) {
      return;
    }
    existing.version += 1;
    existing.securityVersion = existing.version;
    existing.trustedVersion = null;
    existing.autoConnect = false;
    existing.updatedAtMs = NOW;
    if (patchName) {
      existing.config = { ...existing.config, name: patchName };
    }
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
          characters: this.characters,
          personas: [],
          sessions: [],
          outboundProxyConfigured: true,
          serverNowMs: NOW,
        };
        return jsonResponse(payload, 200);
      }

      if (url.pathname === "/api/tools" && method === "GET") {
        const payload: ToolCatalogResponse = {
          tools: [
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
          ],
          mcpTools: this.buildLiveMcpTools(),
          offlineMcpTools: [],
          serverNowMs: NOW,
        };
        return jsonResponse(payload, 200);
      }

      if (url.pathname === "/api/tools/mcp-grants" && method === "POST") {
        this.mcpGrantsCount += 1;
        const raw = init?.body ? JSON.parse(String(init.body)) : {};
        this.lastMcpGrantsBody = raw;
        const parsed = parseSchema(
          ApplyMcpGrantsInputSchema,
          raw,
          "ApplyMcpGrantsInputSchema",
        );
        if (parsed.global) {
          if (parsed.global.expectedVersion !== this.globalPolicyVersion) {
            return errorResponse(
              412,
              "TOOL_POLICY_VERSION_CONFLICT",
              "Policy changed.",
            );
          }
          for (const ch of parsed.global.changes) {
            this.globalChoices.set(ch.toolId, ch.choice);
          }
          this.globalPolicyVersion += 1;
        }
        return new Response(null, { status: 204 });
      }

      if (url.pathname === "/api/tools/policy" && method === "GET") {
        const liveMcp = this.buildLiveMcpTools();
        const payload: ToolPolicyResponse = {
          scope: "global",
          ownerId: null,
          version: this.globalPolicyVersion,
          tools: [
            {
              toolId: "builtin.datetime",
              choice: this.globalChoices.get("builtin.datetime") ?? "inherit",
              effective: this.globalChoices.get("builtin.datetime") === "enabled",
              modelAvailable: true,
              reason:
                this.globalChoices.get("builtin.datetime") === "enabled"
                  ? null
                  : "global_disabled",
              fingerprint: FP_CLOCK,
            },
            {
              toolId: "knowledge.read_entry",
              choice: "inherit",
              effective: true,
              modelAvailable: true,
              reason: null,
              fingerprint: FP_READ,
            },
            ...liveMcp.map((tool) => {
              const choice = this.globalChoices.get(tool.toolId) ?? "inherit";
              return {
                toolId: tool.toolId,
                choice,
                effective: choice === "enabled",
                modelAvailable: choice === "enabled",
                reason: choice === "enabled" ? null : ("global_disabled" as const),
                fingerprint: tool.fingerprint,
              };
            }),
          ],
          offlineMcpTools: [],
          serverNowMs: NOW,
        };
        return jsonResponse(payload, 200);
      }

      const charPolMatch = /^\/api\/characters\/([^/]+)\/tool-policy$/.exec(
        url.pathname,
      );
      if (charPolMatch?.[1] && method === "GET") {
        const charId = decodeURIComponent(charPolMatch[1]);
        const liveMcp = this.buildLiveMcpTools();
        const map = this.characterChoices.get(charId) ?? new Map();
        const payload: ToolPolicyResponse = {
          scope: "character",
          ownerId: charId,
          version: this.characterPolicyVersions.get(charId) ?? 0,
          tools: liveMcp.map((tool) => {
            const globalOn = this.globalChoices.get(tool.toolId) === "enabled";
            const choice = map.get(tool.toolId) ?? "inherit";
            const effective = globalOn && choice === "enabled";
            return {
              toolId: tool.toolId,
              choice,
              effective,
              modelAvailable: effective,
              reason: !globalOn
                ? ("global_disabled" as const)
                : choice === "enabled"
                  ? null
                  : ("character_disabled" as const),
              fingerprint: tool.fingerprint,
            };
          }),
          offlineMcpTools: [],
          serverNowMs: NOW,
        };
        return jsonResponse(payload, 200);
      }

      if (url.pathname === "/api/mcp/servers" && method === "GET") {
        const list = [...this.servers.values()]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map(toDto);
        return jsonResponse(
          parseSchema(
            McpServerListSchema,
            { servers: list, serverNowMs: NOW },
            "McpServerListSchema",
          ),
          200,
        );
      }

      if (url.pathname === "/api/mcp/servers" && method === "POST") {
        const raw = init?.body ? JSON.parse(String(init.body)) : {};
        this.lastCreateBody = raw;
        if (this.forceNextCreateError) {
          const err = this.forceNextCreateError;
          this.forceNextCreateError = null;
          return errorResponse(err.status, err.code, err.message);
        }
        const parsed = parseSchema(
          CreateMcpServerInputSchema,
          raw,
          "CreateMcpServerInputSchema",
        );
        if (this.servers.size >= 64) {
          return errorResponse(409, "MCP_SERVER_LIMIT", "Service limit reached.");
        }
        const created = this.seedServer(parsed, { version: 1, trusted: false });
        return jsonResponse(created, 201);
      }

      const trustMatch = /^\/api\/mcp\/servers\/([^/]+)\/trust$/.exec(
        url.pathname,
      );
      if (trustMatch?.[1] && method === "POST") {
        this.trustCount += 1;
        const id = decodeURIComponent(trustMatch[1]);
        const raw = init?.body ? JSON.parse(String(init.body)) : {};
        this.lastTrustBody = raw;
        const parsed = parseSchema(
          SetMcpTrustInputSchema,
          raw,
          "SetMcpTrustInputSchema",
        );
        const existing = this.servers.get(id);
        if (!existing) {
          return errorResponse(404, "MCP_SERVER_NOT_FOUND", "Service not found.");
        }
        if (existing.version !== parsed.expectedVersion) {
          return errorResponse(
            412,
            "MCP_VERSION_CONFLICT",
            "Service has changed. Review it again.",
          );
        }
        const nextAutoConnect =
          parsed.trusted && (parsed.autoConnect ?? existing.autoConnect);
        if (nextAutoConnect && !existing.autoConnect) {
          const currentAuto = [...this.servers.values()].filter(
            (s) => s.autoConnect,
          ).length;
          if (currentAuto >= 4) {
            return errorResponse(
              429,
              "MCP_AUTO_CONNECT_LIMIT",
              "Automatic connection limit reached.",
            );
          }
        }
        existing.version += 1;
        existing.securityVersion = existing.version;
        existing.trustedVersion = parsed.trusted ? existing.version : null;
        existing.autoConnect = nextAutoConnect;
        existing.updatedAtMs = NOW;
        if (!parsed.trusted) {
          this.connections.delete(id);
        }
        return jsonResponse(toDto(existing), 200);
      }

      const connMatch =
        /^\/api\/mcp\/servers\/([^/]+)\/(connection|test|connect|refresh|disconnect)$/.exec(
          url.pathname,
        );
      if (connMatch?.[1] && connMatch[2]) {
        const id = decodeURIComponent(connMatch[1]);
        const op = connMatch[2];
        const existing = this.servers.get(id);
        if (op === "connection" && method === "GET") {
          if (this.connectionError === 0) throw new TypeError("network failure");
          if (this.connectionError) return errorResponse(this.connectionError, "UNAVAILABLE", "private");
          const snap = this.getConnectionSnapshot(id);
          if (!snap) {
            return errorResponse(404, "MCP_SERVER_NOT_FOUND", "Service not found.");
          }
          return jsonResponse(snap, 200);
        }
        if (method === "POST") {
          const raw = init?.body ? JSON.parse(String(init.body)) : {};
          this.lastConnectionBody = raw;
          const parsed = parseSchema(
            McpConnectionInputSchema,
            raw,
            "McpConnectionInputSchema",
          );
          if (!existing) {
            return errorResponse(404, "MCP_SERVER_NOT_FOUND", "Service not found.");
          }
          if (existing.version !== parsed.expectedVersion) {
            return errorResponse(
              412,
              "MCP_VERSION_CONFLICT",
              "Service has changed. Review it again.",
            );
          }
          if (op === "disconnect") {
            this.disconnectCount += 1;
            this.connections.delete(id);
            if (this.deferNextConnect) {
              this.deferNextConnect.resolve();
              this.deferNextConnect = null;
            }
            return jsonResponse(this.getConnectionSnapshot(id), 200);
          }
          if (existing.trustedVersion !== existing.version) {
            return errorResponse(
              403,
              "MCP_NOT_TRUSTED",
              "Review and trust this service first.",
            );
          }
          if (this.forceNextConnectionError) {
            const err = this.forceNextConnectionError;
            this.forceNextConnectionError = null;
            if (op === "test") this.testCount += 1;
            if (op === "connect") this.connectCount += 1;
            if (op === "refresh") this.refreshCount += 1;
            return errorResponse(err.status, err.code, err.message);
          }
          if (op === "test") {
            this.testCount += 1;
            await this.testPending;
            return new Response(null, { status: 204 });
          }
          if (op === "connect") {
            this.connectCount += 1;
            if (this.deferNextConnect) {
              await this.deferNextConnect.promise;
              if (!this.servers.has(id) || this.disconnectCount > 0) {
                return errorResponse(
                  409,
                  "MCP_CONNECTION_CONFLICT",
                  "Review the current service connection.",
                );
              }
            }
            const tools = this.discoveredToolsByServerId.get(id) ?? [
              { name: "search_docs" },
            ];
            const connected = parseSchema(
              McpConnectionSchema,
              {
                serverId: id,
                version: existing.version,
                state: "connected",
                tools,
              },
              "McpConnectionSchema",
            );
            this.connections.set(id, connected);
            return jsonResponse(connected, 200);
          }
          if (op === "refresh") {
            this.refreshCount += 1;
            const current = this.connections.get(id);
            if (!current || current.state !== "connected") {
              return errorResponse(
                409,
                "MCP_CONNECTION_CONFLICT",
                "Review the current service connection.",
              );
            }
            const tools = this.discoveredToolsByServerId.get(id) ?? [
              { name: "search_docs" },
              { name: "list_files" },
            ];
            const refreshed = parseSchema(
              McpConnectionSchema,
              {
                serverId: id,
                version: existing.version,
                state: "connected",
                tools,
              },
              "McpConnectionSchema",
            );
            this.connections.set(id, refreshed);
            return jsonResponse(refreshed, 200);
          }
        }
      }

      const itemMatch = /^\/api\/mcp\/servers\/([^/]+)$/.exec(url.pathname);
      if (itemMatch?.[1] && method === "PATCH") {
        this.patchCount += 1;
        const id = decodeURIComponent(itemMatch[1]);
        const raw = init?.body ? JSON.parse(String(init.body)) : {};
        this.lastPatchBody = raw;
        if (this.forceNextPatchError) {
          const err = this.forceNextPatchError;
          this.forceNextPatchError = null;
          return errorResponse(err.status, err.code, err.message);
        }
        const parsed = parseSchema(
          UpdateMcpPreferencesInputSchema,
          raw,
          "UpdateMcpPreferencesInputSchema",
        );
        const existing = this.servers.get(id);
        if (!existing) {
          return errorResponse(404, "MCP_SERVER_NOT_FOUND", "Service not found.");
        }
        if (existing.version !== parsed.expectedVersion) {
          return errorResponse(
            412,
            "MCP_VERSION_CONFLICT",
            "Service has changed. Review it again.",
          );
        }
        const wasTrusted = existing.trustedVersion === existing.version;
        if (parsed.autoConnect && !wasTrusted) {
          return errorResponse(
            403,
            "MCP_NOT_TRUSTED",
            "Trust this service before enabling automatic connection.",
          );
        }
        const nextAutoConnect =
          wasTrusted && (parsed.autoConnect ?? existing.autoConnect);
        if (nextAutoConnect && !existing.autoConnect) {
          const currentAuto = [...this.servers.values()].filter(
            (s) => s.autoConnect,
          ).length;
          if (currentAuto >= 4) {
            return errorResponse(
              429,
              "MCP_AUTO_CONNECT_LIMIT",
              "Automatic connection limit reached.",
            );
          }
        }
        if (parsed.name !== undefined) {
          existing.config = { ...existing.config, name: parsed.name };
        }
        existing.version += 1;
        if (wasTrusted) {
          existing.trustedVersion = existing.version;
        }
        existing.autoConnect = nextAutoConnect;
        existing.updatedAtMs = NOW;
        // securityVersion & active connections are intentionally preserved on PATCH!
        return jsonResponse(toDto(existing), 200);
      }

      if (itemMatch?.[1] && method === "PUT") {
        this.putCount += 1;
        const id = decodeURIComponent(itemMatch[1]);
        const raw = init?.body ? JSON.parse(String(init.body)) : {};
        this.lastPutBody = raw;
        const parsed = parseSchema(
          UpdateMcpServerInputSchema,
          raw,
          "UpdateMcpServerInputSchema",
        );
        const existing = this.servers.get(id);
        if (!existing) {
          return errorResponse(404, "MCP_SERVER_NOT_FOUND", "Service not found.");
        }
        if (existing.version !== parsed.expectedVersion) {
          return errorResponse(
            412,
            "MCP_VERSION_CONFLICT",
            "Service has changed. Review it again.",
          );
        }
        const { expectedVersion: _ver, ...nextConfig } = parsed;
        if (nextConfig.transport === "http") {
          const canonicalHref = new URL(nextConfig.url).href;
          let nextToken = nextConfig.bearerToken;
          if (
            nextToken === undefined &&
            existing.config.transport === "http" &&
            existing.config.bearerToken
          ) {
            if (
              existing.config.url !== canonicalHref ||
              existing.config.useOutboundProxy !== nextConfig.useOutboundProxy
            ) {
              return errorResponse(
                400,
                "MCP_TOKEN_REQUIRED",
                "Replace or clear credentials when changing the endpoint or proxy.",
              );
            }
            nextToken = existing.config.bearerToken;
          }
          existing.config = {
            ...nextConfig,
            url: canonicalHref,
            bearerToken: nextToken ?? null,
          };
        } else {
          existing.config = nextConfig;
        }
        existing.version += 1;
        existing.securityVersion = existing.version;
        existing.trustedVersion = null;
        existing.autoConnect = false;
        existing.updatedAtMs = NOW;
        this.connections.delete(id);
        return jsonResponse(toDto(existing), 200);
      }

      if (itemMatch?.[1] && method === "DELETE") {
        this.deleteCount += 1;
        const id = decodeURIComponent(itemMatch[1]);
        const raw = init?.body ? JSON.parse(String(init.body)) : {};
        this.lastDeleteBody = raw;
        const parsed = parseSchema(
          DeleteMcpServerInputSchema,
          raw,
          "DeleteMcpServerInputSchema",
        );
        const existing = this.servers.get(id);
        if (!existing) {
          return errorResponse(404, "MCP_SERVER_NOT_FOUND", "Service not found.");
        }
        if (existing.version !== parsed.expectedVersion) {
          return errorResponse(
            412,
            "MCP_VERSION_CONFLICT",
            "Service has changed. Review it again.",
          );
        }
        this.servers.delete(id);
        this.connections.delete(id);
        return new Response(null, { status: 204 });
      }

      if (url.pathname.startsWith("/api/mcp/")) {
        this.unexpectedPaths.push(`${method} ${url.pathname}`);
      }
      return errorResponse(404, "NOT_FOUND", `Unhandled ${method} ${url.pathname}`);
    }) as unknown as typeof fetch;
  }
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function errorResponse(status: number, code: string, message: string): Response {
  return jsonResponse({ error: { code, message } }, status);
}

async function renderApp(initialUrl: string, backend: StatefulMcpBackend) {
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

describe("P4 MCP Services UI — local stdio, remote http, write-only secrets & trust lifecycle", () => {
  it.each([500, 503, 404, 0])("distinguishes connection GET %i from a disconnected service in list and editor", async status => {
    const backend = new StatefulMcpBackend();
    const server = backend.seedServer({ transport: "http", name: "服务一",
      url: "https://a.example.com/mcp", useOutboundProxy: false, bearerToken: null }, { trusted: true, version: 1 });
    backend.connectionError = status;
    for (const suffix of ["", "&id=" + server.id]) {
      const { queryClient, unmount } = await renderApp("/app?view=tools&tab=servers" + suffix, backend);
      const badge = await screen.findByTestId(suffix ? "mcp-edit-conn-badge" : "mcp-conn-badge-" + server.id);
      await waitFor(() => expect(queryClient.getQueryState(queryKeys.mcpConnection(server.id))?.status)
        .toBe(status === 404 ? "success" : "error"));
      await waitFor(() => expect(badge.textContent).toContain(status === 404 ? "未连接" : "状态获取失败"));
      unmount();
    }
  });

  it("labels a pending connection test without replacing the controls", async () => {
    const backend = new StatefulMcpBackend();
    const server = backend.seedServer({ transport: "http", name: "服务一",
      url: "https://a.example.com/mcp", useOutboundProxy: false, bearerToken: null }, { trusted: true, version: 1 });
    let finish!: () => void;
    backend.testPending = new Promise(resolve => { finish = resolve; });
    await renderApp("/app?view=tools&tab=servers&id=" + server.id, backend);
    fireEvent.click(await screen.findByTestId("mcp-edit-test-btn"));
    try {
      await waitFor(() => expect(backend.testCount).toBe(1));
      expect(screen.getByTestId("mcp-edit-conn-badge").textContent).toBe("测试中…");
      expect(screen.getByTestId("mcp-edit-test-btn")).toBeTruthy();
    } finally { finish(); }
  });

  it("explains how to replace protected headers", () => {
    const error = new ApiHttpError("private", 400, "MCP_HEADERS_REQUIRED");
    expect(formatMcpError(error, "失败").message).toContain("请求头");
  });

  it.each(["name", "url"])("keeps the original version for a dirty MCP %s after refetch", async (field) => {
    const backend = new StatefulMcpBackend();
    const server = backend.seedServer({ transport: "http", name: "服务一",
      url: "https://a.example.com/mcp", useOutboundProxy: false, bearerToken: null });
    const { queryClient } = await renderApp(`/app?view=tools&tab=servers&id=${server.id}`, backend);
    const name = await screen.findByTestId<HTMLInputElement>("mcp-edit-name");
    const refresh = async (newName: string) => {
      backend.bumpVersionExternally(server.id, newName);
      await queryClient.refetchQueries({ queryKey: queryKeys.mcpServers() });
    };
    await refresh("服务二");
    await waitFor(() => expect(name.value).toBe("服务二"));
    expect(screen.queryByTestId("dirty-save-bar")).toBeNull();
    const input = screen.getByTestId<HTMLInputElement>(`mcp-edit-${field}`);
    const draft = field === "name" ? "本地名" : "https://b.example.com/mcp";
    fireEvent.change(input, { target: { value: draft } });
    await refresh("服务三");
    await screen.findByText("第 3 版配置");
    expect(input.value).toBe(draft);
    const bar = screen.getByTestId("dirty-save-bar");
    fireEvent.click(within(bar).getByRole("button", { name: /保存配置/ }));
    const conflict = await screen.findByTestId("version-conflict-bar");
    if (field === "url") expect(within(conflict).queryByText("保留本地草稿")).toBeNull();
    expect(field === "name" ? backend.lastPatchBody : backend.lastPutBody)
      .toMatchObject({ expectedVersion: 2 });
    expect(backend.patchCount + backend.putCount).toBe(1);
    fireEvent.click(within(bar).getByText("放弃"));
    expect(name.value).toBe("服务三");
    expect(screen.queryByTestId("dirty-save-bar")).toBeNull();
  });

  it("retries a display rename on the reviewed version only after explicitly keeping the draft", async () => {
    const backend = new StatefulMcpBackend();
    const server = backend.seedServer({ transport: "http", name: "原名称",
      url: "https://a.example.com/mcp", useOutboundProxy: false, bearerToken: null });
    await renderApp(`/app?view=tools&tab=servers&id=${server.id}`, backend);
    fireEvent.change(await screen.findByTestId("mcp-edit-name"), { target: { value: "本地名" } });
    backend.bumpVersionExternally(server.id, "远端名");
    const save = () => fireEvent.click(within(screen.getByTestId("dirty-save-bar")).getByText("保存配置"));
    save();
    await screen.findByTestId("version-conflict-bar");
    await screen.findByText("第 2 版配置");
    fireEvent.click(screen.getByText("保留本地草稿"));
    expect(backend.patchCount).toBe(1);
    save();
    await waitFor(() => expect(backend.patchCount).toBe(2));
    expect(backend.lastPatchBody).toEqual({ name: "本地名", expectedVersion: 2 });
    expect(backend.putCount).toBe(0);
    expect(backend.connectCount).toBe(0);
  });

  it("registers a local stdio service with write-only env, confirms trust, resets trust on edit, and supports re-trust", async () => {
    const backend = new StatefulMcpBackend();
    await renderApp("/app?view=tools&tab=servers", backend);

    await waitFor(() => {
      expect(screen.getByTestId("mcp-empty-create-btn")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("mcp-empty-create-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-server-edit-view")).toBeTruthy();
    });

    fireEvent.change(screen.getByTestId("mcp-edit-name"), {
      target: { value: "本地档案服务" },
    });
    // Relative path should block save with clear guidance
    fireEvent.change(screen.getByTestId("mcp-edit-command"), {
      target: { value: "relative/bin/server" },
    });
    fireEvent.change(screen.getByTestId("mcp-edit-cwd"), {
      target: { value: "C:\\Workspace\\mcp" },
    });
    expect(screen.getByTestId("dirty-save-bar").textContent).toContain("绝对路径");

    // Fix to valid absolute path
    fireEvent.change(screen.getByTestId("mcp-edit-command"), {
      target: { value: "C:\\Tools\\mcp-archive.exe" },
    });

    // Secret-like CLI argument should be rejected before submission
    fireEvent.click(screen.getByTestId("mcp-add-arg-btn"));
    fireEvent.change(screen.getByTestId("mcp-arg-input-0"), {
      target: { value: "--api-key=leaked" },
    });
    expect(screen.getByTestId("dirty-save-bar").textContent).toContain("环境变量");

    // Replace with clean public arg + write-only env variable
    fireEvent.change(screen.getByTestId("mcp-arg-input-0"), {
      target: { value: "--readonly" },
    });
    fireEvent.click(screen.getByTestId("mcp-add-env-btn"));
    fireEvent.change(screen.getByTestId("mcp-env-key-0"), {
      target: { value: "ARCHIVE_TOKEN" },
    });
    fireEvent.change(screen.getByTestId("mcp-env-value-0"), {
      target: { value: "sk-stdio-secret-never-echo-999" },
    });

    fireEvent.click(
      within(screen.getByTestId("dirty-save-bar")).getByRole("button", {
        name: /登记服务/,
      }),
    );

    // Navigates to edit view of newly created untrusted server
    await waitFor(() => {
      expect(screen.getByTestId("mcp-edit-trust-banner")).toBeTruthy();
    });
    expect(screen.getByTestId("mcp-edit-trust-badge").textContent).toBe("未信任");
    expect(backend.lastCreateBody).toEqual({
      transport: "stdio",
      name: "本地档案服务",
      command: "C:\\Tools\\mcp-archive.exe",
      cwd: "C:\\Workspace\\mcp",
      args: ["--readonly"],
      env: { ARCHIVE_TOKEN: "sk-stdio-secret-never-echo-999" },
    });

    // Secret value must NEVER appear in DOM, input values, or localStorage
    expect(document.body.textContent).not.toContain("sk-stdio-secret-never-echo-999");
    expect(JSON.stringify(localStorage)).not.toContain("sk-stdio-secret-never-echo-999");
    expect(screen.getByTestId("mcp-existing-env-keys-notice").textContent).toContain(
      "ARCHIVE_TOKEN",
    );

    // Open explicit trust review dialog and confirm trust (v1 -> v2)
    fireEvent.click(screen.getByTestId("mcp-edit-trust-btn"));
    const dialog = await screen.findByTestId("mcp-trust-dialog");
    expect(dialog.textContent).toContain("C:\\Tools\\mcp-archive.exe");
    expect(dialog.textContent).toContain("C:\\Workspace\\mcp");
    expect(dialog.textContent).toContain("--readonly");
    expect(dialog.textContent).toContain("ARCHIVE_TOKEN");
    expect(dialog.textContent).toContain("没有目录或系统沙箱隔离");
    expect(dialog.textContent).not.toContain("sk-stdio-secret-never-echo-999");

    fireEvent.click(screen.getByTestId("mcp-trust-confirm-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-edit-trust-badge").textContent).toBe("已信任");
    });
    expect(backend.lastTrustBody).toEqual({
      expectedVersion: 1,
      trusted: true,
    });

    // Edit name + prefill existing env key name -> saving clears trust and requires re-trust
    fireEvent.change(screen.getByTestId("mcp-edit-name"), {
      target: { value: "本地档案服务（只读）" },
    });
    // Revoke/trust actions are disabled while unsaved changes exist
    expect(
      (screen.getByTestId("mcp-edit-revoke-btn") as HTMLButtonElement).disabled,
    ).toBe(true);

    fireEvent.click(screen.getByTestId("mcp-prefill-env-keys-btn"));
    expect(
      (screen.getByTestId("mcp-env-key-0") as HTMLInputElement).value,
    ).toBe("ARCHIVE_TOKEN");
    fireEvent.change(screen.getByTestId("mcp-env-value-0"), {
      target: { value: "sk-stdio-secret-v2-888" },
    });

    fireEvent.click(
      within(screen.getByTestId("dirty-save-bar")).getByRole("button", {
        name: /保存配置/,
      }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("mcp-edit-trust-badge").textContent).toBe(
        "待重新信任",
      );
    });
    expect(screen.getByTestId("mcp-edit-trust-banner").textContent).toContain(
      "重新确认信任",
    );
    expect(document.body.textContent).not.toContain("sk-stdio-secret-v2-888");
    expect(backend.lastPutBody).toMatchObject({
      expectedVersion: 2,
      transport: "stdio",
      name: "本地档案服务（只读）",
      env: { ARCHIVE_TOKEN: "sk-stdio-secret-v2-888" },
    });

    // Re-trust the updated revision (v3 -> v4)
    fireEvent.click(screen.getByTestId("mcp-edit-trust-btn"));
    await screen.findByTestId("mcp-trust-dialog");
    fireEvent.click(screen.getByTestId("mcp-trust-confirm-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-edit-trust-badge").textContent).toBe("已信任");
    });
    expect(backend.lastTrustBody).toEqual({
      expectedVersion: 3,
      trusted: true,
    });
    expect(backend.unexpectedPaths).toEqual([]);
  });

  it("accepts PATH commands without cwd and keeps custom header values write-only across target changes", async () => {
    const backend = new StatefulMcpBackend();
    await renderApp("/app?view=tools&tab=servers&id=new", backend);
    fireEvent.change(await screen.findByTestId("mcp-edit-name"), { target: { value: "搜索" } });
    fireEvent.change(screen.getByTestId("mcp-edit-command"), { target: { value: "npx" } });
    const save = () => within(screen.getByTestId("dirty-save-bar")).getByRole("button", { name: /登记服务|保存配置/ }) as HTMLButtonElement;
    expect(save().disabled).toBe(false);
    fireEvent.click(screen.getByTestId("mcp-transport-http"));
    fireEvent.change(screen.getByTestId("mcp-edit-url"), { target: { value: "https://example.com/mcp?tools=search" } });
    fireEvent.click(screen.getByTestId("mcp-add-header"));
    fireEvent.change(screen.getByTestId("mcp-header-key-0"), { target: { value: "x-api-key" } });
    fireEvent.change(screen.getByTestId("mcp-header-value-0"), { target: { value: "sample-credential" } });
    fireEvent.click(save());
    await screen.findByTestId("mcp-edit-trust-banner");
    expect(backend.lastCreateBody).toMatchObject({ headers: { "x-api-key": "sample-credential" } });
    expect(document.body.textContent).toContain("x-api-key");
    expect(document.body.textContent).not.toContain("sample-credential");
    expect(screen.queryByTestId("mcp-header-value-0")).toBeNull();
    fireEvent.click(screen.getByTestId("mcp-edit-proxy"));
    expect(save().disabled).toBe(true);
    fireEvent.click(screen.getByTestId("mcp-clear-headers"));
    fireEvent.click(save());
    await waitFor(() => expect(backend.lastPutBody).toMatchObject({ headers: {} }));
  });

  it("manages remote http service credentials (mask-only, omit-to-preserve, explicit clear on URL change), trust revocation, and delete", async () => {
    const backend = new StatefulMcpBackend();
    await renderApp("/app?view=tools&tab=servers&id=new", backend);

    await waitFor(() => {
      expect(screen.getByTestId("mcp-server-edit-view")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("mcp-transport-http"));
    fireEvent.change(screen.getByTestId("mcp-edit-name"), {
      target: { value: "远程检索节点" },
    });
    // Loopback + outbound proxy should be rejected client-side
    fireEvent.change(screen.getByTestId("mcp-edit-url"), {
      target: { value: "http://127.0.0.1:8787/mcp" },
    });
    fireEvent.click(screen.getByTestId("mcp-edit-proxy"));
    expect(screen.getByTestId("dirty-save-bar").textContent).toContain("出站代理");

    // Switch to valid HTTPS + outbound proxy + write-only bearer token
    fireEvent.change(screen.getByTestId("mcp-edit-url"), {
      target: { value: "https://mcp.example.com/rpc" },
    });
    fireEvent.change(screen.getByTestId("mcp-edit-bearer-token"), {
      target: { value: "tok_remote_secret_9876" },
    });

    fireEvent.click(
      within(screen.getByTestId("dirty-save-bar")).getByRole("button", {
        name: /登记服务/,
      }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("mcp-edit-trust-banner")).toBeTruthy();
    });
    // Plaintext token never echoes; mask IS shown
    expect(document.body.textContent).toContain("tok_••••9876");
    expect(document.body.textContent).not.toContain("tok_remote_secret_9876");

    // Rename only uses PATCH so credentials stay untouched and never round-trip
    fireEvent.change(screen.getByTestId("mcp-edit-name"), {
      target: { value: "远程检索节点 A" },
    });
    fireEvent.click(
      within(screen.getByTestId("dirty-save-bar")).getByRole("button", {
        name: /保存配置/,
      }),
    );
    await waitFor(() => {
      expect(backend.patchCount).toBe(1);
    });
    expect(backend.putCount).toBe(0);
    expect(backend.lastPatchBody).toEqual({
      expectedVersion: 1,
      name: "远程检索节点 A",
    });
    expect(document.body.textContent).toContain("tok_••••9876");

    // Changing URL with stored token blocks saving until replaced or explicitly cleared
    fireEvent.change(screen.getByTestId("mcp-edit-url"), {
      target: { value: "https://mcp-v2.example.com/rpc" },
    });
    const saveBtn = within(screen.getByTestId("dirty-save-bar")).getByRole(
      "button",
      { name: /保存配置/ },
    ) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    expect(screen.getByTestId("dirty-save-bar").textContent).toContain("访问令牌");

    // Explicitly clear token -> sends PUT with bearerToken: null
    fireEvent.click(screen.getByTestId("mcp-clear-bearer-token-btn"));
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(backend.putCount).toBe(1);
    });
    expect(backend.lastPutBody).toMatchObject({
      expectedVersion: 2,
      transport: "http",
      url: "https://mcp-v2.example.com/rpc",
      bearerToken: null,
    });
    expect(document.body.textContent).not.toContain("tok_••••9876");

    // Trust then revoke trust
    fireEvent.click(screen.getByTestId("mcp-edit-trust-btn"));
    await screen.findByTestId("mcp-trust-dialog");
    fireEvent.click(screen.getByTestId("mcp-trust-confirm-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-edit-trust-badge").textContent).toBe("已信任");
    });

    fireEvent.click(screen.getByTestId("mcp-edit-revoke-btn"));
    const revokeDialog = await screen.findByTestId("mcp-trust-dialog");
    expect(revokeDialog.textContent).toContain("撤销");
    fireEvent.click(screen.getByTestId("mcp-trust-confirm-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-edit-trust-badge").textContent).toBe(
        "待重新信任",
      );
    });
    expect(backend.lastTrustBody).toEqual({
      expectedVersion: 4,
      trusted: false,
    });

    // Delete from edit view -> sends DELETE with expectedVersion and returns to list
    fireEvent.click(screen.getByTestId("mcp-edit-delete-btn"));
    const delDialog = await screen.findByTestId("mcp-delete-confirm-dialog");
    fireEvent.click(within(delDialog).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-server-list-pane")).toBeTruthy();
    });
    expect(backend.lastDeleteBody).toEqual({ expectedVersion: 5 });
    expect(screen.getByTestId("mcp-empty-create-btn")).toBeTruthy();
  });

  it("handles 412 conflicts on update/trust/delete without blind retry, distinguishes duplicate names, maps server errors, and enforces the 64-server limit", async () => {
    const backend = new StatefulMcpBackend();
    const dupA = backend.seedServer({
      transport: "stdio",
      name: "同名服务",
      command: "C:\\Tools\\a.exe",
      cwd: "C:\\Work\\a",
      args: [],
      env: {},
    });
    const dupB = backend.seedServer({
      transport: "http",
      name: "同名服务",
      url: "https://b.example.com/mcp",
      useOutboundProxy: false,
      bearerToken: null,
    });

    await renderApp("/app?view=tools&tab=servers", backend);

    await waitFor(() => {
      expect(screen.getByTestId(`mcp-server-row-${dupA.id}`)).toBeTruthy();
      expect(screen.getByTestId(`mcp-server-row-${dupB.id}`)).toBeTruthy();
    });
    // Both duplicate-name servers render distinct disambiguation tags
    expect(screen.getByTestId(`mcp-dup-tag-${dupA.id}`)).toBeTruthy();
    expect(screen.getByTestId(`mcp-dup-tag-${dupB.id}`)).toBeTruthy();

    // 1) 412 on Trust in list: zero auto-retry, stays open with refreshed server info
    fireEvent.click(screen.getByTestId(`mcp-trust-btn-${dupA.id}`));
    await screen.findByTestId("mcp-trust-dialog");
    backend.bumpVersionExternally(dupA.id, "同名服务-远端更新");
    fireEvent.click(screen.getByTestId("mcp-trust-confirm-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-trust-dialog-error")).toBeTruthy();
    });
    expect(backend.trustCount).toBe(1);
    await waitFor(() => {
      expect(screen.getByTestId("mcp-trust-dialog").textContent).toContain(
        "同名服务-远端更新",
      );
    });
    fireEvent.click(
      within(screen.getByTestId("mcp-trust-dialog")).getByRole("button", {
        name: "取消",
      }),
    );

    // 2) 412 on Delete in list (via overflow menu): zero auto-retry, reloads refreshed row
    fireEvent.click(screen.getByTestId(`mcp-actions-menu-btn-${dupB.id}`));
    fireEvent.click(await screen.findByTestId(`mcp-delete-btn-${dupB.id}`));
    const deleteDialog = await screen.findByTestId("mcp-delete-confirm-dialog");
    backend.bumpVersionExternally(dupB.id, "远端改名后");
    fireEvent.click(
      within(deleteDialog).getByRole("button", { name: "确认删除" }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("mcp-delete-confirm-dialog")).toBeNull();
    });
    expect(backend.deleteCount).toBe(1);
    await waitFor(() => {
      expect(screen.getByTestId(`mcp-server-row-${dupB.id}`).textContent).toContain(
        "远端改名后",
      );
    });

    // 3) 412 on Update in edit view: preserves draft, zero auto-retry, offers reload
    fireEvent.click(screen.getByTestId(`mcp-actions-menu-btn-${dupB.id}`));
    fireEvent.click(await screen.findByTestId(`mcp-edit-btn-${dupB.id}`));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-server-edit-view")).toBeTruthy();
    });
    fireEvent.change(screen.getByTestId("mcp-edit-name"), {
      target: { value: "本地草稿名" },
    });
    backend.bumpVersionExternally(dupB.id, "并发覆盖名");
    fireEvent.click(
      within(screen.getByTestId("dirty-save-bar")).getByRole("button", {
        name: /保存配置/,
      }),
    );
    const conflictBar = await screen.findByTestId("version-conflict-bar");
    expect(backend.patchCount).toBe(1);
    expect(backend.putCount).toBe(0);
    expect(conflictBar.textContent).not.toContain("MCP_VERSION_CONFLICT");
    // Draft is preserved until user explicitly reloads
    expect((screen.getByTestId("mcp-edit-name") as HTMLInputElement).value).toBe(
      "本地草稿名",
    );
    fireEvent.click(within(conflictBar).getByRole("button", { name: "刷新最新内容" }));
    await waitFor(() => {
      expect((screen.getByTestId("mcp-edit-name") as HTMLInputElement).value).toBe(
        "并发覆盖名",
      );
    });

    // 4) Server 400 MCP_PATH_INVALID maps to clean Chinese without raw error code
    fireEvent.click(screen.getByTestId("mcp-edit-back-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-create-btn")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("mcp-create-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-server-edit-view")).toBeTruthy();
    });
    backend.forceNextCreateError = {
      status: 400,
      code: "MCP_PATH_INVALID",
      message: "Absolute program and working directory paths are required.",
    };
    fireEvent.change(screen.getByTestId("mcp-edit-name"), {
      target: { value: "路径校验测试" },
    });
    fireEvent.change(screen.getByTestId("mcp-edit-command"), {
      target: { value: "/usr/bin/mcp-test" },
    });
    fireEvent.change(screen.getByTestId("mcp-edit-cwd"), {
      target: { value: "/tmp" },
    });
    fireEvent.click(
      within(screen.getByTestId("dirty-save-bar")).getByRole("button", {
        name: /登记服务/,
      }),
    );
    const formError = await screen.findByTestId("mcp-edit-form-error");
    expect(formError.textContent).toContain("本机绝对路径");
    expect(formError.textContent).not.toContain("MCP_PATH_INVALID");

    // 5) 64-server capacity disables create CTA cleanly
    cleanup();
    const fullBackend = new StatefulMcpBackend();
    for (let i = 0; i < 64; i += 1) {
      fullBackend.seedServer({
        transport: "http",
        name: `服务 ${String(i + 1)}`,
        url: `https://s${String(i + 1)}.example.com/mcp`,
        useOutboundProxy: false,
        bearerToken: null,
      });
    }
    await renderApp("/app?view=tools&tab=servers", fullBackend);
    await waitFor(() => {
      expect(screen.getByTestId("mcp-server-count").textContent).toBe("64 / 64");
    });
    const createBtn = screen.getByTestId("mcp-create-btn") as HTMLButtonElement;
    expect(createBtn.disabled).toBe(true);
    expect(createBtn.title).toContain("64");
  });

  it("opens MCP Services via CommandPalette, preserves dirty catalog state across tabs, guards unsaved edits, gates connection buttons until trusted, and avoids jargon", async () => {
    const backend = new StatefulMcpBackend();
    backend.seedServer({
      transport: "http",
      name: "外部知识库",
      url: "https://kb.example.com/mcp",
      useOutboundProxy: false,
      bearerToken: null,
    });
    await renderApp("/app?view=tools", backend);

    await waitFor(() => {
      expect(screen.getByTestId("tool-switch-builtin.datetime")).toBeTruthy();
    });

    // Make global catalog dirty, switch to MCP Services tab and back (GR-06 keep-alive)
    fireEvent.click(screen.getByTestId("tool-switch-builtin.datetime"));
    expect(screen.getByTestId("dirty-save-bar")).toBeTruthy();

    fireEvent.click(screen.getByTestId("tools-tab-servers"));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-server-list-pane")).toBeTruthy();
    });
    // Untrusted service rows do not expose connection/discovery triggers and contain zero raw jargon
    const listPane = screen.getByTestId("mcp-server-list-pane");
    const listText = listPane.textContent ?? "";
    expect(
      within(listPane).queryByRole("button", {
        name: /测试连接|连接|刷新工具|断开/,
      }),
    ).toBeNull();
    expect(listText).not.toContain("后续阶段");
    expect(listText).not.toContain("useOutboundProxy");
    expect(listText).not.toContain("bearerToken");
    expect(listText).not.toContain("expectedVersion");
    expect(listText).not.toContain("R-F");

    // Verify search & filter popover inside MCP Services list
    fireEvent.click(screen.getByTestId("mcp-filter-btn"));
    await screen.findByTestId("mcp-filter-popover");
    fireEvent.click(screen.getByTestId("mcp-filter-transport-stdio"));
    await waitFor(() => {
      expect(listPane.textContent).toContain("没有符合当前筛选条件的服务");
    });
    fireEvent.click(screen.getByTestId("mcp-filter-clear"));
    await waitFor(() => {
      expect(listPane.textContent).toContain("外部知识库");
    });

    // Switch back to catalog -> dirty switch is preserved (GR-06)
    fireEvent.click(screen.getByTestId("tools-tab-catalog"));
    await waitFor(() => {
      expect(
        screen.getByTestId("tools-tab-catalog").getAttribute("aria-selected"),
      ).toBe("true");
    });
    expect(screen.getByTestId("dirty-save-bar")).toBeTruthy();
    fireEvent.click(screen.getByTestId("tools-tab-servers"));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-create-btn")).toBeTruthy();
    });

    // Clicking "添加服务" while catalog policy is dirty triggers dirty leave guard
    fireEvent.click(screen.getByTestId("mcp-create-btn"));
    const leaveDialog = await screen.findByTestId("dirty-leave-dialog");
    fireEvent.click(within(leaveDialog).getByRole("button", { name: "放弃改动" }));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-server-edit-view")).toBeTruthy();
    });

    // Make MCP editor dirty and press Escape -> triggers dirty leave guard
    fireEvent.change(screen.getByTestId("mcp-edit-name"), {
      target: { value: "未保存服务" },
    });
    fireEvent.keyDown(window, { key: "Escape" });
    const mcpLeaveDialog = await screen.findByTestId("dirty-leave-dialog");
    fireEvent.click(
      within(mcpLeaveDialog).getByRole("button", { name: "放弃改动" }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("mcp-server-list-pane")).toBeTruthy();
    });

    // CommandPalette lists and navigates to MCP 服务
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const palette = await screen.findByTestId("command-palette");
    fireEvent.change(screen.getByTestId("command-palette-input"), {
      target: { value: "MCP" },
    });
    expect(palette.textContent).toContain("MCP 服务");
    expect(backend.unexpectedPaths).toEqual([]);
  });

  it("runs explicit connection test, connect/discover, refresh, in-flight disconnect, and handles 429/504/412 without auto-retry", async () => {
    const backend = new StatefulMcpBackend();
    const trustedServer = backend.seedServer(
      {
        transport: "http",
        name: "文档检索 MCP",
        url: "https://docs.example.com/mcp",
        useOutboundProxy: false,
        bearerToken: null,
      },
      { version: 2, trusted: true },
    );
    const untrustedServer = backend.seedServer(
      {
        transport: "stdio",
        name: "待信任工具",
        command: "C:\\Tools\\pending.exe",
        cwd: "C:\\Work",
        args: [],
        env: {},
      },
      { version: 1, trusted: false },
    );
    backend.discoveredToolsByServerId.set(trustedServer.id, [
      { name: "search_docs" },
    ]);

    await renderApp("/app?view=tools&tab=servers", backend);

    await waitFor(() => {
      expect(
        screen.getByTestId(`mcp-connect-btn-${trustedServer.id}`),
      ).toBeTruthy();
    });

    // 1) Explicit connection test via overflow menu (POST /test -> 204)
    fireEvent.click(
      screen.getByTestId(`mcp-actions-menu-btn-${trustedServer.id}`),
    );
    fireEvent.click(
      await screen.findByTestId(`mcp-test-btn-${trustedServer.id}`),
    );
    await waitFor(() => {
      expect(
        screen.getByTestId(`mcp-conn-feedback-${trustedServer.id}`).textContent,
      ).toContain("连接测试通过");
    });
    expect(backend.testCount).toBe(1);
    expect(backend.lastConnectionBody).toEqual({ expectedVersion: 2 });

    // 2) Connect & discover (POST /connect -> 200 McpConnection and auto-expands inline quick-grant panel)
    fireEvent.click(screen.getByTestId(`mcp-connect-btn-${trustedServer.id}`));
    await waitFor(() => {
      expect(
        screen.getByTestId(`mcp-conn-badge-${trustedServer.id}`).textContent,
      ).toContain("已连接 · 1 项工具");
    });
    await waitFor(() => {
      expect(
        screen.getByTestId(`mcp-discovered-tools-${trustedServer.id}`)
          .textContent,
      ).toContain("search_docs");
    });

    // 3) Refresh tools via overflow menu (POST /refresh -> updates inline panel)
    backend.discoveredToolsByServerId.set(trustedServer.id, [
      { name: "search_docs" },
      { name: "list_files" },
    ]);
    fireEvent.click(
      screen.getByTestId(`mcp-actions-menu-btn-${trustedServer.id}`),
    );
    fireEvent.click(
      await screen.findByTestId(`mcp-refresh-tools-btn-${trustedServer.id}`),
    );
    await waitFor(() => {
      expect(
        screen.getByTestId(`mcp-conn-badge-${trustedServer.id}`).textContent,
      ).toContain("已连接 · 2 项工具");
    });
    await waitFor(() => {
      expect(
        screen.getByTestId(`mcp-discovered-tools-${trustedServer.id}`)
          .textContent,
      ).toContain("list_files");
    });

    // 4) Disconnect via overflow menu (POST /disconnect -> disconnected)
    fireEvent.click(
      screen.getByTestId(`mcp-actions-menu-btn-${trustedServer.id}`),
    );
    fireEvent.click(
      await screen.findByTestId(`mcp-disconnect-btn-${trustedServer.id}`),
    );
    await waitFor(() => {
      expect(
        screen.getByTestId(`mcp-conn-badge-${trustedServer.id}`).textContent,
      ).toBe("未连接");
    });
    expect(backend.disconnectCount).toBe(1);

    // 5) 429 connection limit & 504 timeout surface clean Chinese without auto-retry
    backend.forceNextConnectionError = {
      status: 429,
      code: "MCP_CONNECTION_LIMIT",
      message: "Disconnect another service first.",
    };
    fireEvent.click(screen.getByTestId(`mcp-connect-btn-${trustedServer.id}`));
    await waitFor(() => {
      expect(
        screen.getByTestId(`mcp-conn-feedback-${trustedServer.id}`).textContent,
      ).toContain("16 个已连接服务");
    });
    expect(backend.connectCount).toBe(2);
    expect(
      screen.getByTestId(`mcp-conn-feedback-${trustedServer.id}`).textContent,
    ).not.toContain("MCP_CONNECTION_LIMIT");

    // 6) In-flight connect can be cancelled immediately via primary disconnect button
    let releaseConnect!: () => void;
    backend.deferNextConnect = {
      promise: new Promise<void>((resolve) => {
        releaseConnect = resolve;
      }),
      resolve: () => releaseConnect(),
    };
    fireEvent.click(screen.getByTestId(`mcp-connect-btn-${trustedServer.id}`));
    await waitFor(() => {
      expect(
        screen.getByTestId(`mcp-conn-badge-${trustedServer.id}`).textContent,
      ).toContain("连接中");
    });
    fireEvent.click(
      screen.getByTestId(`mcp-disconnect-btn-${trustedServer.id}`),
    );
    await waitFor(() => {
      expect(
        screen.getByTestId(`mcp-conn-badge-${trustedServer.id}`).textContent,
      ).toBe("未连接");
    });
    expect(backend.disconnectCount).toBe(2);

    // 7) Untrusted edit view (opened via overflow menu) disables test/connect with accessible reason
    fireEvent.click(
      screen.getByTestId(`mcp-actions-menu-btn-${untrustedServer.id}`),
    );
    fireEvent.click(
      await screen.findByTestId(`mcp-edit-btn-${untrustedServer.id}`),
    );
    await waitFor(() => {
      expect(screen.getByTestId("mcp-edit-connection-panel")).toBeTruthy();
    });
    expect(
      screen.getByTestId("mcp-edit-test-btn").getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      screen.getByTestId("mcp-edit-connect-btn").getAttribute("aria-disabled"),
    ).toBe("true");
    expect(backend.unexpectedPaths).toEqual([]);
  });

  it("drops a quick-grant selection if a conflict refresh replaces the tool definition", async () => {
    const backend = new StatefulMcpBackend();
    const server = backend.seedServer({
      transport: "http", name: "Docs", url: "https://docs.example.com/mcp",
      useOutboundProxy: false, bearerToken: null,
    }, { version: 2, trusted: true });
    backend.discoveredToolsByServerId.set(server.id, [{ name: "search_docs" }]);
    await renderApp("/app?view=tools&tab=servers", backend);
    fireEvent.click(await screen.findByTestId(`mcp-connect-btn-${server.id}`));
    await screen.findByTestId(`mcp-quick-grant-panel-${server.id}`);
    const tool = backend.buildLiveMcpTools()[0]!;
    const toggle = await screen.findByTestId(`mcp-quick-grant-tool-${tool.toolId}`);
    fireEvent.click(toggle);
    const apply = (await screen.findByTestId(`mcp-quick-grant-apply-${server.id}`)) as HTMLButtonElement;
    await waitFor(() => expect(apply.disabled).toBe(false));
    backend.globalPolicyVersion++;
    backend.toolFingerprint = "8".repeat(64);
    fireEvent.click(apply);
    await screen.findByTestId(`mcp-quick-grant-conflict-${server.id}`);
    expect(backend.mcpGrantsCount).toBe(1);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByTestId(`mcp-quick-grant-apply-${server.id}`)).toBeNull();
  });

  it("supports P4.1 one-flow save-trust-connect, in-place global grants, preference PATCH without dropping trust/connection, 409 reuse, and 429 auto-connect limit", async () => {
    const backend = new StatefulMcpBackend();
    await renderApp("/app?view=tools&tab=servers&id=new", backend);

    await waitFor(() => {
      expect(screen.getByTestId("mcp-server-edit-view")).toBeTruthy();
    });

    // 1) One-flow "保存并连接": POST -> Trust dialog (with autoConnect) -> POST /trust -> POST /connect
    fireEvent.change(screen.getByTestId("mcp-edit-name"), {
      target: { value: "本地知识库服务" },
    });
    fireEvent.change(screen.getByTestId("mcp-edit-command"), {
      target: { value: "C:\\Tools\\kb-mcp.exe" },
    });
    fireEvent.change(screen.getByTestId("mcp-edit-cwd"), {
      target: { value: "C:\\Work\\kb" },
    });
    fireEvent.click(screen.getByTestId("mcp-save-and-connect-btn"));

    const trustDialog = await screen.findByTestId("mcp-trust-dialog");
    expect(trustDialog.textContent).toContain("核对配置、确认信任并连接");
    fireEvent.click(screen.getByTestId("mcp-trust-autoconnect-checkbox"));
    fireEvent.click(screen.getByTestId("mcp-trust-confirm-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("mcp-edit-trust-badge").textContent).toBe("已信任");
      expect(screen.getByTestId("mcp-edit-conn-badge").textContent).toContain(
        "已连接 · 1 项工具",
      );
    });
    expect(backend.lastTrustBody).toEqual({
      expectedVersion: 1,
      trusted: true,
      autoConnect: true,
    });
    expect(backend.connectCount).toBe(1);

    const createdServerId = [...backend.servers.keys()][0]!;

    // 2) In-place global quick grant submits POST /api/tools/mcp-grants (204)
    const quickPanel = await screen.findByTestId(
      `mcp-quick-grant-panel-${createdServerId}`,
    );
    const liveTool = backend.buildLiveMcpTools()[0]!;
    fireEvent.click(
      await within(quickPanel).findByTestId(
        `mcp-quick-grant-tool-${liveTool.toolId}`,
      ),
    );
    expect(within(quickPanel).queryByTestId("mcp-quick-grant-char-char_alpha")).toBeNull();
    expect(quickPanel.textContent).toContain("当前对话模型");
    await waitFor(() => {
      const btn = within(quickPanel).getByTestId(
        `mcp-quick-grant-apply-${createdServerId}`,
      ) as HTMLButtonElement;
      expect(btn.disabled).toBe(false);
    });
    fireEvent.click(
      within(quickPanel).getByTestId(
        `mcp-quick-grant-apply-${createdServerId}`,
      ),
    );
    await waitFor(() => {
      expect(backend.mcpGrantsCount).toBe(1);
    });
    expect(backend.lastMcpGrantsBody).toEqual({
      serviceId: createdServerId,
      global: {
        expectedVersion: 1,
        changes: [
          {
            toolId: liveTool.toolId,
            choice: "enabled",
            fingerprint: FP_MCP_TOOL,
          },
        ],
      },
    });

    // 3) Pure rename on connected trusted server uses PATCH and keeps trust + active connection intact
    fireEvent.change(screen.getByTestId("mcp-edit-name"), {
      target: { value: "本地知识库（已改名）" },
    });
    fireEvent.click(
      within(screen.getByTestId("dirty-save-bar")).getByRole("button", {
        name: /保存配置/,
      }),
    );
    await waitFor(() => {
      expect(backend.patchCount).toBe(1);
    });
    expect(backend.putCount).toBe(0);
    expect(screen.getByTestId("mcp-edit-trust-badge").textContent).toBe("已信任");
    expect(screen.getByTestId("mcp-edit-conn-badge").textContent).toContain(
      "已连接 · 1 项工具",
    );

    // 4) Toggle autoConnect via PATCH keeps trust + active connection; 429 MCP_AUTO_CONNECT_LIMIT maps accurately
    fireEvent.click(screen.getByTestId("mcp-edit-auto-connect"));
    await waitFor(() => {
      expect(backend.patchCount).toBe(2);
    });
    expect(backend.lastPatchBody).toEqual({
      expectedVersion: 3,
      autoConnect: false,
    });
    expect(screen.getByTestId("mcp-edit-conn-badge").textContent).toContain(
      "已连接 · 1 项工具",
    );

    backend.forceNextPatchError = {
      status: 429,
      code: "MCP_AUTO_CONNECT_LIMIT",
      message: "Automatic connection limit reached.",
    };
    fireEvent.click(screen.getByTestId("mcp-edit-auto-connect"));
    await waitFor(() => {
      expect(document.body.textContent).toContain("启动时自动连接");
    });
    expect(document.body.textContent).not.toContain("MCP_AUTO_CONNECT_LIMIT");

    // 5) 409 MCP_CONNECTION_CONFLICT inspects GET /connection and reuses already-connected session
    const s2 = backend.seedServer(
      {
        transport: "stdio",
        name: "并发已连服务",
        command: "C:\\Tools\\reuse.exe",
        cwd: "C:\\Work\\reuse",
        args: [],
        env: {},
      },
      { trusted: true },
    );
    backend.connections.set(s2.id, {
      serverId: s2.id,
      version: s2.version,
      state: "connected",
      tools: [{ name: "read_index" }],
    });
    backend.forceNextConnectionError = {
      status: 409,
      code: "MCP_CONNECTION_CONFLICT",
      message: "Review the current service connection.",
    };

    cleanup();
    await renderApp(`/app?view=tools&tab=servers&id=${s2.id}`, backend);
    await waitFor(() => {
      expect(screen.getByTestId("mcp-edit-conn-badge").textContent).toContain(
        "已连接 · 1 项工具",
      );
    });
    // Disconnect locally in query cache by simulating a fresh connect attempt on a server that returns 409 while already connected
    const s3 = backend.seedServer(
      {
        transport: "stdio",
        name: "连接失败保配置服务",
        command: "C:\\Tools\\flaky.exe",
        cwd: "C:\\Work\\flaky",
        args: [],
        env: {},
      },
      { trusted: false },
    );
    backend.forceNextConnectionError = {
      status: 504,
      code: "MCP_TIMEOUT",
      message: "Timed out.",
    };
    cleanup();
    await renderApp(`/app?view=tools&tab=servers&id=${s3.id}`, backend);
    await waitFor(() => {
      expect(screen.getByTestId("mcp-edit-trust-and-connect-btn")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("mcp-edit-trust-and-connect-btn"));
    await screen.findByTestId("mcp-trust-dialog");
    fireEvent.click(screen.getByTestId("mcp-trust-confirm-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-edit-trust-badge").textContent).toBe("已信任");
      expect(screen.getByTestId("mcp-edit-conn-feedback").textContent).toContain(
        "超时",
      );
    });
    // Saved & trusted server remains editable and retryable in place
    expect(screen.getByTestId("mcp-edit-connect-btn")).toBeTruthy();
    expect(backend.unexpectedPaths).toEqual([]);
  });
});

describe("local program script hints", () => {
  it("suggests the interpreter for a script path and fixes command + first arg in one click", async () => {
    expect(suggestScriptInterpreter("/root/work/dice-mcp/server.js")).toBe("node");
    expect(suggestScriptInterpreter("C:\\mcp\\server.py")).toBe("python");
    expect(suggestScriptInterpreter("node")).toBeNull();
    expect(suggestScriptInterpreter("/usr/local/bin/mcp-server")).toBeNull();
    expect(formatCommandPreview("node", ["/a b/server.js", "--port", "8080"])).toBe('node "/a b/server.js" --port 8080');

    const backend = new StatefulMcpBackend();
    await renderApp("/app?view=tools&tab=servers", backend);
    fireEvent.click(await screen.findByTestId("mcp-empty-create-btn"));
    await screen.findByTestId("mcp-server-edit-view");
    fireEvent.change(screen.getByTestId("mcp-edit-command"), {
      target: { value: "/root/work/dice-mcp/server.js" },
    });
    fireEvent.click(screen.getByTestId("mcp-add-arg-btn"));
    fireEvent.change(screen.getByTestId("mcp-arg-input-0"), { target: { value: "--verbose" } });
    expect(screen.getByTestId("mcp-script-command-hint").textContent).toContain("node");

    fireEvent.click(screen.getByTestId("mcp-script-command-fix"));
    expect((screen.getByTestId("mcp-edit-command") as HTMLInputElement).value).toBe("node");
    expect((screen.getByTestId("mcp-arg-input-0") as HTMLInputElement).value).toBe("/root/work/dice-mcp/server.js");
    expect((screen.getByTestId("mcp-arg-input-1") as HTMLInputElement).value).toBe("--verbose");
    expect(screen.queryByTestId("mcp-script-command-hint")).toBeNull();
    expect(screen.getByTestId("mcp-command-preview").textContent).toBe("将执行：node /root/work/dice-mcp/server.js --verbose");
  });
});
