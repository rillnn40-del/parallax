import {
  type MessageNodeDto,
  ORDINARY_TOOL_RESULT_LIMIT,
  PINNED_TOOL_RESULT_LIMIT,
  type ToolResultBindings,
  ToolResultBindingsSchema,
  type ToolResultDetail,
  ToolResultDetailSchema,
  type ToolResultList,
  type ToolResultOverview,
  ToolResultOverviewSchema,
  type ToolResultSummary,
} from "@parallax/shared";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  useCallback,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import {
  ApiHttpError,
  deleteSessionToolResult,
  fetchSessionToolResultDetail,
  fetchSessionToolResultOverview,
  fetchSessionToolResults,
  pinSessionToolResult,
  resolveSessionToolResultBindings,
  unpinSessionToolResult,
} from "../../../lib/api.ts";
import {
  type ToolResultBinding,
  chunkBindingRequests,
  extractBindingRequests,
  indexBindingsByNodeId,
} from "../chat/replyReferenceUtils.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import { useAppToast } from "../shared/AppToastProvider.tsx";

export type ToolResultSavedFilter = "all" | "true" | "false";

export interface FormattedToolResultError {
  readonly code: string | null;
  readonly isNotFound: boolean;
  readonly isConflict: boolean;
  readonly isLimit: boolean;
  readonly isUnavailable: boolean;
  readonly isWriteFailed: boolean;
  readonly message: string;
}

const RAW_INTERNAL_CODE_RE = /^[A-Z0-9_]+$/;

export function formatToolResultError(
  err: unknown,
  fallback: string,
): FormattedToolResultError {
  if (err instanceof ApiHttpError) {
    if (
      err.status === 404 ||
      err.code === "TOOL_RESULT_NOT_FOUND" ||
      err.code === "SESSION_NOT_FOUND"
    ) {
      return {
        code: err.code === "SESSION_NOT_FOUND" ? "SESSION_NOT_FOUND" : "TOOL_RESULT_NOT_FOUND",
        isNotFound: true,
        isConflict: false,
        isLimit: false,
        isUnavailable: false,
        isWriteFailed: false,
        message:
          err.code === "SESSION_NOT_FOUND"
            ? "当前会话不存在或已删除。"
            : "该结果已删除、超出保留容量被清理，或来源消息不在当前分支。",
      };
    }
    if (err.code === "TOOL_RESULT_UNAVAILABLE") {
      return {
        code: "TOOL_RESULT_UNAVAILABLE",
        isNotFound: false,
        isConflict: false,
        isLimit: false,
        isUnavailable: true,
        isWriteFailed: false,
        message: "该操作仅记录状态摘要，不包含可收藏的结果正文。",
      };
    }
    if (err.code === "TOOL_RESULT_LIMIT") {
      return {
        code: "TOOL_RESULT_LIMIT",
        isNotFound: false,
        isConflict: false,
        isLimit: true,
        isUnavailable: false,
        isWriteFailed: false,
        message: `当前会话收藏资料已达上限（最多 ${String(PINNED_TOOL_RESULT_LIMIT)} 份），请先取消收藏或删除不再需要的资料后再收藏。`,
      };
    }
    if (err.status === 409 || err.code === "TOOL_RESULT_CONFLICT") {
      return {
        code: "TOOL_RESULT_CONFLICT",
        isNotFound: false,
        isConflict: true,
        isLimit: false,
        isUnavailable: false,
        isWriteFailed: false,
        message: "该结果状态已在别处更新，已刷新最新状态，请核对后再操作。",
      };
    }
    if (err.status === 500 || err.code === "TOOL_RESULT_WRITE_FAILED") {
      return {
        code: "TOOL_RESULT_WRITE_FAILED",
        isNotFound: false,
        isConflict: false,
        isLimit: false,
        isUnavailable: false,
        isWriteFailed: true,
        message: "本机保存操作失败，原有记录未受影响，请稍后重试。",
      };
    }
    if (err.status === 400 || err.code === "VALIDATION_FAILED") {
      return {
        code: "VALIDATION_FAILED",
        isNotFound: false,
        isConflict: false,
        isLimit: false,
        isUnavailable: false,
        isWriteFailed: false,
        message: "查询或请求条件无效，请刷新后重试。",
      };
    }
    const cleanMsg = err.message.trim();
    if (cleanMsg.length > 0 && !RAW_INTERNAL_CODE_RE.test(cleanMsg)) {
      return {
        code: err.code || null,
        isNotFound: false,
        isConflict: false,
        isLimit: false,
        isUnavailable: false,
        isWriteFailed: false,
        message: cleanMsg,
      };
    }
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return {
      code: null,
      isNotFound: false,
      isConflict: false,
      isLimit: false,
      isUnavailable: false,
      isWriteFailed: false,
      message: err.message,
    };
  }
  return {
    code: null,
    isNotFound: false,
    isConflict: false,
    isLimit: false,
    isUnavailable: false,
    isWriteFailed: false,
    message: fallback,
  };
}



