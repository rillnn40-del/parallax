import type { ToolResultContent } from "@parallax/shared";
import { AlertTriangle, Check, Copy, FileDiff, FileWarning } from "lucide-react";
import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import { OaBadge, copyTextWithFallback } from "../../shared/Primitives.tsx";
import { WORKSPACE_FILE_UNAVAILABLE_REASONS } from "../resultPresentation.ts";
import { DocumentReaderErrorBoundary } from "./DocumentReaderErrorBoundary.tsx";

const LazyRichDocumentRenderer = lazy(
  () => import("./RichDocumentRenderer.tsx"),
);

export interface WorkspaceDiffViewProps {
  readonly content: Extract<ToolResultContent, { kind: "workspace_diff" }>;
  readonly isDocked: boolean;
}

const OPERATION_LABELS: Record<"create" | "modify" | "replace", string> = {
  create: "新建文件",
  modify: "整文修改",
  replace: "局部替换",
};

export function isMarkdownWorkspacePath(relativePath: string): boolean {
  return /\.(?:md|markdown)$/i.test(relativePath.trim());
}

/**
 * Reconstructs plain text from a pure creation unified diff (`--- /dev/null`).
 * Returns null whenever any deletion or non-addition context line appears so
 * partial modify/replace diffs are never mispresented as full documents.
 */
export function extractCreatedTextFromUnifiedDiff(diffText: string): string | null {
  const lines = diffText.split(/\r?\n/);
  const bodyLines: string[] = [];
  let sawHunk = false;

  for (const line of lines) {
    if (!sawHunk && (line.startsWith("--- ") || line.startsWith("+++ "))) {
      continue;
    }
    if (line.startsWith("@@")) {
      sawHunk = true;
      continue;
    }
    if (
      line === "\\ No newline at end of file" ||
      line.startsWith("…（")
    ) {
      continue;
    }
    if (line.startsWith("+")) {
      bodyLines.push(line.slice(1));
      continue;
    }
    if (line.length === 0 && !sawHunk) {
      continue;
    }
    return null;
  }

  return bodyLines.length > 0 ? bodyLines.join("\n") : null;
}

