import type {
  ValidateWorkspacePathResponse,
  WorkspaceDto,
} from "@parallax/shared";
import {
  AlertTriangle,
  CheckCircle2,
  FolderCheck,
  ShieldCheck,
} from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { DirtySaveBar } from "../shared/DirtySaveBar.tsx";
import {
  OaButton,
  OaInput,
  OaSwitch,
} from "../shared/Primitives.tsx";
import { useDirtySaveGuard } from "../shared/useDirtySaveGuard.ts";
import { useDraftRefresh } from "../shared/useDraftRefresh.ts";
import type { DirtyGuardHandler } from "../shell/WorkspaceShell.tsx";
import type { useWorkspaceMutations } from "./useWorkspaces.ts";
import { WorkspacePreviewPanel } from "./WorkspacePreviewPanel.tsx";
import {
  WORKSPACE_BROWSER_PATH_NOTE,
  WORKSPACE_DATA_NOTICE,
} from "./workspacePresentation.ts";

interface WorkspaceEditFormBodyProps {
  readonly initialWorkspace: WorkspaceDto | null;
  readonly latestWorkspace: WorkspaceDto | null;
  readonly isCreate: boolean;
  readonly onCreatedNavigate: (createdId: string) => void;
  readonly onRegisterDirtyGuard: (handler: DirtyGuardHandler | null) => void;
  readonly mutations: ReturnType<typeof useWorkspaceMutations>;
  readonly onReloadWorkspaces: () => Promise<WorkspaceDto | null>;
}