function isValidResultListPage(
  sessionId: string,
  page: ToolResultList | undefined,
): page is ToolResultList {
  if (!page || typeof page !== "object") {
    return false;
  }
  if (!Array.isArray(page.items) || !("nextCursor" in page)) {
    return false;
  }
  return page.items.every(
    (item) =>
      Boolean(item) &&
      typeof item.executionId === "string" &&
      item.sessionId === sessionId,
  );
}

export interface UseSessionToolResultOverviewOptions {
  readonly enabled?: boolean;
}

/**
 * Fetches server-authoritative session counts (`recordCount`, `attentionCount`,
 * `visibleResultCount`, `pinnedCount`) and current-branch readable `references`
 * from `GET /api/sessions/:id/tool-results/overview`, independent of pagination
 * or search filters. Strictly validates `sessionId` to prevent cross-session leaks.
 */
export function useSessionToolResultOverview(
  sessionId: string | null,
  options?: UseSessionToolResultOverviewOptions,
) {
  const enabled = Boolean(sessionId) && (options?.enabled ?? true);

  const query = useQuery<ToolResultOverview>({
    queryKey: queryKeys.sessionToolResultOverview(sessionId),
    enabled,
    retry: false,
    queryFn: async () => {
      if (!sessionId) {
        throw new Error("Missing session ID");
      }
      const raw = await fetchSessionToolResultOverview(sessionId);
      const parsed = await ToolResultOverviewSchema["~standard"].validate(raw);
      if (parsed.issues || parsed.value.sessionId !== sessionId) {
        throw new Error("工具结果概览格式无效，请刷新后重试。");
      }
      return parsed.value;
    },
  });

  const overview =
    sessionId && query.data && query.data.sessionId === sessionId
      ? query.data
      : null;

  return {
    ...query,
    overview,
  } as const;
}

export interface UseSessionToolResultBindingsOptions {
  readonly enabled?: boolean;
  readonly activeLeafId?: string | null;
}

const EMPTY_BINDINGS_BY_NODE_ID: ReadonlyMap<
  string,
  readonly ToolResultBinding[]
> = new Map();

/**
 * Batch-resolves authoritative inline citation bindings for committed assistant
 * replies containing `[[ref:` along the active ancestry via
 * `POST /api/sessions/:id/tool-results/bindings` (`<= 32` messages / `<= 128` pairs
 * per request). Makes zero requests on pure RP sessions without markers, never
 * depends on the bounded overview window or workbench open state, and fails
 * closed on invalid or mismatched responses.
 */
