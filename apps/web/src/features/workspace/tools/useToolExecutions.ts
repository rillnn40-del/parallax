import type { ToolExecution } from "@parallax/shared";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  type ToolExecutionListResponse,
  fetchSessionToolExecutions,
  resolveToolApproval,
} from "../../../lib/api.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import type { StreamExecutionRecord } from "../hooks/streamExecutionState.ts";
import { useAppToast } from "../shared/AppToastProvider.tsx";
import { formatToolApprovalResolveError } from "./executionPresentation.ts";

function isValidExecutionListPage(
  sessionId: string,
  page: ToolExecutionListResponse | undefined,
): page is ToolExecutionListResponse {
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

export interface UseSessionToolExecutionsOptions {
  readonly enabled?: boolean;
  readonly pendingOnly?: boolean;
  readonly limit?: number;
}

/**
 * Paginated server-authoritative execution ledger query keyed strictly by
 * `(sessionId, pendingOnly)`. Never carries stale placeholder rows across
 * session switches and deduplicates pages by `executionId` keeping the highest `version`.
 */
export function useSessionToolExecutions(
  sessionId: string | null,
  options?: UseSessionToolExecutionsOptions,
) {
  const pendingOnly = options?.pendingOnly ?? false;
  const limit = options?.limit ?? 50;
  const enabled = Boolean(sessionId) && (options?.enabled ?? true);

  const query = useInfiniteQuery<ToolExecutionListResponse>({
    queryKey: queryKeys.sessionToolExecutionsList(sessionId, pendingOnly, limit),
    enabled,
    retry: false,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      if (!sessionId) {
        throw new Error("Missing session ID");
      }
      return fetchSessionToolExecutions(sessionId, {
        cursor: typeof pageParam === "string" ? pageParam : undefined,
        limit,
        pendingOnly,
      });
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });

  const { items, nextCursor, serverNowMs } = useMemo(() => {
    if (!sessionId || !query.data) {
      return {
        items: EMPTY_TOOL_EXECUTIONS,
        nextCursor: null as string | null,
        serverNowMs: null as number | null,
      };
    }
    const validPages = query.data.pages.filter((page) =>
      isValidExecutionListPage(sessionId, page),
    );
    if (validPages.length === 0) {
      return {
        items: EMPTY_TOOL_EXECUTIONS,
        nextCursor: null as string | null,
        serverNowMs: null as number | null,
      };
    }

    const byId = new Map<string, ToolExecution>();
    const order: string[] = [];
    for (const page of validPages) {
      for (const item of page.items) {
        const existing = byId.get(item.executionId);
        if (!existing) {
          order.push(item.executionId);
          byId.set(item.executionId, item);
        } else if (item.version > existing.version) {
          byId.set(item.executionId, item);
        }
      }
    }
    const merged: ToolExecution[] = [];
    for (const id of order) {
      const rec = byId.get(id);
      if (rec) {
        merged.push(rec);
      }
    }
    const lastPage = validPages[validPages.length - 1]!;
    return {
      items: merged,
      nextCursor: lastPage.nextCursor,
      serverNowMs: lastPage.serverNowMs,
    };
  }, [query.data, sessionId]);

  const hasPendingApproval = useMemo(
    () => items.some((item) => item.status === "pending_approval"),
    [items],
  );

  return {
    ...query,
    items,
    nextCursor,
    serverNowMs,
    hasPendingApproval,
  } as const;
}

export interface UseResolveToolApprovalOptions {
  readonly onReconcileExecution?: (
    sessionId: string,
    execution: ToolExecution,
  ) => void;
}

export interface ResolveToolApprovalOutcome {
  readonly ok: boolean;
  readonly execution?: ToolExecution;
  readonly refreshedFromLedger?: boolean;
}

/**
 * Handles one-time human approval/denial against `POST /api/tool-approvals/:approvalId/resolve`.
 *
 * Security invariants:
 * - Always addresses `record.approvalId` (never `executionId`).
 * - Synchronously guards against double-click re-entry per execution/approval ID.
 * - On 400 / 404 / 409 / 412 never retries automatically; re-queries the server
 *   execution ledger and reconciles the real server state back into UI.
 */
export function useResolveToolApproval(
  options?: UseResolveToolApprovalOptions,
) {
  const queryClient = useQueryClient();
  const toast = useAppToast();
  const [busyExecutionIds, setBusyExecutionIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const inFlightKeysRef = useRef<Set<string>>(new Set());
  const onReconcileRef = useRef(options?.onReconcileExecution);
  onReconcileRef.current = options?.onReconcileExecution;

  const resolve = useCallback(
    async (
      record: StreamExecutionRecord,
      decision: "approve" | "deny",
    ): Promise<ResolveToolApprovalOutcome> => {
      const approvalId = record.approvalId?.trim();
      const turnId = record.turnId?.trim();
      if (!approvalId || !turnId) {
        toast.error("无法提交审批", "当前审批记录缺少有效标识，请刷新台账核实");
        return { ok: false };
      }

      const execKey = `exec:${record.executionId}`;
      const apprKey = `appr:${approvalId}`;
      if (
        inFlightKeysRef.current.has(execKey) ||
        inFlightKeysRef.current.has(apprKey)
      ) {
        return { ok: false };
      }

      inFlightKeysRef.current.add(execKey);
      inFlightKeysRef.current.add(apprKey);
      setBusyExecutionIds((prev) => {
        if (prev.has(record.executionId)) {
          return prev;
        }
        const next = new Set(prev);
        next.add(record.executionId);
        return next;
      });

      try {
        const updated = await resolveToolApproval(approvalId, {
          sessionId: record.sessionId,
          turnId,
          expectedVersion: record.version,
          decision,
        });
        onReconcileRef.current?.(updated.sessionId, updated);
        void Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.sessionToolExecutions(updated.sessionId),
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.sessionToolResultOverview(updated.sessionId),
          }),
        ]);
        if (updated.status === "denied") {
          toast.info("已拒绝本次操作", updated.toolDisplayName);
        }
        return { ok: true, execution: updated };
      } catch (err) {
        const parsed = formatToolApprovalResolveError(err);
        let refreshedFromLedger = false;
        try {
          const latest = await fetchSessionToolExecutions(record.sessionId, {
            limit: 50,
          });
          refreshedFromLedger = true;
          const matched = latest.items.find(
            (item) => item.executionId === record.executionId,
          );
          if (matched) {
            onReconcileRef.current?.(record.sessionId, matched);
          }
        } catch {
          // Ledger sync failure is non-fatal; still invalidate caches and surface toast.
        }
        void Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.sessionToolExecutions(record.sessionId),
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.sessionToolResultOverview(record.sessionId),
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.sessionToolPolicy(record.sessionId),
          }),
        ]);
        if (parsed.shouldRefreshLedger) {
          toast.info(parsed.title, parsed.message);
        } else {
          toast.error(parsed.title, parsed.message);
        }
        return { ok: false, refreshedFromLedger };
      } finally {
        inFlightKeysRef.current.delete(execKey);
        inFlightKeysRef.current.delete(apprKey);
        setBusyExecutionIds((prev) => {
          if (!prev.has(record.executionId)) {
            return prev;
          }
          const next = new Set(prev);
          next.delete(record.executionId);
          return next;
        });
      }
    },
    [queryClient, toast],
  );

  return {
    busyExecutionIds,
    resolve,
  } as const;
}

const EMPTY_TOOL_EXECUTIONS: readonly ToolExecution[] = [];
