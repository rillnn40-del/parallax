import type { McpConnection, McpServerDto } from "@parallax/shared";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  connectMcpServer,
  disconnectMcpServer,
  fetchMcpServerConnection,
  refreshMcpServerTools,
  testMcpServerConnection,
} from "../../../lib/api.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import { useAppToast } from "../shared/AppToastProvider.tsx";
import {
  type FormattedMcpError,
  formatMcpError,
} from "./mcpPresentation.ts";

const VALID_STATES = new Set<McpConnection["state"]>([
  "disconnected",
  "connecting",
  "connected",
  "refreshing",
  "closing",
]);

function normalizeConnection(
  raw: unknown,
  serverId: string,
  version: number,
): McpConnection {
  if (
    raw &&
    typeof raw === "object" &&
    VALID_STATES.has((raw as Partial<McpConnection>).state as McpConnection["state"]) &&
    Array.isArray((raw as Partial<McpConnection>).tools)
  ) {
    const typed = raw as McpConnection;
    return {
      serverId: typeof typed.serverId === "string" ? typed.serverId : serverId,
      version: typeof typed.version === "number" ? typed.version : version,
      state: typed.state,
      tools: typed.tools,
    };
  }
  return {
    serverId,
    version,
    state: "disconnected",
    tools: [],
  };
}

export function createDisconnectedSnapshot(server: McpServerDto): McpConnection {
  return {
    serverId: server.id,
    version: server.version,
    state: "disconnected",
    tools: [],
  };
}

export function useMcpServerConnection(
  server: McpServerDto | null,
  options?: { readonly enabled?: boolean },
) {
  const serverId = server?.id ?? null;
  const serverVersion = server?.version ?? 1;
  const enabled = Boolean(server && server.trusted) && (options?.enabled ?? true);

  return useQuery<McpConnection>({
    queryKey: queryKeys.mcpConnection(serverId),
    enabled,
    retry: false,
    staleTime: 10_000,
    queryFn: async () => {
      if (!serverId) {
        throw new Error("Missing server ID");
      }
      try {
        const data = await fetchMcpServerConnection(serverId);
        return normalizeConnection(data, serverId, serverVersion);
      } catch {
        return {
          serverId,
          version: serverVersion,
          state: "disconnected",
          tools: [],
        };
      }
    },
  });
}

export function useMcpServerConnections(
  servers: readonly McpServerDto[],
  options?: { readonly enabled?: boolean },
) {
  const enabled = options?.enabled ?? true;
  const trustedServers = useMemo(
    () => (enabled ? servers.filter((item) => item.trusted) : []),
    [enabled, servers],
  );

  const results = useQueries({
    queries: trustedServers.map((server) => ({
      queryKey: queryKeys.mcpConnection(server.id),
      enabled: true,
      retry: false,
      staleTime: 10_000,
      queryFn: async (): Promise<McpConnection> => {
        try {
          const data = await fetchMcpServerConnection(server.id);
          return normalizeConnection(data, server.id, server.version);
        } catch {
          return createDisconnectedSnapshot(server);
        }
      },
    })),
  });

  const connectionById = useMemo(() => {
    const map = new Map<string, McpConnection>();
    for (let i = 0; i < trustedServers.length; i += 1) {
      const server = trustedServers[i];
      const query = results[i];
      if (!server) {
        continue;
      }
      const data = query?.data;
      if (data && data.version === server.version) {
        map.set(server.id, data);
      } else {
        map.set(server.id, createDisconnectedSnapshot(server));
      }
    }
    return map;
  }, [results, trustedServers]);

  const activeConnectionCount = useMemo(() => {
    let count = 0;
    for (const conn of connectionById.values()) {
      if (conn.state !== "disconnected") {
        count += 1;
      }
    }
    return count;
  }, [connectionById]);

  const refetchAll = useCallback(async () => {
    await Promise.all(results.map((q) => q.refetch()));
  }, [results]);

  return {
    connectionById,
    activeConnectionCount,
    refetchAll,
  } as const;
}

