import { Collapsible } from "@base-ui/react/collapsible";
import type { ExecutionPreviewStatusResponse, WorkspaceDiffPreview } from "@parallax/shared";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  HelpCircle,
  History,
  Loader2,
  RefreshCw,
  ShieldQuestion,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { getToolExecutionPreviewStatus } from "../../../../lib/api.ts";
import {
  type StreamExecutionRecord,
  type StreamExecutionStatus,
  toolExecutionToStreamRecord,
} from "../../hooks/streamExecutionState.ts";
import { OaBadge, OaButton } from "../../shared/Primitives.tsx";
import { getApprovalModeLabel } from "../../tools/approvalModePresentation.ts";
import {
  EXECUTION_STATUS_META,
  formatExecutionDecisionMethod,
  formatExecutionReason,
  formatRemainingCountdown,
  isMcpExecutionToolId,
  isSuppressedMcpResultReason,
} from "../../tools/executionPresentation.ts";
import { TOOL_EFFECT_LABELS } from "../../tools/toolPresentation.ts";
import { useSessionToolExecutions } from "../../tools/useToolExecutions.ts";
import { renderUnifiedDiffLines } from "../../workbench/reader/WorkspaceDiffView.tsx";

const WORKSPACE_EDIT_OP_LABELS: Readonly<
  Record<WorkspaceDiffPreview["operation"], string>
> = {
  create: "新建文件",
  modify: "修改全文",
  replace: "局部替换",
};

function renderStatusIcon(status: StreamExecutionStatus) {
  switch (status) {
    case "pending_approval":
      return (
        <ShieldQuestion
          className="size-3.5 shrink-0 text-[var(--oa-warn)]"
          aria-hidden="true"
        />
      );
    case "running":
      return (
        <Loader2
          className="size-3.5 shrink-0 animate-spin text-[var(--oa-cyan)]"
          aria-hidden="true"
        />
      );
    case "succeeded":
      return (
        <CheckCircle2
          className="size-3.5 shrink-0 text-[var(--oa-ok)]"
          aria-hidden="true"
        />
      );
    case "failed":
      return (
        <XCircle
          className="size-3.5 shrink-0 text-[var(--oa-danger)]"
          aria-hidden="true"
        />
      );
    case "unknown":
      return (
        <HelpCircle
          className="size-3.5 shrink-0 text-[var(--oa-warn)]"
          aria-hidden="true"
        />
      );
    default:
      return (
        <Clock
          className="size-3.5 shrink-0 text-[var(--oa-ink-3)]"
          aria-hidden="true"
        />
      );
  }
}

function WorkspaceDiffPreviewBlock({
  preview,
  testId,
}: {
  readonly preview: WorkspaceDiffPreview;
  readonly testId?: string;
}) {
  return (
    <div
      data-testid={testId}
      className="mt-2 overflow-hidden rounded-[var(--oa-r-in)] border border-[var(--oa-line-soft)] bg-[var(--oa-canvas)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--oa-rule)] bg-[var(--oa-field)] px-2.5 py-1.5 text-oa-micro">
        <div className="flex min-w-0 items-center gap-1.5">
          <OaBadge tone="neutral" className="px-1.5 py-0 text-oa-micro font-normal">
            {WORKSPACE_EDIT_OP_LABELS[preview.operation]}
          </OaBadge>
          <span className="truncate font-mono text-[var(--oa-ink-1)]">
            {preview.workspaceAlias} / {preview.relativePath}
          </span>
        </div>
        <span className="oa-tnum shrink-0 font-mono text-[var(--oa-ink-3)]">
          +{String(preview.addedLines)} / -{String(preview.removedLines)} 行
          {preview.truncated ? "（已截断）" : ""}
        </span>
      </div>
      <div className="max-h-56 overflow-x-auto overflow-y-auto py-1 font-mono text-oa-micro leading-relaxed">
        {renderUnifiedDiffLines(preview.diffText)}
      </div>
    </div>
  );
}

