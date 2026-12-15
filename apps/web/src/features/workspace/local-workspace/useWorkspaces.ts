import type {
  CreateWorkspaceInput,
  SessionWorkspaceChoice,
  SessionWorkspaceEntry,
  SessionWorkspacesResponse,
  UpdateWorkspaceInput,
  ValidateWorkspacePathResponse,
  WorkspaceDto,
  WorkspaceListResponse,
  WorkspacePreviewResponse,
} from "@parallax/shared";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createWorkspace,
  deleteWorkspace,
  fetchSessionWorkspaces,
  fetchWorkspacePreview,
  fetchWorkspaces,
  updateSessionWorkspaces,
  updateWorkspace,
  validateWorkspacePath,
} from "../../../lib/api.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import { useAppToast } from "../shared/AppToastProvider.tsx";
import {
  type FormattedWorkspaceError,
  formatWorkspaceError,
} from "./workspacePresentation.ts";

const EMPTY_WORKSPACES: readonly WorkspaceDto[] = [];
const EMPTY_SESSION_WORKSPACES: readonly SessionWorkspaceEntry[] = [];

function isValidWorkspaceList(
  data: WorkspaceListResponse | undefined,
): data is WorkspaceListResponse {
  return Boolean(
    data &&
      typeof data === "object" &&
      Array.isArray(data.workspaces) &&
      typeof data.serverNowMs === "number",
  );
}

function isValidWorkspacePreview(
  workspaceId: string,
  relativePath: string,
  data: WorkspacePreviewResponse | undefined,
): data is WorkspacePreviewResponse {
  return Boolean(
    data &&
      typeof data === "object" &&
      data.workspaceId === workspaceId &&
      data.relativePath === relativePath &&
      Array.isArray(data.entries),
  );
}

function isValidSessionWorkspaces(
  sessionId: string,
  data: SessionWorkspacesResponse | undefined,
): data is SessionWorkspacesResponse {
  return Boolean(
    data &&
      typeof data === "object" &&
      data.sessionId === sessionId &&
      typeof data.version === "number" &&
      Array.isArray(data.workspaces),
  );
}

export function useWorkspaces(options?: { readonly enabled?: boolean }) {
  const query = useQuery<WorkspaceListResponse>({
    queryKey: queryKeys.workspaces(),
    enabled: options?.enabled ?? true,
    retry: false,
    queryFn: fetchWorkspaces,
  });

  const validData = isValidWorkspaceList(query.data) ? query.data : undefined;

  return {
    ...query,
    data: validData,
    workspaces: validData?.workspaces ?? EMPTY_WORKSPACES,
  } as const;
}

export function useWorkspacePreview(
  workspaceId: string | null,
  relativePath: string,
  options?: { readonly enabled?: boolean },
) {
  const enabled = Boolean(workspaceId) && (options?.enabled ?? true);
  const query = useQuery<WorkspacePreviewResponse>({
    queryKey: queryKeys.workspacePreview(workspaceId, relativePath),
    enabled,
    retry: false,
    staleTime: 0,
    queryFn: async () => {
      if (!workspaceId) {
        throw new Error("Missing workspace ID");
      }
      return fetchWorkspacePreview(workspaceId, relativePath);
    },
  });

  const preview =
    workspaceId && isValidWorkspacePreview(workspaceId, relativePath, query.data)
      ? query.data
      : null;

  return {
    ...query,
    preview,
  } as const;
}

export function useSessionWorkspaces(
  sessionId: string | null,
  options?: { readonly enabled?: boolean },
) {
  const enabled = Boolean(sessionId) && (options?.enabled ?? true);
  const query = useQuery<SessionWorkspacesResponse>({
    queryKey: queryKeys.sessionWorkspaces(sessionId),
    enabled,
    retry: false,
    queryFn: async () => {
      if (!sessionId) {
        throw new Error("Missing session ID");
      }
      return fetchSessionWorkspaces(sessionId);
    },
  });

  const validData =
    sessionId && isValidSessionWorkspaces(sessionId, query.data)
      ? query.data
      : null;

  const workspaces = validData?.workspaces ?? EMPTY_SESSION_WORKSPACES;
  const activeWorkspaces = useMemo(
    () => workspaces.filter((ws) => ws.effective && ws.exists),
    [workspaces],
  );
  const hasLocalOverride = useMemo(
    () => workspaces.some((ws) => ws.choice !== "inherit" || ws.writeChoice !== "inherit"),
    [workspaces],
  );

  return {
    ...query,
    data: validData,
    workspaces,
    activeWorkspaces,
    hasLocalOverride,
  } as const;
}

