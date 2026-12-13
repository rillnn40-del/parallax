import type { ToolExecution } from "@parallax/shared";
import { AlertTriangle, ChevronDown, ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import { RelativeTimestamp } from "../chat/RelativeTimestamp.tsx";
import {
  type StreamExecutionRecord,
  toolExecutionToStreamRecord,
} from "../hooks/streamExecutionState.ts";
import { CassiniArcs } from "../shared/Motifs.tsx";
import { DelayedSkeleton, OaButton } from "../shared/Primitives.tsx";
import { getApprovalModeLabel } from "./approvalModePresentation.ts";
import {
  EXECUTION_DECISION_METHOD_LABELS,
  EXECUTION_STATUS_META,
  formatCleanExecutionSubtitle,
  formatExecutionClockTime,
  formatExecutionReason,
  formatRemainingCountdown,
  isSuppressedMcpResultReason,
} from "./executionPresentation.ts";
import {
  TOOL_EFFECT_LABELS,
  formatCleanToolTitle,
} from "./toolPresentation.ts";
import { useSessionToolExecutions } from "./useToolExecutions.ts";

function getExecutionStatusTagClass(status: ToolExecution["status"]): string {
  switch (status) {
    case "succeeded":
      return "bg-[var(--oa-ok-soft)] text-[var(--oa-ok)]";
    case "pending_approval":
    case "unknown":
      return "bg-[var(--oa-warn-soft)] text-[var(--oa-warn)]";
    case "running":
      return "bg-[var(--oa-cyan-soft)] text-[var(--oa-cyan)]";
    case "failed":
      return "bg-[var(--oa-danger-soft)] text-[var(--oa-danger)]";
    case "approved":
      return "bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]";
    default:
      return "bg-[var(--oa-fill-soft)] text-[var(--oa-ink-3)]";
  }
}

export interface ToolExecutionsViewProps {
  readonly sessionId: string | null;
  readonly sessionTitle?: string | null;
  readonly focusedExecutionId?: string | null;
  readonly serverOffsetMs: number;
  readonly busyExecutionIds?: ReadonlySet<string>;
  readonly onApproveExecution?: (
    record: StreamExecutionRecord,
  ) => void | Promise<void>;
  readonly onDenyExecution?: (
    record: StreamExecutionRecord,
  ) => void | Promise<void>;
}

/**
 * Full-stage server-authoritative execution history & detail panel mounted
 * under `?view=tools&tab=executions`. Supports `pendingOnly` filtering,
 * cursor pagination (`加载更多`), detail inspection, unverified (`unknown`)
 * guidance without replay buttons, and live server-verified pending decisions.
 */
export function ToolExecutionsView({
  sessionId,
  sessionTitle = null,
  focusedExecutionId = null,
  serverOffsetMs,
  busyExecutionIds,
  onApproveExecution,
  onDenyExecution,
}: ToolExecutionsViewProps) {
  const [pendingOnly, setPendingOnly] = useState(false);
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() =>
    focusedExecutionId ? new Set([focusedExecutionId]) : new Set(),
  );
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (focusedExecutionId) {
      setExpandedIds((prev) => {
        if (prev.has(focusedExecutionId)) {
          return prev;
        }
        const next = new Set(prev);
        next.add(focusedExecutionId);
        return next;
      });
    }
  }, [focusedExecutionId]);

  const query = useSessionToolExecutions(sessionId, {
    enabled: Boolean(sessionId),
    pendingOnly,
    limit: 50,
  });

  const hasAnyPending = query.items.some(
    (item) => item.status === "pending_approval",
  );
  useEffect(() => {
    if (!hasAnyPending) {
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [hasAnyPending]);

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

  if (!sessionId) {
    return (
      <div
        data-testid="tool-executions-empty-no-session"
        className="relative flex flex-col items-center justify-center py-20 text-center"
      >
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <CassiniArcs />
        </div>
        <div className="relative z-[var(--oa-z-base)] max-w-sm">
          <p className="text-oa-lead font-medium text-[var(--oa-ink-1)]">
            未选择当前对话
          </p>
          <p className="mt-2 text-oa-meta leading-relaxed text-[var(--oa-ink-3)]">
            请先在左侧打开或新建一段对话，以查看对应会话的操作与审批台账。
          </p>
        </div>
      </div>
    );
  }

  const isInitialLoading = query.isPending && query.items.length === 0;
  const isError = query.isError && query.items.length === 0;
  const errorMessage =
    query.error instanceof Error ? query.error.message : undefined;

  return (
    <div data-testid="tool-executions-view" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <div
            role="group"
            aria-label="筛选执行记录"
            className="inline-flex items-center gap-0.5 rounded-[var(--oa-r-ctl)] bg-[var(--oa-fill-soft)] p-0.5"
          >
            <button
              type="button"
              data-testid="executions-filter-all"
              aria-pressed={!pendingOnly}
              onClick={() => setPendingOnly(false)}
              className={`inline-flex h-7 items-center rounded-[var(--oa-r-in)] px-2.5 text-oa-meta transition-[background-color,color] duration-[120ms] ${
                !pendingOnly
                  ? "bg-[var(--oa-fill)] font-medium text-[var(--oa-ink-1)]"
                  : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
              }`}
            >
              全部记录
            </button>
            <button
              type="button"
              data-testid="executions-filter-pending"
              aria-pressed={pendingOnly}
              onClick={() => setPendingOnly(true)}
              className={`inline-flex h-7 items-center rounded-[var(--oa-r-in)] px-2.5 text-oa-meta transition-[background-color,color] duration-[120ms] ${
                pendingOnly
                  ? "bg-[var(--oa-warn-soft)] font-medium text-[var(--oa-warn)]"
                  : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
              }`}
            >
              仅待审批
            </button>
          </div>
          {sessionTitle ? (
            <span className="text-oa-meta text-[var(--oa-ink-3)]">
              当前对话：{sessionTitle}
            </span>
          ) : null}
        </div>
      </div>

      {isInitialLoading ? (
        <div className="space-y-3 py-4" aria-label="正在加载执行台账">
          <DelayedSkeleton className="h-20 w-full" />
          <DelayedSkeleton className="h-20 w-full" />
          <DelayedSkeleton className="h-20 w-full" />
        </div>
      ) : isError ? (
        <div className="py-16 text-center">
          <p className="text-oa-ctl text-[var(--oa-ink-1)]">加载执行记录失败</p>
          {errorMessage ? (
            <p className="mt-1 text-oa-meta text-[var(--oa-ink-3)]">
              {errorMessage}
            </p>
          ) : null}
          <div className="mt-4">
            <OaButton
              variant="secondary"
              size="sm"
              onClick={() => void query.refetch()}
            >
              重试
            </OaButton>
          </div>
        </div>
      ) : query.items.length === 0 ? (
        <div
          data-testid="tool-executions-empty"
          className="relative flex flex-col items-center justify-center py-20 text-center"
        >
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <CassiniArcs />
          </div>
          <div className="relative z-[var(--oa-z-base)] max-w-sm">
            <p className="text-oa-lead font-medium text-[var(--oa-ink-1)]">
              {pendingOnly ? "暂无等待审批的操作" : "暂无操作执行记录"}
            </p>
            <p className="mt-2 text-oa-meta leading-relaxed text-[var(--oa-ink-3)]">
              {pendingOnly
                ? "当前会话没有处于待审批状态的行动请求。"
                : "当已授权的行动工具在当前对话中被请求或执行时，会在此记录完整状态与结果。"}
            </p>
          </div>
        </div>
      ) : (
        <>
          <ul
            aria-label="操作执行历史"
            className="divide-y divide-[var(--oa-rule)]"
          >
            {query.items.map((item) => {
              const statusMeta = EXECUTION_STATUS_META[item.status];
              const isExpanded =
                expandedIds.has(item.executionId) ||
                item.status === "pending_approval" ||
                item.status === "unknown";
              const effectLabels = (
                item.effects.length > 0 ? item.effects : (["unknown"] as const)
              ).map((eff) => TOOL_EFFECT_LABELS[eff]);
              const translatedReason = formatExecutionReason(item.reason);
              const isSuppressedMcpResult =
                item.status === "succeeded" &&
                isSuppressedMcpResultReason(item.reason);
              const isPending = item.status === "pending_approval";
              const countdown = isPending
                ? formatRemainingCountdown(
                    item.expiresAtMs,
                    nowMs,
                    serverOffsetMs,
                  )
                : null;
              const isExpired =
                isPending &&
                item.expiresAtMs !== null &&
                nowMs + serverOffsetMs >= item.expiresAtMs;
              const canDecide =
                isPending &&
                !isExpired &&
                Boolean(item.approvalId) &&
                Boolean(onApproveExecution) &&
                Boolean(onDenyExecution);
              const isBusy = busyExecutionIds?.has(item.executionId) ?? false;
              const isFocused = focusedExecutionId === item.executionId;

              const cleanTitle = formatCleanToolTitle(item.toolDisplayName);
              const cleanSubtitle = formatCleanExecutionSubtitle(item);

              return (
                <li
                  key={item.executionId}
                  data-testid={`execution-history-row-${item.executionId}`}
                  data-execution-status={item.status}
                  className={`py-3.5 transition-colors duration-[140ms] ${
                    isFocused
                      ? "rounded-[var(--oa-r-card)] bg-[var(--oa-fill-soft)] px-3"
                      : ""
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <button
                      type="button"
                      data-testid={`execution-history-toggle-${item.executionId}`}
                      aria-expanded={isExpanded}
                      onClick={() => toggleExpanded(item.executionId)}
                      className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
                    >
                      <span className="mt-0.5 text-[var(--oa-ink-3)]">
                        {isExpanded ? (
                          <ChevronDown className="size-4" aria-hidden="true" />
                        ) : (
                          <ChevronRight className="size-4" aria-hidden="true" />
                        )}
                      </span>
                      <span className="min-w-0 flex-1 space-y-0.5">
                        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="text-oa-body font-medium text-[var(--oa-ink-1)]">
                            {cleanTitle}
                          </span>
                          <span
                            className={`shrink-0 rounded-[var(--oa-r-in)] px-1.5 py-0.5 text-oa-micro ${getExecutionStatusTagClass(item.status)}`}
                          >
                            {statusMeta.label}
                          </span>
                          {isSuppressedMcpResult ? (
                            <span className="shrink-0 rounded-[var(--oa-r-in)] bg-[var(--oa-fill-soft)] px-1.5 py-0.5 text-oa-micro text-[var(--oa-ink-3)]">
                              结果未转发
                            </span>
                          ) : null}
                          <span className="text-oa-micro text-[var(--oa-ink-3)]">
                            {EXECUTION_DECISION_METHOD_LABELS[item.decisionMethod]}
                          </span>
                        </span>
                        <span className="block truncate text-oa-meta text-[var(--oa-ink-3)]">
                          {cleanSubtitle}
                        </span>
                      </span>
                    </button>

                    <div className="oa-tnum flex shrink-0 flex-col items-end gap-0.5 text-oa-micro text-[var(--oa-ink-3)]">
                      {countdown ? (
                        <span className="text-[var(--oa-warn)]">{countdown}</span>
                      ) : null}
                      <span>
                        <RelativeTimestamp
                          targetMs={item.updatedAtMs}
                          serverOffsetMs={serverOffsetMs}
                        />
                      </span>
                    </div>
                  </div>

                  {isExpanded ? (
                    <div
                      data-testid={`execution-detail-${item.executionId}`}
                      className="mt-3 ml-6 space-y-2.5 rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] p-3.5 text-oa-meta"
                    >
                      {item.status === "unknown" ? (
                        <div
                          role="alert"
                          data-testid={`execution-unknown-notice-${item.executionId}`}
                          className="flex items-start gap-2 rounded-[var(--oa-r-ctl)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-3 py-2 text-oa-micro leading-relaxed text-[var(--oa-warn)]"
                        >
                          <AlertTriangle
                            className="mt-0.5 size-3.5 shrink-0"
                            aria-hidden="true"
                          />
                          <span>
                            结果待核实：操作启动后连接中断、超时或发生重启，无法确认外部状态是否已经变更；系统不会自动重放该操作。
                          </span>
                        </div>
                      ) : isSuppressedMcpResult ? (
                        <div
                          data-testid={`execution-suppressed-notice-${item.executionId}`}
                          className="rounded-[var(--oa-r-ctl)] border border-[var(--oa-line-soft)] bg-[var(--oa-fill-soft)] px-3 py-2 text-oa-micro leading-relaxed text-[var(--oa-ink-2)]"
                        >
                          该外部工具已执行完成，但返回结果未转发给模型（不支持的非文本结果、超出长度限制或已脱敏隐藏）；请勿为此重复触发该操作。
                        </div>
                      ) : null}

                      <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-oa-micro sm:grid-cols-2">
                        <div>
                          <dt className="text-[var(--oa-ink-3)]">操作目标</dt>
                          <dd className="mt-0.5 break-words text-[var(--oa-ink-1)]">
                            {item.targetSummary ?? "—"}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-[var(--oa-ink-3)]">实际影响</dt>
                          <dd className="mt-0.5 text-[var(--oa-ink-1)]">
                            {effectLabels.join(" / ")}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-[var(--oa-ink-3)]">审批模式</dt>
                          <dd className="mt-0.5 text-[var(--oa-ink-1)]">
                            {getApprovalModeLabel(item.approvalMode)}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-[var(--oa-ink-3)]">裁决方式</dt>
                          <dd className="mt-0.5 text-[var(--oa-ink-1)]">
                            {EXECUTION_DECISION_METHOD_LABELS[item.decisionMethod]}
                          </dd>
                        </div>
                        <div className="sm:col-span-2">
                          <dt className="text-[var(--oa-ink-3)]">状态说明</dt>
                          <dd className="mt-0.5 text-[var(--oa-ink-1)]">
                            {translatedReason ?? "—"}
                          </dd>
                        </div>
                        <div className="sm:col-span-2">
                          <dt className="text-[var(--oa-ink-3)]">结果摘要</dt>
                          <dd className="mt-0.5 break-words font-mono text-[var(--oa-ink-1)]">
                            {item.summary ?? "—"}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-[var(--oa-ink-3)]">记录时间</dt>
                          <dd className="oa-tnum mt-0.5 text-[var(--oa-ink-2)]">
                            创建 {formatExecutionClockTime(item.createdAtMs)} · 更新{" "}
                            {formatExecutionClockTime(item.updatedAtMs)}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-[var(--oa-ink-3)]">记录版本</dt>
                          <dd className="oa-tnum mt-0.5 font-mono text-[var(--oa-ink-2)]">
                            v{String(item.version)}
                          </dd>
                        </div>
                      </dl>

                      {canDecide ? (
                        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--oa-rule)] pt-2.5">
                          <OaButton
                            variant="ghost"
                            size="sm"
                            disabled={isBusy}
                            data-testid={`history-approval-deny-${item.executionId}`}
                            onClick={() => {
                              void onDenyExecution?.(
                                toolExecutionToStreamRecord(item),
                              );
                            }}
                          >
                            拒绝
                          </OaButton>
                          <OaButton
                            variant="primary"
                            size="sm"
                            disabled={isBusy}
                            data-testid={`history-approval-approve-${item.executionId}`}
                            onClick={() => {
                              void onApproveExecution?.(
                                toolExecutionToStreamRecord(item),
                              );
                            }}
                          >
                            {isBusy ? "提交中…" : "允许本次"}
                          </OaButton>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>

          {query.hasNextPage ? (
            <div className="pt-2 text-center">
              <OaButton
                variant="secondary"
                size="sm"
                data-testid="executions-load-more-btn"
                disabled={query.isFetchingNextPage}
                onClick={() => {
                  void query.fetchNextPage();
                }}
              >
                {query.isFetchingNextPage ? "加载中…" : "加载更多记录"}
              </OaButton>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