export function renderUnifiedDiffLines(diffText: string) {
  const lines = diffText.split(/\r?\n/);
  return lines.map((line, index) => {
    const key = `${String(index)}-${line.slice(0, 12)}`;
    if (line.startsWith("+++") || line.startsWith("---")) {
      return (
        <div
          key={key}
          className="px-3 py-0.5 font-mono text-oa-micro font-medium leading-[1.6] whitespace-pre-wrap break-words text-[var(--oa-ink-3)]"
        >
          {line}
        </div>
      );
    }
    if (line.startsWith("@@")) {
      return (
        <div
          key={key}
          className="bg-[var(--oa-fill-soft)] px-3 py-0.5 font-mono text-oa-micro leading-[1.6] whitespace-pre-wrap break-words text-[var(--oa-cyan)]"
        >
          {line}
        </div>
      );
    }
    if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) {
      const marker = line[0] ?? " ";
      const body = line.slice(1);
      const rowBg =
        marker === "+"
          ? "bg-[var(--oa-ok)]/10"
          : marker === "-"
            ? "bg-[var(--oa-danger)]/10"
            : "";
      const markerClass =
        marker === "+"
          ? "text-[var(--oa-ok)]"
          : marker === "-"
            ? "text-[var(--oa-danger)]"
            : "text-[var(--oa-ink-4)]";
      const bodyClass =
        marker === "-"
          ? "text-[var(--oa-ink-2)]"
          : "text-[var(--oa-ink-1)]";
      return (
        <div
          key={key}
          className={`flex items-start font-mono text-oa-micro leading-[1.68] ${rowBg}`}
        >
          <span
            className={`w-6 shrink-0 select-none py-0.5 text-center font-semibold ${markerClass}`}
          >
            {marker}
          </span>
          <span
            className={`min-w-0 flex-1 py-0.5 pr-3 whitespace-pre-wrap break-words ${bodyClass}`}
          >
            {body.length > 0 ? body : "\u00A0"}
          </span>
        </div>
      );
    }
    return (
      <div
        key={key}
        className="px-3 py-0.5 font-mono text-oa-micro leading-[1.65] whitespace-pre-wrap break-words text-[var(--oa-ink-3)]"
      >
        {line.length > 0 ? line : "\u00A0"}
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

  const createdMarkdownText = useMemo(() => {
    if (
      diffRef.operation !== "create" ||
      !isMarkdownWorkspacePath(diffRef.relativePath) ||
      diffText === undefined
    ) {
      return null;
    }
    return extractCreatedTextFromUnifiedDiff(diffText);
  }, [diffRef.operation, diffRef.relativePath, diffText]);

  const canPreviewMarkdown = createdMarkdownText !== null;
  const [viewMode, setViewMode] = useState<"preview" | "diff">(
    canPreviewMarkdown ? "preview" : "diff",
  );

  useEffect(() => {
    setViewMode(canPreviewMarkdown ? "preview" : "diff");
  }, [canPreviewMarkdown, diffRef.operation, diffRef.relativePath]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const effectiveMode = canPreviewMarkdown ? viewMode : "diff";
  const wellSurface = isDocked ? "bg-[var(--oa-canvas)]/55" : "bg-[var(--oa-field)]";

  const handleCopy = async () => {
    const payload =
      effectiveMode === "preview" && createdMarkdownText !== null
        ? createdMarkdownText
        : diffText;
    if (!payload) return;
    if (await copyTextWithFallback(payload)) {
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
          <div className="flex shrink-0 items-center gap-1.5">
            {canPreviewMarkdown ? (
              <div
                role="group"
                aria-label="查看模式"
                className="inline-flex items-center rounded-[var(--oa-r-in)] border border-[var(--oa-rule)] bg-[var(--oa-canvas)]/70 p-0.5 text-oa-micro"
              >
                <button
                  type="button"
                  data-testid="workspace-diff-mode-preview"
                  aria-pressed={effectiveMode === "preview"}
                  onClick={() => setViewMode("preview")}
                  className={`rounded-[calc(var(--oa-r-in)-2px)] px-2 py-0.5 transition-[background-color,color] duration-[120ms] ${
                    effectiveMode === "preview"
                      ? "bg-[var(--oa-fill)] font-medium text-[var(--oa-ink-1)]"
                      : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                  }`}
                >
                  排版预览
                </button>
                <button
                  type="button"
                  data-testid="workspace-diff-mode-diff"
                  aria-pressed={effectiveMode === "diff"}
                  onClick={() => setViewMode("diff")}
                  className={`rounded-[calc(var(--oa-r-in)-2px)] px-2 py-0.5 transition-[background-color,color] duration-[120ms] ${
                    effectiveMode === "diff"
                      ? "bg-[var(--oa-fill)] font-medium text-[var(--oa-ink-1)]"
                      : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                  }`}
                >
                  原始差异
                </button>
              </div>
            ) : null}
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
                    <span>{effectiveMode === "preview" ? "复制正文" : "复制差异"}</span>
                  </>
                )}
              </button>
            ) : null}
          </div>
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
        effectiveMode === "preview" && createdMarkdownText !== null ? (
          <div
            data-testid="workspace-diff-body"
            className={`rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] px-5 py-4 ${wellSurface}`}
          >
            <div data-testid="workspace-diff-preview">
              <DocumentReaderErrorBoundary
                fallbackText={createdMarkdownText}
                resetKey={`${diffRef.workspaceId}:${diffRef.relativePath}:preview`}
              >
                <Suspense
                  fallback={
                    <div className="whitespace-pre-wrap text-oa-body leading-[1.7] text-[var(--oa-ink-1)]">
                      {createdMarkdownText}
                    </div>
                  }
                >
                  <LazyRichDocumentRenderer
                    content={createdMarkdownText}
                    isDocked={isDocked}
                  />
                </Suspense>
              </DocumentReaderErrorBoundary>
            </div>
            {diffRef.truncated ? (
              <p className="mt-3 border-t border-[var(--oa-rule)] pt-2.5 text-oa-micro text-[var(--oa-ink-3)]">
                仅预览已记录的前段内容，完整文件请在本机查看。
              </p>
            ) : null}
          </div>
        ) : (
          <div
            data-testid="workspace-diff-body"
            className={`overflow-x-auto rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] py-2 ${wellSurface}`}
          >
            {renderUnifiedDiffLines(diffText)}
          </div>
        )
      ) : null}
    </div>
  );
}
