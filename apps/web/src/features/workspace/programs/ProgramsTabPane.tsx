import {
  PROGRAM_LIMITS,
  type ProgramDto,
  type ProgramLaunchMode,
} from "@parallax/shared";
import {
  AlertTriangle,
  ArrowLeft,
  Pencil,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
} from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "../shared/ConfirmDialog.tsx";
import { DirtySaveBar } from "../shared/DirtySaveBar.tsx";
import { CassiniArcs } from "../shared/Motifs.tsx";
import {
  DelayedSkeleton,
  OaBadge,
  OaButton,
  OaInput,
  OaSwitch,
} from "../shared/Primitives.tsx";
import { useDirtySaveGuard } from "../shared/useDirtySaveGuard.ts";
import type { DirtyGuardHandler } from "../shell/WorkspaceShell.tsx";
import { useProgramMutations } from "./usePrograms.ts";

export interface ProgramsTabPaneProps {
  readonly programs: readonly ProgramDto[];
  readonly isInitialLoading: boolean;
  readonly isError: boolean;
  readonly errorMessage?: string;
  readonly onRetry: () => void;
  readonly onRequestLeave: () => void;
  readonly onRegisterDirtyGuard: (handler: DirtyGuardHandler | null) => void;
}

const MODE_LABELS: Readonly<Record<ProgramLaunchMode, string>> = {
  managed: "托管运行（等待退出）",
  launch: "分离启动（仅发请求）",
};