export interface InlineApprovalCardProps {
  readonly record: StreamExecutionRecord;
  readonly serverOffsetMs: number;
  readonly busy?: boolean;
  /** When true, strictly suppresses action buttons (e.g. historical/disconnected ledger cards). */
  readonly readOnly?: boolean;
  /**
   * Server-bound decision callbacks. When omitted or when the record is not
   * actively `pending_approval` (or already expired), action buttons are not
   * offered — UI never fabricates authorization locally.
   */
  readonly onApprove?: (record: StreamExecutionRecord) => void | Promise<void>;
  readonly onDeny?: (record: StreamExecutionRecord) => void | Promise<void>;
  readonly onInspect?: (executionId: string) => void;
}

/**
 * Pure presentational inline approval & execution status card separated from
 * `SessionApprovalModeMenu` and `ChatStage`. Renders server-authoritative
 * execution state without embedding authorization or mutation logic.
 */
export function InlineApprovalCard({
  record,
  serverOffsetMs,
  busy = false,
  readOnly = false,
  onApprove,
  onDeny,
  onInspect,
}: InlineApprovalCardProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [previewStatus, setPreviewStatus] =
    useState<ExecutionPreviewStatusResponse | null>(null);
  const [recheckError, setRecheckError] = useState<string | null>(null);
  const isPendingApproval = record.status === "pending_approval";

  useEffect(() => {
    setPreviewStatus(null);
    setRecheckError(null);
  }, [record.executionId, record.version]);

  useEffect(() => {
    if (!isPendingApproval || record.expiresAtMs === null) {
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [isPendingApproval, record.expiresAtMs]);

  const statusMeta = EXECUTION_STATUS_META[record.status];
  const countdown = isPendingApproval
    ? formatRemainingCountdown(record.expiresAtMs, nowMs, serverOffsetMs)
    : null;
  const isExpired =
    isPendingApproval &&
    record.expiresAtMs !== null &&
    nowMs + serverOffsetMs >= record.expiresAtMs;
  const canDecide =
    !readOnly &&
    isPendingApproval &&
    !isExpired &&
    Boolean(record.approvalId) &&
    Boolean(record.turnId) &&
    Boolean(onApprove) &&
    Boolean(onDeny);
  const effectLabels = (
    record.effects.length > 0 ? record.effects : (["unknown"] as const)
  ).map((eff) => TOOL_EFFECT_LABELS[eff]);
  const decisionMethodLabel = formatExecutionDecisionMethod(
    record.decisionMethod,
  );
  const translatedReason = formatExecutionReason(record.reason);
  const isSuppressedMcpResult =
    record.status === "succeeded" && isSuppressedMcpResultReason(record.reason);
  const isMcpExecution = isMcpExecutionToolId(record.toolId);
  const workspaceDiffPreview =
    record.preview?.kind === "workspace_diff" ? record.preview : null;
  const programLaunchPreview =
    record.preview?.kind === "program_launch" ? record.preview : null;

  async function handleRecheckPreview() {
    if (rechecking) return;
    setRechecking(true);
    setRecheckError(null);
    try {
      const status = await getToolExecutionPreviewStatus(
        record.sessionId,
        record.executionId,
      );
      setPreviewStatus(status);
    } catch (err) {
      setRecheckError(
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : "重新核对文件版本失败，请稍后重试。",
      );
    } finally {
      setRechecking(false);
    }
  }

  return (
    <Collapsible.Root
      open={detailsOpen}
      onOpenChange={setDetailsOpen}
      data-testid={`inline-execution-card-${record.executionId}`}
      data-execution-status={record.status}
      className={`rounded-[var(--oa-r-card)] border px-3.5 py-2.5 text-oa-meta ${
        isPendingApproval || record.status === "unknown"
          ? "border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)]/50"
          : "border-[var(--oa-line-soft)] bg-[var(--oa-field)]"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {renderStatusIcon(record.status)}
          <span className="truncate text-oa-ctl font-medium text-[var(--oa-ink-1)]">
            {record.toolDisplayName}
          </span>
          <OaBadge
            tone={statusMeta.badgeTone}
            className="px-2 py-0 text-oa-micro font-normal"
          >
            {statusMeta.label}
          </OaBadge>
          {isSuppressedMcpResult ? (
            <OaBadge
              tone="neutral"
              className="px-2 py-0 text-oa-micro font-normal"
            >
              结果未转发
            </OaBadge>
          ) : null}
          {decisionMethodLabel && record.decisionMethod !== "pending" ? (
            <span className="text-oa-micro text-[var(--oa-ink-3)]">
              {decisionMethodLabel}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {countdown ? (
            <span
              data-testid={`inline-execution-countdown-${record.executionId}`}
              className="oa-tnum text-oa-micro text-[var(--oa-warn)]"
            >
              {countdown}
            </span>
          ) : null}
          <Collapsible.Trigger
            type="button"
            data-testid={`inline-execution-detail-toggle-${record.executionId}`}
            className="inline-flex items-center gap-0.5 text-oa-micro text-[var(--oa-ink-3)] transition-colors duration-[120ms] hover:text-[var(--oa-ink-1)]"
          >
            {detailsOpen ? (
              <ChevronDown className="size-3" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3" aria-hidden="true" />
            )}
            <span>{detailsOpen ? "收起详情" : "展开详情"}</span>
          </Collapsible.Trigger>
          {onInspect ? (
            <button
              type="button"
              data-testid={`inline-execution-inspect-${record.executionId}`}
              onClick={() => onInspect(record.executionId)}
              className="inline-flex items-center gap-0.5 text-oa-micro text-[var(--oa-ink-3)] transition-colors duration-[120ms] hover:text-[var(--oa-gold)]"
            >
              <span>台账</span>
              <ArrowUpRight className="size-3" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>

      {/* Concise sanitized summary always visible; full details remain collapsed by default */}
      {isPendingApproval ? (
        <div className="mt-1.5 space-y-1 text-oa-micro text-[var(--oa-ink-2)]">
          {record.targetSummary ? (
            <p className="break-words">
              <span className="text-[var(--oa-ink-3)]">操作目标：</span>
              {record.targetSummary}
            </p>
          ) : null}
          <p>
            <span className="text-[var(--oa-ink-3)]">实际影响：</span>
            {effectLabels.join(" / ")}
          </p>
          {translatedReason ? (
            <p className="text-[var(--oa-ink-3)]">{translatedReason}</p>
          ) : null}

          {record.reason === "branch_confirmation" && (workspaceDiffPreview || programLaunchPreview) ? (
            <div
              role="status"
              data-testid="approval-branch-disk-notice"
              className="mt-1.5 flex items-start gap-1.5 rounded-[var(--oa-r-in)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-2.5 py-1.5 text-[var(--oa-warn)]"
            >
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <span>
                当前位于历史分支：本机磁盘文件不会随对话分支切换自动回退，请确认下方候选差异后再批准写入。
              </span>
            </div>
          ) : null}

          {programLaunchPreview ? (
            <div
              data-testid="approval-program-preview"
              className="mt-2 space-y-1 rounded-[var(--oa-r-in)] border border-[var(--oa-line-soft)] bg-[var(--oa-canvas)] px-3 py-2 text-oa-micro"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-[var(--oa-ink-1)]">
                  指定程序：{programLaunchPreview.programName}
                </span>
                <OaBadge tone="neutral" className="px-1.5 py-0 text-oa-micro font-normal">
                  {programLaunchPreview.mode === "launch" ? "分离启动（发出请求不代表完成）" : "托管运行（等待退出）"}
                </OaBadge>
              </div>
              <p className="oa-tnum text-[var(--oa-ink-3)]">
                固定静态参数 {String(programLaunchPreview.argsCount)} 项 · 超时上限 {String(Math.round(programLaunchPreview.timeoutMs / 1000))} 秒（不含任何模型自定义参数）
              </p>
            </div>
          ) : null}

          {workspaceDiffPreview ? (
            <>
              <WorkspaceDiffPreviewBlock
                preview={workspaceDiffPreview}
                testId="approval-diff-preview"
              />
              {previewStatus?.conflictDetected ? (
                <div
                  role="alert"
                  data-testid="approval-diff-conflict-banner"
                  className="mt-1.5 flex items-start gap-1.5 rounded-[var(--oa-r-in)] border border-[var(--oa-danger)]/40 bg-[var(--oa-danger-soft)] px-2.5 py-1.5 text-[var(--oa-danger)]"
                >
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    目标文件自预览生成后已在磁盘上发生变化，当前候选差异已过期；继续批准将被服务端拒绝，请拒绝本次并让模型重新核对后生成新差异。
                  </span>
                </div>
              ) : previewStatus && !previewStatus.conflictDetected ? (
                <p
                  role="status"
                  data-testid="approval-diff-fresh-status"
                  className="mt-1 text-[var(--oa-ok)]"
                >
                  已重新核对：磁盘文件版本与预览一致，可确认差异后批准。
                </p>
              ) : null}
              {recheckError ? (
                <p role="alert" className="mt-1 text-[var(--oa-warn)]">
                  {recheckError}
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      ) : (
        <div className="mt-1.5 space-y-1 text-oa-micro text-[var(--oa-ink-2)]">
          {record.summary ? (
            <p
              data-testid={`inline-execution-summary-${record.executionId}`}
              className="break-words text-[var(--oa-ink-1)]"
            >
              <span className="text-[var(--oa-ink-3)]">执行摘要：</span>
              {record.summary}
            </p>
          ) : record.targetSummary ? (
            <p className="truncate text-[var(--oa-ink-2)]">
              <span className="text-[var(--oa-ink-3)]">操作目标：</span>
              {record.targetSummary}
            </p>
          ) : null}

          {!record.summary && translatedReason && record.status !== "unknown" ? (
            <p
              className={
                record.status === "failed"
                  ? "text-[var(--oa-warn)]"
                  : "text-[var(--oa-ink-3)]"
              }
            >
              {translatedReason}
            </p>
          ) : null}

          {record.status === "failed" && record.reason === "mcp_tool_error" ? (
            <p className="text-[var(--oa-warn)]">
              外部工具报告失败，未阻断当前对话。
            </p>
          ) : isSuppressedMcpResult ? (
            <p
              data-testid={`inline-execution-suppressed-${record.executionId}`}
              className="text-[var(--oa-ink-3)]"
            >
              该工具已执行完成，返回结果未转发给模型（请勿重复触发）。
            </p>
          ) : null}
        </div>
      )}

      {record.status === "approved" ? (
        <p className="mt-1.5 text-oa-micro text-[var(--oa-ink-3)]">
          已收到批准，正在等待服务端核验并启动执行…
        </p>
      ) : null}

      {record.status === "unknown" ? (
        <p className="mt-1.5 flex items-center gap-1.5 text-oa-micro text-[var(--oa-warn)]">
          <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
          <span>未能确认该操作是否已完成，请先核对外部状态，系统不会自动重放。</span>
        </p>
      ) : null}

      <Collapsible.Panel
        data-testid={`inline-execution-details-${record.executionId}`}
        className="mt-2.5 border-t border-[var(--oa-rule)] pt-2.5 text-oa-micro"
      >
        <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <dt className="text-[var(--oa-ink-3)]">操作目标</dt>
            <dd className="mt-0.5 break-words text-[var(--oa-ink-1)]">
              {record.targetSummary ?? "—"}
            </dd>
          </div>
          <div>
            <dt className="text-[var(--oa-ink-3)]">实际影响</dt>
            <dd className="mt-0.5 text-[var(--oa-ink-1)]">
              {effectLabels.join(" / ")}
            </dd>
          </div>
          <div>
            <dt className="text-[var(--oa-ink-3)]">审批模式与裁决</dt>
            <dd className="mt-0.5 text-[var(--oa-ink-1)]">
              {record.approvalMode
                ? getApprovalModeLabel(record.approvalMode)
                : "—"}
              {decisionMethodLabel ? ` · ${decisionMethodLabel}` : ""}
            </dd>
          </div>
          {translatedReason ? (
            <div className="sm:col-span-2">
              <dt className="text-[var(--oa-ink-3)]">状态说明</dt>
              <dd className="mt-0.5 text-[var(--oa-ink-1)]">
                {translatedReason}
              </dd>
            </div>
          ) : null}
          {record.summary ? (
            <div className="sm:col-span-2">
              <dt className="text-[var(--oa-ink-3)]">脱敏结果摘要</dt>
              <dd className="mt-0.5 break-words font-mono text-[var(--oa-ink-1)]">
                {record.summary}
              </dd>
            </div>
          ) : null}
        </dl>
        {!isPendingApproval && workspaceDiffPreview ? (
          <WorkspaceDiffPreviewBlock
            preview={workspaceDiffPreview}
            testId={`execution-diff-details-${record.executionId}`}
          />
        ) : null}
        {isMcpExecution ? (
          <p className="mt-2 text-[var(--oa-ink-3)]">
            仅展示服务端脱敏摘要，不保存或回显外部工具原始参数正文与原始返回体。
          </p>
        ) : null}
      </Collapsible.Panel>

      {canDecide ? (
        <div className="mt-2.5 flex flex-wrap items-center justify-end gap-2">
          {workspaceDiffPreview ? (
            <OaButton
              variant="secondary"
              size="sm"
              disabled={busy || rechecking}
              data-testid="approval-recheck-conflict-btn"
              onClick={() => {
                void handleRecheckPreview();
              }}
            >
              <RefreshCw
                className={`size-3 ${rechecking ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              <span>{rechecking ? "核对中…" : "重新核对差异"}</span>
            </OaButton>
          ) : null}
          <OaButton
            variant="ghost"
            size="sm"
            disabled={busy}
            data-testid={`inline-approval-deny-${record.executionId}`}
            onClick={() => {
              void onDeny?.(record);
            }}
          >
            拒绝
          </OaButton>
          <OaButton
            variant="primary"
            size="sm"
            disabled={busy}
            data-testid={`inline-approval-approve-${record.executionId}`}
            onClick={() => {
              void onApprove?.(record);
            }}
          >
            {busy ? "提交中…" : "允许本次"}
          </OaButton>
        </div>
      ) : null}
    </Collapsible.Root>
  );
}

