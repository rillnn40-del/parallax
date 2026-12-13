import type {
  CreateMcpServerInput,
  McpConnection,
  McpServerDto,
  UpdateMcpPreferencesInput,
  UpdateMcpServerInput,
} from "@parallax/shared";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import {
  type McpServerListResponse,
  createMcpServer,
  deleteMcpServer,
  fetchMcpServers,
  patchMcpServerPreferences,
  setMcpServerTrust,
  updateMcpServer,
} from "../../../lib/api.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import { useAppToast } from "../shared/AppToastProvider.tsx";
import { formatMcpError } from "./mcpPresentation.ts";

export interface UseMcpServersOptions {
  readonly enabled?: boolean;
}

const EMPTY_LIST: McpServerListResponse = {
  servers: [],
  serverNowMs: 0,
};

function normalizeMcpServerList(raw: unknown): McpServerListResponse {
  if (
    raw &&
    typeof raw === "object" &&
    Array.isArray((raw as Partial<McpServerListResponse>).servers)
  ) {
    const typed = raw as McpServerListResponse;
    return {
      servers: typed.servers,
      serverNowMs:
        typeof typed.serverNowMs === "number" ? typed.serverNowMs : Date.now(),
    };
  }
  return EMPTY_LIST;
}

function sortById(servers: readonly McpServerDto[]): McpServerDto[] {
  return [...servers].sort((a, b) => a.id.localeCompare(b.id));
}