export function useSessionToolResultBindings(
  sessionId: string | null,
  ancestry: readonly MessageNodeDto[] | undefined,
  options?: UseSessionToolResultBindingsOptions,
) {
  const plan = useMemo(
    () => extractBindingRequests(sessionId, ancestry, options?.activeLeafId),
    [ancestry, options?.activeLeafId, sessionId],
  );
  const enabled =
    Boolean(sessionId) &&
    (options?.enabled ?? true) &&
    plan.messages.length > 0;

  const query = useQuery<ToolResultBindings>({
    queryKey: queryKeys.sessionToolResultBindings(sessionId, plan.fingerprint),
    enabled,
    retry: false,
    placeholderData: (previousData, previousQuery) => {
      if (!previousData || !sessionId || previousData.sessionId !== sessionId) {
        return undefined;
      }
      const prevKey = previousQuery?.queryKey;
      const prevFingerprint =
        Array.isArray(prevKey) && typeof prevKey[4] === "string"
          ? prevKey[4]
          : "";
      if (!prevFingerprint || !plan.fingerprint || !ancestry?.length) {
        return undefined;
      }
      const prevParts = prevFingerprint.split("|");
      const prevLeafId = prevParts[0] ?? "";
      // Only preserve verified bindings when strictly extending the same branch
      // (previous active leaf remains an ancestor in the current ancestry).
      if (!prevLeafId || !ancestry.some((node) => node.id === prevLeafId)) {
        return undefined;
      }
      const currentSpecs = new Set(plan.fingerprint.split("|").slice(1));
      const unchangedNodeIds = new Set<string>();
      for (const spec of prevParts.slice(1)) {
        if (currentSpecs.has(spec)) {
          const at = spec.indexOf("@");
          if (at > 0) {
            unchangedNodeIds.add(spec.slice(0, at));
          }
        }
      }
      if (unchangedNodeIds.size === 0) {
        return undefined;
      }
      const kept = previousData.bindings.filter((b) =>
        unchangedNodeIds.has(b.nodeId),
      );
      return kept.length > 0
        ? {
            sessionId,
            serverNowMs: previousData.serverNowMs,
            bindings: kept,
          }
        : undefined;
    },
    queryFn: async () => {
      if (!sessionId) {
        throw new Error("Missing session ID");
      }
      const batches = chunkBindingRequests(plan.messages);
      const responses = await Promise.all(
        batches.map(async (batch) => {
          const raw = await resolveSessionToolResultBindings(sessionId, {
            messages: [...batch],
          });
          const parsed =
            await ToolResultBindingsSchema["~standard"].validate(raw);
          if (parsed.issues || parsed.value.sessionId !== sessionId) {
            throw new Error("引用绑定格式无效，请刷新后重试。");
          }
          return parsed.value;
        }),
      );
      const mergedBindings: ToolResultBinding[] = [];
      let serverNowMs = 0;
      for (const res of responses) {
        serverNowMs = Math.max(serverNowMs, res.serverNowMs);
        mergedBindings.push(...res.bindings);
      }
      return {
        sessionId,
        serverNowMs,
        bindings: mergedBindings,
      };
    },
  });

  const bindingsByNodeId = useMemo(() => {
    if (
      !enabled ||
      !sessionId ||
      !query.data ||
      query.data.sessionId !== sessionId
    ) {
      return EMPTY_BINDINGS_BY_NODE_ID;
    }
    return indexBindingsByNodeId(query.data.bindings);
  }, [enabled, query.data, sessionId]);

  return {
    ...query,
    bindingsByNodeId,
  } as const;
}

export interface UseSessionToolResultsOptions {
  readonly enabled?: boolean;
  readonly q?: string;
  readonly saved?: ToolResultSavedFilter;
  readonly limit?: number;
}

const EMPTY_RESULT_SUMMARIES: readonly ToolResultSummary[] = [];

/**
 * Paginated server-authoritative list of visible tool results for a session,
 * strictly keyed by `(sessionId, q, saved, limit)`. Never leaks cross-session
 * pages and never reads or writes result bodies from localStorage.
 */
export function useSessionToolResults(
  sessionId: string | null,
  options?: UseSessionToolResultsOptions,
) {
  const normalizedQ = (options?.q ?? "").trim().slice(0, 120);
  const savedFilter: ToolResultSavedFilter = options?.saved ?? "all";
  const limit = options?.limit ?? 30;
  const enabled = Boolean(sessionId) && (options?.enabled ?? true);

  const query = useInfiniteQuery<ToolResultList>({
    queryKey: queryKeys.sessionToolResultsList(
      sessionId,
      normalizedQ,
      savedFilter,
      limit,
    ),
    enabled,
    retry: false,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      if (!sessionId) {
        throw new Error("Missing session ID");
      }
      return fetchSessionToolResults(sessionId, {
        cursor: typeof pageParam === "string" ? pageParam : undefined,
        limit,
        q: normalizedQ.length > 0 ? normalizedQ : undefined,
        saved: savedFilter === "all" ? undefined : savedFilter,
      });
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });

  const { items, nextCursor, serverNowMs } = useMemo(() => {
    if (!sessionId || !query.data) {
      return {
        items: EMPTY_RESULT_SUMMARIES,
        nextCursor: null as string | null,
        serverNowMs: null as number | null,
      };
    }
    const validPages = query.data.pages.filter((page) =>
      isValidResultListPage(sessionId, page),
    );
    if (validPages.length === 0) {
      return {
        items: EMPTY_RESULT_SUMMARIES,
        nextCursor: null as string | null,
        serverNowMs: null as number | null,
      };
    }
    const seen = new Set<string>();
    const merged: ToolResultSummary[] = [];
    for (const page of validPages) {
      for (const item of page.items) {
        if (!seen.has(item.executionId)) {
          seen.add(item.executionId);
          merged.push(item);
        }
      }
    }
    const lastPage = validPages[validPages.length - 1]!;
    return {
      items: merged,
      nextCursor: lastPage.nextCursor,
      serverNowMs: lastPage.serverNowMs,
    };
  }, [query.data, sessionId]);

  return {
    ...query,
    items,
    nextCursor,
    serverNowMs,
  } as const;
}

