import type { ToolResultContent } from "@parallax/shared";
import { AlertTriangle, Check, Copy, FileText, FileWarning } from "lucide-react";
import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import { DOCUMENT_FORMAT_LABELS } from "../../documents/documentDrafts.ts";
import { copyTextWithFallback } from "../../shared/Primitives.tsx";
import { DocumentReaderErrorBoundary } from "./DocumentReaderErrorBoundary.tsx";

const LazyRichDocumentRenderer = lazy(
  () => import("./RichDocumentRenderer.tsx"),
);

export interface DocumentSourceViewProps {
  readonly content: Extract<ToolResultContent, { kind: "document_excerpt" }>;
  readonly isDocked: boolean;
}

const UNAVAILABLE_COPY = {
  deleted: {
    title: "原文档已不可用或已从当前分支移除",
    detail: "该引用绑定的原始文档已删除或不在当前分支路径上，系统不会自动指向其他文档。",
  },
  version_changed: {
    title: "原文档版本已变化",
    detail: "该引用绑定的是历史版本与内容校验指纹，当前文档内容已发生变更，未自动替换为新版正文。",
  },
  unavailable: {
    title: "无法核验原文档文件",
    detail: "本机文档源文件丢失或校验失败，请重新上传后再查阅。",
  },
} as const;

function inferCodeFenceLang(filename: string, format: string): string {
  if (format === "json") return "json";
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    ts: "typescript",
    tsx: "tsx",
    js: "javascript",
    jsx: "jsx",
    mjs: "javascript",
    cjs: "javascript",
    py: "python",
    rs: "rust",
    go: "go",
    java: "java",
    c: "c",
    cc: "cpp",
    cpp: "cpp",
    h: "c",
    hpp: "cpp",
    cs: "csharp",
    rb: "ruby",
    php: "php",
    sh: "bash",
    bash: "bash",
    zsh: "bash",
    ps1: "powershell",
    sql: "sql",
    yaml: "yaml",
    yml: "yaml",
    toml: "toml",
    ini: "ini",
    xml: "xml",
    html: "html",
    htm: "html",
    css: "css",
    scss: "scss",
    json: "json",
    jsonl: "json",
    jsonc: "json",
  };
  return map[ext] ?? "";
}

