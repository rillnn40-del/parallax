import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Popover } from "@base-ui/react/popover";
import type { ApprovalMode, AssistantProfile } from "@parallax/shared";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  GitBranch,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActionTooltip } from "../../shared/ActionTooltip.tsx";
import { useAppToast } from "../../shared/AppToastProvider.tsx";
import { DelayedSkeleton, OaButton } from "../../shared/Primitives.tsx";
import {
  APPROVAL_MODE_OPTIONS,
  buildAuthorizedActionScopeSummary,
  getApprovalModeDescription,
  getApprovalModeLabel,
} from "../../tools/approvalModePresentation.ts";
import { flattenCatalogTools } from "../../tools/toolPresentation.ts";
import {
  useSessionApprovalMode,
  useSessionToolPolicy,
  useToolCatalog,
} from "../../tools/useTools.ts";

function renderModeIcon(mode: ApprovalMode, className = "size-3") {
  if (mode === "auto") {
    return <ShieldAlert className={className} aria-hidden="true" />;
  }
  if (mode === "smart") {
    return <Shield className={className} aria-hidden="true" />;
  }
  return <ShieldCheck className={className} aria-hidden="true" />;
}

export interface SessionApprovalModeMenuProps {
  readonly sessionId: string | null;
  readonly assistantProfile?: AssistantProfile;
  readonly onOpenTools?: () => void;
}

/**
 * Composer approval mode popover separated from `SessionToolsMenu` and
 * `InlineApprovalCard`. Displays the three server-persisted session approval
 * modes without adding per-tool approval overrides, and requires explicit
 * multi-point confirmation before entering "完全访问".
 */