export function useMcpServers(options?: UseMcpServersOptions) {
  return useQuery({
    queryKey: queryKeys.mcpServers(),
    queryFn: async () => normalizeMcpServerList(await fetchMcpServers()),
    enabled: options?.enabled ?? true,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
}

export type McpServerMutationResult =
  | {
      readonly ok: true;
      readonly server: McpServerDto;
    }
  | {
      readonly ok: false;
      readonly isConflict: boolean;
      readonly isNotFound: boolean;
      readonly isLimit: boolean;
      readonly code: string | null;
      readonly message: string;
    };

export type McpDeleteResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly isConflict: boolean;
      readonly isNotFound: boolean;
      readonly code: string | null;
      readonly message: string;
    };

export function useMcpServerMutations() {
  const queryClient = useQueryClient();
  const toast = useAppToast();
  const inFlightIdsRef = useRef<Set<string>>(new Set());
  const creatingRef = useRef(false);
  const [busyServerIds, setBusyServerIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const markBusy = useCallback((id: string) => {
    inFlightIdsRef.current.add(id);
    setBusyServerIds(new Set(inFlightIdsRef.current));
  }, []);

  const unmarkBusy = useCallback((id: string) => {
    inFlightIdsRef.current.delete(id);
    setBusyServerIds(new Set(inFlightIdsRef.current));
  }, []);

  const upsertServerInCache = useCallback(
    (server: McpServerDto) => {
      queryClient.setQueryData<McpServerListResponse>(
        queryKeys.mcpServers(),
        (prev) => {
          const base = prev ? prev.servers : [];
          const exists = base.some((item) => item.id === server.id);
          const nextServers = exists
            ? base.map((item) => (item.id === server.id ? server : item))
            : sortById([...base, server]);
          return {
            servers: nextServers,
            serverNowMs: prev?.serverNowMs ?? Date.now(),
          };
        },
      );
    },
    [queryClient],
  );

  const removeServerFromCache = useCallback(
    (id: string) => {
      void queryClient.resetQueries({ queryKey: queryKeys.sessionToolResultsRoot() });
      queryClient.setQueryData<McpServerListResponse>(
        queryKeys.mcpServers(),
        (prev) => {
          if (!prev) {
            return prev;
          }
          return {
            servers: prev.servers.filter((item) => item.id !== id),
            serverNowMs: prev.serverNowMs,
          };
        },
      );
    },
    [queryClient],
  );

  const refreshServersQuiet = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: queryKeys.mcpServers() });
  }, [queryClient]);

  const invalidateCatalogAndPolicies = useCallback(
    (serverId: string) => {
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.mcpConnection(serverId),
        }),
        queryClient.invalidateQueries({ queryKey: queryKeys.toolCatalog() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.toolPolicyRoot() }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.promptInspectorRoot(),
        }),
      ]);
    },
    [queryClient],
  );

  const create = useCallback(
    async (
      input: CreateMcpServerInput,
      options?: { readonly silentToast?: boolean },
    ): Promise<McpServerMutationResult> => {
      if (creatingRef.current) {
        return {
          ok: false,
          isConflict: false,
          isNotFound: false,
          isLimit: false,
          code: null,
          message: "正在登记服务，请稍候",
        };
      }
      creatingRef.current = true;
      try {
        const server = await createMcpServer(input);
        upsertServerInCache(server);
        if (!options?.silentToast) {
          toast.success(`已登记服务「${server.name}」，请核对并确认信任`);
        }
        return { ok: true, server };
      } catch (err) {
        const formatted = formatMcpError(err, "登记服务失败");
        if (formatted.isLimit) {
          void refreshServersQuiet();
        }
        toast.error(formatted.message);
        return { ok: false, ...formatted };
      } finally {
        creatingRef.current = false;
      }
    },
    [refreshServersQuiet, toast, upsertServerInCache],
  );

  const update = useCallback(
    async (
      id: string,
      input: UpdateMcpServerInput,
      options?: { readonly silentToast?: boolean },
    ): Promise<McpServerMutationResult> => {
      if (inFlightIdsRef.current.has(id)) {
        return {
          ok: false,
          isConflict: false,
          isNotFound: false,
          isLimit: false,
          code: null,
          message: "该服务正在处理中，请稍候",
        };
      }
      markBusy(id);
      try {
        const server = await updateMcpServer(id, input);
        upsertServerInCache(server);
        invalidateCatalogAndPolicies(id);
        if (!options?.silentToast) {
          toast.info(`已保存「${server.name}」配置，请重新确认信任`);
        }
        return { ok: true, server };
      } catch (err) {
        const formatted = formatMcpError(err, "保存服务配置失败");
        if (formatted.isConflict || formatted.isNotFound) {
          void refreshServersQuiet();
        }
        toast.error(formatted.message);
        return { ok: false, ...formatted };
      } finally {
        unmarkBusy(id);
      }
    },
    [
      invalidateCatalogAndPolicies,
      markBusy,
      refreshServersQuiet,
      toast,
      unmarkBusy,
      upsertServerInCache,
    ],
  );

  const updatePreferences = useCallback(
    async (
      server: McpServerDto,
      patch: Omit<UpdateMcpPreferencesInput, "expectedVersion">,
      options?: { readonly silentToast?: boolean },
    ): Promise<McpServerMutationResult> => {
      if (inFlightIdsRef.current.has(server.id)) {
        return {
          ok: false,
          isConflict: false,
          isNotFound: false,
          isLimit: false,
          code: null,
          message: "该服务正在处理中，请稍候",
        };
      }
      markBusy(server.id);
      try {
        const updated = await patchMcpServerPreferences(server.id, {
          expectedVersion: server.version,
          ...patch,
        });
        upsertServerInCache(updated);
        // Keep active connection cache aligned with the bumped public version
        // because display/preference edits preserve security_version and active links.
        queryClient.setQueryData<McpConnection | undefined>(
          queryKeys.mcpConnection(server.id),
          (prev) =>
            prev
              ? {
                  ...prev,
                  version: updated.version,
                }
              : prev,
        );
        void queryClient.invalidateQueries({
          queryKey: queryKeys.mcpConnection(server.id),
        });
        if (!options?.silentToast) {
          if (patch.name !== undefined && patch.autoConnect === undefined) {
            toast.success(
              updated.trusted
                ? `已更新服务名称为「${updated.name}」（保留现有信任与连接）`
                : `已更新服务名称为「${updated.name}」`,
            );
          } else if (patch.autoConnect !== undefined && patch.name === undefined) {
            toast.success(
              updated.autoConnect
                ? `已为「${updated.name}」开启启动时自动连接`
                : `已为「${updated.name}」关闭启动时自动连接`,
            );
          } else {
            toast.success(`已保存「${updated.name}」显示与启动偏好`);
          }
        }
        return { ok: true, server: updated };
      } catch (err) {
        const formatted = formatMcpError(err, "更新服务偏好失败");
        if (formatted.isConflict || formatted.isNotFound || formatted.isLimit) {
          void refreshServersQuiet();
        }
        toast.error(formatted.message);
        return { ok: false, ...formatted };
      } finally {
        unmarkBusy(server.id);
      }
    },
    [markBusy, queryClient, refreshServersQuiet, toast, unmarkBusy, upsertServerInCache],
  );

  const setTrust = useCallback(
    async (
      server: McpServerDto,
      trusted: boolean,
      options?: {
        readonly autoConnect?: boolean;
        readonly silentToast?: boolean;
      },
    ): Promise<McpServerMutationResult> => {
      if (inFlightIdsRef.current.has(server.id)) {
        return {
          ok: false,
          isConflict: false,
          isNotFound: false,
          isLimit: false,
          code: null,
          message: "该服务正在处理中，请稍候",
        };
      }
      markBusy(server.id);
      try {
        const updated = await setMcpServerTrust(server.id, {
          expectedVersion: server.version,
          trusted,
          ...(trusted && options?.autoConnect !== undefined
            ? { autoConnect: options.autoConnect }
            : {}),
        });
        upsertServerInCache(updated);
        invalidateCatalogAndPolicies(server.id);
        if (!options?.silentToast) {
          toast.success(
            trusted
              ? `已确认信任「${updated.name}」`
              : `已撤销对「${updated.name}」的信任`,
          );
        }
        return { ok: true, server: updated };
      } catch (err) {
        const formatted = formatMcpError(
          err,
          trusted ? "确认信任失败" : "撤销信任失败",
        );
        if (formatted.isConflict || formatted.isNotFound || formatted.isLimit) {
          void refreshServersQuiet();
        }
        toast.error(formatted.message);
        return { ok: false, ...formatted };
      } finally {
        unmarkBusy(server.id);
      }
    },
    [
      invalidateCatalogAndPolicies,
      markBusy,
      refreshServersQuiet,
      toast,
      unmarkBusy,
      upsertServerInCache,
    ],
  );

  const remove = useCallback(
    async (server: McpServerDto): Promise<McpDeleteResult> => {
      if (inFlightIdsRef.current.has(server.id)) {
        return {
          ok: false,
          isConflict: false,
          isNotFound: false,
          code: null,
          message: "该服务正在处理中，请稍候",
        };
      }
      markBusy(server.id);
      try {
        await deleteMcpServer(server.id, server.version);
        removeServerFromCache(server.id);
        queryClient.removeQueries({
          queryKey: queryKeys.mcpConnection(server.id),
        });
        invalidateCatalogAndPolicies(server.id);
        toast.success(`已删除服务「${server.name}」`);
        return { ok: true };
      } catch (err) {
        const formatted = formatMcpError(err, "删除服务失败");
        if (formatted.isConflict) {
          void refreshServersQuiet();
        } else if (formatted.isNotFound) {
          removeServerFromCache(server.id);
          invalidateCatalogAndPolicies(server.id);
        }
        toast.error(formatted.message);
        return {
          ok: false,
          isConflict: formatted.isConflict,
          isNotFound: formatted.isNotFound,
          code: formatted.code,
          message: formatted.message,
        };
      } finally {
        unmarkBusy(server.id);
      }
    },
    [
      invalidateCatalogAndPolicies,
      markBusy,
      queryClient,
      refreshServersQuiet,
      removeServerFromCache,
      toast,
      unmarkBusy,
    ],
  );

  return {
    busyServerIds,
    createServer: create,
    updateServer: update,
    updateServerPreferences: updatePreferences,
    setServerTrust: setTrust,
    deleteServer: remove,
    refreshServersQuiet,
  } as const;
}
