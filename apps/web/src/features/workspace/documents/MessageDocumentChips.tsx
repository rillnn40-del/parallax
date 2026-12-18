import type { DocumentAttachment } from "@parallax/shared";
import { FileText, History } from "lucide-react";
import {
  DOCUMENT_FORMAT_LABELS,
  formatDocumentRangeSummary,
  formatDocumentSize,
} from "./documentDrafts.ts";

export interface MessageDocumentChipsProps {
  readonly documents: readonly DocumentAttachment[];
  readonly hasText?: boolean;
}

export function MessageDocumentChips({
  documents,
  hasText = false,
}: MessageDocumentChipsProps) {
  if (documents.length === 0) return null;

  return (
    <div
      data-testid="message-document-chips"
      className={hasText ? "mt-1 mb-2.5 flex flex-wrap gap-2" : "mt-1 flex flex-wrap gap-2"}
    >
      {documents.map((doc) => (
        <div
          key={doc.id}
          data-testid={`message-doc-chip-${doc.id}`}
          title={doc.filename}
          className="inline-flex max-w-[min(360px,100%)] items-center gap-2.5 rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-lift)]/75 px-3 py-2 text-left"
        >
          <span
            className={`inline-flex size-8 shrink-0 items-center justify-center rounded-[var(--oa-r-in)] ${
              doc.reused
                ? "bg-[var(--oa-cyan-soft)] text-[var(--oa-cyan)]"
                : "bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
            }`}
          >
            {doc.reused ? (
              <History className="size-4" aria-hidden="true" />
            ) : (
              <FileText className="size-4" aria-hidden="true" />
            )}
          </span>
          <span className="min-w-0 flex-1 space-y-0.5">
            <span className="block truncate text-oa-meta font-medium text-[var(--oa-ink-1)]">
              {doc.filename}
            </span>
            <span className="oa-tnum flex flex-wrap items-center gap-x-1.5 text-oa-micro text-[var(--oa-ink-3)]">
              <span className="font-mono">{DOCUMENT_FORMAT_LABELS[doc.format]}</span>
              <span aria-hidden="true">·</span>
              <span>{formatDocumentSize(doc.bytes)}</span>
              <span aria-hidden="true">·</span>
              <span>{formatDocumentRangeSummary(doc)}</span>
              {doc.reused ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-[var(--oa-cyan)]">复用历史</span>
                </>
              ) : null}
            </span>
          </span>
        </div>
      ))}
    </div>
  );
}