export function SessionApprovalModeMenu({
  sessionId,
  assistantProfile = "rp",
  onOpenTools,
}: SessionApprovalModeMenuProps) {
  const toast = useAppToast();
  const [open, setOpen] = useState(false);
  const [autoDialogOpen, setAutoDialogOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const policyQuery = useSessionToolPolicy(sessionId, {
    enabled: Boolean(sessionId),
  });
  const catalogQuery = useToolCatalog({
    enabled: Boolean(sessionId) && (open || autoDialogOpen),
  });
  const modeActions = useSessionApprovalMode(sessionId);

  const policy = policyQuery.policy;
  const approvalMode = policyQuery.approvalMode;
  const branchConfirmationRequired = policyQuery.branchConfirmationRequired;
  const catalog = useMemo(
    () => flattenCatalogTools(catalogQuery.data),
    [catalogQuery.data],
  );

  // Never keep a stale confirmation dialog or popover bound across session switches.
  useEffect(() => {
    setAutoDialogOpen(false);
    setOpen(false);
  }, [sessionId]);

  const reloadPolicy = useCallback(async () => {
    if (!sessionId) {
      return;
    }
    setRefreshing(true);
    try {
      await Promise.all([
        policyQuery.refetch(),
        open || autoDialogOpen ? catalogQuery.refetch() : Promise.resolve(),
      ]);
      modeActions.clearConflict();
    } finally {
      setRefreshing(false);
    }
  }, [autoDialogOpen, catalogQuery, modeActions, open, policyQuery, sessionId]);

  const scopeSummary = useMemo(
    () => buildAuthorizedActionScopeSummary(catalog, policy),
    [catalog, policy],
  );

  const handleSelectMode = async (nextMode: ApprovalMode) => {
    if (!policy || modeActions.isUpdating) {
      return;
    }
    if (nextMode === approvalMode) {
      setOpen(false);
      return;
    }
    if (nextMode === "auto") {
      modeActions.clearConflict();
      setOpen(false);
      setAutoDialogOpen(true);
      return;
    }
    const outcome = await modeActions.setApprovalMode({
      expectedVersion: policy.version,
      approvalMode: nextMode,
    });
    if (outcome.ok) {
      setOpen(false);
      toast.success(`已切换为「${getApprovalModeLabel(nextMode)}」`);
    }
  };

  const handleConfirmAutoMode = async () => {
    if (!policy || modeActions.isUpdating) {
      return;
    }
    const outcome = await modeActions.setApprovalMode({
      expectedVersion: policy.version,
      approvalMode: "auto",
      confirmAuto: true,
    });
    if (outcome.ok) {
      setAutoDialogOpen(false);
      toast.success(
        "已开启「完全访问」",
        "已授权范围内的行动将自动执行，可随时在审批菜单切回「请求批准」",
      );
      return;
    }
    if (outcome.isConflict) {
      if (outcome.refreshedPolicy?.approvalMode === "auto") {
        modeActions.clearConflict();
        setAutoDialogOpen(false);
        toast.info("已同步最新状态", "当前会话已处于「完全访问」模式");
      } else {
        void catalogQuery.refetch();
      }
    }
  };

  const currentLabel = getApprovalModeLabel(approvalMode);
  const isInitialLoading = open && !policy && policyQuery.isPending;
  const isError = open && !policy && policyQuery.isError;
  const errorMessage =
    policyQuery.error instanceof Error ? policyQuery.error.message : undefined;

  return (
    <>
      <Popover.Root
        modal={false}
        open={open}
        onOpenChange={(nextOpen) => {
          if (!sessionId && nextOpen) {
            return;
          }
          setOpen(nextOpen);
        }}
      >
        <Popover.Trigger
          type="button"
          disabled={!sessionId}
          data-testid="composer-approval-mode-btn"
          data-approval-mode={approvalMode}
          title={
            approvalMode === "auto"
              ? `完全访问已开启：已授权范围内的行动将自动执行（重启后保留）${
                  branchConfirmationRequired
                    ? " · 切回旧分支后首次现实改动仍须人工确认"
                    : ""
                }`
              : undefined
          }
          aria-label={`当前审批模式：${currentLabel}${
            approvalMode === "auto" && branchConfirmationRequired
              ? "（切回旧分支后首次现实改动仍须人工确认）"
              : ""
          }`}
          className={`inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-oa-meta transition-[background-color,border-color,color] duration-[140ms] disabled:cursor-not-allowed disabled:opacity-40 ${
            approvalMode === "auto"
              ? "border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] font-medium text-[var(--oa-warn)]"
              : open || approvalMode === "smart"
                ? "bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
                : "text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
          }`}
        >
          {renderModeIcon(approvalMode, "size-3")}
          <span>{currentLabel}</span>
        </Popover.Trigger>

        <Popover.Portal>
          <Popover.Positioner
            side="top"
            align="start"
            sideOffset={8}
            className="z-[var(--oa-z-popover)] w-[min(22.5rem,calc(100vw-2rem))]"
          >
            <Popover.Popup
              data-testid="session-approval-mode-popover"
              className="oa-menu-popup max-h-[min(70vh,28rem)] overflow-y-auto rounded-[var(--oa-r-panel)] border border-[var(--oa-line)] bg-[var(--oa-lift)] p-3.5 text-[var(--oa-ink-1)] shadow-[var(--oa-shadow-float)] focus:outline-none"
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <Popover.Title className="text-oa-ctl font-medium text-[var(--oa-ink-1)]">
                  本会话审批模式
                </Popover.Title>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    data-testid="approval-mode-refresh-btn"
                    aria-label="刷新本会话审批模式"
                    disabled={refreshing}
                    onClick={() => {
                      void reloadPolicy();
                    }}
                    className="inline-flex h-7 items-center gap-1 rounded-[var(--oa-r-in)] px-2 text-oa-micro text-[var(--oa-ink-3)] transition-colors duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <RefreshCw
                      className={`size-3 ${refreshing ? "animate-spin" : ""}`}
                      aria-hidden="true"
                    />
                    <span>刷新</span>
                  </button>
                  {onOpenTools ? (
                    <button
                      type="button"
                      data-testid="approval-mode-open-tools-btn"
                      onClick={() => {
                        setOpen(false);
                        onOpenTools();
                      }}
                      className="inline-flex h-7 items-center gap-1 rounded-[var(--oa-r-in)] px-2 text-oa-micro text-[var(--oa-ink-2)] transition-colors duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-gold)]"
                    >
                      <span>工具权限</span>
                      <ArrowUpRight className="size-3" aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
              </div>

              <p className="mb-3 text-oa-micro leading-relaxed text-[var(--oa-ink-3)]">
                按当前会话保存，仅决定已授权行动的询问方式；切换模式不会自动开启或扩大工具权限。
              </p>

              {branchConfirmationRequired ? (
                <div
                  data-testid="approval-branch-confirmation-notice"
                  className="mb-3 flex items-start gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-3 py-2 text-oa-micro leading-relaxed text-[var(--oa-warn)]"
                >
                  <GitBranch
                    className="mt-0.5 size-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span>
                    当前位于回退或切换后的旧分支：首次可能产生现实影响的行动仍须人工确认，刷新或切换审批模式不会清除此保护。
                  </span>
                </div>
              ) : null}

              {modeActions.conflictMessage ? (
                <div
                  role="alert"
                  data-testid="approval-mode-conflict-bar"
                  className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-3 py-2 text-oa-micro text-[var(--oa-warn)]"
                >
                  <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
                    <AlertTriangle
                      className="size-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span>{modeActions.conflictMessage}</span>
                  </span>
                  <OaButton
                    variant="secondary"
                    size="sm"
                    data-testid="approval-mode-conflict-reload-btn"
                    onClick={() => {
                      void reloadPolicy();
                    }}
                  >
                    刷新策略
                  </OaButton>
                </div>
              ) : null}

              {isInitialLoading ? (
                <div
                  className="space-y-2 py-1"
                  aria-label="正在加载审批模式"
                >
                  <DelayedSkeleton className="h-12 w-full" />
                  <DelayedSkeleton className="h-12 w-full" />
                  <DelayedSkeleton className="h-12 w-full" />
                </div>
              ) : isError ? (
                <div className="py-5 text-center">
                  <p className="text-oa-meta text-[var(--oa-ink-2)]">
                    加载审批模式失败
                  </p>
                  {errorMessage ? (
                    <p className="mt-1 text-oa-micro text-[var(--oa-ink-3)]">
                      {errorMessage}
                    </p>
                  ) : null}
                  <div className="mt-3">
                    <OaButton
                      variant="secondary"
                      size="sm"
                      data-testid="approval-mode-retry-btn"
                      onClick={() => {
                        void reloadPolicy();
                      }}
                    >
                      重试
                    </OaButton>
                  </div>
                </div>
              ) : (
                <div
                  role="radiogroup"
                  aria-label="审批模式"
                  className="space-y-1.5"
                >
                  {APPROVAL_MODE_OPTIONS.map((opt) => {
                    const selected = approvalMode === opt.mode;
                    const disabled = !policy || modeActions.isUpdating;
                    const disabledReason = !policy
                      ? "正在读取本会话策略，请稍候"
                      : modeActions.isUpdating
                        ? "正在保存审批模式…"
                        : undefined;
                    const description = getApprovalModeDescription(
                      opt.mode,
                      assistantProfile,
                    );
                    return (
                      <ActionTooltip
                        key={opt.mode}
                        role="radio"
                        aria-checked={selected}
                        disabled={disabled}
                        disabledReason={disabledReason}
                        data-testid={`approval-mode-option-${opt.mode}`}
                        onClick={() => {
                          void handleSelectMode(opt.mode);
                        }}
                        className={`flex w-full items-start justify-between gap-2.5 rounded-[var(--oa-r-card)] border px-3 py-2.5 text-left transition-[background-color,border-color,color,opacity] duration-[120ms] disabled:cursor-not-allowed disabled:opacity-45 aria-disabled:cursor-not-allowed aria-disabled:opacity-45 ${
                          selected
                            ? opt.mode === "auto"
                              ? "border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)]"
                              : "border-[var(--oa-gold-line)] bg-[var(--oa-gold-soft)]"
                            : "border-transparent bg-[var(--oa-field)] hover:border-[var(--oa-line)] hover:bg-[var(--oa-fill)]"
                        }`}
                      >
                        <span className="min-w-0 flex-1 space-y-0.5">
                          <span className="flex items-center gap-1.5 text-oa-ctl font-medium text-[var(--oa-ink-1)]">
                            <span
                              className={
                                opt.mode === "auto" && selected
                                  ? "text-[var(--oa-warn)]"
                                  : selected
                                    ? "text-[var(--oa-gold)]"
                                    : "text-[var(--oa-ink-3)]"
                              }
                            >
                              {renderModeIcon(opt.mode, "size-3.5")}
                            </span>
                            <span>{opt.label}</span>
                            {opt.mode === "ask" ? (
                              <span className="text-oa-micro font-normal text-[var(--oa-ink-3)]">
                                默认
                              </span>
                            ) : null}
                          </span>
                          <span className="block text-oa-micro leading-relaxed text-[var(--oa-ink-2)]">
                            {description}
                          </span>
                        </span>
                        <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
                          {selected ? (
                            <Check
                              className={`size-4 ${
                                opt.mode === "auto"
                                  ? "text-[var(--oa-warn)]"
                                  : "text-[var(--oa-gold)]"
                              }`}
                              aria-hidden="true"
                            />
                          ) : null}
                        </span>
                      </ActionTooltip>
                    );
                  })}
                </div>
              )}

              <p className="mt-3 border-t border-[var(--oa-rule)] pt-2 text-oa-micro text-[var(--oa-ink-3)]">
                新建对话、分叉与轮回均会重置为「请求批准」。
              </p>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>

      {/* Explicit multi-point confirmation before entering "完全访问" */}
      <AlertDialog.Root
        open={autoDialogOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !modeActions.isUpdating) {
            setAutoDialogOpen(false);
          }
        }}
      >
        <AlertDialog.Portal>
          <AlertDialog.Backdrop className="oa-dialog-backdrop fixed inset-0 z-[var(--oa-z-dialog)] bg-[var(--oa-scrim)]" />
          <AlertDialog.Popup
            data-testid="confirm-auto-mode-dialog"
            className="oa-dialog-popup fixed top-1/2 left-1/2 z-[var(--oa-z-dialog)] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 rounded-[var(--oa-r-panel)] border border-[var(--oa-warn-line)] bg-[var(--oa-lift)] p-5 text-[var(--oa-ink-1)] shadow-[var(--oa-shadow-float)] focus:outline-none focus-visible:outline-none"
          >
            <div className="flex items-center gap-2">
              <ShieldAlert
                className="size-5 shrink-0 text-[var(--oa-warn)]"
                aria-hidden="true"
              />
              <AlertDialog.Title className="text-oa-lead font-semibold text-[var(--oa-ink-1)]">
                确认切入「完全访问」？
              </AlertDialog.Title>
            </div>

            <AlertDialog.Description className="mt-2 text-oa-ctl leading-relaxed text-[var(--oa-ink-2)]">
              开启后，本会话将在已授权范围内自动执行行动工具而不再逐次询问。请确认以下四项影响：
            </AlertDialog.Description>

            <ul className="mt-3 space-y-2 rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] p-3 text-oa-meta leading-relaxed text-[var(--oa-ink-2)]">
              <li>
                <span className="font-medium text-[var(--oa-ink-1)]">
                  授权范围：
                </span>
                {scopeSummary.summaryText}
              </li>
              <li>
                <span className="font-medium text-[var(--oa-ink-1)]">
                  会话持久性：
                </span>
                仅按当前会话保存，重启应用后仍会保持；新建、分叉与轮回均重置为「请求批准」。
              </li>
              <li>
                <span className="font-medium text-[var(--oa-ink-1)]">
                  可能产生的费用：
                </span>
                已授权的外部或可计费接口将自动调用，不再逐次确认。
              </li>
              <li>
                <span className="font-medium text-[var(--oa-ink-1)]">
                  现实影响：
                </span>
                已授权操作会自动执行且无法随消息回滚；切回旧分支后的首次现实副作用及服务信任变更仍需人工确认。
              </li>
            </ul>

            {modeActions.conflictMessage ? (
              <div
                role="alert"
                data-testid="confirm-auto-conflict-bar"
                className="mt-3 flex items-start gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-3 py-2 text-oa-micro leading-relaxed text-[var(--oa-warn)]"
              >
                <AlertTriangle
                  className="mt-0.5 size-3.5 shrink-0"
                  aria-hidden="true"
                />
                <span>{modeActions.conflictMessage}</span>
              </div>
            ) : null}

            <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
              <AlertDialog.Close
                render={
                  <OaButton
                    variant="ghost"
                    size="md"
                    data-testid="confirm-auto-cancel-btn"
                    disabled={modeActions.isUpdating}
                  >
                    取消
                  </OaButton>
                }
              />
              <OaButton
                variant="primary"
                size="md"
                data-testid="confirm-auto-submit-btn"
                disabled={!policy || modeActions.isUpdating}
                onClick={() => {
                  void handleConfirmAutoMode();
                }}
              >
                {modeActions.isUpdating ? "开启中…" : "确认开启完全访问"}
              </OaButton>
            </div>
          </AlertDialog.Popup>
        </AlertDialog.Portal>
      </AlertDialog.Root>
    </>
  );
}
