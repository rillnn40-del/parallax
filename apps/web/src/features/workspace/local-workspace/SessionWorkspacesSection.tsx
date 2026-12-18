import type { SessionWorkspaceChoice } from "@parallax/shared";
import { AlertTriangle, ArrowUpRight, FolderOpen } from "lucide-react";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import { OaButton } from "../shared/Primitives.tsx";
import {
  useSessionWorkspaceMutations,
  useSessionWorkspaces,
} from "./useWorkspaces.ts";
import { resolveSessionWorkspaceStatus } from "./workspacePresentation.ts";

const WORKSPACE_CHOICE_OPTIONS: ReadonlyArray<{
  readonly value: SessionWorkspaceChoice;
  readonly label: string;
}> = [
  { value: "inherit", label: "继承" },
  { value: "enabled", label: "开启" },
  { value: "disabled", label: "关闭" },
];

export interface SessionWorkspacesSectionProps {
  readonly sessionId: string | null;
  readonly enabled: boolean;
  readonly isStreaming: boolean;
  readonly embedded?: boolean;
  readonly onOpenWorkspaces: () => void;
}

/**
 * Session-level workspace scope section (rendered inside `SessionWorkspacePopover`).
 * Shows only workspace aliases and effective session scope (never host absolute
 * paths), and invalidates stale citations/approvals immediately upon revocation.
 */
