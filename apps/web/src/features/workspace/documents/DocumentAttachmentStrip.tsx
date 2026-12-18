import { AlertTriangle, FileText, History, Loader2, RotateCcw, X } from "lucide-react";
import {
  DOCUMENT_FORMAT_LABELS,
  type DocumentDraftItem,
  formatDocumentModeLabel,
  formatDocumentRangeSummary,
  formatDocumentSize,
} from "./documentDrafts.ts";

export interface DocumentAttachmentStripProps {
  readonly items: readonly DocumentDraftItem[];
  readonly error?: string;
  readonly onRemove: (item: DocumentDraftItem) => void;
  readonly onRetry: (item: DocumentDraftItem) => void;
}

export function DocumentAttachmentStrip({
  items,
  error,
  onRemove,
  onRetry,
}: DocumentAttachmentStripProps) {
  if (items.length === 0 && !error) return null;

  return (
    <div data-testid="document-draft-strip" className="mb-2 space-y-1.5">
      {items.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {items.map((item) => {
            const doc = item.document;
            const isFailed = item.status === "failed";
            const isParsing = item.status === "parsing";
            const isHistory = item.source === "history";
            const formatLabel = doc ? DOCUMENT_FORMAT_LABELS[doc.format] : "文档";

            return (
              <div
                key={item.key}
                data-testid={`document-draft-item-${item.status}`}
                className={`flex max-w-full min-w-[210px] items-start gap-2 rounded-[var(--oa-r-in)] border px-2.5 py-1.5 text-oa-micro ${
                  isFailed
                    ? "border-[var(--oa-danger-line)] bg-[var(--oa-danger-soft)] text-[var(--oa-ink-1)]"
                    : isHistory
                      ? "border-[var(--oa-cyan-line)] bg-[var(--oa-cyan-soft)] text-[var(--oa-ink-1)]"
                      : "border-[var(--oa-line-soft)] bg-[var(--oa-fill-soft)] text-[var(--oa-ink-1)]"
                }`}
              >
                <span className="mt-0.5 shrink-0">
                  {isParsing ? (
                    <Loader2
                      className="size-3.5 animate-spin text-[var(--oa-gold)]"
                      aria-hidden="true"
                    />
                  ) : isFailed ? (
                    <AlertTriangle
                      className="size-3.5 text-[var(--oa-danger)]"
                      aria-hidden="true"
                    />
                  ) : isHistory ? (
                    <History
                      className="size-3.5 text-[var(--oa-cyan)]"
                      aria-hidden="true"
                    />
                  ) : (
                    <FileText
                      className="size-3.5 text-[var(--oa-gold)]"
                      aria-hidden="true"
                    />
                  )}
                </span>

                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="max-w-[200px] truncate font-medium text-[var(--oa-ink-1)]">
                      {item.filename}
                    </span>
                    <span className="rounded bg-[var(--oa-canvas)]/60 px-1 py-px font-mono text-[11px] text-[var(--oa-ink-2)]">
                      {formatLabel}
                    </span>
                    <span className="oa-tnum font-mono text-[var(--oa-ink-3)]">
                      {formatDocumentSize(item.bytes)}
                    </span>
                    {isHistory ? (
                      <span className="rounded bg-[var(--oa-canvas)]/55 px-1 py-px text-[var(--oa-cyan)]">
                        本轮复用历史
                      </span>
                    ) : null}
                  </div>

                  {isParsing ? (
                    <p className="text-[var(--oa-ink-3)]">正在校验并提取正文…</p>
                  ) : isFailed ? (
                    <p
                      data-testid="document-draft-error-reason"
                      className="text-[var(--oa-danger)]"
                    >
                      {item.errorMessage ?? "文档解析失败"}
                    </p>
                  ) : doc ? (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[var(--oa-ink-3)]">
                      <span data-testid="document-draft-range">
                        {formatDocumentRangeSummary(doc)}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span data-testid="document-draft-mode">
                        {formatDocumentModeLabel(doc.mode)}
                      </span>
                    </div>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-0.5">
                  {isFailed && item.file ? (
                    <button
                      type="button"
                      aria-label={`重试解析 ${item.filename}`}
                      data-testid="document-draft-retry"
                      onClick={() => onRetry(item)}
                      className="inline-flex size-6 items-center justify-center rounded-[var(--oa-r-ctl)] text-[var(--oa-ink-2)] transition-colors duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                    >
                      <RotateCcw className="size-3" aria-hidden="true" />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    aria-label={`移除文档 ${item.filename}`}
                    data-testid="document-draft-remove"
                    onClick={() => onRemove(item)}
                    className="inline-flex size-6 items-center justify-center rounded-[var(--oa-r-ctl)] text-[var(--oa-ink-3)] transition-colors duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                  >
                    <X className="size-3" aria-hidden="true" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-oa-micro text-[var(--oa-danger)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}
