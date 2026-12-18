import type { SessionProgramChoice, SessionProgramEntry } from "@parallax/shared";
import { AlertTriangle, ArrowUpRight, Terminal } from "lucide-react";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import { OaButton } from "../shared/Primitives.tsx";
import {
  useSessionProgramMutations,
  useSessionPrograms,
} from "./usePrograms.ts";

const PROGRAM_CHOICE_OPTIONS: ReadonlyArray<{
  readonly value: SessionProgramChoice;
  readonly label: string;
}> = [
  { value: "inherit", label: "继承" },
  { value: "enabled", label: "开启" },
  { value: "disabled", label: "关闭" },
];

function resolveStatus(entry: SessionProgramEntry): {
  readonly label: string;
  readonly tone: "ok" | "warn" | "neutral";
} {
  if (!entry.exists) {
    return { label: "路径不可访问", tone: "warn" };
  }
  if (entry.effective) {
    return {
      label: entry.choice === "enabled" ? "本会话已开启" : "已授权 · 继承",
      tone: "ok",
    };
  }
  if (entry.reason === "untrusted") {
    return { label: "待信任确认", tone: "warn" };
  }
  if (entry.reason === "fork_default_off") {
    return { label: "分叉默认关闭", tone: "warn" };
  }
  if (entry.reason === "global_disabled") {
    return { label: "全局已停用", tone: "neutral" };
  }
  return { label: "本会话关闭", tone: "neutral" };
}

export interface SessionProgramsSectionProps {
  readonly sessionId: string | null;
  readonly enabled: boolean;
  readonly isStreaming: boolean;
  readonly onOpenPrograms: () => void;
}

export function SessionProgramsSection({
  sessionId,
  enabled,
  isStreaming,
  onOpenPrograms,
}: SessionProgramsSectionProps) {
  const query = useSessionPrograms(sessionId, { enabled });
  const actions = useSessionProgramMutations(sessionId);
  const data = query.data;
  const programs = query.programs;

  if (!enabled || (data && programs.length === 0 && !actions.conflictMessage)) {
    return null;
  }

  return (
    <section
      aria-label="本会话指定程序"
      data-testid="session-programs-section"
      className="mt-3 space-y-2 border-t border-[var(--oa-rule)] pt-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Terminal
            className="size-3.5 shrink-0 text-[var(--oa-gold)]"
            aria-hidden="true"
          />
          <span className="text-oa-ctl font-medium text-[var(--oa-ink-1)]">
            指定程序
          </span>
          {query.activePrograms.length > 0 ? (
            <span className="oa-tnum font-mono text-oa-micro text-[var(--oa-gold)]">
              {String(query.activePrograms.length)} 项生效
            </span>
          ) : null}
        </div>
        <button
          type="button"
          data-testid="session-programs-manage-btn"
          onClick={onOpenPrograms}
          className="inline-flex h-6 items-center gap-0.5 rounded-[var(--oa-r-in)] px-1.5 text-oa-micro text-[var(--oa-ink-3)] transition-colors duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-gold)]"
        >
          <span>管理程序</span>
          <ArrowUpRight className="size-3" aria-hidden="true" />
        </button>
      </div>

      {actions.conflictMessage ? (
        <div
          role="alert"
          data-testid="session-programs-conflict-bar"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-2.5 py-2 text-oa-micro text-[var(--oa-warn)]"
        >
          <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
            <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{actions.conflictMessage}</span>
          </span>
          <OaButton
            variant="secondary"
            size="sm"
            onClick={() => {
              void query.refetch().then((r) => {
                if (r.isSuccess && r.data.sessionId === sessionId) {
                  actions.clearConflict(sessionId);
                }
              });
            }}
          >
            刷新
          </OaButton>
        </div>
      ) : null}

      {data?.forkOptIn && programs.length > 0 ? (
        <p className="text-oa-micro text-[var(--oa-ink-3)]">
          分叉会话默认关闭指定程序授权，可按需在本会话单独开启。
        </p>
      ) : null}

      {!data && query.isPending ? (
        <p role="status" className="text-oa-micro text-[var(--oa-ink-3)]">
          正在加载指定程序…
        </p>
      ) : !data ? (
        <div role="alert" className="flex items-center justify-between gap-2 text-oa-micro text-[var(--oa-warn)]">
          无法加载指定程序授权。
          <OaButton variant="secondary" size="sm" onClick={() => void query.refetch()}>
            重试
          </OaButton>
        </div>
      ) : programs.length === 0 ? (
        <p className="text-oa-micro text-[var(--oa-ink-3)]">
          尚未登记指定程序，可在工具中心登记并确认信任。
        </p>
      ) : (
        <ul aria-label="本会话指定程序范围" className="divide-y divide-[var(--oa-rule)]">
          {programs.map((prog) => {
            const status = resolveStatus(prog);
            return (
              <li
                key={prog.programId}
                data-testid={`session-program-row-${prog.programId}`}
                className="flex items-start justify-between gap-2 py-2 first:pt-0.5 last:pb-0.5"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <span className="block truncate text-oa-meta font-medium text-[var(--oa-ink-1)]">
                    {prog.name}
                  </span>
                  <span
                    data-testid={`session-program-status-${prog.programId}`}
                    className={`block text-oa-micro ${
                      status.tone === "ok"
                        ? "text-[var(--oa-ok)]"
                        : status.tone === "warn"
                          ? "text-[var(--oa-warn)]"
                          : "text-[var(--oa-ink-3)]"
                    }`}
                  >
                    {status.label} · {prog.mode === "launch" ? "分离启动" : "托管运行"}
                  </span>
                </div>

                <div
                  role="group"
                  aria-label={`程序「${prog.name}」会话选择`}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded-[var(--oa-r-ctl)] bg-[var(--oa-fill-soft)] p-0.5"
                >
                  {PROGRAM_CHOICE_OPTIONS.map((opt) => {
                    const selected = prog.choice === opt.value;
                    const blocked =
                      opt.value === "enabled" && (!prog.globalEnabled || !prog.trusted);
                    const disabled =
                      isStreaming ||
                      actions.isBusy ||
                      Boolean(actions.conflictMessage) ||
                      blocked;
                    const disabledReason = isStreaming
                      ? "回复生成中，请稍后再调整"
                      : !prog.trusted && opt.value === "enabled"
                        ? "该程序尚未确认信任，请先在工具中心确认信任"
                        : !prog.globalEnabled && opt.value === "enabled"
                          ? "该程序全局已停用"
                          : undefined;
                    return (
                      <ActionTooltip
                        key={opt.value}
                        disabled={disabled}
                        disabledReason={disabledReason}
                        aria-pressed={selected}
                        data-testid={`session-program-choice-${prog.programId}-${opt.value}`}
                        onClick={() => {
                          if (!data || selected) return;
                          void actions.updateChoice({
                            programId: prog.programId,
                            choice: opt.value,
                            expectedVersion: data.version,
                          });
                        }}
                        className={`inline-flex h-6 items-center justify-center rounded-[var(--oa-r-in)] px-2 text-oa-micro whitespace-nowrap transition-[background-color,color,opacity] duration-[120ms] disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:cursor-not-allowed aria-disabled:opacity-40 ${
                          selected
                            ? opt.value === "enabled"
                              ? "bg-[var(--oa-gold-soft)] font-medium text-[var(--oa-gold)]"
                              : "bg-[var(--oa-fill)] font-medium text-[var(--oa-ink-1)]"
                            : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                        }`}
                      >
                        {opt.label}
                      </ActionTooltip>
                    );
                  })}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
