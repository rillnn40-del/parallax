import { AlertDialog } from "@base-ui/react/alert-dialog";
import type { ToolPolicyResponse } from "@parallax/shared";
import { AlertTriangle, Layers, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { MCP_DATA_NOTICE } from "../../mcp/mcpPresentation.ts";
import { DelayedSkeleton, OaButton } from "../../shared/Primitives.tsx";
import {
  type ToolDisplayRow,
  isMcpToolDefinition,
} from "../../tools/toolPresentation.ts";
import {
  buildSessionBackfillGrantsInput,
  useApplyMcpGrants,
} from "../../tools/useMcpGrants.ts";
import { useGlobalToolPolicy } from "../../tools/useTools.ts";

export interface SessionMcpQuickEnableDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly sessionId: string | null;
  readonly sessionPolicy: ToolPolicyResponse | undefined;
  readonly row: ToolDisplayRow | null;
  readonly onReloadSessionPolicies: () => Promise<void>;
}

export function SessionMcpQuickEnableDialog({
  open,
  onOpenChange,
  sessionId,
  sessionPolicy,
  row,
  onReloadSessionPolicies,
}: SessionMcpQuickEnableDialogProps) {
  const globalPolicyQuery = useGlobalToolPolicy({ enabled: open });
  const grants = useApplyMcpGrants();

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isConflictError, setIsConflictError] = useState(false);
  const [reloading, setReloading] = useState(false);

  const targetToolId = row?.definition.toolId ?? null;
  useEffect(() => {
    if (open) {
      setErrorMessage(null);
      setIsConflictError(false);
    }
  }, [open, sessionId, targetToolId]);

  if (!row || !isMcpToolDefinition(row.definition) || !sessionId) {
    return null;
  }

  const definition = row.definition;
  const globalPolicy = globalPolicyQuery.data ?? null;
  const isLoading = !globalPolicy && globalPolicyQuery.isPending;
  const loadError = !globalPolicy && globalPolicyQuery.isError;
  // The preview and the write use exactly the same scope selection.
  const payload = sessionPolicy && globalPolicy && definition.status === "ready"
    ? buildSessionBackfillGrantsInput(definition, sessionPolicy, globalPolicy, sessionId)
    : null;
  const canSubmit = !!payload && !grants.isSubmitting && !reloading;

  const handleReloadAll = async () => {
    setReloading(true);
    setErrorMessage(null);
    setIsConflictError(false);
    try {
      await Promise.all([
        onReloadSessionPolicies(),
        globalPolicyQuery.refetch(),
      ]);
    } finally {
      setReloading(false);
    }
  };

  const handleConfirm = async () => {
    if (!canSubmit || !payload) return;
    setErrorMessage(null);
    setIsConflictError(false);

    const outcome = await grants.submit(payload, {
      successMessage: `已为当前对话开启「${row.cleanDisplayName}」`,
    });

    if (outcome.ok) {
      onOpenChange(false);
      return;
    }
    setIsConflictError(Boolean(outcome.isConflict));
    setErrorMessage(outcome.message ?? "授权补齐未生效，请刷新后重试。");
  };

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && grants.isSubmitting) {
          return;
        }
        onOpenChange(nextOpen);
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="oa-dialog-backdrop fixed inset-0 z-[var(--oa-z-dialog)] bg-[var(--oa-scrim)]" />
        <AlertDialog.Popup
          data-testid="session-mcp-quick-enable-dialog"
          className="oa-dialog-popup fixed top-1/2 left-1/2 z-[var(--oa-z-dialog)] max-h-[85vh] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[var(--oa-r-panel)] border border-[var(--oa-line)] bg-[var(--oa-lift)] p-5 text-[var(--oa-ink-1)] shadow-[var(--oa-shadow-float)] focus:outline-none focus-visible:outline-none"
        >
          <div className="flex items-start gap-2.5">
            <Layers
              className="mt-0.5 size-5 shrink-0 text-[var(--oa-gold)]"
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <AlertDialog.Title className="text-oa-lead font-medium text-[var(--oa-ink-1)]">
                补齐工具授权并启用
              </AlertDialog.Title>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-oa-meta text-[var(--oa-ink-3)]">
                <span className="font-mono font-medium text-[var(--oa-ink-2)]">
                  {row.cleanDisplayName}
                </span>
                {row.serviceLabel ? (
                  <>
                    <span aria-hidden="true" className="text-[var(--oa-ink-4)]">
                      ·
                    </span>
                    <span>{row.serviceLabel}</span>
                  </>
                ) : null}
              </div>
            </div>
          </div>

          {errorMessage ? (
            <div
              role="alert"
              data-testid="quick-enable-dialog-error"
              className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-3 py-2.5 text-oa-meta leading-relaxed text-[var(--oa-warn)]"
            >
              <span className="flex min-w-0 flex-1 items-start gap-2">
                <AlertTriangle
                  className="mt-0.5 size-4 shrink-0"
                  aria-hidden="true"
                />
                <span>{errorMessage}</span>
              </span>
              {isConflictError ? (
                <OaButton
                  variant="secondary"
                  size="sm"
                  data-testid="quick-enable-reload-btn"
                  disabled={reloading}
                  onClick={() => {
                    void handleReloadAll();
                  }}
                >
                  <RefreshCw
                    className={`size-3 ${reloading ? "animate-spin" : ""}`}
                    aria-hidden="true"
                  />
                  <span>刷新核对</span>
                </OaButton>
              ) : null}
            </div>
          ) : null}

          <AlertDialog.Description className="mt-3 text-oa-ctl leading-relaxed text-[var(--oa-ink-2)]">
            确认后将开启下列工具，不会修改当前对话的审批模式。
          </AlertDialog.Description>

          {isLoading ? (
            <div className="mt-4 space-y-2" aria-label="正在核对各层级权限">
              <DelayedSkeleton className="h-12 w-full" />
              <DelayedSkeleton className="h-12 w-full" />
            </div>
          ) : loadError ? (
            <div className="mt-4 rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] p-4 text-center">
              <p className="text-oa-meta text-[var(--oa-ink-2)]">
                加载上级权限状态失败，请重试。
              </p>
              <div className="mt-3">
                <OaButton
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    void handleReloadAll();
                  }}
                >
                  重试
                </OaButton>
              </div>
            </div>
          ) : (
            <div className="mt-4 space-y-3">
              <div
                data-testid="quick-enable-scope-summary"
                className="rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] p-3.5 text-oa-meta"
              >
                <p className="text-oa-micro text-[var(--oa-ink-3)]">
                  本次将同步更新的授权范围
                </p>
                <ul className="mt-2 space-y-1.5 text-oa-meta text-[var(--oa-ink-1)]">
                  {payload?.global ? (
                    <li data-testid="quick-enable-scope-global">
                      · 全局工具清单：开启「{row.cleanDisplayName}」
                    </li>
                  ) : null}
                  <li data-testid="quick-enable-scope-session">
                    · 当前对话：开启「{row.cleanDisplayName}」
                  </li>
                </ul>
                <p className="mt-2 text-oa-micro text-[var(--oa-ink-3)]">{MCP_DATA_NOTICE}</p>
              </div>
            </div>
          )}

          <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
            <AlertDialog.Close
              render={
                <OaButton
                  variant="ghost"
                  size="md"
                  disabled={grants.isSubmitting}
                >
                  取消
                </OaButton>
              }
            />
            <OaButton
              variant="primary"
              size="md"
              data-testid="quick-enable-confirm-btn"
              disabled={!canSubmit}
              onClick={() => {
                void handleConfirm();
              }}
            >
              {grants.isSubmitting ? "应用中…" : "补齐授权并启用"}
            </OaButton>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
