import { Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { EditStageScaffold } from "../shared/EditStageScaffold.tsx";
import { OaButton } from "../shared/Primitives.tsx";
import type { DirtyGuardHandler } from "../shell/WorkspaceShell.tsx";
import { useWorkspaceMutations, useWorkspaces } from "./useWorkspaces.ts";
import { WorkspaceEditFormBody } from "./WorkspaceEditFormBody.tsx";

export interface WorkspaceEditViewProps {
  readonly workspaceId: string;
  readonly onBack: () => void;
  readonly onCreatedNavigate: (createdId: string) => void;
  readonly onRegisterDirtyGuard: (handler: DirtyGuardHandler | null) => void;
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
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const busy = mutations.busyIds.has(workspaceId);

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
            disabled={busy}
            onClick={() => setDeletingId(workspaceId)}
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
        open: deletingId === workspaceId,
        onOpenChange: (open) => setDeletingId(open ? workspaceId : null),
        title: workspace
          ? `移除工作区「${workspace.alias}」？`
          : "移除工作区？",
        description:
          "移除后将立即撤销所有会话对该目录的只读授权并取消等待中的读取请求，不会删除你本机磁盘上的任何文件。",
        testId: "workspace-edit-delete-dialog",
        canConfirm: Boolean(workspace) && !busy,
        onConfirm: async () => {
          if (!workspace) return false;
          const res = await mutations.remove(workspace.id, workspace.alias);
          return res.ok;
        },
      }}
    >
      {!isCreate && !workspace ? (
        <div role="alert" className="flex flex-1 items-center justify-center gap-3 text-oa-body text-[var(--oa-ink-2)]">
          无法加载工作区信息。
          <OaButton variant="secondary" size="sm" onClick={() => void workspacesQuery.refetch()}>
            重试
          </OaButton>
        </div>
      ) : (
        <WorkspaceEditFormBody
          key={workspaceId}
          mutations={mutations}
          initialWorkspace={workspace}
          latestWorkspace={workspace}
          isCreate={isCreate}
          onCreatedNavigate={onCreatedNavigate}
          onRegisterDirtyGuard={onRegisterDirtyGuard}
          onReloadWorkspaces={async () => {
            const result = await workspacesQuery.refetch();
            if (!result.isSuccess) return null;
            return result.data.workspaces.find(item => item.id === workspaceId) ?? null;
          }}
        />
      )}
    </EditStageScaffold>
  );
}