export function SessionWorkspacesSection({
  sessionId,
  enabled,
  isStreaming,
  embedded = false,
  onOpenWorkspaces,
}: SessionWorkspacesSectionProps) {
  const query = useSessionWorkspaces(sessionId, { enabled });
  const actions = useSessionWorkspaceMutations(sessionId);
  const data = query.data;
  const workspaces = query.workspaces;

  return (
    <section
      aria-label="本会话授权工作区"
      data-testid="session-workspaces-section"
      className={
        embedded
          ? "space-y-2"
          : "mt-3 space-y-2 border-t border-[var(--oa-rule)] pt-3"
      }
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <FolderOpen
            className="size-3.5 shrink-0 text-[var(--oa-gold)]"
            aria-hidden="true"
          />
          <span className="text-oa-ctl font-medium text-[var(--oa-ink-1)]">
            授权工作区
          </span>
          {query.activeWorkspaces.length > 0 ? (
            <span className="oa-tnum font-mono text-oa-micro text-[var(--oa-gold)]">
              {String(query.activeWorkspaces.length)} 项生效
            </span>
          ) : null}
        </div>
        <button
          type="button"
          data-testid="session-workspaces-manage-btn"
          onClick={onOpenWorkspaces}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[var(--oa-r-in)] px-2 text-oa-micro whitespace-nowrap text-[var(--oa-ink-2)] transition-colors duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-gold)]"
        >
          <span>管理工作区</span>
          <ArrowUpRight className="size-3" aria-hidden="true" />
        </button>
      </div>

      {actions.conflictMessage ? (
        <div
          role="alert"
          data-testid="session-workspaces-conflict-bar"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-2.5 py-2 text-oa-micro text-[var(--oa-warn)]"
        >
          <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
            <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{actions.conflictMessage}</span>
          </span>
          <OaButton
            variant="secondary"
            size="sm"
            data-testid="session-workspaces-conflict-reload-btn"
            onClick={() => {
              void query.refetch().then((result) => {
                if (result.isSuccess && result.data.sessionId === sessionId) actions.clearConflict(sessionId);
              });
            }}
          >
            刷新
          </OaButton>
        </div>
      ) : null}

      {data?.forkOptIn && workspaces.length > 0 ? (
        <p className="text-oa-micro text-[var(--oa-ink-3)]">
          分叉会话默认关闭工作区授权，可按需在本会话单独开启。
        </p>
      ) : null}

      {!data && query.isPending ? (
        <p role="status" className="text-oa-micro text-[var(--oa-ink-3)]">正在加载工作区…</p>
      ) : !data ? (
        <div role="alert" className="flex items-center justify-between gap-2 text-oa-micro text-[var(--oa-warn)]">
          无法加载会话授权。
          <OaButton variant="secondary" size="sm" onClick={() => void query.refetch()}>重试</OaButton>
        </div>
      ) : workspaces.length === 0 ? (
        <p className="text-oa-micro text-[var(--oa-ink-3)]">
          尚未登记本机工作区，可在工具中心登记受控目录。
        </p>
      ) : (
        <ul
          aria-label="本会话工作区范围"
          className="space-y-1.5"
        >
          {workspaces.map((ws) => {
            const status = resolveSessionWorkspaceStatus(ws);
            const isBusy = actions.isBusy;
            return (
              <li
                key={ws.workspaceId}
                data-testid={`session-workspace-row-${ws.workspaceId}`}
                className={`space-y-2 rounded-[var(--oa-r-card)] border px-3 py-2.5 transition-[background-color,border-color] duration-[120ms] ${
                  ws.effective
                    ? "border-[var(--oa-gold-line)] bg-[var(--oa-gold-soft)]"
                    : "border-transparent bg-[var(--oa-field)] hover:border-[var(--oa-line)]"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <span
                      className={`block truncate text-oa-meta font-medium ${
                        ws.effective
                          ? "text-[var(--oa-ink-1)]"
                          : "text-[var(--oa-ink-2)]"
                      }`}
                    >
                      {ws.alias}
                    </span>
                    <span
                      data-testid={`session-workspace-status-${ws.workspaceId}`}
                      className={`block text-oa-micro ${
                        status.tone === "ok"
                          ? "text-[var(--oa-ok)]"
                          : status.tone === "warn"
                            ? "text-[var(--oa-warn)]"
                            : "text-[var(--oa-ink-3)]"
                      }`}
                    >
                      {status.label}
                    </span>
                  </div>

                  <div
                    role="group"
                    aria-label={`工作区「${ws.alias}」会话选择`}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[var(--oa-canvas)]/60 p-0.5"
                  >
                    {WORKSPACE_CHOICE_OPTIONS.map((opt) => {
                      const selected = ws.choice === opt.value;
                      const blockedByGlobal =
                        opt.value === "enabled" && !ws.globalEnabled;
                      const disabled =
                        isStreaming || isBusy || Boolean(actions.conflictMessage) || blockedByGlobal;
                      const disabledReason = isStreaming
                        ? "回复生成中，请稍后再调整"
                        : blockedByGlobal
                          ? "该工作区全局已停用，请先在工具中心启用"
                          : isBusy
                            ? "正在更新…"
                            : undefined;
                      return (
                        <ActionTooltip
                          key={opt.value}
                          disabled={disabled}
                          disabledReason={disabledReason}
                          aria-pressed={selected}
                          data-testid={`session-workspace-choice-${ws.workspaceId}-${opt.value}`}
                          onClick={() => {
                            if (!data || selected) return;
                            void actions.updateChoice({
                              workspaceId: ws.workspaceId,
                              choice: opt.value,
                              expectedVersion: data.version,
                            });
                          }}
                          className={`inline-flex h-6 items-center justify-center rounded-full px-2 text-oa-micro whitespace-nowrap transition-[background-color,color,opacity] duration-[120ms] disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-transparent ${
                            selected
                              ? opt.value === "enabled"
                                ? "bg-[var(--oa-gold-soft)] font-medium text-[var(--oa-gold)]"
                                : "bg-[var(--oa-fill-strong)] font-medium text-[var(--oa-ink-1)]"
                              : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                          }`}
                        >
                          {opt.label}
                        </ActionTooltip>
                      );
                    })}
                  </div>
                </div>

                {ws.globalAllowWrite && ws.effective ? (
                  <div
                    data-testid={`session-workspace-write-row-${ws.workspaceId}`}
                    className="flex items-center justify-between gap-2 border-t border-[var(--oa-rule)] pt-2"
                  >
                    <span className="text-oa-micro text-[var(--oa-ink-3)]">
                      受控写入 ·{" "}
                      <span
                        data-testid={`session-workspace-write-status-${ws.workspaceId}`}
                        className={
                          ws.effectiveWrite
                            ? "text-[var(--oa-warn)]"
                            : "text-[var(--oa-ink-3)]"
                        }
                      >
                        {ws.effectiveWrite
                          ? "可写入"
                          : ws.writeReason === "fork_default_off"
                            ? "分叉默认只读"
                            : "仅只读"}
                      </span>
                    </span>
                    <div
                      role="group"
                      aria-label={`工作区「${ws.alias}」受控写入选择`}
                      className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[var(--oa-canvas)]/60 p-0.5"
                    >
                      {WORKSPACE_CHOICE_OPTIONS.map((opt) => {
                        const selected = ws.writeChoice === opt.value;
                        const disabled =
                          isStreaming || isBusy || Boolean(actions.conflictMessage);
                        const disabledReason = isStreaming
                          ? "回复生成中，请稍后再调整"
                          : isBusy
                            ? "正在更新…"
                            : undefined;
                        return (
                          <ActionTooltip
                            key={opt.value}
                            disabled={disabled}
                            disabledReason={disabledReason}
                            aria-pressed={selected}
                            data-testid={`session-workspace-write-choice-${ws.workspaceId}-${opt.value}`}
                            onClick={() => {
                              if (!data || selected) return;
                              void actions.updateChoice({
                                workspaceId: ws.workspaceId,
                                choice: ws.choice,
                                writeChoice: opt.value,
                                expectedVersion: data.version,
                              });
                            }}
                            className={`inline-flex h-5 items-center justify-center rounded-full px-2 text-oa-micro whitespace-nowrap transition-[background-color,color,opacity] duration-[120ms] disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-transparent ${
                              selected
                                ? opt.value === "enabled"
                                  ? "bg-[var(--oa-warn-soft)] font-medium text-[var(--oa-warn)]"
                                  : "bg-[var(--oa-fill-strong)] font-medium text-[var(--oa-ink-1)]"
                                : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                            }`}
                          >
                            {opt.label}
                          </ActionTooltip>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