export function WorkspaceEditFormBody({
  initialWorkspace,
  latestWorkspace,
  isCreate,
  onCreatedNavigate,
  onRegisterDirtyGuard,
  onReloadWorkspaces,
  mutations,
}: WorkspaceEditFormBodyProps) {
  const [baseline, setBaseline] = useState<WorkspaceDto | null>(
    initialWorkspace,
  );

  const [pathInput, setPathInput] = useState(initialWorkspace?.rootPath ?? "");
  const [aliasInput, setAliasInput] = useState(initialWorkspace?.alias ?? "");
  const [enabledInput, setEnabledInput] = useState(
    initialWorkspace?.enabled ?? true,
  );
  const [allowWriteInput, setAllowWriteInput] = useState(
    initialWorkspace?.allowWrite ?? false,
  );
  const [disclosureConfirmed, setDisclosureConfirmed] = useState(!isCreate);

  const [validating, setValidating] = useState(false);
  const [validationResult, setValidationResult] =
    useState<ValidateWorkspacePathResponse | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  const [formError, setFormError] = useState<string | null>(null);
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [submitting, setIsSaving] = useState(false);
  const isSaving = submitting || Boolean(baseline && mutations.busyIds.has(baseline.id));
  const isSavingRef = useRef(false);

  const trimmedPath = pathInput.trim();
  const trimmedAlias = aliasInput.trim();

  const pathChanged = isCreate
    ? trimmedPath.length > 0
    : trimmedPath !== (baseline?.rootPath ?? "");
  const aliasChanged = isCreate
    ? trimmedAlias.length > 0
    : trimmedAlias !== (baseline?.alias ?? "");
  const enabledChanged = isCreate
    ? !enabledInput
    : enabledInput !== (baseline?.enabled ?? true);
  const allowWriteChanged = isCreate
    ? allowWriteInput
    : allowWriteInput !== (baseline?.allowWrite ?? false);

  const isDirty = pathChanged || aliasChanged || enabledChanged || allowWriteChanged;

  const applySnapshot = useCallback(
    (snapshot: WorkspaceDto | null, keepEdits: boolean) => {
      if (!snapshot) return;
      const prev = baseline;
      setBaseline(snapshot);
      if (!keepEdits) {
        setPathInput(snapshot.rootPath);
        setAliasInput(snapshot.alias);
        setEnabledInput(snapshot.enabled);
        setAllowWriteInput(snapshot.allowWrite);
      } else if (prev) {
        if (pathInput.trim() === prev.rootPath) {
          setPathInput(snapshot.rootPath);
        }
        if (aliasInput.trim() === prev.alias) {
          setAliasInput(snapshot.alias);
        }
        if (enabledInput === prev.enabled) {
          setEnabledInput(snapshot.enabled);
        }
        if (allowWriteInput === prev.allowWrite) {
          setAllowWriteInput(snapshot.allowWrite);
        }
      }
      setConflictMessage(null);
      setFormError(null);
    },
    [aliasInput, allowWriteInput, baseline, enabledInput, pathInput],
  );

  const draftSync = useDraftRefresh(
    baseline,
    latestWorkspace,
    isDirty || isSaving || Boolean(conflictMessage),
    applySnapshot,
  );

  const handleValidatePath = useCallback(async () => {
    const candidate = pathInput.trim();
    if (!candidate || validating) {
      return;
    }
    setValidating(true);
    setValidationError(null);
    setFormError(null);
    try {
      const outcome = await mutations.validatePath(candidate);
      if (outcome.ok) {
        setValidationResult(outcome.data);
        setPathInput(outcome.data.normalizedPath);
        if (aliasInput.trim().length === 0 && outcome.data.suggestedAlias) {
          setAliasInput(outcome.data.suggestedAlias);
        }
      } else {
        setValidationResult(null);
        setValidationError(outcome.error.message);
      }
    } finally {
      setValidating(false);
    }
  }, [aliasInput, mutations, pathInput, validating]);

  const canSave = useMemo(() => {
    if (isSaving || conflictMessage || validating) return false;
    if (trimmedPath.length === 0 || trimmedAlias.length === 0) {
      return false;
    }
    if (isCreate) {
      return disclosureConfirmed;
    }
    return isDirty && Boolean(baseline);
  }, [
    baseline,
    disclosureConfirmed,
    conflictMessage,
    validating,
    isCreate,
    isDirty,
    isSaving,
    trimmedAlias.length,
    trimmedPath.length,
  ]);

  const handleSave = useCallback(async (): Promise<boolean> => {
    if (!canSave || isSavingRef.current) {
      return false;
    }
    isSavingRef.current = true;
    setIsSaving(true);
    setFormError(null);
    try {
      if (isCreate) {
        const res = await mutations.create({
          alias: trimmedAlias,
          path: trimmedPath,
          enabled: enabledInput,
          allowWrite: allowWriteInput,
          confirmDataDisclosure: true,
        });
        if (!res.ok) {
          setFormError(res.error.message);
          return false;
        }
        onCreatedNavigate(res.data.id);
        return true;
      }

      if (!baseline) {
        return false;
      }
      const patch: {
        expectedVersion: number;
        alias?: string;
        path?: string;
        enabled?: boolean;
        allowWrite?: boolean;
      } = { expectedVersion: draftSync.expectedVersion };
      if (trimmedAlias !== baseline.alias) {
        patch.alias = trimmedAlias;
      }
      if (trimmedPath !== baseline.rootPath) {
        patch.path = trimmedPath;
      }
      if (enabledInput !== baseline.enabled) {
        patch.enabled = enabledInput;
      }
      if (allowWriteInput !== baseline.allowWrite) {
        patch.allowWrite = allowWriteInput;
      }
      const res = await mutations.update(baseline.id, patch);
      if (!res.ok) {
        if (res.error.isConflict) {
          setConflictMessage(res.error.message);
        } else {
          setFormError(res.error.message);
        }
        return false;
      }
      setBaseline(res.data);
      setPathInput(res.data.rootPath);
      setAliasInput(res.data.alias);
      setEnabledInput(res.data.enabled);
      setAllowWriteInput(res.data.allowWrite);
      setValidationResult(null);
      setConflictMessage(null);
      return true;
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  }, [
    allowWriteInput,
    baseline,
    canSave,
    draftSync.expectedVersion,
    enabledInput,
    isCreate,
    mutations,
    onCreatedNavigate,
    trimmedAlias,
    trimmedPath,
  ]);

  const handleDiscard = useCallback(() => {
    if (isCreate) {
      setPathInput("");
      setAliasInput("");
      setEnabledInput(true);
      setAllowWriteInput(false);
      setDisclosureConfirmed(false);
    } else {
      draftSync.discard();
    }
    setValidationResult(null);
    setValidationError(null);
    setFormError(null);
    setConflictMessage(null);
  }, [draftSync, isCreate]);

  useDirtySaveGuard({
    label: isCreate ? "登记工作区" : `工作区「${baseline?.alias ?? ""}」`,
    isDirty,
    isSavingRef,
    onSave: handleSave,
    onDiscard: handleDiscard,
    onRegisterDirtyGuard,
  });

  const handleReloadLatest = useCallback(async () => {
    if (!baseline || isSavingRef.current || validating) return;
    isSavingRef.current = true;
    setIsSaving(true);
    try {
      const fresh = await onReloadWorkspaces();
      if (!fresh || fresh.id !== baseline.id || fresh.version <= baseline.version) {
        setConflictMessage("刷新失败，已保留本地草稿，请重试。");
        return;
      }
      applySnapshot(fresh, true);
      setValidationResult(null);
      setValidationError(null);
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  }, [applySnapshot, baseline, onReloadWorkspaces, validating]);

  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-4 pb-28 sm:px-8">
        <div className="oa-optical-col oa-col space-y-6">
          {/* Section 1: Path & server validation */}
          <section className="space-y-3">
            <div>
              <h2 className="text-oa-ctl font-semibold text-[var(--oa-ink-1)]">
                本机目录路径
              </h2>
              <p className="mt-1 text-oa-micro leading-relaxed text-[var(--oa-ink-3)]">
                {WORKSPACE_BROWSER_PATH_NOTE}
              </p>
            </div>

            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <OaInput
                data-testid="workspace-path-input"
                aria-label="本机目录绝对路径"
                placeholder="例如 D:\Projects\story-notes 或 /Users/name/story-notes"
                value={pathInput}
                disabled={isSaving}
                onChange={(e) => {
                  setPathInput(e.target.value);
                  setValidationResult(null);
                  setValidationError(null);
                  setFormError(null);
                }}
                className="flex-1 font-mono"
              />
              <OaButton
                variant="secondary"
                size="md"
                data-testid="workspace-validate-btn"
                disabled={trimmedPath.length === 0 || validating || isSaving || Boolean(conflictMessage)}
                onClick={() => {
                  void handleValidatePath();
                }}
              >
                <FolderCheck className="size-4" aria-hidden="true" />
                <span>{validating ? "验证中…" : "验证路径"}</span>
              </OaButton>
            </div>

            {validationResult ? (
              <div
                role="status"
                data-testid="workspace-validate-result"
                className="flex items-start gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-line)] bg-[var(--oa-field)] px-3.5 py-2.5 text-oa-meta"
              >
                <CheckCircle2
                  className="mt-0.5 size-4 shrink-0 text-[var(--oa-ok)]"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="font-medium text-[var(--oa-ink-1)]">
                    路径验证通过（检测到{" "}
                    <span className="oa-tnum font-mono">
                      {String(validationResult.entryCountPreview)}
                    </span>
                    {validationResult.truncated ? "+" : ""} 项可见内容）
                  </p>
                  <p className="truncate font-mono text-oa-micro text-[var(--oa-ink-3)]">
                    {validationResult.normalizedPath}
                  </p>
                </div>
              </div>
            ) : null}

            {validationError ? (
              <div
                role="alert"
                data-testid="workspace-validate-error"
                className="flex items-start gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-3.5 py-2.5 text-oa-meta text-[var(--oa-warn)]"
              >
                <AlertTriangle
                  className="mt-0.5 size-4 shrink-0"
                  aria-hidden="true"
                />
                <span>{validationError}</span>
              </div>
            ) : null}
          </section>

          {/* Section 2: Alias, global switches & data disclosure */}
          <section className="space-y-4 border-t border-[var(--oa-rule)] pt-5">
            <div className="space-y-1.5">
              <label
                htmlFor="workspace-alias-field"
                className="block text-oa-ctl font-medium text-[var(--oa-ink-1)]"
              >
                工作区别名
              </label>
              <OaInput
                id="workspace-alias-field"
                data-testid="workspace-alias-input"
                placeholder="用于在聊天区和引用角标中展示的易读名称"
                value={aliasInput}
                disabled={isSaving}
                onChange={(e) => {
                  setAliasInput(e.target.value);
                  setFormError(null);
                }}
              />
              <p className="text-oa-micro text-[var(--oa-ink-3)]">
                聊天区与引用来源仅展示此别名和相对路径，不会向模型提示词或导出文件暴露本机绝对路径。
              </p>
            </div>

            <div className="flex items-center justify-between gap-4 rounded-[var(--oa-r-card)] bg-[var(--oa-field)] px-4 py-3">
              <div className="min-w-0 space-y-0.5">
                <p className="text-oa-ctl font-medium text-[var(--oa-ink-1)]">
                  全局启用工作区授权
                </p>
                <p className="text-oa-micro text-[var(--oa-ink-3)]">
                  启用后新会话将默认继承此工作区，分叉会话仍默认关闭；停用后所有会话的读取与写入权限和引用核验将立即失效。
                </p>
              </div>
              <OaSwitch
                testId="workspace-enabled-switch"
                checked={enabledInput}
                disabled={isSaving}
                ariaLabel="切换工作区全局启用状态"
                onCheckedChange={setEnabledInput}
              />
            </div>

            <div className="flex items-center justify-between gap-4 rounded-[var(--oa-r-card)] bg-[var(--oa-field)] px-4 py-3">
              <div className="min-w-0 space-y-0.5">
                <p className="text-oa-ctl font-medium text-[var(--oa-ink-1)]">
                  允许受控文本修改
                </p>
                <p className="text-oa-micro text-[var(--oa-ink-3)]">
                  默认关闭（只读）。开启后模型可在审批通过时新建、修改或局部替换受控文本文件，不支持删除文件；每次写入均展示差异并在落盘前核验文件版本。
                </p>
              </div>
              <OaSwitch
                testId="workspace-allow-write-switch"
                checked={allowWriteInput}
                disabled={isSaving}
                ariaLabel="切换工作区受控文本修改授权"
                onCheckedChange={setAllowWriteInput}
              />
            </div>

            {isCreate ? (
              <label
                data-testid="workspace-disclosure-box"
                className="flex cursor-pointer items-start gap-3 rounded-[var(--oa-r-card)] border border-[var(--oa-line)] bg-[var(--oa-field)] px-4 py-3.5"
              >
                <input
                  type="checkbox"
                  data-testid="workspace-disclosure-checkbox"
                  checked={disclosureConfirmed}
                  disabled={isSaving}
                  onChange={(e) => setDisclosureConfirmed(e.target.checked)}
                  className="mt-1 size-4 shrink-0 accent-[var(--oa-gold)]"
                />
                <span className="space-y-1 text-oa-meta leading-relaxed text-[var(--oa-ink-2)]">
                  <span className="flex items-center gap-1.5 font-medium text-[var(--oa-ink-1)]">
                    <ShieldCheck
                      className="size-4 shrink-0 text-[var(--oa-gold)]"
                      aria-hidden="true"
                    />
                    <span>我已确认安全边界与数据去向说明</span>
                  </span>
                  <span className="block text-oa-micro text-[var(--oa-ink-3)]">
                    {WORKSPACE_DATA_NOTICE}
                  </span>
                </span>
              </label>
            ) : (
              <p className="text-oa-micro leading-relaxed text-[var(--oa-ink-3)]">
                {WORKSPACE_DATA_NOTICE}
              </p>
            )}

            {formError ? (
              <div
                role="alert"
                data-testid="workspace-form-error"
                className="flex items-start gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-danger)]/40 bg-[var(--oa-danger-soft)] px-3.5 py-2.5 text-oa-meta text-[var(--oa-danger)]"
              >
                <AlertTriangle
                  className="mt-0.5 size-4 shrink-0"
                  aria-hidden="true"
                />
                <span>{formError}</span>
              </div>
            ) : null}
          </section>

          {!isCreate && baseline ? (
            <WorkspacePreviewPanel key={baseline.version} baseline={baseline} pathChanged={pathChanged} />
          ) : null}
        </div>
      </div>

      <DirtySaveBar
        isDirty={isCreate ? isDirty || disclosureConfirmed : isDirty}
        isSaving={isSaving}
        canSave={canSave}
        saveDisabledReason={
          isCreate && trimmedPath.length > 0 && trimmedAlias.length > 0 && !disclosureConfirmed
            ? "请先勾选确认安全边界与数据去向说明"
            : trimmedPath.length === 0
              ? "请填写本机目录路径"
              : trimmedAlias.length === 0
                ? "请填写工作区别名"
                : undefined
        }
        saveLabel={isCreate ? "登记工作区" : "保存更改"}
        onDiscard={handleDiscard}
        onSave={() => {
          void handleSave();
        }}
        conflictMessage={conflictMessage}
        onReloadLatest={() => {
          void handleReloadLatest();
        }}
      />
    </>
  );
}