function wrapInSafeCodeFence(text: string, lang: string): string {
  const matches = text.match(/`{3,}/g);
  const maxRun = matches ? Math.max(...matches.map((m) => m.length)) : 2;
  const fence = "`".repeat(maxRun + 1);
  return `${fence}${lang}\n${text}\n${fence}`;
}

export function DocumentSourceView({
  content,
  isDocked,
}: DocumentSourceViewProps) {
  const [copied, setCopied] = useState(false);
  const [viewMode, setViewMode] = useState<"reading" | "segments">("reading");
  const { docRef, segments, versionChanged, unavailableReason } = content;

  useEffect(() => {
    setViewMode("reading");
  }, [docRef.assetId, docRef.startUnit, docRef.endUnit]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const wellSurface = isDocked
    ? "bg-[var(--oa-canvas)]/55"
    : "bg-[var(--oa-field)]";
  const unit = docRef.unitKind === "page" ? "页" : "段";
  const rangeText =
    docRef.startUnit === docRef.endUnit
      ? `第 ${String(docRef.startUnit)} ${unit}`
      : `第 ${String(docRef.startUnit)}–${String(docRef.endUnit)} ${unit}`;

  const joinedPlainText = useMemo(
    () => (segments ? segments.map((s) => s.text).join("\n\n") : ""),
    [segments],
  );

  const isMarkdown = docRef.format === "markdown";
  const isCodeLike = docRef.format === "json" || docRef.format === "code";
  const richContent = useMemo(() => {
    if (!joinedPlainText) return "";
    if (isMarkdown) return joinedPlainText;
    if (isCodeLike) {
      return wrapInSafeCodeFence(
        joinedPlainText,
        inferCodeFenceLang(docRef.filename, docRef.format),
      );
    }
    return "";
  }, [docRef.filename, docRef.format, isCodeLike, isMarkdown, joinedPlainText]);

  const handleCopy = async () => {
    if (!joinedPlainText) return;
    if (await copyTextWithFallback(joinedPlainText)) {
      setCopied(true);
    }
  };

  return (
    <div data-testid="doc-document-excerpt-view" className="space-y-3">
      <div
        className={`flex flex-wrap items-center justify-between gap-2 rounded-[var(--oa-r-card)] px-3.5 py-2.5 ${wellSurface}`}
      >
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <FileText
              className="size-3.5 shrink-0 text-[var(--oa-gold)]"
              aria-hidden="true"
            />
            <span
              data-testid="doc-excerpt-filename"
              className="truncate text-oa-meta font-medium text-[var(--oa-ink-1)]"
            >
              {docRef.filename}
            </span>
          </div>
          <div className="oa-tnum flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-oa-micro text-[var(--oa-ink-3)]">
            <span className="font-mono">{DOCUMENT_FORMAT_LABELS[docRef.format]}</span>
            <span aria-hidden="true">·</span>
            <span data-testid="doc-excerpt-range">
              {rangeText}（共 {String(docRef.totalUnits)} {unit}）
            </span>
            {docRef.truncated ? (
              <>
                <span aria-hidden="true">·</span>
                <span data-testid="doc-excerpt-truncated">已截断</span>
              </>
            ) : null}
          </div>
        </div>

        {segments && segments.length > 0 && !unavailableReason ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <div
              role="group"
              aria-label="文档查看方式"
              className="inline-flex items-center gap-0.5 rounded-full bg-[var(--oa-canvas)]/60 p-0.5 text-oa-micro"
            >
              <button
                type="button"
                data-testid="doc-excerpt-mode-reading"
                aria-pressed={viewMode === "reading"}
                onClick={() => setViewMode("reading")}
                className={`h-6 rounded-full px-2 whitespace-nowrap transition-[background-color,color] duration-[120ms] ${
                  viewMode === "reading"
                    ? "bg-[var(--oa-fill-strong)] font-medium text-[var(--oa-ink-1)]"
                    : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                }`}
              >
                排版
              </button>
              <button
                type="button"
                data-testid="doc-excerpt-mode-segments"
                aria-pressed={viewMode === "segments"}
                onClick={() => setViewMode("segments")}
                className={`h-6 rounded-full px-2 whitespace-nowrap transition-[background-color,color] duration-[120ms] ${
                  viewMode === "segments"
                    ? "bg-[var(--oa-fill-strong)] font-medium text-[var(--oa-ink-1)]"
                    : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                }`}
              >
                原文
              </button>
            </div>
            <button
              type="button"
              data-testid="doc-excerpt-copy-btn"
              onClick={() => {
                void handleCopy();
              }}
              className="inline-flex h-6 items-center gap-1 rounded-full px-2 text-oa-micro whitespace-nowrap text-[var(--oa-ink-3)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
            >
              {copied ? (
                <>
                  <Check className="size-3 text-[var(--oa-ok)]" aria-hidden="true" />
                  <span className="text-[var(--oa-ok)]">已复制</span>
                </>
              ) : (
                <>
                  <Copy className="size-3" aria-hidden="true" />
                  <span>复制</span>
                </>
              )}
            </button>
          </div>
        ) : null}
      </div>

      {unavailableReason ? (
        <div
          data-testid="doc-excerpt-unavailable"
          className="rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] p-4 text-oa-meta"
        >
          <div className="flex items-center gap-2 font-medium text-[var(--oa-ink-1)]">
            {versionChanged ? (
              <AlertTriangle className="size-4 text-[var(--oa-warn)]" aria-hidden="true" />
            ) : (
              <FileWarning className="size-4 text-[var(--oa-warn)]" aria-hidden="true" />
            )}
            <span>{UNAVAILABLE_COPY[unavailableReason].title}</span>
          </div>
          <p className="mt-1.5 leading-[1.65] text-[var(--oa-ink-2)]">
            {UNAVAILABLE_COPY[unavailableReason].detail}
          </p>
        </div>
      ) : segments && segments.length > 0 ? (
        viewMode === "reading" && (isMarkdown || isCodeLike) ? (
          <div
            data-testid="doc-excerpt-segments"
            className={`rounded-[var(--oa-r-card)] px-4 py-3.5 ${wellSurface}`}
          >
            <DocumentReaderErrorBoundary
              fallbackText={joinedPlainText}
              resetKey={`${docRef.assetId}:${String(docRef.startUnit)}-${String(docRef.endUnit)}:reading`}
            >
              <Suspense
                fallback={
                  <div className="whitespace-pre-wrap text-oa-body leading-[1.78] text-[var(--oa-ink-1)]">
                    {joinedPlainText}
                  </div>
                }
              >
                <LazyRichDocumentRenderer
                  content={richContent}
                  isDocked={isDocked}
                />
              </Suspense>
            </DocumentReaderErrorBoundary>
          </div>
        ) : viewMode === "reading" ? (
          <div
            data-testid="doc-excerpt-segments"
            className={`space-y-4 rounded-[var(--oa-r-card)] px-4 py-4 ${wellSurface}`}
          >
            {segments.map((seg, idx) => (
              <section
                key={seg.index}
                data-testid={`doc-excerpt-segment-${String(seg.index)}`}
                className="space-y-1.5"
              >
                {docRef.unitKind === "page" ? (
                  <div
                    className={`flex items-center gap-2 text-oa-micro text-[var(--oa-ink-3)] ${
                      idx > 0 ? "pt-2" : ""
                    }`}
                  >
                    <span className="oa-tnum font-mono text-[var(--oa-gold)]">
                      {seg.label}
                    </span>
                    <span className="h-px flex-1 bg-[var(--oa-rule)]" aria-hidden="true" />
                  </div>
                ) : null}
                <div className="whitespace-pre-wrap text-oa-body leading-[1.82] text-[var(--oa-ink-1)]">
                  {seg.text}
                </div>
              </section>
            ))}
          </div>
        ) : (
          <div
            data-testid="doc-excerpt-segments"
            className={`divide-y divide-[var(--oa-rule)] rounded-[var(--oa-r-card)] px-4 py-1 ${wellSurface}`}
          >
            {segments.map((seg) => (
              <section
                key={seg.index}
                data-testid={`doc-excerpt-segment-${String(seg.index)}`}
                className="space-y-1.5 py-3"
              >
                <div className="flex items-center justify-between gap-2 text-oa-micro text-[var(--oa-ink-3)]">
                  <span className="oa-tnum font-mono font-medium text-[var(--oa-gold)]">
                    {seg.label}
                  </span>
                  <span className="oa-tnum font-mono">
                    {String(seg.charCount)} 字
                  </span>
                </div>
                <div className="whitespace-pre-wrap font-mono text-oa-meta leading-[1.7] text-[var(--oa-ink-1)]">
                  {seg.text}
                </div>
              </section>
            ))}
          </div>
        )
      ) : (
        <div
          data-testid="doc-excerpt-empty"
          className={`rounded-[var(--oa-r-card)] p-4 text-oa-meta text-[var(--oa-ink-3)] ${wellSurface}`}
        >
          该定位范围内无可显示的文本片段。
        </div>
      )}
    </div>
  );
}