export interface TurnExecutionListProps {
  readonly executions: readonly StreamExecutionRecord[];
  readonly serverOffsetMs: number;
  readonly busyExecutionIds?: ReadonlySet<string>;
  readonly readOnly?: boolean;
  readonly onApproveExecution?: (
    record: StreamExecutionRecord,
  ) => void | Promise<void>;
  readonly onDenyExecution?: (
    record: StreamExecutionRecord,
  ) => void | Promise<void>;
  readonly onInspectExecution?: (executionId: string) => void;
}

/**
 * Pure compositional container rendering ordered execution/approval cards for a turn.
 * Renders nothing when no execution records exist for the turn.
 */
export function TurnExecutionList({
  executions,
  serverOffsetMs,
  busyExecutionIds,
  readOnly = false,
  onApproveExecution,
  onDenyExecution,
  onInspectExecution,
}: TurnExecutionListProps) {
  if (executions.length === 0) {
    return null;
  }
  return (
    <div
      data-testid="turn-execution-list"
      className="mb-2.5 space-y-2"
      aria-label="操作与审批记录"
    >
      {executions.map((record) => (
        <InlineApprovalCard
          key={record.executionId}
          record={record}
          serverOffsetMs={serverOffsetMs}
          busy={busyExecutionIds?.has(record.executionId) ?? false}
          readOnly={readOnly}
          onApprove={onApproveExecution}
          onDeny={onDenyExecution}
          onInspect={onInspectExecution}
        />
      ))}
    </div>
  );
}

