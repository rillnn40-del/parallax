import type { WorkspaceDto } from "@parallax/shared";
import {
  AlertTriangle,
  FolderOpen,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import { formatCalibratedRelativeTime } from "../../../lib/api.ts";
import { ConfirmDialog } from "../shared/ConfirmDialog.tsx";
import { CassiniArcs } from "../shared/Motifs.tsx";
import {
  DelayedSkeleton,
  OaButton,
  OaSwitch,
} from "../shared/Primitives.tsx";
import { useImeDebouncedSearch } from "../shared/useImeGuard.ts";
import { useWorkspaceMutations } from "./useWorkspaces.ts";
import {
  WORKSPACE_DATA_NOTICE,
  WORKSPACE_MAX_COUNT,
} from "./workspacePresentation.ts";

export interface WorkspaceListPaneProps {
  readonly workspaces: readonly WorkspaceDto[];
  readonly isInitialLoading: boolean;
  readonly isError: boolean;
  readonly errorMessage?: string;
  readonly serverOffsetMs?: number;
  readonly onRetry: () => void;
  readonly onCreateWorkspace: () => void;
  readonly onEditWorkspace: (workspaceId: string) => void;
}

export function WorkspaceListPane({
  workspaces,
  isInitialLoading,
  isError,
  errorMessage,
  serverOffsetMs = 0,
  onRetry,
  onCreateWorkspace,
  onEditWorkspace,
}: WorkspaceListPaneProps) {
  const mutations = useWorkspaceMutations();
  const search = useImeDebouncedSearch("", 140);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const trimmedQuery = search.debouncedValue.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();

  const filteredWorkspaces = useMemo(() => {
    if (!normalizedQuery) {
      return workspaces;
    }
    return workspaces.filter((ws) => {
      const haystack = `${ws.alias} ${ws.rootPath}`.toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [normalizedQuery, workspaces]);

  const liveDeleteTarget = useMemo(
    () =>
      deleteTargetId
        ? (workspaces.find((ws) => ws.id === deleteTargetId) ?? null)
        : null,
    [deleteTargetId, workspaces],
  );

  const isAtLimit = workspaces.length >= WORKSPACE_MAX_COUNT;
  const nowMs = Date.now();

  return (
    <div data-testid="workspace-list-pane">
      {/* Compact search bar */}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="flex min-w-[200px] flex-1 items-center gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] py-1.5 pr-2 pl-3.5 transition-[border-color,background-color] duration-[140ms] focus-within:border-[var(--oa-line-hover)] focus-within:bg-[var(--oa-field-focus)]">
          <Search
            className="size-4 shrink-0 text-[var(--oa-ink-3)]"
            aria-hidden="true"
          />
          <input
            type="text"
            data-testid="workspace-search-input"
            value={search.inputValue}
            aria-label="搜索工作区"
            placeholder="搜索工作区别名或本机目录路径…"
            onChange={(e) => search.setInputValue(e.target.value)}
            {...search.ime.compositionProps}
            onKeyDown={(e) => {
              if (search.ime.isConfirmBlocked(e)) {
                if (e.key === "Escape" || e.key === "Enter") {
                  e.stopPropagation();
                }
                return;
              }
              if (e.key === "Escape" && search.inputValue.length > 0) {
                e.preventDefault();
                e.stopPropagation();
                search.setImmediate("");
              }
            }}
            className="min-w-0 flex-1 bg-transparent py-0.5 text-oa-body text-[var(--oa-ink-1)] placeholder:text-[var(--oa-ink-3)] focus:outline-none focus-visible:outline-none"
          />
          {search.inputValue.length > 0 ? (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => search.setImmediate("")}
              className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>

      <p className="mb-3 text-oa-micro leading-relaxed text-[var(--oa-ink-3)]">
        {WORKSPACE_DATA_NOTICE}
      </p>

      {isAtLimit ? (
        <p className="mb-4 text-oa-meta text-[var(--oa-warn)]">
          已达到 {String(WORKSPACE_MAX_COUNT)} 个工作区上限，移除不需要的目录后可继续登记。
        </p>
      ) : null}

      {isInitialLoading && workspaces.length === 0 ? (
        <div className="space-y-3 py-4" aria-label="正在加载授权工作区">
          <DelayedSkeleton className="h-20 w-full" />
          <DelayedSkeleton className="h-20 w-full" />
        </div>
      ) : isError && workspaces.length === 0 ? (
        <div className="py-16 text-center">
          <p className="text-oa-ctl text-[var(--oa-ink-1)]">
            加载工作区列表失败
          </p>
          {errorMessage ? (
            <p className="mt-1 text-oa-meta text-[var(--oa-ink-3)]">
              {errorMessage}
            </p>
          ) : null}
          <div className="mt-4">
            <OaButton variant="secondary" size="sm" onClick={onRetry}>
              重试
            </OaButton>
          </div>
        </div>
      ) : workspaces.length === 0 ? (
        <div
          data-testid="workspace-empty-state"
          className="relative flex flex-col items-center justify-center py-20 text-center"
        >
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <CassiniArcs />
          </div>
          <div className="relative z-[var(--oa-z-base)] max-w-md space-y-2.5">
            <p className="text-oa-lead font-medium text-[var(--oa-ink-1)]">
              尚未登记本机工作区
            </p>
            <p className="text-oa-meta leading-relaxed text-[var(--oa-ink-3)]">
              登记指定的本机文件夹后，对话中的模型可在你的授权和审批范围内只读检索文本文件，并在回复中生成可核验的来源引用。
            </p>
            <div className="pt-2">
              <OaButton
                variant="primary"
                size="md"
                data-testid="workspace-empty-create-btn"
                onClick={onCreateWorkspace}
              >
                <Plus className="size-4" aria-hidden="true" />
                <span>登记工作区</span>
              </OaButton>
            </div>
          </div>
        </div>
      ) : filteredWorkspaces.length === 0 ? (
        <div className="py-16 text-center">
          <p className="text-oa-ctl text-[var(--oa-ink-2)]">
            没有匹配「{trimmedQuery}」的工作区
          </p>
          <div className="mt-4">
            <OaButton
              variant="secondary"
              size="sm"
              onClick={() => search.setImmediate("")}
            >
              清空搜索
            </OaButton>
          </div>
        </div>
      ) : (
        <ul
          aria-label="已登记工作区列表"
          className="divide-y divide-[var(--oa-rule)]"
        >
          {filteredWorkspaces.map((ws) => {
            const isBusy = mutations.busyIds.has(ws.id);
            return (
              <li
                key={ws.id}
                data-testid={`workspace-row-${ws.id}`}
                className="flex flex-col gap-3 py-4 sm:flex-row sm:items-start sm:justify-between sm:gap-4"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <FolderOpen
                      className={`size-4 shrink-0 ${
                        ws.enabled && ws.exists
                          ? "text-[var(--oa-gold)]"
                          : "text-[var(--oa-ink-3)]"
                      }`}
                      aria-hidden="true"
                    />
                    <span
                      className={`text-oa-body font-medium ${
                        ws.enabled
                          ? "text-[var(--oa-ink-1)]"
                          : "text-[var(--oa-ink-2)]"
                      }`}
                    >
                      {ws.alias}
                    </span>
                    <span
                      data-testid={`workspace-status-${ws.id}`}
                      className={`shrink-0 rounded-[var(--oa-r-in)] px-1.5 py-0.5 text-oa-micro ${
                        !ws.exists
                          ? "bg-[var(--oa-warn-soft)] text-[var(--oa-warn)]"
                          : ws.enabled
                            ? "bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
                            : "bg-[var(--oa-fill-soft)] text-[var(--oa-ink-3)]"
                      }`}
                    >
                      {!ws.exists
                        ? "目录不可访问"
                        : ws.enabled
                          ? ws.allowWrite
                            ? "已启用 · 可写入"
                            : "已启用 · 只读"
                          : "已停用"}
                    </span>
                  </div>

                  <p
                    title={ws.rootPath}
                    className="truncate font-mono text-oa-meta text-[var(--oa-ink-3)]"
                  >
                    {ws.rootPath}
                  </p>

                  <div className="oa-tnum flex flex-wrap items-center gap-x-2 gap-y-0.5 text-oa-micro text-[var(--oa-ink-4)]">
                    <span>
                      更新于{" "}
                      {formatCalibratedRelativeTime(
                        ws.updatedAtMs,
                        nowMs,
                        serverOffsetMs,
                      )}
                    </span>
                    {!ws.exists ? (
                      <span className="inline-flex items-center gap-1 text-[var(--oa-warn)]">
                        <AlertTriangle className="size-3" aria-hidden="true" />
                        <span>请检查目录是否已移动或移除</span>
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2 sm:pt-0.5">
                  <OaSwitch
                    testId={`workspace-toggle-${ws.id}`}
                    checked={ws.enabled}
                    disabled={isBusy}
                    ariaLabel={`切换工作区「${ws.alias}」全局授权开关`}
                    onCheckedChange={(checked) => {
                      void mutations.update(ws.id, {
                        expectedVersion: ws.version,
                        enabled: checked,
                      });
                    }}
                  />
                  <OaButton
                    variant="secondary"
                    size="sm"
                    data-testid={`workspace-edit-${ws.id}`}
                    disabled={isBusy}
                    onClick={() => onEditWorkspace(ws.id)}
                  >
                    <Pencil className="size-3" aria-hidden="true" />
                    <span>编辑</span>
                  </OaButton>
                  <button
                    type="button"
                    aria-label={`移除工作区「${ws.alias}」`}
                    data-testid={`workspace-delete-${ws.id}`}
                    disabled={isBusy}
                    onClick={() => setDeleteTargetId(ws.id)}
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
        open={Boolean(deleteTargetId && liveDeleteTarget)}
        onOpenChange={(open) => {
          if (!open && !deleteBusy) {
            setDeleteTargetId(null);
          }
        }}
        title={
          liveDeleteTarget
            ? `移除工作区「${liveDeleteTarget.alias}」？`
            : "移除工作区？"
        }
        description="移除后将立即撤销所有会话对该目录的只读授权并取消等待中的读取请求，已生成的来源引用也将不可再打开。不会删除你本机磁盘上的任何文件，也不会清空执行台账。"
        confirmLabel="确认移除"
        cancelLabel="取消"
        tone="danger"
        busy={deleteBusy}
        testId="workspace-delete-confirm-dialog"
        onConfirm={async () => {
          if (!liveDeleteTarget || deleteBusy) {
            return;
          }
          setDeleteBusy(true);
          try {
            const res = await mutations.remove(
              liveDeleteTarget.id,
              liveDeleteTarget.alias,
            );
            if (res.ok) {
              setDeleteTargetId(null);
            }
          } finally {
            setDeleteBusy(false);
          }
        }}
      />
    </div>
  );
}
