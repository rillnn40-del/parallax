import type { ToolResultContent } from "@parallax/shared";
import { AlertTriangle, Check, Copy, FileText, FileWarning } from "lucide-react";
import { useEffect, useState } from "react";
import { DOCUMENT_FORMAT_LABELS } from "../../documents/documentDrafts.ts";
import { copyTextWithFallback } from "../../shared/Primitives.tsx";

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

export function DocumentSourceView({
  content,
  isDocked,
}: DocumentSourceViewProps) {
  const [copied, setCopied] = useState(false);
  const { docRef, segments, versionChanged, unavailableReason } = content;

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

  const joinedText = segments
    ? segments.map((s) => `[${s.label}]\n${s.text}`).join("\n\n")
    : "";

  const handleCopy = async () => {
    if (!joinedText) return;
    if (await copyTextWithFallback(joinedText)) {
      setCopied(true);
    }
  };

  return (
    <div data-testid="doc-document-excerpt-view" className="space-y-3.5">
      <div
        className={`rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] px-4 py-3 ${wellSurface}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <FileText
              className="size-4 shrink-0 text-[var(--oa-gold)]"
              aria-hidden="true"
            />
            <span
              data-testid="doc-excerpt-filename"
              className="truncate text-oa-ctl font-medium text-[var(--oa-ink-1)]"
            >
              {docRef.filename}
            </span>
            <span className="rounded bg-[var(--oa-canvas)]/70 px-1.5 py-0.5 font-mono text-[11px] text-[var(--oa-ink-2)]">
              {DOCUMENT_FORMAT_LABELS[docRef.format]}
            </span>
          </div>

          {joinedText.length > 0 ? (
            <button
              type="button"
              data-testid="doc-excerpt-copy-btn"
              onClick={() => {
                void handleCopy();
              }}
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
                  <span>复制片段</span>
                </>
              )}
            </button>
          ) : null}
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-oa-micro text-[var(--oa-ink-3)]">
          <span data-testid="doc-excerpt-range" className="oa-tnum font-mono text-[var(--oa-ink-2)]">
            引用定位：{rangeText}（原共 {String(docRef.totalUnits)} {unit}）
          </span>
          {docRef.truncated ? (
            <>
              <span>·</span>
              <span data-testid="doc-excerpt-truncated">已按长度上限截断</span>
            </>
          ) : null}
          <span>·</span>
          <span className="oa-tnum font-mono">
            版本 v{String(docRef.version)} · {docRef.sha256.slice(0, 8)}
          </span>
        </div>
      </div>

      {unavailableReason ? (
        <div
          data-testid="doc-excerpt-unavailable"
          className={`rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] p-4 text-oa-meta`}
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
        <div data-testid="doc-excerpt-segments" className="space-y-3">
          {segments.map((seg) => (
            <section
              key={seg.index}
              data-testid={`doc-excerpt-segment-${String(seg.index)}`}
              className={`rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] p-4 ${wellSurface}`}
            >
              <div className="mb-2 flex items-center justify-between gap-2 border-b border-[var(--oa-rule)] pb-1.5 text-oa-micro text-[var(--oa-ink-3)]">
                <span className="oa-tnum font-mono font-medium text-[var(--oa-gold)]">
                  {seg.label}
                </span>
                <span className="oa-tnum font-mono">
                  {String(seg.charCount)} 字
                </span>
              </div>
              <div className="whitespace-pre-wrap text-oa-body leading-[1.78] text-[var(--oa-ink-1)]">
                {seg.text}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div
          className={`rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] p-4 text-oa-meta text-[var(--oa-ink-3)] ${wellSurface}`}
        >
          该定位范围暂无可展示的文本内容。
        </div>
      )}
    </div>
  );
}