export type McpConnectionOp = "test" | "connect" | "refresh" | "disconnect";

export interface McpConnectionFeedback {
  readonly ok: boolean;
  readonly op: McpConnectionOp;
  readonly message: string;
  readonly isVersionConflict?: boolean;
}

export type McpConnectionActionResult =
  | {
      readonly ok: true;
      readonly connection?: McpConnection;
      readonly reusedExisting?: boolean;
    }
  | ({
      readonly ok: false;
    } & FormattedMcpError);

/**
 * Coordinates explicit MCP connection lifecycle actions (`test`, `connect`,
 * `refresh`, `disconnect`). Never retries failed handshakes or conflicts
 * automatically, and always synchronizes tool catalogs and scoped policies
 * after any connection transition.
 */
export function useMcpConnectionActions() {
  const queryClient = useQueryClient();
  const toast = useAppToast();

  // Track primary op (test/connect/refresh) separately from disconnect so
  // users can cancel an in-flight connect or refresh immediately via POST /disconnect.
  const primaryOpRef = useRef<Map<string, Exclude<McpConnectionOp, "disconnect">>>(
    new Map(),
  );
  const disconnectingRef = useRef<Set<string>>(new Set());

  const [inFlightOpById, setInFlightOpById] = useState<
    ReadonlyMap<string, McpConnectionOp>
  >(() => new Map());
  const [feedbackById, setFeedbackById] = useState<
    ReadonlyMap<string, McpConnectionFeedback>
  >(() => new Map());

  const syncInFlightState = useCallback(() => {
    const next = new Map<string, McpConnectionOp>();
    for (const [id, op] of primaryOpRef.current) {
      next.set(id, op);
    }
    for (const id of disconnectingRef.current) {
      next.set(id, "disconnect");
    }
    setInFlightOpById(next);
  }, []);

  const recordFeedback = useCallback(
    (serverId: string, feedback: McpConnectionFeedback) => {
      setFeedbackById((prev) => {
        const next = new Map(prev);
        next.set(serverId, feedback);
        return next;
      });
    },
    [],
  );

  const clearFeedback = useCallback((serverId: string) => {
    setFeedbackById((prev) => {
      if (!prev.has(serverId)) {
        return prev;
      }
      const next = new Map(prev);
      next.delete(serverId);
      return next;
    });
  }, []);

  const invalidateCatalogAndPolicies = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.toolCatalog() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.toolPolicyRoot() }),
      queryClient.invalidateQueries({
        queryKey: queryKeys.promptInspectorRoot(),
      }),
    ]);
  }, [queryClient]);

  const refetchServerAndConnection = useCallback(
    async (serverId: string, includeServers: boolean) => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.mcpConnection(serverId),
        }),
        includeServers
          ? queryClient.invalidateQueries({ queryKey: queryKeys.mcpServers() })
          : Promise.resolve(),
      ]);
    },
    [queryClient],
  );

  const testConnection = useCallback(
    async (server: McpServerDto): Promise<McpConnectionActionResult> => {
      if (
        primaryOpRef.current.has(server.id) ||
        disconnectingRef.current.has(server.id)
      ) {
        return {
          ok: false,
          isConflict: false,
          isConnectionConflict: true,
          isNotFound: false,
          isLimit: false,
          code: "MCP_CONNECTION_CONFLICT",
          message: "该服务正在执行其他连接操作，请稍候",
        };
      }
      primaryOpRef.current.set(server.id, "test");
      syncInFlightState();
      clearFeedback(server.id);
      try {
        await testMcpServerConnection(server.id, server.version);
        const msg = "连接测试通过：服务已确认具备工具能力，临时连接已关闭";
        recordFeedback(server.id, { ok: true, op: "test", message: msg });
        toast.success(`「${server.name}」连接测试通过`);
        return { ok: true };
      } catch (err) {
        const formatted = formatMcpError(err, "连接测试失败");
        recordFeedback(server.id, {
          ok: false,
          op: "test",
          message: formatted.message,
          isVersionConflict: formatted.isConflict,
        });
        void refetchServerAndConnection(
          server.id,
          formatted.isConflict || formatted.isNotFound,
        );
        toast.error(formatted.message);
        return { ok: false, ...formatted };
      } finally {
        primaryOpRef.current.delete(server.id);
        syncInFlightState();
      }
    },
    [
      clearFeedback,
      recordFeedback,
      refetchServerAndConnection,
      syncInFlightState,
      toast,
    ],
  );

  const connect = useCallback(
    async (
      server: McpServerDto,
      options?: { readonly silentToast?: boolean },
    ): Promise<McpConnectionActionResult> => {
      if (
        primaryOpRef.current.has(server.id) ||
        disconnectingRef.current.has(server.id)
      ) {
        return {
          ok: false,
          isConflict: false,
          isConnectionConflict: true,
          isNotFound: false,
          isLimit: false,
          code: "MCP_CONNECTION_CONFLICT",
          message: "该服务正在执行其他连接操作，请稍候",
        };
      }
      primaryOpRef.current.set(server.id, "connect");
      syncInFlightState();
      clearFeedback(server.id);
      try {
        const connection = normalizeConnection(
          await connectMcpServer(server.id, server.version),
          server.id,
          server.version,
        );
        queryClient.setQueryData(
          queryKeys.mcpConnection(server.id),
          connection,
        );
        void invalidateCatalogAndPolicies();
        const msg =
          connection.tools.length > 0
            ? `已连接并发现 ${String(connection.tools.length)} 项工具，可在下方原地勾选启用`
            : "已连接，但该服务当前未返回任何工具";
        recordFeedback(server.id, { ok: true, op: "connect", message: msg });
        if (!options?.silentToast) {
          toast.success(`已连接「${server.name}」`);
        }
        return { ok: true, connection };
      } catch (err) {
        const formatted = formatMcpError(err, "连接服务失败");
        // On 409 MCP_CONNECTION_CONFLICT, inspect live connection once instead of retrying connect.
        if (formatted.code === "MCP_CONNECTION_CONFLICT") {
          try {
            const inspected = normalizeConnection(
              await fetchMcpServerConnection(server.id),
              server.id,
              server.version,
            );
            queryClient.setQueryData(
              queryKeys.mcpConnection(server.id),
              inspected,
            );
            void invalidateCatalogAndPolicies();
            if (
              inspected.state === "connected" &&
              inspected.version === server.version
            ) {
              const msg =
                inspected.tools.length > 0
                  ? `该服务已在线，已复用当前连接（共 ${String(inspected.tools.length)} 项工具）`
                  : "该服务已在线，已复用当前连接";
              recordFeedback(server.id, {
                ok: true,
                op: "connect",
                message: msg,
              });
              if (!options?.silentToast) {
                toast.info(`「${server.name}」已在线，已复用当前连接`);
              }
              return { ok: true, connection: inspected, reusedExisting: true };
            }
          } catch {
            // Fall through to standard conflict reporting.
          }
        }
        recordFeedback(server.id, {
          ok: false,
          op: "connect",
          message: formatted.message,
          isVersionConflict: formatted.isConflict,
        });
        void refetchServerAndConnection(
          server.id,
          formatted.isConflict || formatted.isNotFound,
        );
        void invalidateCatalogAndPolicies();
        toast.error(formatted.message);
        return { ok: false, ...formatted };
      } finally {
        primaryOpRef.current.delete(server.id);
        syncInFlightState();
      }
    },
    [
      clearFeedback,
      invalidateCatalogAndPolicies,
      queryClient,
      recordFeedback,
      refetchServerAndConnection,
      syncInFlightState,
      toast,
    ],
  );

  const refreshTools = useCallback(
    async (server: McpServerDto): Promise<McpConnectionActionResult> => {
      if (
        primaryOpRef.current.has(server.id) ||
        disconnectingRef.current.has(server.id)
      ) {
        return {
          ok: false,
          isConflict: false,
          isConnectionConflict: true,
          isNotFound: false,
          isLimit: false,
          code: "MCP_CONNECTION_CONFLICT",
          message: "该服务正在执行其他连接操作，请稍候",
        };
      }
      primaryOpRef.current.set(server.id, "refresh");
      syncInFlightState();
      clearFeedback(server.id);
      try {
        const connection = normalizeConnection(
          await refreshMcpServerTools(server.id, server.version),
          server.id,
          server.version,
        );
        queryClient.setQueryData(
          queryKeys.mcpConnection(server.id),
          connection,
        );
        void invalidateCatalogAndPolicies();
        const msg = `已刷新工具清单（当前共 ${String(connection.tools.length)} 项）`;
        recordFeedback(server.id, { ok: true, op: "refresh", message: msg });
        toast.success(`已刷新「${server.name}」工具列表`);
        return { ok: true, connection };
      } catch (err) {
        const formatted = formatMcpError(err, "刷新服务工具失败");
        recordFeedback(server.id, {
          ok: false,
          op: "refresh",
          message: formatted.message,
          isVersionConflict: formatted.isConflict,
        });
        void refetchServerAndConnection(
          server.id,
          formatted.isConflict || formatted.isNotFound,
        );
        void invalidateCatalogAndPolicies();
        toast.error(formatted.message);
        return { ok: false, ...formatted };
      } finally {
        primaryOpRef.current.delete(server.id);
        syncInFlightState();
      }
    },
    [
      clearFeedback,
      invalidateCatalogAndPolicies,
      queryClient,
      recordFeedback,
      refetchServerAndConnection,
      syncInFlightState,
      toast,
    ],
  );

  const disconnect = useCallback(
    async (server: McpServerDto): Promise<McpConnectionActionResult> => {
      if (disconnectingRef.current.has(server.id)) {
        return {
          ok: false,
          isConflict: false,
          isConnectionConflict: true,
          isNotFound: false,
          isLimit: false,
          code: "MCP_CONNECTION_CONFLICT",
          message: "正在断开连接，请稍候",
        };
      }
      disconnectingRef.current.add(server.id);
      syncInFlightState();
      try {
        const connection = normalizeConnection(
          await disconnectMcpServer(server.id, server.version),
          server.id,
          server.version,
        );
        queryClient.setQueryData(
          queryKeys.mcpConnection(server.id),
          connection,
        );
        void invalidateCatalogAndPolicies();
        recordFeedback(server.id, {
          ok: true,
          op: "disconnect",
          message: "已断开连接并从在线工具清单中移除该服务工具",
        });
        toast.info(`已断开服务「${server.name}」`);
        return { ok: true, connection };
      } catch (err) {
        const formatted = formatMcpError(err, "断开服务失败");
        recordFeedback(server.id, {
          ok: false,
          op: "disconnect",
          message: formatted.message,
          isVersionConflict: formatted.isConflict,
        });
        void refetchServerAndConnection(
          server.id,
          formatted.isConflict || formatted.isNotFound,
        );
        void invalidateCatalogAndPolicies();
        toast.error(formatted.message);
        return { ok: false, ...formatted };
      } finally {
        disconnectingRef.current.delete(server.id);
        syncInFlightState();
      }
    },
    [
      invalidateCatalogAndPolicies,
      queryClient,
      recordFeedback,
      refetchServerAndConnection,
      syncInFlightState,
      toast,
    ],
  );

  return {
    inFlightOpById,
    feedbackById,
    clearFeedback,
    testConnection,
    connect,
    refreshTools,
    disconnect,
  } as const;
}
