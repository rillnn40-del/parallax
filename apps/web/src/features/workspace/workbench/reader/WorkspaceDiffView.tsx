import type { ToolResultContent } from "@parallax/shared";
import { AlertTriangle, Check, Copy, FileDiff, FileWarning } from "lucide-react";
import { useEffect, useState } from "react";
import { OaBadge, copyTextWithFallback } from "../../shared/Primitives.tsx";
import { WORKSPACE_FILE_UNAVAILABLE_REASONS } from "../resultPresentation.ts";

export interface WorkspaceDiffViewProps {
  readonly content: Extract<ToolResultContent, { kind: "workspace_diff" }>;
  readonly isDocked: boolean;
}

const OPERATION_LABELS: Record<"create" | "modify" | "replace", string> = {
  create: "新建文件",
  modify: "整文修改",
  replace: "局部替换",
};

export function renderUnifiedDiffLines(diffText: string) {
  const lines = diffText.split(/\r?\n/);
  return lines.map((line, index) => {
    const lineClass = line.startsWith("+++") || line.startsWith("---")
      ? "text-[var(--oa-ink-3)] font-medium"
      : line.startsWith("@@")
        ? "text-[var(--oa-cyan)] bg-[var(--oa-fill-soft)]"
        : line.startsWith("+")
          ? "text-[var(--oa-ok)] bg-[var(--oa-ok)]/10"
          : line.startsWith("-")
            ? "text-[var(--oa-danger)] bg-[var(--oa-danger)]/10"
            : "text-[var(--oa-ink-2)]";
    return (
      <div
        key={`${String(index)}-${line.slice(0, 12)}`}
        className={`px-2.5 py-0.5 font-mono text-oa-micro leading-[1.6] whitespace-pre-wrap break-all ${lineClass}`}
      >
        {line.length > 0 ? line : " "}
      </div>
    );
  });
}

/**
 * Strictly read-only viewer for committed P6 workspace text edit diffs.
 * Opening a historical citation never commits, approves, or replays a write.
 */
export function WorkspaceDiffView({ content, isDocked }: WorkspaceDiffViewProps) {
  const [copied, setCopied] = useState(false);
  const { diffRef, diffText, versionChanged, unavailableReason } = content;

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const wellSurface = isDocked ? "bg-[var(--oa-canvas)]/55" : "bg-[var(--oa-field)]";

  const handleCopy = async () => {
    if (!diffText) return;
    if (await copyTextWithFallback(diffText)) {
      setCopied(true);
    }
  };

  return (
    <div data-testid="doc-workspace-diff-view" className="space-y-3.5">
      <div className={`rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] px-4 py-3 ${wellSurface}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <FileDiff className="size-4 shrink-0 text-[var(--oa-gold)]" aria-hidden="true" />
            <OaBadge tone="gold" className="px-2 py-0 text-oa-micro font-normal">
              {OPERATION_LABELS[diffRef.operation]}
            </OaBadge>
            <span className="truncate text-oa-ctl font-medium text-[var(--oa-ink-1)]">
              {diffRef.workspaceAlias}
            </span>
            <span className="text-oa-micro text-[var(--oa-ink-4)]">/</span>
            <span
              data-testid="workspace-diff-relpath"
              className="truncate font-mono text-oa-meta text-[var(--oa-ink-2)]"
            >
              {diffRef.relativePath}
            </span>
          </div>
          {diffText !== undefined ? (
            <button
              type="button"
              data-testid="workspace-diff-copy-btn"
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1 rounded-[var(--oa-r-in)] px-2 py-0.5 text-oa-micro text-[var(--oa-ink-3)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
            >
              {copied ? (
                <>
                  <Check className="size-3 text-[var(--oa-ok)]" aria-hidden="true" />
                  <span className="text-[var(--oa-ok)]">已复制</span>
                </>
              ) : (
                <>
                  <Copy className="size-3" aria-hidden="true" />
                  <span>复制差异</span>
                </>
              )}
            </button>
          ) : null}
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-oa-micro text-[var(--oa-ink-3)]">
          <span data-testid="workspace-diff-stats" className="oa-tnum font-mono">
            <span className="text-[var(--oa-ok)]">+{String(diffRef.addedLines)}</span>
            {" / "}
            <span className="text-[var(--oa-danger)]">-{String(diffRef.removedLines)}</span>
            {" 行"}
          </span>
          {diffRef.truncated ? (
            <>
              <span>·</span>
              <span data-testid="workspace-diff-truncated">差异已按安全上限截断</span>
            </>
          ) : null}
          <span>·</span>
          <span>历史只读记录，查看不会再次修改磁盘</span>
        </div>
      </div>

      {versionChanged && !unavailableReason ? (
        <div
          role="status"
          data-testid="workspace-diff-version-changed"
          className="flex items-start gap-2.5 rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-3.5 py-2.5 text-oa-meta leading-[1.6] text-[var(--oa-warn)]"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <div>
            <p className="font-medium">文件在此次修改后又发生了磁盘变化</p>
            <p className="mt-0.5 text-oa-micro text-[var(--oa-ink-2)]">
              下方仍展示当时已提交的历史差异记录，当前本机磁盘文件已不同于本次写入后的版本。
            </p>
          </div>
        </div>
      ) : null}

      {unavailableReason ? (
        <div
          data-testid="workspace-diff-unavailable"
          className={`space-y-2 rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] p-5 ${wellSurface}`}
        >
          <div className="flex items-center gap-2 text-oa-body font-medium text-[var(--oa-ink-1)]">
            <FileWarning className="size-4 text-[var(--oa-warn)]" aria-hidden="true" />
            <span>{WORKSPACE_FILE_UNAVAILABLE_REASONS[unavailableReason].title}</span>
          </div>
          <p className="text-oa-meta leading-[1.68] text-[var(--oa-ink-3)]">
            {WORKSPACE_FILE_UNAVAILABLE_REASONS[unavailableReason].detail}
          </p>
        </div>
      ) : diffText !== undefined ? (
        <div
          data-testid="workspace-diff-body"
          className={`overflow-x-auto rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] py-2 ${wellSurface}`}
        >
          {renderUnifiedDiffLines(diffText)}
        </div>
      ) : null}
    </div>
  );
}