export type WorkspaceMutationOutcome<T = WorkspaceDto> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: FormattedWorkspaceError };

export function useWorkspaceMutations() {
  const queryClient = useQueryClient();
  const toast = useAppToast();
  const inFlightRef = useRef<Set<string>>(new Set());
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());

  const markBusy = useCallback((key: string, busy: boolean) => {
    if (busy) {
      inFlightRef.current.add(key);
    } else {
      inFlightRef.current.delete(key);
    }
    setBusyIds(new Set(inFlightRef.current));
  }, []);

  const invalidateAfterWorkspaceChange = useCallback(
    (workspaceId?: string) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaces() });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.workspacePreviewRoot(),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.sessionWorkspacesRoot(),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.sessionToolResultsRoot(),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.sessionToolExecutionsRoot(),
      });
      if (workspaceId) {
        queryClient.removeQueries({
          queryKey: ["workspace-preview", workspaceId],
        });
      }
    },
    [queryClient],
  );

  const validatePath = useCallback(
    async (
      path: string,
    ): Promise<WorkspaceMutationOutcome<ValidateWorkspacePathResponse>> => {
      try {
        const res = await validateWorkspacePath(path);
        return { ok: true, data: res };
      } catch (err) {
        return {
          ok: false,
          error: formatWorkspaceError(err, "验证本机目录路径失败"),
        };
      }
    },
    [],
  );

  const create = useCallback(
    async (
      input: CreateWorkspaceInput,
    ): Promise<WorkspaceMutationOutcome<WorkspaceDto>> => {
      if (inFlightRef.current.has("__create__")) {
        return {
          ok: false,
          error: {
            code: null,
            isConflict: false,
            isNotFound: false,
            message: "正在登记工作区，请稍候…",
          },
        };
      }
      markBusy("__create__", true);
      try {
        const created = await createWorkspace(input);
        invalidateAfterWorkspaceChange();
        toast.success("已登记工作区", `「${created.alias}」已按只读权限就绪`);
        return { ok: true, data: created };
      } catch (err) {
        const formatted = formatWorkspaceError(err, "登记工作区失败");
        toast.error("登记工作区失败", formatted.message);
        return { ok: false, error: formatted };
      } finally {
        markBusy("__create__", false);
      }
    },
    [invalidateAfterWorkspaceChange, markBusy, toast],
  );

  const update = useCallback(
    async (
      id: string,
      input: UpdateWorkspaceInput,
      options?: { readonly silentToast?: boolean },
    ): Promise<WorkspaceMutationOutcome<WorkspaceDto>> => {
      if (inFlightRef.current.has(id)) {
        return {
          ok: false,
          error: {
            code: null,
            isConflict: false,
            isNotFound: false,
            message: "正在保存工作区配置，请稍候…",
          },
        };
      }
      markBusy(id, true);
      try {
        const updated = await updateWorkspace(id, input);
        invalidateAfterWorkspaceChange(id);
        if (!options?.silentToast) {
          toast.success(
            "已更新工作区",
            updated.enabled
              ? `「${updated.alias}」已保存`
              : `「${updated.alias}」已停用，相关读取授权已立即失效`,
          );
        }
        return { ok: true, data: updated };
      } catch (err) {
        const formatted = formatWorkspaceError(err, "更新工作区失败");
        if (formatted.isConflict || formatted.isNotFound) {
          invalidateAfterWorkspaceChange(id);
        }
        if (!options?.silentToast) {
          toast.error("更新工作区失败", formatted.message);
        }
        return { ok: false, error: formatted };
      } finally {
        markBusy(id, false);
      }
    },
    [invalidateAfterWorkspaceChange, markBusy, toast],
  );

  const remove = useCallback(
    async (
      id: string,
      alias?: string,
    ): Promise<WorkspaceMutationOutcome<{ readonly deleted: true }>> => {
      if (inFlightRef.current.has(id)) {
        return {
          ok: false,
          error: {
            code: null,
            isConflict: false,
            isNotFound: false,
            message: "正在移除工作区，请稍候…",
          },
        };
      }
      markBusy(id, true);
      try {
        await deleteWorkspace(id);
        invalidateAfterWorkspaceChange(id);
        toast.success(
          "已移除工作区授权",
          alias
            ? `「${alias}」授权已撤销，本机文件不受影响`
            : "授权已撤销，本机文件不受影响",
        );
        return { ok: true, data: { deleted: true } };
      } catch (err) {
        const formatted = formatWorkspaceError(err, "移除工作区失败");
        if (formatted.isNotFound) {
          invalidateAfterWorkspaceChange(id);
        }
        toast.error("移除工作区失败", formatted.message);
        return { ok: false, error: formatted };
      } finally {
        markBusy(id, false);
      }
    },
    [invalidateAfterWorkspaceChange, markBusy, toast],
  );

  return {
    busyIds,
    validatePath,
    create,
    update,
    remove,
  } as const;
}