export interface UseSessionToolResultDetailOptions {
  readonly enabled?: boolean;
}

/**
 * Fetches full body for a single visible result keyed by `(sessionId, executionId)`.
 * Always re-validates on mount/open (`staleTime: 0`, `gcTime: 0`, `refetchOnMount: "always"`),
 * hides content while re-checking, and strictly discards responses whose identity mismatches
 * active `(sessionId, executionId)`.
 */
export function useSessionToolResultDetail(
  sessionId: string | null,
  executionId: string | null,
  options?: UseSessionToolResultDetailOptions,
) {
  const enabled =
    Boolean(sessionId) &&
    Boolean(executionId) &&
    (options?.enabled ?? true);

  const query = useQuery<ToolResultDetail>({
    queryKey: queryKeys.sessionToolResultDetail(sessionId, executionId),
    enabled,
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: async () => {
      if (!sessionId || !executionId) {
        throw new Error("Missing result identity");
      }
      const raw = await fetchSessionToolResultDetail(sessionId, executionId);
      const parsed = await ToolResultDetailSchema["~standard"].validate(raw);
      if (parsed.issues || parsed.value.sessionId !== sessionId || parsed.value.executionId !== executionId) {
        throw new Error("结果格式与当前页面不匹配，请刷新后重试。");
      }
      return parsed.value;
    },
  });

  const isNotFound =
    query.isError &&
    query.error instanceof ApiHttpError &&
    (query.error.status === 404 ||
      query.error.code === "TOOL_RESULT_NOT_FOUND" ||
      query.error.code === "SESSION_NOT_FOUND");

  const detail =
    enabled &&
    query.isSuccess &&
    query.fetchStatus === "idle" &&
    sessionId &&
    executionId &&
    query.data &&
    query.data.sessionId === sessionId &&
    query.data.executionId === executionId
      ? query.data
      : null;

  const errorInfo = query.isError
    ? formatToolResultError(query.error, "无法读取该结果详情")
    : null;

  return {
    ...query,
    detail,
    isNotFound,
    errorInfo,
  } as const;
}

// Shared module-level in-flight mutation registry keyed by `${sessionId}:${executionId}`
// so switching between Records tab and Reader tab while a pin/unpin/delete request is in flight
// strictly prevents duplicate submissions for the same result.
const inFlightMutationKeys = new Set<string>();
let inFlightVersion = 0;
const inFlightListeners = new Set<() => void>();

function notifyInFlightChange(): void {
  inFlightVersion += 1;
  for (const listener of inFlightListeners) {
    listener();
  }
}

function subscribeInFlight(listener: () => void): () => void {
  inFlightListeners.add(listener);
  return () => {
    inFlightListeners.delete(listener);
  };
}

function getInFlightVersion(): number {
  return inFlightVersion;
}

function makeMutationKey(sessionId: string, executionId: string): string {
  return `${sessionId}:${executionId}`;
}

export interface ToolResultMutationOutcome {
  readonly ok: boolean;
  readonly error?: FormattedToolResultError;
}

