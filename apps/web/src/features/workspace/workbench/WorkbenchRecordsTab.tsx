import { Collapsible } from "@base-ui/react/collapsible";
import type { ToolExecution, ToolResultSummary } from "@parallax/shared";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowUpRight,
  Bookmark,
  BookmarkCheck,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  LocateFixed,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { formatCalibratedRelativeTime } from "../../../lib/api.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import {
  type StreamExecutionRecord,
  toolExecutionToStreamRecord,
} from "../hooks/streamExecutionState.ts";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import { ConfirmDialog } from "../shared/ConfirmDialog.tsx";
import { DelayedSkeleton, OaButton } from "../shared/Primitives.tsx";
import { useImeDebouncedSearch } from "../shared/useImeGuard.ts";
import { getApprovalModeLabel } from "../tools/approvalModePresentation.ts";
import {
  EXECUTION_STATUS_META,
  formatCleanExecutionSubtitle,
  formatExecutionDecisionMethod,
  formatExecutionReason,
  isMcpExecutionToolId,
  isSuppressedMcpResultReason,
} from "../tools/executionPresentation.ts";
import {
  TOOL_EFFECT_LABELS,
  formatCleanToolTitle,
} from "../tools/toolPresentation.ts";
import { useSessionToolExecutions } from "../tools/useToolExecutions.ts";
import { ResultKindIcon } from "./ResultKindIcon.tsx";
import {
  TOOL_RESULT_KIND_LABELS,
  formatResultAuthoritativeMeta,
  formatResultDisplayTitle,
  formatResultShortStatus,
} from "./resultPresentation.ts";
import {
  useSessionToolResults,
  useToolResultMutations,
} from "./useToolResults.ts";
import type {
  OpenResultTabPayload,
  WorkbenchRecordsFilter,
} from "./workbenchState.ts";

export interface WorkbenchRecordsTabProps {
  readonly sessionId: string;
  readonly filter: WorkbenchRecordsFilter;
  readonly overviewAttentionCount?: number | null;
  readonly isDocked: boolean;
  readonly isCompact: boolean;
  readonly isMaximized: boolean;
  readonly onFilterChange: (filter: WorkbenchRecordsFilter) => void;
  readonly serverOffsetMs: number;
  readonly savedScrollTop: number;
  readonly onScrollTopChange: (tabId: string, scrollTop: number) => void;
  readonly busyApprovalExecutionIds?: ReadonlySet<string>;
  readonly onApproveExecution?: (
    record: StreamExecutionRecord,
  ) => void | Promise<void>;
  readonly onDenyExecution?: (
    record: StreamExecutionRecord,
  ) => void | Promise<void>;
  readonly onOpenResultTab: (payload: OpenResultTabPayload) => void;
  readonly onJumpToSourceNode: (nodeId: string) => void;
  readonly onOpenFullExecutions?: (executionId?: string) => void;
}

interface MergedRecordRow {
  readonly executionId: string;
  readonly execution: ToolExecution | null;
  readonly result: ToolResultSummary | null;
  readonly sortTimeMs: number;
  readonly needsAttention: boolean;
}

function getStatusTagClass(status: ToolExecution["status"]): string {
  switch (status) {
    case "succeeded":
      return "bg-[var(--oa-ok-soft)] text-[var(--oa-ok)]";
    case "pending_approval":
    case "unknown":
      return "bg-[var(--oa-warn-soft)] text-[var(--oa-warn)]";
    case "approved":
      return "bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]";
    case "running":
      return "bg-[var(--oa-cyan-soft)] text-[var(--oa-cyan)]";
    case "failed":
      return "bg-[var(--oa-danger-soft)] text-[var(--oa-danger)]";
    default:
      return "bg-[var(--oa-fill-soft)] text-[var(--oa-ink-3)]";
  }
}

