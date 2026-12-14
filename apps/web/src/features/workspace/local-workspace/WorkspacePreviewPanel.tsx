import type { WorkspaceDto } from "@parallax/shared";
import { ArrowUp, FileText, Folder, RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import { DelayedSkeleton, OaButton } from "../shared/Primitives.tsx";
import { useWorkspacePreview } from "./useWorkspaces.ts";
import { formatFileBytes } from "./workspacePresentation.ts";

export function WorkspacePreviewPanel({ baseline, pathChanged }: {
  readonly baseline: WorkspaceDto;
  readonly pathChanged: boolean;
}) {
  const [previewPath, setPreviewPath] = useState("");
  const previewQuery = useWorkspacePreview(
    baseline.id,
    previewPath,
    { enabled: baseline.exists },
  );

  const parentPreviewPath = useMemo(() => {
    if (!previewPath) return null;
    const parts = previewPath.split("/").filter(Boolean);
    parts.pop();
    return parts.join("/");
  }, [previewPath]);

  return (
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
  );
}
