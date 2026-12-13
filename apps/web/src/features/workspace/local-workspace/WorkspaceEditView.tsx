import type {
  ValidateWorkspacePathResponse,
  WorkspaceDto,
} from "@parallax/shared";
import {
  AlertTriangle,
  ArrowUp,
  CheckCircle2,
  FileText,
  Folder,
  FolderCheck,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { DirtySaveBar } from "../shared/DirtySaveBar.tsx";
import { EditStageScaffold } from "../shared/EditStageScaffold.tsx";
import {
  DelayedSkeleton,
  OaButton,
  OaInput,
  OaSwitch,
} from "../shared/Primitives.tsx";
import { useDirtySaveGuard } from "../shared/useDirtySaveGuard.ts";
import { useDraftRefresh } from "../shared/useDraftRefresh.ts";
import type { DirtyGuardHandler } from "../shell/WorkspaceShell.tsx";
import {
  useWorkspaceMutations,
  useWorkspacePreview,
  useWorkspaces,
} from "./useWorkspaces.ts";
import {
  WORKSPACE_BROWSER_PATH_NOTE,
  WORKSPACE_DATA_NOTICE,
  formatFileBytes,
} from "./workspacePresentation.ts";

export interface WorkspaceEditViewProps {
  readonly workspaceId: string;
  readonly onBack: () => void;
  readonly onCreatedNavigate: (createdId: string) => void;
  readonly onRegisterDirtyGuard: (handler: DirtyGuardHandler | null) => void;
}

interface WorkspaceEditFormBodyProps {
  readonly initialWorkspace: WorkspaceDto | null;
  readonly latestWorkspace: WorkspaceDto | null;
  readonly isCreate: boolean;
  readonly onCreatedNavigate: (createdId: string) => void;
  readonly onRegisterDirtyGuard: (handler: DirtyGuardHandler | null) => void;
  readonly onReloadWorkspaces: () => Promise<void>;
}

function WorkspaceEditFormBody({
  initialWorkspace,
  latestWorkspace,
  isCreate,
  onCreatedNavigate,
  onRegisterDirtyGuard,
  onReloadWorkspaces,
}: WorkspaceEditFormBodyProps) {
  const mutations = useWorkspaceMutations();
  const [baseline, setBaseline] = useState<WorkspaceDto | null>(
    initialWorkspace,
  );

  const [pathInput, setPathInput] = useState(initialWorkspace?.rootPath ?? "");
  const [aliasInput, setAliasInput] = useState(initialWorkspace?.alias ?? "");
  const [enabledInput, setEnabledInput] = useState(
    initialWorkspace?.enabled ?? true,
  );
  const [disclosureConfirmed, setDisclosureConfirmed] = useState(!isCreate);

  const [validating, setValidating] = useState(false);
  const [validationResult, setValidationResult] =
    useState<ValidateWorkspacePathResponse | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  const [formError, setFormError] = useState<string | null>(null);
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const isSavingRef = useRef(false);

  const [previewPath, setPreviewPath] = useState("");
  const previewQuery = useWorkspacePreview(
    !isCreate && baseline ? baseline.id : null,
    previewPath,
    { enabled: !isCreate && Boolean(baseline?.exists) },
  );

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

  const isDirty = pathChanged || aliasChanged || enabledChanged;

  const applySnapshot = useCallback(
    (snapshot: WorkspaceDto | null, keepEdits: boolean) => {
      if (!snapshot) return;
      const prev = baseline;
      setBaseline(snapshot);
      if (!keepEdits) {
        setPathInput(snapshot.rootPath);
        setAliasInput(snapshot.alias);
        setEnabledInput(snapshot.enabled);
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
      }
      setConflictMessage(null);
      setFormError(null);
    },
    [aliasInput, baseline, enabledInput, pathInput],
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
    if (isSaving) return false;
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
      setValidationResult(null);
      setConflictMessage(null);
      setPreviewPath("");
      return true;
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  }, [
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
    await onReloadWorkspaces();
    draftSync.keepDraft();
  }, [draftSync, onReloadWorkspaces]);

  const parentPreviewPath = useMemo(() => {
    if (!previewPath) return null;
    const parts = previewPath.split("/").filter(Boolean);
    parts.pop();
    return parts.join("/");
  }, [previewPath]);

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
                disabled={trimmedPath.length === 0 || validating || isSaving}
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

          {/* Section 2: Alias, global switch & data disclosure */}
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
                  全局启用只读授权
                </p>
                <p className="text-oa-micro text-[var(--oa-ink-3)]">
                  启用后新会话将默认继承此工作区，分叉会话仍默认关闭；停用后所有会话的读取权限和引用核验将立即失效。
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
                    <span>我已确认只读边界与数据去向说明</span>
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

          {/* Section 3: Bounded live directory preview (existing workspace only) */}
          {!isCreate && baseline ? (
            <section
              data-testid="workspace-preview-panel"
              className="space-y-3 border-t border-[var(--oa-rule)] pt-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-oa-ctl font-semibold text-[var(--oa-ink-1)]">
                    受限目录预览
                  </h2>
                  <p className="mt-0.5 font-mono text-oa-micro text-[var(--oa-ink-3)]">
                    {previewPath ? `/${previewPath}` : "/（工作区根目录）"}
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  {parentPreviewPath !== null ? (
                    <OaButton
                      variant="ghost"
                      size="sm"
                      data-testid="workspace-preview-up-btn"
                      onClick={() => setPreviewPath(parentPreviewPath)}
                    >
                      <ArrowUp className="size-3.5" aria-hidden="true" />
                      <span>上级目录</span>
                    </OaButton>
                  ) : null}
                  <OaButton
                    variant="secondary"
                    size="sm"
                    data-testid="workspace-preview-refresh-btn"
                    disabled={previewQuery.isFetching || !baseline.exists}
                    onClick={() => {
                      void previewQuery.refetch();
                    }}
                  >
                    <RefreshCw
                      className={`size-3.5 ${previewQuery.isFetching ? "animate-spin" : ""}`}
                      aria-hidden="true"
                    />
                    <span>刷新预览</span>
                  </OaButton>
                </div>
              </div>

              {pathChanged ? (
                <p className="text-oa-micro text-[var(--oa-warn)]">
                  你已修改目录路径，保存后目录预览将切换至新目录。
                </p>
              ) : null}

              {!baseline.exists ? (
                <div className="rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-4 py-3 text-oa-meta text-[var(--oa-warn)]">
                  当前登记的目录在本机上不可访问，无法预览内容。请更新目录路径或检查本机磁盘状态。
                </div>
              ) : previewQuery.isPending && !previewQuery.preview ? (
                <div className="space-y-2">
                  <DelayedSkeleton className="h-9 w-full" />
                  <DelayedSkeleton className="h-9 w-full" />
                </div>
              ) : previewQuery.isError ? (
                <div className="rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] bg-[var(--oa-field)] px-4 py-3 text-oa-meta text-[var(--oa-ink-3)]">
                  无法读取目录预览，请点击刷新重试。
                </div>
              ) : previewQuery.preview &&
                previewQuery.preview.entries.length === 0 ? (
                <div
                  data-testid="workspace-preview-empty"
                  className="rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] bg-[var(--oa-field)] px-4 py-5 text-center text-oa-meta text-[var(--oa-ink-3)]"
                >
                  此目录下暂无可见的普通文件或子目录（隐藏文件与敏感资源已自动过滤）。
                </div>
              ) : previewQuery.preview ? (
                <div className="overflow-hidden rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] bg-[var(--oa-field)]">
                  <ul
                    aria-label="目录内容预览"
                    className="divide-y divide-[var(--oa-rule)]"
                  >
                    {previewQuery.preview.entries.map((entry) => (
                      <li
                        key={entry.relativePath}
                        data-testid={`workspace-preview-entry-${entry.relativePath}`}
                        className="flex items-center justify-between gap-2 px-3.5 py-2 text-oa-meta"
                      >
                        {entry.kind === "dir" ? (
                          <button
                            type="button"
                            onClick={() => setPreviewPath(entry.relativePath)}
                            className="inline-flex min-w-0 flex-1 items-center gap-2 text-left text-[var(--oa-ink-1)] transition-colors hover:text-[var(--oa-gold)]"
                          >
                            <Folder
                              className="size-4 shrink-0 text-[var(--oa-gold)]"
                              aria-hidden="true"
                            />
                            <span className="truncate font-mono">
                              {entry.name}/
                            </span>
                          </button>
                        ) : (
                          <span className="inline-flex min-w-0 flex-1 items-center gap-2 text-[var(--oa-ink-2)]">
                            <FileText
                              className="size-4 shrink-0 text-[var(--oa-ink-3)]"
                              aria-hidden="true"
                            />
                            <span className="truncate font-mono">
                              {entry.name}
                            </span>
                          </span>
                        )}
                        {entry.kind === "file" &&
                        entry.sizeBytes !== undefined ? (
                          <span className="oa-tnum shrink-0 font-mono text-oa-micro text-[var(--oa-ink-4)]">
                            {formatFileBytes(entry.sizeBytes)}
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                  {previewQuery.preview.truncated ? (
                    <div className="border-t border-[var(--oa-rule)] px-3.5 py-2 text-oa-micro text-[var(--oa-ink-3)]">
                      目录内容较多，仅展示前{" "}
                      {String(previewQuery.preview.entries.length)} 项。
                    </div>
                  ) : null}
                </div>
              ) : null}
            </section>
          ) : null}
        </div>
      </div>

      <DirtySaveBar
        isDirty={isCreate ? isDirty || disclosureConfirmed : isDirty}
        isSaving={isSaving}
        canSave={canSave}
        saveDisabledReason={
          isCreate && trimmedPath.length > 0 && trimmedAlias.length > 0 && !disclosureConfirmed
            ? "请先勾选确认只读边界与数据去向说明"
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

export function WorkspaceEditView({
  workspaceId,
  onBack,
  onCreatedNavigate,
  onRegisterDirtyGuard,
}: WorkspaceEditViewProps) {
  const isCreate = workspaceId === "new";
  const workspacesQuery = useWorkspaces({ enabled: !isCreate });
  const mutations = useWorkspaceMutations();
  const [deleteOpen, setDeleteOpen] = useState(false);

  const workspace = useMemo(
    () =>
      isCreate
        ? null
        : (workspacesQuery.workspaces.find((item) => item.id === workspaceId) ??
          null),
    [isCreate, workspaceId, workspacesQuery.workspaces],
  );

  const isLoading =
    !isCreate && !workspace && workspacesQuery.isPending;
  const isMissing =
    !isCreate && !workspace && Boolean(workspacesQuery.data);

  return (
    <EditStageScaffold
      testId="workspace-edit-view"
      backTestId="workspace-edit-back-btn"
      backLabel="工作区"
      title={isCreate ? "登记本机工作区" : (workspace?.alias ?? "编辑工作区")}
      headerRight={
        !isCreate && workspace ? (
          <OaButton
            variant="danger"
            size="sm"
            data-testid="workspace-edit-delete-btn"
            onClick={() => setDeleteOpen(true)}
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
            <span>移除工作区</span>
          </OaButton>
        ) : undefined
      }
      isMissing={isMissing}
      missingMessage="找不到该工作区，可能已被移除。"
      missingBackLabel="返回工作区列表"
      isLoading={isLoading}
      onBack={onBack}
      onRegisterDirtyGuard={onRegisterDirtyGuard}
      deleteDialog={{
        open: deleteOpen,
        onOpenChange: setDeleteOpen,
        title: workspace
          ? `移除工作区「${workspace.alias}」？`
          : "移除工作区？",
        description:
          "移除后将立即撤销所有会话对该目录的只读授权并取消等待中的读取请求，不会删除你本机磁盘上的任何文件。",
        testId: "workspace-edit-delete-dialog",
        canConfirm: Boolean(workspace),
        onConfirm: async () => {
          if (!workspace) return false;
          const res = await mutations.remove(workspace.id, workspace.alias);
          return res.ok;
        },
      }}
    >
      <WorkspaceEditFormBody
        key={isCreate ? "new" : (workspace?.id ?? workspaceId)}
        initialWorkspace={workspace}
        latestWorkspace={workspace}
        isCreate={isCreate}
        onCreatedNavigate={onCreatedNavigate}
        onRegisterDirtyGuard={onRegisterDirtyGuard}
        onReloadWorkspaces={async () => {
          await workspacesQuery.refetch();
        }}
      />
    </EditStageScaffold>
  );
}