export function WorkbenchRecordsTab({
  sessionId,
  filter,
  overviewAttentionCount = null,
  isDocked,
  isCompact,
  isMaximized,
  onFilterChange,
  serverOffsetMs,
  savedScrollTop,
  onScrollTopChange,
  busyApprovalExecutionIds,
  onApproveExecution,
  onDenyExecution,
  onOpenResultTab,
  onJumpToSourceNode,
  onOpenFullExecutions,
}: WorkbenchRecordsTabProps) {
  const {
    inputValue: searchInput,
    setInputValue: setSearchInput,
    debouncedValue,
    setImmediate,
    ime,
  } = useImeDebouncedSearch("", 180);
  const debouncedQ = debouncedValue.trim();
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [pendingDelete, setPendingDelete] = useState<ToolResultSummary | null>(
    null,
  );
  const [refreshing, setRefreshing] = useState(false);

  const queryClient = useQueryClient();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const nowMs = Date.now();

  useEffect(() => {
    setImmediate("");
    setExpandedIds(new Set());
  }, [sessionId, setImmediate]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = savedScrollTop;
    }
  }, [savedScrollTop, sessionId]);

  const executionsQuery = useSessionToolExecutions(sessionId, {
    enabled: Boolean(sessionId),
    limit: 30,
  });

  const resultsQuery = useSessionToolResults(sessionId, {
    enabled: Boolean(sessionId) && filter !== "attention",
    q: debouncedQ,
    saved: filter === "saved" ? "true" : "all",
    limit: 30,
  });

  const resultMutations = useToolResultMutations(sessionId);

  const loadedAttentionCount = useMemo(
    () =>
      executionsQuery.items.filter(
        (item) =>
          item.status === "pending_approval" || item.status === "unknown",
      ).length,
    [executionsQuery.items],
  );
  const attentionCount = overviewAttentionCount ?? loadedAttentionCount;

  const rows = useMemo<readonly MergedRecordRow[]>(() => {
    const execById = new Map<string, ToolExecution>();
    for (const item of executionsQuery.items) {
      execById.set(item.executionId, item);
    }

    if (filter === "saved") {
      return resultsQuery.items.map((res) => ({
        executionId: res.executionId,
        execution: execById.get(res.executionId) ?? null,
        result: res,
        sortTimeMs: res.createdAtMs,
        needsAttention: false,
      }));
    }

    if (filter === "attention") {
      const needle = debouncedQ.toLowerCase();
      return executionsQuery.items
        .filter((item) => {
          if (item.status !== "pending_approval" && item.status !== "unknown") {
            return false;
          }
          if (!needle) {
            return true;
          }
          return (
            item.toolDisplayName.toLowerCase().includes(needle) ||
            (item.summary?.toLowerCase().includes(needle) ?? false) ||
            (item.targetSummary?.toLowerCase().includes(needle) ?? false)
          );
        })
        .map((item) => ({
          executionId: item.executionId,
          execution: item,
          result: null,
          sortTimeMs: item.updatedAtMs,
          needsAttention: true,
        }));
    }

    // filter === "all"
    const resultById = new Map<string, ToolResultSummary>();
    for (const res of resultsQuery.items) {
      resultById.set(res.executionId, res);
    }

    const merged = new Map<string, MergedRecordRow>();
    const needle = debouncedQ.toLowerCase();

    for (const res of resultsQuery.items) {
      const exec = execById.get(res.executionId) ?? null;
      merged.set(res.executionId, {
        executionId: res.executionId,
        execution: exec,
        result: res,
        sortTimeMs: exec ? exec.updatedAtMs : res.createdAtMs,
        needsAttention:
          exec?.status === "pending_approval" || exec?.status === "unknown",
      });
    }

    for (const exec of executionsQuery.items) {
      if (merged.has(exec.executionId)) {
        continue;
      }
      if (needle) {
        const hitsExec =
          exec.toolDisplayName.toLowerCase().includes(needle) ||
          (exec.summary?.toLowerCase().includes(needle) ?? false) ||
          (exec.targetSummary?.toLowerCase().includes(needle) ?? false);
        if (!hitsExec) {
          continue;
        }
      }
      merged.set(exec.executionId, {
        executionId: exec.executionId,
        execution: exec,
        result: resultById.get(exec.executionId) ?? null,
        sortTimeMs: exec.updatedAtMs,
        needsAttention:
          exec.status === "pending_approval" || exec.status === "unknown",
      });
    }

    return Array.from(merged.values()).sort((a, b) => {
      if (a.needsAttention !== b.needsAttention) {
        return a.needsAttention ? -1 : 1;
      }
      return b.sortTimeMs - a.sortTimeMs;
    });
  }, [debouncedQ, executionsQuery.items, filter, resultsQuery.items]);

  const toggleExpanded = (executionId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(executionId)) {
        next.delete(executionId);
      } else {
        next.add(executionId);
      }
      return next;
    });
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        executionsQuery.refetch(),
        filter !== "attention" ? resultsQuery.refetch() : Promise.resolve(),
        queryClient.invalidateQueries({
          queryKey: queryKeys.sessionToolResults(sessionId),
        }),
      ]);
    } finally {
      setRefreshing(false);
    }
  };

  const isLoadingInitial =
    (executionsQuery.isPending && executionsQuery.items.length === 0) ||
    (filter !== "attention" &&
      resultsQuery.isPending &&
      resultsQuery.items.length === 0 &&
      executionsQuery.items.length === 0);

  const canLoadMore =
    (filter !== "attention" && resultsQuery.hasNextPage) ||
    (filter !== "saved" && executionsQuery.hasNextPage);
  const isLoadingMore =
    resultsQuery.isFetchingNextPage || executionsQuery.isFetchingNextPage;

  return (
    <div
      data-testid="workbench-records-tab"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {/* Compact filter + search header */}
      <div
        className={`shrink-0 border-b border-[var(--oa-rule)] py-2.5 ${
          isCompact ? "px-3" : isMaximized ? "px-5 sm:px-8" : "px-4"
        }`}
      >
        <div
          style={
            isMaximized
              ? ({ "--_col-w": "860px" } as CSSProperties)
              : undefined
          }
          className={`space-y-2.5 ${isMaximized ? "oa-optical-col" : ""}`}
        >
        <div className="flex items-center justify-between gap-1.5">
          <div
            role="tablist"
            aria-label="记录筛选"
            className="inline-flex items-center gap-0.5 rounded-[var(--oa-r-ctl)] bg-[var(--oa-fill-soft)] p-0.5"
          >
            {(
              [
                { id: "all", label: "全部" },
                { id: "saved", label: "已收藏" },
                {
                  id: "attention",
                  label:
                    attentionCount > 0
                      ? `待处理 (${String(attentionCount)})`
                      : "待处理",
                },
              ] as const
            ).map((item) => {
              const active = filter === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`records-filter-${item.id}`}
                  onClick={() => onFilterChange(item.id)}
                  className={`inline-flex h-6 items-center rounded-[var(--oa-r-in)] px-2 text-oa-micro transition-[background-color,color] duration-[140ms] ${
                    active
                      ? "bg-[var(--oa-fill)] font-medium text-[var(--oa-ink-1)]"
                      : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <ActionTooltip
              tooltip="刷新记录"
              side="bottom"
              aria-label="刷新记录"
              data-testid="records-refresh-btn"
              disabled={refreshing}
              onClick={() => {
                void handleRefresh();
              }}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--oa-r-ctl)] text-[var(--oa-ink-3)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:opacity-40"
            >
              <RefreshCw
                className={`size-3.5 ${refreshing ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
            </ActionTooltip>
            {onOpenFullExecutions ? (
              <ActionTooltip
                tooltip="前往工具中心查看全部会话的执行台账"
                side="bottom"
                aria-label="查看完整执行台账"
                data-testid="records-open-full-ledger-btn"
                onClick={() => onOpenFullExecutions()}
                className="inline-flex h-7 shrink-0 items-center gap-0.5 rounded-[var(--oa-r-ctl)] px-1.5 text-oa-micro text-[var(--oa-ink-3)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-gold)]"
              >
                <span>台账</span>
                <ArrowUpRight className="size-3" aria-hidden="true" />
              </ActionTooltip>
            ) : null}
          </div>
        </div>

        <div className="relative">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-[var(--oa-ink-3)]"
            aria-hidden="true"
          />
          <input
            type="text"
            value={searchInput}
            aria-label="筛选操作与结果记录"
            data-testid="records-search-input"
            placeholder="搜索工具名称或正文关键词…"
            onChange={(e) => setSearchInput(e.target.value)}
            {...ime.compositionProps}
            onKeyDown={(e) => {
              if (ime.isConfirmBlocked(e)) {
                return;
              }
              if (e.key === "Enter") {
                e.preventDefault();
                setImmediate(searchInput.trim());
              } else if (e.key === "Escape" && searchInput.length > 0) {
                e.preventDefault();
                setImmediate("");
              }
            }}
            className="h-8 w-full rounded-[var(--oa-r-ctl)] border border-transparent bg-[var(--oa-fill-soft)] pr-7 pl-8 text-oa-meta text-[var(--oa-ink-1)] placeholder:text-[var(--oa-ink-3)] transition-[border-color,background-color] duration-[140ms] hover:bg-[var(--oa-fill)] focus:border-[var(--oa-line-hover)] focus:bg-[var(--oa-fill)] focus:outline-none focus-visible:outline-none"
          />
          {searchInput.length > 0 ? (
            <button
              type="button"
              aria-label="清空筛选"
              onClick={() => {
                setImmediate("");
              }}
              className="absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-full text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill-strong)] hover:text-[var(--oa-ink-1)]"
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          ) : null}
        </div>
        </div>
      </div>

      {/* Scrollable record list */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <div
          ref={scrollRef}
          data-testid="workbench-scroll-records"
          onScroll={(e) => onScrollTopChange("records", e.currentTarget.scrollTop)}
          className={`min-h-0 flex-1 overflow-y-auto ${
            isCompact ? "px-3 py-2.5" : isMaximized ? "px-5 py-4 sm:px-8" : "px-4 py-3"
          }`}
        >
          <div
            style={
              isMaximized
                ? ({ "--_col-w": "860px" } as CSSProperties)
                : undefined
            }
            className={isMaximized ? "oa-optical-col" : undefined}
          >
        {isLoadingInitial ? (
          <div className="space-y-3 py-2">
            <DelayedSkeleton className="h-14 w-full" />
            <DelayedSkeleton className="h-14 w-full" />
            <DelayedSkeleton className="h-14 w-full" />
          </div>
        ) : rows.length === 0 ? (
          <div
            data-testid="records-empty-state"
            className="mx-auto mt-10 max-w-[340px] space-y-1.5 text-center"
          >
            <p className="text-oa-body font-medium text-[var(--oa-ink-2)]">
              {debouncedQ
                ? `未找到匹配「${debouncedQ}」的记录`
                : filter === "saved"
                  ? "本会话暂无收藏资料"
                  : filter === "attention"
                    ? "当前没有待处理或待核实的操作"
                    : "本会话暂无操作与结果记录"}
            </p>
            <p className="text-oa-micro text-[var(--oa-ink-3)]">
              {filter === "saved"
                ? "本机保留的结果按当前分支显示，切换模型或关闭工具不影响查看。"
                : "当对话中触发工具操作或产出结果时，记录会自动汇总在这里。"}
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-[var(--oa-rule)]">
            {rows.map((row) => {
              const { execution, result } = row;
              const title = result
                ? formatResultDisplayTitle(result)
                : formatCleanToolTitle(execution?.toolDisplayName ?? "工具操作");
              const authoritativeMeta = result
                ? formatResultAuthoritativeMeta(result)
                : null;
              const isExpanded = expandedIds.has(row.executionId);
              const isMutatingResult = resultMutations.busyExecutionIds.has(
                row.executionId,
              );
              const isBusyApproval =
                busyApprovalExecutionIds?.has(row.executionId) ?? false;
              const statusMeta = execution
                ? EXECUTION_STATUS_META[execution.status]
                : null;
              const isSuppressedMcp =
                execution?.status === "succeeded" &&
                isSuppressedMcpResultReason(execution.reason);
              const subtitle = execution
                ? formatCleanExecutionSubtitle(execution)
                : null;
              const translatedReason = execution
                ? formatExecutionReason(execution.reason)
                : null;
              const decisionLabel = execution
                ? formatExecutionDecisionMethod(execution.decisionMethod)
                : null;
              const isLivePending =
                execution?.status === "pending_approval" &&
                Boolean(execution.approvalId) &&
                Boolean(onApproveExecution) &&
                Boolean(onDenyExecution);

              return (
                <li
                  key={row.executionId}
                  data-testid={`workbench-record-row-${row.executionId}`}
                  className="py-3 first:pt-1"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        {result ? (
                          <span className="text-[var(--oa-gold)]">
                            <ResultKindIcon kind={result.kind} />
                          </span>
                        ) : null}
                        <span className="truncate text-oa-ctl font-medium text-[var(--oa-ink-1)]">
                          {title}
                        </span>
                        {/* Compact borderless small square-pill status tag (matches ToolExecutionsView) */}
                        {statusMeta && execution ? (
                          <span
                            className={`inline-flex items-center rounded-[var(--oa-r-in)] px-1.5 py-0.5 text-oa-micro ${getStatusTagClass(execution.status)}`}
                          >
                            {statusMeta.label}
                          </span>
                        ) : null}
                        {isSuppressedMcp ? (
                          <span className="inline-flex items-center rounded-[var(--oa-r-in)] bg-[var(--oa-fill-soft)] px-1.5 py-0.5 text-oa-micro text-[var(--oa-ink-3)]">
                            结果未转发
                          </span>
                        ) : null}
                        {result ? (
                          <span
                            className={`text-oa-micro ${
                              result.saved
                                ? "font-medium text-[var(--oa-gold)]"
                                : "text-[var(--oa-ink-3)]"
                            }`}
                          >
                            {formatResultShortStatus(result)} ·{" "}
                            {TOOL_RESULT_KIND_LABELS[result.kind]}
                          </span>
                        ) : null}
                      </div>

                      {authoritativeMeta ? (
                        <p
                          data-testid={`record-source-meta-${row.executionId}`}
                          className="truncate text-oa-micro text-[var(--oa-ink-4)]"
                        >
                          {authoritativeMeta}
                        </p>
                      ) : null}

                      {subtitle && subtitle !== "无摘要" ? (
                        <p
                          className={`line-clamp-2 break-words text-oa-micro leading-[1.55] text-[var(--oa-ink-2)] ${
                            result?.kind === "dice"
                              ? "oa-tnum font-mono text-[var(--oa-ink-1)]"
                              : ""
                          }`}
                        >
                          {subtitle}
                        </p>
                      ) : !execution && result && result.kind !== "unavailable" ? (
                        <p className="text-oa-micro text-[var(--oa-ink-3)]">
                          点击打开阅读完整内容
                        </p>
                      ) : result?.kind === "unavailable" && !isSuppressedMcp ? (
                        <p className="text-oa-micro text-[var(--oa-ink-3)]">
                          该操作仅记录状态摘要，不包含可查看或收藏的正文。
                        </p>
                      ) : null}

                      {execution?.status === "unknown" ? (
                        <p className="flex items-center gap-1 text-oa-micro text-[var(--oa-warn)]">
                          <AlertTriangle
                            className="size-3 shrink-0"
                            aria-hidden="true"
                          />
                          <span>
                            未能确认该操作是否已完成，请先核对外部状态，系统不会自动重放。
                          </span>
                        </p>
                      ) : null}

                      {isSuppressedMcp ? (
                        <p className="text-oa-micro text-[var(--oa-ink-3)]">
                          该工具已执行完成，返回结果未转发给模型（请勿重复触发）。
                        </p>
                      ) : null}
                    </div>

                    <span className="oa-tnum shrink-0 pt-0.5 text-oa-micro text-[var(--oa-ink-4)]">
                      {formatCalibratedRelativeTime(
                        row.sortTimeMs,
                        nowMs,
                        serverOffsetMs,
                      )}
                    </span>
                  </div>

                  {/* Action strip */}
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {result && result.kind !== "unavailable" ? (
                      <button
                        type="button"
                        data-testid={`record-open-result-${row.executionId}`}
                        onClick={() =>
                          onOpenResultTab({
                            executionId: result.executionId,
                            title,
                            resultKind: result.kind,
                            sourceNodeId: result.sourceNodeId,
                          })
                        }
                        className="inline-flex h-7 items-center gap-1 rounded-[var(--oa-r-ctl)] bg-[var(--oa-gold-soft)] px-2.5 text-oa-micro font-medium text-[var(--oa-gold)] transition-colors hover:bg-[var(--oa-gold-soft)]/80 hover:text-[var(--oa-ink-1)]"
                      >
                        <ExternalLink className="size-3" aria-hidden="true" />
                        <span>打开阅读</span>
                      </button>
                    ) : null}

                    {result &&
                    result.kind !== "unavailable" &&
                    result.kind !== "workspace_file" && result.kind !== "workspace_diff" && result.kind !== "program_run" ? (
                      result.saved ? (
                        <button
                          type="button"
                          disabled={isMutatingResult}
                          data-testid={`record-unpin-result-${row.executionId}`}
                          onClick={() => {
                            void resultMutations.unpinResult(
                              result.executionId,
                              {
                                title,
                              },
                            );
                          }}
                          className="inline-flex h-7 items-center gap-1 rounded-[var(--oa-r-ctl)] px-2 text-oa-micro text-[var(--oa-gold)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:opacity-40"
                        >
                          <BookmarkCheck className="size-3" aria-hidden="true" />
                          <span>{isMutatingResult ? "处理中…" : "取消收藏"}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={isMutatingResult}
                          data-testid={`record-pin-result-${row.executionId}`}
                          onClick={() => {
                            void resultMutations.pinResult(result.executionId, {
                              title,
                            });
                          }}
                          className="inline-flex h-7 items-center gap-1 rounded-[var(--oa-r-ctl)] px-2 text-oa-micro text-[var(--oa-ink-3)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:opacity-40"
                        >
                          <Bookmark className="size-3" aria-hidden="true" />
                          <span>{isMutatingResult ? "收藏中…" : "收藏"}</span>
                        </button>
                      )
                    ) : null}

                    {result ? (
                      <button
                        type="button"
                        data-testid={`record-jump-source-${row.executionId}`}
                        onClick={() => onJumpToSourceNode(result.sourceNodeId)}
                        className="inline-flex h-7 items-center gap-1 rounded-[var(--oa-r-ctl)] px-2 text-oa-micro text-[var(--oa-ink-3)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-gold)]"
                      >
                        <LocateFixed className="size-3" aria-hidden="true" />
                        <span>定位来源</span>
                      </button>
                    ) : null}

                    {result &&
                    result.kind !== "unavailable" &&
                    result.kind !== "workspace_file" && result.kind !== "workspace_diff" && result.kind !== "program_run" ? (
                      <button
                        type="button"
                        disabled={isMutatingResult}
                        data-testid={`record-delete-result-${row.executionId}`}
                        onClick={() => setPendingDelete(result)}
                        className="inline-flex h-7 items-center gap-1 rounded-[var(--oa-r-ctl)] px-2 text-oa-micro text-[var(--oa-ink-3)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-danger-soft)] hover:text-[var(--oa-danger)] disabled:opacity-40"
                      >
                        <Trash2 className="size-3" aria-hidden="true" />
                        <span>删除结果</span>
                      </button>
                    ) : null}

                    {execution ? (
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        data-testid={`record-detail-toggle-${row.executionId}`}
                        onClick={() => toggleExpanded(row.executionId)}
                        className="inline-flex h-7 items-center gap-0.5 rounded-[var(--oa-r-ctl)] px-2 text-oa-micro text-[var(--oa-ink-3)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                      >
                        {isExpanded ? (
                          <ChevronDown className="size-3" aria-hidden="true" />
                        ) : (
                          <ChevronRight className="size-3" aria-hidden="true" />
                        )}
                        <span>{isExpanded ? "收起详情" : "详情"}</span>
                      </button>
                    ) : null}

                    {execution && onOpenFullExecutions ? (
                      <button
                        type="button"
                        data-testid={`record-open-ledger-${row.executionId}`}
                        onClick={() => onOpenFullExecutions(execution.executionId)}
                        className="inline-flex h-7 items-center gap-0.5 rounded-[var(--oa-r-ctl)] px-2 text-oa-micro text-[var(--oa-ink-3)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-gold)]"
                      >
                        <span>台账</span>
                        <ArrowUpRight className="size-3" aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>

                  {isLivePending && execution ? (
                    <div className="mt-2.5 flex items-center justify-end gap-2">
                      <OaButton
                        variant="ghost"
                        size="sm"
                        disabled={isBusyApproval}
                        data-testid={`record-approval-deny-${execution.executionId}`}
                        onClick={() => {
                          void onDenyExecution?.(
                            toolExecutionToStreamRecord(execution),
                          );
                        }}
                      >
                        拒绝
                      </OaButton>
                      <OaButton
                        variant="primary"
                        size="sm"
                        disabled={isBusyApproval}
                        data-testid={`record-approval-approve-${execution.executionId}`}
                        onClick={() => {
                          void onApproveExecution?.(
                            toolExecutionToStreamRecord(execution),
                          );
                        }}
                      >
                        {isBusyApproval ? "提交中…" : "允许本次"}
                      </OaButton>
                    </div>
                  ) : null}

                  {execution ? (
                    <Collapsible.Root
                      open={isExpanded}
                      onOpenChange={() => toggleExpanded(row.executionId)}
                    >
                      <Collapsible.Panel
                        data-testid={`record-execution-detail-${execution.executionId}`}
                        className={`mt-2.5 rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] p-3 text-oa-micro ${
                          isDocked
                            ? "bg-[var(--oa-canvas)]/50"
                            : "bg-[var(--oa-field)]/60"
                        }`}
                      >
                        <dl
                          className={`grid gap-x-4 gap-y-1.5 ${
                            isCompact ? "grid-cols-1" : "grid-cols-2"
                          }`}
                        >
                          <div className={isCompact ? undefined : "col-span-2"}>
                            <dt className="text-[var(--oa-ink-3)]">操作目标</dt>
                            <dd className="mt-0.5 break-words text-[var(--oa-ink-1)]">
                              {execution.targetSummary ?? "—"}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-[var(--oa-ink-3)]">实际影响</dt>
                            <dd className="mt-0.5 text-[var(--oa-ink-1)]">
                              {(execution.effects.length > 0
                                ? execution.effects
                                : (["unknown"] as const)
                              )
                                .map((eff) => TOOL_EFFECT_LABELS[eff])
                                .join(" / ")}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-[var(--oa-ink-3)]">
                              审批模式与裁决
                            </dt>
                            <dd className="mt-0.5 text-[var(--oa-ink-1)]">
                              {getApprovalModeLabel(execution.approvalMode)}
                              {decisionLabel ? ` · ${decisionLabel}` : ""}
                            </dd>
                          </div>
                          {translatedReason ? (
                            <div className={isCompact ? undefined : "col-span-2"}>
                              <dt className="text-[var(--oa-ink-3)]">
                                状态说明
                              </dt>
                              <dd className="mt-0.5 text-[var(--oa-ink-1)]">
                                {translatedReason}
                              </dd>
                            </div>
                          ) : null}
                          {execution.summary ? (
                            <div className={isCompact ? undefined : "col-span-2"}>
                              <dt className="text-[var(--oa-ink-3)]">
                                脱敏结果摘要
                              </dt>
                              <dd className="mt-0.5 break-words font-mono text-[var(--oa-ink-1)]">
                                {execution.summary}
                              </dd>
                            </div>
                          ) : null}
                        </dl>
                        {isMcpExecutionToolId(execution.toolId) ? (
                          <p className="mt-2 text-[var(--oa-ink-3)]">
                            仅展示服务端脱敏摘要，不保存或回显外部工具原始参数正文与原始返回体。
                          </p>
                        ) : null}
                      </Collapsible.Panel>
                    </Collapsible.Root>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}

        {canLoadMore ? (
          <div className="mt-3 flex justify-center">
            <OaButton
              variant="ghost"
              size="sm"
              disabled={isLoadingMore}
              data-testid="records-load-more-btn"
              onClick={() => {
                if (filter !== "attention" && resultsQuery.hasNextPage) {
                  void resultsQuery.fetchNextPage();
                }
                if (filter !== "saved" && executionsQuery.hasNextPage) {
                  void executionsQuery.fetchNextPage();
                }
              }}
            >
              {isLoadingMore ? "加载中…" : "加载更多"}
            </OaButton>
          </div>
        ) : null}
          </div>
        </div>
        <div
          aria-hidden="true"
          className={`${isDocked ? "oa-rail-bottom-fade" : "oa-dock-fade"} pointer-events-none absolute inset-x-0 bottom-0 h-4`}
        />
      </div>

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingDelete(null);
          }
        }}
        title={pendingDelete?.saved ? "删除该收藏资料正文？" : "删除该结果正文？"}
        description={
          pendingDelete?.saved
            ? `将永久删除「${formatResultDisplayTitle(pendingDelete)}」的结果正文（若仅需移出收藏请使用「取消收藏」），不影响对话消息与执行记录。`
            : `将立即删除「${pendingDelete ? formatResultDisplayTitle(pendingDelete) : "该工具"}」的结果正文，不影响对话消息与执行记录。`
        }
        confirmLabel="确认删除"
        tone="danger"
        busy={
          pendingDelete
            ? resultMutations.busyExecutionIds.has(pendingDelete.executionId)
            : false
        }
        onConfirm={async () => {
          if (!pendingDelete) {
            return;
          }
          await resultMutations.deleteResult(pendingDelete.executionId, {
            title: formatResultDisplayTitle(pendingDelete),
            wasPinned: pendingDelete.saved,
          });
          setPendingDelete(null);
        }}
      />
    </div>
  );
}