export interface SessionRecoveredExecutionsStripProps {
  readonly sessionId: string | null;
  readonly liveExecutionIds: ReadonlySet<string>;
  readonly serverOffsetMs: number;
  readonly busyExecutionIds?: ReadonlySet<string>;
  readonly onApproveExecution?: (
    record: StreamExecutionRecord,
  ) => void | Promise<void>;
  readonly onDenyExecution?: (
    record: StreamExecutionRecord,
  ) => void | Promise<void>;
  readonly onOpenWorkbenchRecords?: () => void;
  readonly onOpenHistory?: (executionId?: string) => void;
}

const MAX_INLINE_RECOVERED_CARDS = 3;

/**
 * Attention-only inline recovery strip displayed inside `ChatStage`.
 * Completed, cancelled, denied, and failed historical operations live in the
 * right workbench Records tab (UI Issue #3) and Studio Execution History, while
 * actively recovered `pending_approval` and `unknown` outcomes remain
 * immediately discoverable and actionable inline even when the workbench is closed.
 */
export function SessionRecoveredExecutionsStrip({
  sessionId,
  liveExecutionIds,
  serverOffsetMs,
  busyExecutionIds,
  onApproveExecution,
  onDenyExecution,
  onOpenWorkbenchRecords,
  onOpenHistory,
}: SessionRecoveredExecutionsStripProps) {
  const [refreshing, setRefreshing] = useState(false);
  const ledgerQuery = useSessionToolExecutions(sessionId, {
    enabled: Boolean(sessionId),
    limit: 20,
  });

  const { visibleRecords, attentionCount } = useMemo(() => {
    const attention = ledgerQuery.items.filter(
      (item) =>
        !liveExecutionIds.has(item.executionId) &&
        (item.status === "pending_approval" || item.status === "unknown"),
    );
    if (attention.length === 0) {
      return {
        visibleRecords: EMPTY_STREAM_RECORDS,
        attentionCount: 0,
      };
    }
    const prioritized = [
      ...attention.filter((item) => item.status === "pending_approval"),
      ...attention.filter((item) => item.status === "unknown"),
    ];
    return {
      visibleRecords: prioritized
        .slice(0, MAX_INLINE_RECOVERED_CARDS)
        .map(toolExecutionToStreamRecord),
      attentionCount: attention.length,
    };
  }, [ledgerQuery.items, liveExecutionIds]);

  if (!sessionId || visibleRecords.length === 0) {
    return null;
  }

  return (
    <section
      data-testid="session-execution-ledger-strip"
      aria-label="本会话待处理操作"
      className="mt-2 grid grid-cols-[28px_minmax(0,1fr)] gap-x-4 pb-4"
    >
      <div
        className="relative flex justify-center pt-[6px]"
        aria-hidden="true"
      >
        <span className="relative z-[var(--oa-z-base)] size-[7px] rounded-full bg-[var(--oa-warn)] ring-[3px] ring-[var(--oa-canvas)]" />
      </div>

      <div className="min-w-0 space-y-2 border-t border-[var(--oa-rule)] pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-oa-meta text-[var(--oa-ink-2)]">
            <History
              className="size-3.5 text-[var(--oa-warn)]"
              aria-hidden="true"
            />
            <span>待处理操作</span>
            <span className="oa-tnum text-oa-micro text-[var(--oa-ink-3)]">
              · {String(attentionCount)} 条
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              data-testid="recovered-executions-refresh-btn"
              disabled={refreshing}
              onClick={async () => {
                setRefreshing(true);
                try {
                  await ledgerQuery.refetch();
                } finally {
                  setRefreshing(false);
                }
              }}
              className="inline-flex h-7 items-center gap-1 rounded-[var(--oa-r-in)] px-2 text-oa-micro text-[var(--oa-ink-3)] transition-colors duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <RefreshCw
                className={`size-3 ${refreshing ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              <span>刷新</span>
            </button>
            {onOpenWorkbenchRecords ? (
              <button
                type="button"
                data-testid="recovered-executions-open-workbench-btn"
                onClick={onOpenWorkbenchRecords}
                className="inline-flex h-7 items-center gap-1 rounded-[var(--oa-r-in)] px-2 text-oa-micro text-[var(--oa-ink-2)] transition-colors duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-gold)]"
              >
                <span>记录页</span>
              </button>
            ) : null}
            {onOpenHistory ? (
              <button
                type="button"
                data-testid="recovered-executions-open-history-btn"
                onClick={() => onOpenHistory()}
                className="inline-flex h-7 items-center gap-1 rounded-[var(--oa-r-in)] px-2 text-oa-micro text-[var(--oa-ink-2)] transition-colors duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-gold)]"
              >
                <span>完整台账</span>
                <ArrowUpRight className="size-3" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>

        <div className="space-y-2">
          {visibleRecords.map((record) => {
            const isServerLivePending = record.status === "pending_approval";
            return (
              <InlineApprovalCard
                key={record.executionId}
                record={record}
                serverOffsetMs={serverOffsetMs}
                busy={busyExecutionIds?.has(record.executionId) ?? false}
                readOnly={!isServerLivePending}
                onApprove={isServerLivePending ? onApproveExecution : undefined}
                onDeny={isServerLivePending ? onDenyExecution : undefined}
                onInspect={onOpenHistory}
              />
            );
          })}
        </div>
      </div>
    </section>
  );
}

const EMPTY_STREAM_RECORDS: readonly StreamExecutionRecord[] = [];