export function useSessionWorkspaceMutations(sessionId: string | null) {
  const queryClient = useQueryClient();
  const toast = useAppToast();
  const activeSessionIdRef = useRef<string | null>(sessionId);
  activeSessionIdRef.current = sessionId;

  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  useEffect(() => setConflictMessage(null), [sessionId]);

  // The server fences the whole session with one version, not one version per row.
  const mutationKey = queryKeys.sessionWorkspaces(sessionId);
  const isBusy = useIsMutating({ mutationKey }) > 0;
  const { mutateAsync } = useMutation({
    mutationKey,
    networkMode: "always",
    retry: false,
    mutationFn: ({ id, input }: { id: string; input: Parameters<typeof updateSessionWorkspaces>[1] }) =>
      updateSessionWorkspaces(id, input),
  });

  const clearConflict = useCallback((id: string) => {
    if (id === activeSessionIdRef.current) setConflictMessage(null);
  }, []);

  const updateChoice = useCallback(
    async (args: {
      readonly workspaceId: string;
      readonly choice: SessionWorkspaceChoice;
      readonly writeChoice?: SessionWorkspaceChoice;
      readonly expectedVersion: number;
    }): Promise<WorkspaceMutationOutcome<SessionWorkspacesResponse>> => {
      const targetSessionId = activeSessionIdRef.current;
      if (!targetSessionId) {
        return {
          ok: false,
          error: {
            code: null,
            isConflict: false,
            isNotFound: false,
            message: "当前没有活跃会话。",
          },
        };
      }
      const key = queryKeys.sessionWorkspaces(targetSessionId);
      if (queryClient.isMutating({ mutationKey: key })) {
        return {
          ok: false,
          error: {
            code: null,
            isConflict: false,
            isNotFound: false,
            message: "正在更新工作区授权…",
          },
        };
      }
      try {
        const updated = await mutateAsync({
          id: targetSessionId,
          input: {
            expectedVersion: args.expectedVersion,
            changes: [{
              workspaceId: args.workspaceId,
              choice: args.choice,
              ...(args.writeChoice !== undefined ? { writeChoice: args.writeChoice } : {}),
            }],
          },
        });
        queryClient.setQueryData(
          queryKeys.sessionWorkspaces(targetSessionId),
          updated,
        );
        // Immediately invalidate session citations, results, and pending approvals.
        void queryClient.invalidateQueries({
          queryKey: queryKeys.sessionToolResults(targetSessionId),
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.sessionToolExecutions(targetSessionId),
        });
        if (activeSessionIdRef.current === targetSessionId) {
          setConflictMessage(null);
        }
        return { ok: true, data: updated };
      } catch (err) {
        const formatted = formatWorkspaceError(err, "更新本会话工作区授权失败");
        if (formatted.isConflict) {
          if (activeSessionIdRef.current === targetSessionId) {
            setConflictMessage(formatted.message);
          }
        } else if (activeSessionIdRef.current === targetSessionId) {
          toast.error("更新工作区授权失败", formatted.message);
        }
        return { ok: false, error: formatted };
      }
    },
    [mutateAsync, queryClient, toast],
  );

  return {
    isBusy,
    conflictMessage,
    clearConflict,
    updateChoice,
  } as const;
}