function ProgramForm({
  initial,
  onDone,
  onRequestLeave,
  onRegisterDirtyGuard,
  mutations,
}: {
  readonly initial: ProgramDto | null;
  readonly onDone: () => void;
  readonly onRequestLeave: () => void;
  readonly onRegisterDirtyGuard: (handler: DirtyGuardHandler | null) => void;
  readonly mutations: ReturnType<typeof useProgramMutations>;
}) {
  const isCreate = initial === null;
  const [name, setName] = useState(initial?.name ?? "");
  const [executablePath, setExecutablePath] = useState(initial?.executablePath ?? "");
  const [workingDir, setWorkingDir] = useState(initial?.workingDir ?? "");
  const [argsText, setArgsText] = useState((initial?.args ?? []).join("\n"));
  const [mode, setMode] = useState<ProgramLaunchMode>(initial?.mode ?? "managed");
  const [timeoutSec, setTimeoutSec] = useState(
    String((initial?.timeoutMs ?? PROGRAM_LIMITS.defaultTimeoutMs) / 1000),
  );
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const isSavingRef = useRef(false);

  const parsedArgs = useMemo(
    () =>
      argsText
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    [argsText],
  );
  const parsedTimeoutMs = Math.round(Number(timeoutSec) * 1000);
  const timeoutValid =
    Number.isFinite(parsedTimeoutMs) &&
    parsedTimeoutMs >= PROGRAM_LIMITS.minTimeoutMs &&
    parsedTimeoutMs <= PROGRAM_LIMITS.maxTimeoutMs;

  const isDirty = isCreate
    ? name.trim().length > 0 ||
      executablePath.trim().length > 0 ||
      workingDir.trim().length > 0 ||
      parsedArgs.length > 0 ||
      mode !== "managed" ||
      parsedTimeoutMs !== PROGRAM_LIMITS.defaultTimeoutMs ||
      !enabled
    : name.trim() !== initial.name ||
      executablePath.trim() !== initial.executablePath ||
      workingDir.trim() !== initial.workingDir ||
      JSON.stringify(parsedArgs) !== JSON.stringify(initial.args) ||
      mode !== initial.mode ||
      parsedTimeoutMs !== initial.timeoutMs ||
      enabled !== initial.enabled;

  const canSave =
    !submitting &&
    name.trim().length > 0 &&
    executablePath.trim().length > 0 &&
    workingDir.trim().length > 0 &&
    timeoutValid &&
    parsedArgs.length <= PROGRAM_LIMITS.maxArgs &&
    (isCreate || isDirty);

  const handleSave = useCallback(async (): Promise<boolean> => {
    if (!canSave || isSavingRef.current) return false;
    isSavingRef.current = true;
    setSubmitting(true);
    setFormError(null);
    try {
      const outcome = isCreate
        ? await mutations.create({
            name: name.trim(),
            executablePath: executablePath.trim(),
            workingDir: workingDir.trim(),
            args: parsedArgs,
            mode,
            timeoutMs: parsedTimeoutMs,
            enabled,
          })
        : await mutations.update(initial.id, {
            expectedVersion: initial.version,
            name: name.trim(),
            executablePath: executablePath.trim(),
            workingDir: workingDir.trim(),
            args: parsedArgs,
            mode,
            timeoutMs: parsedTimeoutMs,
            enabled,
          });
      if (!outcome.ok) {
        setFormError(outcome.error.message);
        return false;
      }
      onDone();
      return true;
    } finally {
      isSavingRef.current = false;
      setSubmitting(false);
    }
  }, [
    canSave,
    enabled,
    executablePath,
    initial,
    isCreate,
    mode,
    mutations,
    name,
    onDone,
    parsedArgs,
    parsedTimeoutMs,
    workingDir,
  ]);

  const handleDiscard = useCallback(() => {
    onDone();
  }, [onDone]);

  useDirtySaveGuard({
    label: isCreate ? "登记指定程序" : `程序「${initial?.name ?? ""}」`,
    isDirty,
    isSavingRef,
    onSave: handleSave,
    onDiscard: handleDiscard,
    onRegisterDirtyGuard,
  });

  return (
    <div data-testid="program-edit-form" className="space-y-5 pb-24">
      <div className="flex items-center gap-2">
        <OaButton
          variant="ghost"
          size="sm"
          data-testid="program-form-back-btn"
          disabled={submitting}
          onClick={isDirty ? onRequestLeave : onDone}
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          <span>返回列表</span>
        </OaButton>
        <h2 className="text-oa-ctl font-semibold text-[var(--oa-ink-1)]">
          {isCreate ? "登记指定程序" : `编辑程序「${initial.name}」`}
        </h2>
      </div>

      <p className="text-oa-micro leading-relaxed text-[var(--oa-ink-3)]">
        仅支持固定可执行程序路径、固定工作目录与固定静态参数。模型运行时只能选择程序名称，不能传入任意命令或动态参数；新增或修改关键路径/参数后需重新显式确认信任。
      </p>

      <div className="space-y-4">
        <div className="space-y-1.5">
          <label
            htmlFor="program-name-input"
            className="block text-oa-ctl font-medium text-[var(--oa-ink-1)]"
          >
            程序名称
          </label>
          <OaInput
            id="program-name-input"
            data-testid="program-name-input"
            placeholder="例如：构建校验、打开草稿编辑器"
            value={name}
            disabled={submitting}
            onChange={(e) => setName(e.target.value)}
          />
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="program-exec-input"
            className="block text-oa-ctl font-medium text-[var(--oa-ink-1)]"
          >
            可执行程序绝对路径
          </label>
          <OaInput
            id="program-exec-input"
            data-testid="program-exec-input"
            placeholder="例如 /usr/bin/node 或 C:\Program Files\App\app.exe"
            value={executablePath}
            disabled={submitting}
            onChange={(e) => setExecutablePath(e.target.value)}
            className="font-mono"
          />
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="program-cwd-input"
            className="block text-oa-ctl font-medium text-[var(--oa-ink-1)]"
          >
            固定工作目录
          </label>
          <OaInput
            id="program-cwd-input"
            data-testid="program-cwd-input"
            placeholder="例如 /Users/name/story-project 或 D:\Projects\story"
            value={workingDir}
            disabled={submitting}
            onChange={(e) => setWorkingDir(e.target.value)}
            className="font-mono"
          />
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="program-args-input"
            className="block text-oa-ctl font-medium text-[var(--oa-ink-1)]"
          >
            固定静态参数（可选，每行一项，最多 {String(PROGRAM_LIMITS.maxArgs)} 项）
          </label>
          <textarea
            id="program-args-input"
            data-testid="program-args-input"
            rows={3}
            disabled={submitting}
            value={argsText}
            onChange={(e) => setArgsText(e.target.value)}
            placeholder={"例如：\n--version"}
            className="w-full rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] px-3.5 py-2 font-mono text-oa-meta text-[var(--oa-ink-1)] placeholder:text-[var(--oa-ink-3)] focus:border-[var(--oa-line-hover)] focus:outline-none"
          />
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <span className="block text-oa-ctl font-medium text-[var(--oa-ink-1)]">
              运行模式
            </span>
            <div className="inline-flex rounded-[var(--oa-r-ctl)] bg-[var(--oa-fill-soft)] p-0.5">
              {(["managed", "launch"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  data-testid={`program-mode-${m}`}
                  aria-pressed={mode === m}
                  disabled={submitting}
                  onClick={() => setMode(m)}
                  className={`rounded-[var(--oa-r-in)] px-3 py-1.5 text-oa-micro transition-colors ${
                    mode === m
                      ? "bg-[var(--oa-gold-soft)] font-medium text-[var(--oa-gold)]"
                      : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                  }`}
                >
                  {MODE_LABELS[m]}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="program-timeout-input"
              className="block text-oa-ctl font-medium text-[var(--oa-ink-1)]"
            >
              托管超时上限（秒，1–60）
            </label>
            <OaInput
              id="program-timeout-input"
              data-testid="program-timeout-input"
              type="number"
              min={1}
              max={60}
              value={timeoutSec}
              disabled={submitting}
              onChange={(e) => setTimeoutSec(e.target.value)}
              className="font-mono"
            />
          </div>
        </div>

        <div className="flex items-center justify-between gap-4 rounded-[var(--oa-r-card)] bg-[var(--oa-field)] px-4 py-3">
          <div className="min-w-0 space-y-0.5">
            <p className="text-oa-ctl font-medium text-[var(--oa-ink-1)]">
              全局启用该程序
            </p>
            <p className="text-oa-micro text-[var(--oa-ink-3)]">
              需同时启用并完成显式信任确认后，对话中的模型才可在授权会话内请求运行。
            </p>
          </div>
          <OaSwitch
            testId="program-enabled-switch"
            checked={enabled}
            disabled={submitting}
            ariaLabel="切换指定程序全局启用状态"
            onCheckedChange={setEnabled}
          />
        </div>

        {formError ? (
          <div
            role="alert"
            data-testid="program-form-error"
            className="flex items-start gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-danger)]/40 bg-[var(--oa-danger-soft)] px-3.5 py-2.5 text-oa-meta text-[var(--oa-danger)]"
          >
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>{formError}</span>
          </div>
        ) : null}
      </div>

      <DirtySaveBar
        isDirty={isDirty}
        isSaving={submitting}
        canSave={canSave}
        saveLabel={isCreate ? "登记程序" : "保存更改"}
        onDiscard={handleDiscard}
        onSave={() => {
          void handleSave();
        }}
      />
    </div>
  );
}

export function ProgramsTabPane({
  programs,
  isInitialLoading,
  isError,
  errorMessage,
  onRetry,
  onRequestLeave,
  onRegisterDirtyGuard,
}: ProgramsTabPaneProps) {
  const mutations = useProgramMutations();
  const [editingId, setEditingId] = useState<string | "__create__" | null>(null);
  const [trustTargetId, setTrustTargetId] = useState<string | null>(null);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);

  const editingProgram = useMemo(
    () =>
      editingId && editingId !== "__create__"
        ? (programs.find((p) => p.id === editingId) ?? null)
        : null,
    [editingId, programs],
  );

  const trustTarget = useMemo(
    () =>
      trustTargetId ? (programs.find((p) => p.id === trustTargetId) ?? null) : null,
    [programs, trustTargetId],
  );

  const deleteTarget = useMemo(
    () =>
      deleteTargetId ? (programs.find((p) => p.id === deleteTargetId) ?? null) : null,
    [programs, deleteTargetId],
  );

  if (editingId === "__create__" || editingProgram) {
    return (
      <ProgramForm
        key={editingProgram ? `${editingProgram.id}:${String(editingProgram.version)}` : "__create__"}
        initial={editingProgram}
        onRequestLeave={onRequestLeave}
        onDone={() => setEditingId(null)}
        onRegisterDirtyGuard={onRegisterDirtyGuard}
        mutations={mutations}
      />
    );
  }

  return (
    <div data-testid="program-list-pane" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-oa-micro leading-relaxed text-[var(--oa-ink-3)]">
          最小指定程序入口：仅按登记的固定路径、固定目录和固定参数启动，不支持模型传入任意命令。复杂脚本与长任务请使用本地 MCP 服务。
        </p>
        <OaButton
          variant="primary"
          size="sm"
          data-testid="program-create-btn"
          disabled={programs.length >= PROGRAM_LIMITS.maxPrograms}
          onClick={() => setEditingId("__create__")}
        >
          <Plus className="size-3.5" aria-hidden="true" />
          <span>登记指定程序</span>
        </OaButton>
      </div>

      {isInitialLoading && programs.length === 0 ? (
        <div className="space-y-3 py-4" aria-label="正在加载指定程序">
          <DelayedSkeleton className="h-20 w-full" />
        </div>
      ) : isError && programs.length === 0 ? (
        <div className="py-12 text-center">
          <p className="text-oa-ctl text-[var(--oa-ink-1)]">加载指定程序列表失败</p>
          {errorMessage ? (
            <p className="mt-1 text-oa-meta text-[var(--oa-ink-3)]">{errorMessage}</p>
          ) : null}
          <div className="mt-4">
            <OaButton variant="secondary" size="sm" onClick={onRetry}>
              重试
            </OaButton>
          </div>
        </div>
      ) : programs.length === 0 ? (
        <div
          data-testid="program-empty-state"
          className="relative flex flex-col items-center justify-center py-16 text-center"
        >
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <CassiniArcs />
          </div>
          <div className="relative z-[var(--oa-z-base)] max-w-md space-y-2.5">
            <p className="text-oa-lead font-medium text-[var(--oa-ink-1)]">
              尚未登记指定程序
            </p>
            <p className="text-oa-meta leading-relaxed text-[var(--oa-ink-3)]">
              可登记本机固定可执行程序并完成显式信任确认，在通用工作或角色助理会话中按审批规则受控运行。
            </p>
            <div className="pt-2">
              <OaButton
                variant="primary"
                size="md"
                data-testid="program-empty-create-btn"
                onClick={() => setEditingId("__create__")}
              >
                <Plus className="size-4" aria-hidden="true" />
                <span>登记指定程序</span>
              </OaButton>
            </div>
          </div>
        </div>
      ) : (
        <ul aria-label="已登记指定程序列表" className="divide-y divide-[var(--oa-rule)]">
          {programs.map((prog) => {
            const isBusy = mutations.busyIds.has(prog.id);
            return (
              <li
                key={prog.id}
                data-testid={`program-row-${prog.id}`}
                className="flex flex-col gap-3 py-4 sm:flex-row sm:items-start sm:justify-between sm:gap-4"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Terminal
                      className={`size-4 shrink-0 ${
                        prog.enabled && prog.trusted && prog.exists
                          ? "text-[var(--oa-gold)]"
                          : "text-[var(--oa-ink-3)]"
                      }`}
                      aria-hidden="true"
                    />
                    <span className="text-oa-body font-medium text-[var(--oa-ink-1)]">
                      {prog.name}
                    </span>
                    <OaBadge tone="neutral" className="px-1.5 py-0 text-oa-micro font-normal">
                      {prog.mode === "launch" ? "分离启动" : "托管运行"}
                    </OaBadge>
                    <span
                      data-testid={`program-status-${prog.id}`}
                      className={`rounded-[var(--oa-r-in)] px-1.5 py-0.5 text-oa-micro ${
                        !prog.exists
                          ? "bg-[var(--oa-warn-soft)] text-[var(--oa-warn)]"
                          : !prog.enabled
                            ? "bg-[var(--oa-fill-soft)] text-[var(--oa-ink-3)]"
                            : prog.trusted
                              ? "bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
                              : "bg-[var(--oa-warn-soft)] text-[var(--oa-warn)]"
                      }`}
                    >
                      {!prog.exists
                        ? "路径不可访问"
                        : !prog.enabled
                          ? "已停用"
                          : prog.trusted
                            ? "已信任"
                            : "待信任确认"}
                    </span>
                  </div>
                  <p className="truncate font-mono text-oa-micro text-[var(--oa-ink-3)]">
                    可执行：{prog.executablePath}
                  </p>
                  <p className="truncate font-mono text-oa-micro text-[var(--oa-ink-4)]">
                    目录：{prog.workingDir} · 固定参数 {String(prog.args.length)} 项 · 超时{" "}
                    {String(Math.round(prog.timeoutMs / 1000))} 秒
                  </p>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {prog.trusted ? (
                    <OaButton
                      variant="secondary"
                      size="sm"
                      disabled={isBusy}
                      data-testid={`program-revoke-trust-${prog.id}`}
                      onClick={() => {
                        void mutations.revokeTrust(prog.id, prog.version);
                      }}
                    >
                      <ShieldAlert className="size-3.5" aria-hidden="true" />
                      <span>撤销信任</span>
                    </OaButton>
                  ) : (
                    <OaButton
                      variant="primary"
                      size="sm"
                      disabled={isBusy || !prog.exists}
                      data-testid={`program-trust-btn-${prog.id}`}
                      onClick={() => setTrustTargetId(prog.id)}
                    >
                      <ShieldCheck className="size-3.5" aria-hidden="true" />
                      <span>确认信任</span>
                    </OaButton>
                  )}

                  <OaButton
                    variant="secondary"
                    size="sm"
                    disabled={isBusy}
                    data-testid={`program-edit-${prog.id}`}
                    onClick={() => setEditingId(prog.id)}
                  >
                    <Pencil className="size-3" aria-hidden="true" />
                    <span>编辑</span>
                  </OaButton>

                  <button
                    type="button"
                    aria-label={`移除程序「${prog.name}」`}
                    data-testid={`program-delete-${prog.id}`}
                    disabled={isBusy}
                    onClick={() => setDeleteTargetId(prog.id)}
                    className="inline-flex size-8 items-center justify-center rounded-[var(--oa-r-ctl)] text-[var(--oa-ink-3)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-danger-soft)] hover:text-[var(--oa-danger)] disabled:opacity-40"
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <ConfirmDialog
        open={Boolean(trustTarget)}
        onOpenChange={(open) => {
          if (!open && !dialogBusy) setTrustTargetId(null);
        }}
        title={trustTarget ? `确认信任程序「${trustTarget.name}」？` : "确认信任程序？"}
        description={
          trustTarget
            ? `请核对将按以下固定配置运行：\n程序：${trustTarget.executablePath}\n目录：${trustTarget.workingDir}\n固定参数：${trustTarget.args.length > 0 ? trustTarget.args.join(" ") : "（无）"}\n模式：${MODE_LABELS[trustTarget.mode]}。\n修改上述任意一项配置后，信任将自动重置。`
            : ""
        }
        confirmLabel="确认信任"
        cancelLabel="取消"
        busy={dialogBusy}
        testId="program-trust-confirm-dialog"
        onConfirm={async () => {
          if (!trustTarget || dialogBusy) return;
          setDialogBusy(true);
          try {
            const res = await mutations.trust(trustTarget.id, trustTarget.version);
            if (res.ok) setTrustTargetId(null);
          } finally {
            setDialogBusy(false);
          }
        }}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open && !dialogBusy) setDeleteTargetId(null);
        }}
        title={deleteTarget ? `移除指定程序「${deleteTarget.name}」？` : "移除指定程序？"}
        description="移除后将立即取消相关会话授权与等待中的运行审批，不会删除你本机磁盘上的程序文件，也不会清空执行台账。"
        confirmLabel="确认移除"
        cancelLabel="取消"
        tone="danger"
        busy={dialogBusy}
        testId="program-delete-confirm-dialog"
        onConfirm={async () => {
          if (!deleteTarget || dialogBusy) return;
          setDialogBusy(true);
          try {
            const res = await mutations.remove(deleteTarget.id, deleteTarget.name);
            if (res.ok) setDeleteTargetId(null);
          } finally {
            setDialogBusy(false);
          }
        }}
      />
    </div>
  );
}
