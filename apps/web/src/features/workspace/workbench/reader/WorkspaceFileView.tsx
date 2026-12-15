import type { ToolResultContent } from "@parallax/shared";
import { AlertTriangle, Check, Copy, FileCode2, FileWarning } from "lucide-react";
import { Suspense, lazy, useEffect, useState } from "react";
import { copyTextWithFallback } from "../../shared/Primitives.tsx";
import { WORKSPACE_FILE_UNAVAILABLE_REASONS } from "../resultPresentation.ts";
import { DocumentReaderErrorBoundary } from "./DocumentReaderErrorBoundary.tsx";
import { isMarkdownWorkspacePath } from "./WorkspaceDiffView.tsx";

const LazyRichDocumentRenderer = lazy(
  () => import("./RichDocumentRenderer.tsx"),
);

export interface WorkspaceFileViewProps {
  readonly content: Extract<ToolResultContent, { kind: "workspace_file" }>;
  readonly isDocked: boolean;
}

/**
 * Read-only viewer for P5 workspace file citations. Re-verifies live disk
 * contents on demand without persisting file bodies in SQLite or forwarding
 * them back to any model; warns clearly when the source file changed on disk.
 */
export function WorkspaceFileView({
  content,
  isDocked,
}: WorkspaceFileViewProps) {
  const [copied, setCopied] = useState(false);
  const { fileRef, text, versionChanged, unavailableReason } = content;

  const canPreviewMarkdown =
    text !== undefined && isMarkdownWorkspacePath(fileRef.relativePath);
  const [viewMode, setViewMode] = useState<"preview" | "source">(
    canPreviewMarkdown ? "preview" : "source",
  );

  useEffect(() => {
    setViewMode(canPreviewMarkdown ? "preview" : "source");
  }, [canPreviewMarkdown, fileRef.relativePath]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const effectiveMode = canPreviewMarkdown ? viewMode : "source";
  const wellSurface = isDocked
    ? "bg-[var(--oa-canvas)]/55"
    : "bg-[var(--oa-field)]";

  const displayStart = content.currentStartLine ?? fileRef.startLine;
  const displayEnd = content.currentEndLine ?? fileRef.endLine;
  const displayTotal = content.currentTotalLines ?? fileRef.totalLines;
  const lines = text !== undefined ? text.split(/\r?\n/) : [];

  const handleCopy = async () => {
    if (!text) return;
    if (await copyTextWithFallback(text)) {
      setCopied(true);
    }
  };

  return (
    <div data-testid="doc-workspace-file-view" className="space-y-3.5">
      {/* Bound source provenance metadata */}
      <div
        className={`rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] px-4 py-3 ${wellSurface}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <FileCode2
              className="size-4 shrink-0 text-[var(--oa-gold)]"
              aria-hidden="true"
            />
            <span className="truncate text-oa-ctl font-medium text-[var(--oa-ink-1)]">
              {fileRef.workspaceAlias}
            </span>
            <span className="text-oa-micro text-[var(--oa-ink-4)]">/</span>
            <span
              data-testid="workspace-file-relpath"
              className="truncate font-mono text-oa-meta text-[var(--oa-ink-2)]"
            >
              {fileRef.relativePath}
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
                  data-testid="workspace-file-mode-preview"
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
                  data-testid="workspace-file-mode-source"
                  aria-pressed={effectiveMode === "source"}
                  onClick={() => setViewMode("source")}
                  className={`rounded-[calc(var(--oa-r-in)-2px)] px-2 py-0.5 transition-[background-color,color] duration-[120ms] ${
                    effectiveMode === "source"
                      ? "bg-[var(--oa-fill)] font-medium text-[var(--oa-ink-1)]"
                      : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                  }`}
                >
                  行号源码
                </button>
              </div>
            ) : null}
            {text !== undefined ? (
              <button
                type="button"
                data-testid="workspace-file-copy-btn"
                onClick={() => {
                  void handleCopy();
                }}
                className="inline-flex items-center gap-1 rounded-[var(--oa-r-in)] px-2 py-0.5 text-oa-micro text-[var(--oa-ink-3)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
              >
                {copied ? (
                  <>
                    <Check
                      className="size-3 text-[var(--oa-ok)]"
                      aria-hidden="true"
                    />
                    <span className="text-[var(--oa-ok)]">已复制</span>
                  </>
                ) : (
                  <>
                    <Copy className="size-3" aria-hidden="true" />
                    <span>复制片段</span>
                  </>
                )}
              </button>
            ) : null}
          </div>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-oa-micro text-[var(--oa-ink-3)]">
          <span data-testid="workspace-file-line-range" className="oa-tnum font-mono">
            引用范围：第 {String(fileRef.startLine)}–{String(fileRef.endLine)} 行（原共{" "}
            {String(fileRef.totalLines)} 行）
          </span>
          {fileRef.truncated ? (
            <>
              <span>·</span>
              <span data-testid="workspace-file-truncated">已按长度预算分段</span>
            </>
          ) : null}
          <span>·</span>
          <span>按需从本机核验，不自动发给模型</span>
        </div>
      </div>

      {/* File version drift notice */}
      {versionChanged && !unavailableReason ? (
        <div
          role="status"
          data-testid="workspace-file-version-changed"
          className="flex items-start gap-2.5 rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-3.5 py-2.5 text-oa-meta leading-[1.6] text-[var(--oa-warn)]"
        >
          <AlertTriangle
            className="mt-0.5 size-4 shrink-0"
            aria-hidden="true"
          />
          <div>
            <p className="font-medium">源文件已在磁盘上更新</p>
            <p className="mt-0.5 text-oa-micro text-[var(--oa-ink-2)]">
              当前展示的是本机磁盘最新第 {String(displayStart)}–
              {String(displayEnd)} 行（现共 {String(displayTotal)}{" "}
              行），与该回复生成时的历史原文指纹不同，请勿将变更后的内容当作历史依据。
            </p>
          </div>
        </div>
      ) : null}

      {/* Unavailable reason or Markdown preview / numbered read-only snippet */}
      {unavailableReason ? (
        <div
          data-testid="workspace-file-unavailable"
          className={`space-y-2 rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] p-5 ${wellSurface}`}
        >
          <div className="flex items-center gap-2 text-oa-body font-medium text-[var(--oa-ink-1)]">
            <FileWarning
              className="size-4 text-[var(--oa-warn)]"
              aria-hidden="true"
            />
            <span>{WORKSPACE_FILE_UNAVAILABLE_REASONS[unavailableReason].title}</span>
          </div>
          <p className="text-oa-meta leading-[1.68] text-[var(--oa-ink-3)]">
            {WORKSPACE_FILE_UNAVAILABLE_REASONS[unavailableReason].detail}
          </p>
        </div>
      ) : effectiveMode === "preview" && text !== undefined ? (
        <div
          data-testid="workspace-file-snippet"
          className={`rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] px-5 py-4 ${wellSurface}`}
        >
          <div data-testid="workspace-file-preview">
            <DocumentReaderErrorBoundary
              fallbackText={text}
              resetKey={`${fileRef.workspaceId}:${fileRef.relativePath}:preview`}
            >
              <Suspense
                fallback={
                  <div className="whitespace-pre-wrap text-oa-body leading-[1.7] text-[var(--oa-ink-1)]">
                    {text}
                  </div>
                }
              >
                <LazyRichDocumentRenderer content={text} isDocked={isDocked} />
              </Suspense>
            </DocumentReaderErrorBoundary>
          </div>
        </div>
      ) : (
        <div
          data-testid="workspace-file-snippet"
          className={`overflow-x-auto rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] ${wellSurface}`}
        >
          <table className="w-full border-collapse font-mono text-oa-meta leading-[1.65]">
            <tbody>
              {lines.map((line, idx) => {
                const lineNo = displayStart + idx;
                return (
                  <tr
                    key={lineNo}
                    className="border-b border-[var(--oa-rule)]/40 last:border-b-0"
                  >
                    <td className="oa-tnum w-12 shrink-0 select-none border-r border-[var(--oa-rule)]/60 px-2.5 py-0.5 text-right align-top text-oa-micro text-[var(--oa-ink-4)]">
                      {String(lineNo)}
                    </td>
                    <td className="px-3.5 py-0.5 whitespace-pre-wrap break-words text-[var(--oa-ink-1)]">
                      {line.length > 0 ? line : "\u00A0"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
