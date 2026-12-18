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
      className={hasText ? "mt-1 mb-2 flex flex-wrap gap-1.5" : "mt-1 flex flex-wrap gap-1.5"}
    >
      {documents.map((doc) => (
        <div
          key={doc.id}
          data-testid={`message-doc-chip-${doc.id}`}
          className="inline-flex max-w-full items-center gap-1.5 rounded-[var(--oa-r-in)] border border-[var(--oa-line-soft)] bg-[var(--oa-fill-soft)] px-2.5 py-1 text-oa-micro text-[var(--oa-ink-2)]"
        >
          {doc.reused ? (
            <History className="size-3.5 shrink-0 text-[var(--oa-cyan)]" aria-hidden="true" />
          ) : (
            <FileText className="size-3.5 shrink-0 text-[var(--oa-gold)]" aria-hidden="true" />
          )}
          <span className="max-w-[200px] truncate font-medium text-[var(--oa-ink-1)]">
            {doc.filename}
          </span>
          <span className="rounded bg-[var(--oa-canvas)]/60 px-1 py-px font-mono text-[11px] text-[var(--oa-ink-3)]">
            {DOCUMENT_FORMAT_LABELS[doc.format]}
          </span>
          <span className="oa-tnum text-[var(--oa-ink-3)]">
            {formatDocumentSize(doc.bytes)}
          </span>
          <span className="text-[var(--oa-ink-3)]">
            · {formatDocumentRangeSummary(doc)}
          </span>
          {doc.reused ? (
            <span className="text-[var(--oa-cyan)]">· 复用历史</span>
          ) : null}
        </div>
      ))}
    </div>
  );
}