export function useToolResultMutations(sessionId: string | null) {
  const queryClient = useQueryClient();
  const toast = useAppToast();
  const activeSessionIdRef = useRef<string | null>(sessionId);
  activeSessionIdRef.current = sessionId;

  const mutationVersion = useSyncExternalStore(
    subscribeInFlight,
    getInFlightVersion,
    getInFlightVersion,
  );

  const busyExecutionIds = useMemo<ReadonlySet<string>>(() => {
    void mutationVersion;
    if (!sessionId || inFlightMutationKeys.size === 0) {
      return EMPTY_STRING_SET;
    }
    const prefix = `${sessionId}:`;
    const next = new Set<string>();
    for (const key of inFlightMutationKeys) {
      if (key.startsWith(prefix)) {
        next.add(key.slice(prefix.length));
      }
    }
    return next.size > 0 ? next : EMPTY_STRING_SET;
  }, [mutationVersion, sessionId]);

  const pinResult = useCallback(
    async (
      executionId: string,
      options?: { readonly title?: string },
    ): Promise<ToolResultMutationOutcome> => {
      const targetSessionId = activeSessionIdRef.current;
      if (!targetSessionId || !executionId) {
        return { ok: false };
      }
      const key = makeMutationKey(targetSessionId, executionId);
      if (inFlightMutationKeys.has(key)) {
        return { ok: false };
      }
      inFlightMutationKeys.add(key);
      notifyInFlightChange();
      try {
        await pinSessionToolResult(targetSessionId, executionId);
        void queryClient.invalidateQueries({
          queryKey: queryKeys.sessionToolResults(targetSessionId),
        });
        toast.success(
          "已收藏至本会话资料",
          options?.title
            ? `「${options.title}」不会随普通结果上限被自动清理`
            : "收藏资料不会随普通结果上限被自动清理",
        );
        return { ok: true };
      } catch (err) {
        const formatted = formatToolResultError(err, "收藏资料失败");
        if (formatted.isConflict || formatted.isNotFound) {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.sessionToolResults(targetSessionId),
          });
        }
        toast.error(
          formatted.isLimit ? "收藏资料已达上限" : "无法收藏资料",
          formatted.message,
        );
        return { ok: false, error: formatted };
      } finally {
        inFlightMutationKeys.delete(key);
        notifyInFlightChange();
      }
    },
    [queryClient, toast],
  );

  const unpinResult = useCallback(
    async (
      executionId: string,
      options?: { readonly title?: string },
    ): Promise<ToolResultMutationOutcome> => {
      const targetSessionId = activeSessionIdRef.current;
      if (!targetSessionId || !executionId) {
        return { ok: false };
      }
      const key = makeMutationKey(targetSessionId, executionId);
      if (inFlightMutationKeys.has(key)) {
        return { ok: false };
      }
      inFlightMutationKeys.add(key);
      notifyInFlightChange();
      try {
        await unpinSessionToolResult(targetSessionId, executionId);
        // Unpinning may evict an older ordinary result when the 64-item ordinary pool is full;
        // invalidate the entire session tool-results prefix so overview, lists, and active details re-verify.
        void queryClient.invalidateQueries({
          queryKey: queryKeys.sessionToolResults(targetSessionId),
        });
        toast.info(
          "已取消收藏",
          options?.title
            ? `「${options.title}」仍保留在本机记录中（普通结果超出 ${String(ORDINARY_TOOL_RESULT_LIMIT)} 份时按最旧顺序清理）`
            : `正文仍保留在本机记录中（普通结果超出 ${String(ORDINARY_TOOL_RESULT_LIMIT)} 份时按最旧顺序清理）`,
        );
        return { ok: true };
      } catch (err) {
        const formatted = formatToolResultError(err, "取消收藏失败");
        if (formatted.isConflict || formatted.isNotFound) {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.sessionToolResults(targetSessionId),
          });
        }
        toast.error("取消收藏失败", formatted.message);
        return { ok: false, error: formatted };
      } finally {
        inFlightMutationKeys.delete(key);
        notifyInFlightChange();
      }
    },
    [queryClient, toast],
  );

  const deleteResult = useCallback(
    async (
      executionId: string,
      options?: { readonly title?: string; readonly wasPinned?: boolean },
    ): Promise<ToolResultMutationOutcome> => {
      const targetSessionId = activeSessionIdRef.current;
      if (!targetSessionId || !executionId) {
        return { ok: false };
      }
      const key = makeMutationKey(targetSessionId, executionId);
      if (inFlightMutationKeys.has(key)) {
        return { ok: false };
      }
      inFlightMutationKeys.add(key);
      notifyInFlightChange();
      try {
        await deleteSessionToolResult(targetSessionId, executionId);
        queryClient.removeQueries({
          queryKey: queryKeys.sessionToolResultDetail(
            targetSessionId,
            executionId,
          ),
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.sessionToolResults(targetSessionId),
        });
        toast.success(
          options?.wasPinned ? "已删除收藏资料正文" : "已删除结果正文",
          options?.title
            ? `不影响对话消息与执行记录（${options.title}）`
            : "不影响对话消息与执行记录",
        );
        return { ok: true };
      } catch (err) {
        const formatted = formatToolResultError(err, "删除结果失败");
        if (formatted.isNotFound || formatted.isConflict) {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.sessionToolResults(targetSessionId),
          });
        }
        toast.error("删除结果失败", formatted.message);
        return { ok: false, error: formatted };
      } finally {
        inFlightMutationKeys.delete(key);
        notifyInFlightChange();
      }
    },
    [queryClient, toast],
  );

  return {
    busyExecutionIds,
    pinResult,
    unpinResult,
    deleteResult,
  } as const;
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
