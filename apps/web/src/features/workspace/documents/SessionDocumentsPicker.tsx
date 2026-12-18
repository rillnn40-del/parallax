import { Popover } from "@base-ui/react/popover";
import {
  DOCUMENT_LIMITS,
  type DocumentAttachment,
  type SessionDocumentItem,
} from "@parallax/shared";
import { Check, History, Paperclip, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import {
  DOCUMENT_FILE_ACCEPT,
  DOCUMENT_FORMAT_LABELS,
  fetchSessionVisibleDocuments,
  formatDocumentModeLabel,
  formatDocumentRangeSummary,
  formatDocumentSize,
} from "./documentDrafts.ts";

const UNIFIED_ATTACHMENT_ACCEPT = `image/png,image/jpeg,image/webp,${DOCUMENT_FILE_ACCEPT}`;

export interface SessionAttachmentsMenuProps {
  readonly sessionId: string | null;
  readonly activeLeafId: string | null;
  readonly disabled: boolean;
  readonly selectedAssetIds: ReadonlySet<string>;
  readonly selectedDocCount: number;
  readonly onAddFiles: (files: FileList) => void;
  readonly onToggleDocument: (doc: DocumentAttachment) => void;
}

/**
 * Unified composer attachment entry (`📎`):
 * - Always-mounted multi-file `<input>` accepting both images (P7) and documents/code (P9).
 * - Tonal card popover providing one-click local upload and branch-visible historical document reuse.
 */
export function SessionAttachmentsMenu({
  sessionId,
  activeLeafId,
  disabled,
  selectedAssetIds,
  selectedDocCount,
  onAddFiles,
  onToggleDocument,
}: SessionAttachmentsMenuProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [visibleDocs, setVisibleDocs] = useState<readonly SessionDocumentItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    setOpen(false);
    setVisibleDocs([]);
    setLoadError(null);
  }, [sessionId, activeLeafId]);

  useEffect(() => {
    if (!open || !sessionId) return;
    const controller = new AbortController();
    setLoading(true);
    setLoadError(null);
    void fetchSessionVisibleDocuments(sessionId, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setVisibleDocs(res.documents);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setLoadError("读取当前分支历史文档失败，请稍后重试。");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [open, sessionId, activeLeafId]);

  const selectedHistoryCount = visibleDocs.filter((item) =>
    selectedAssetIds.has(item.document.assetId),
  ).length;

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        hidden
        multiple
        accept={UNIFIED_ATTACHMENT_ACCEPT}
        aria-label="选择本地附件"
        data-testid="attachment-file-input"
        onChange={(e) => {
          if (e.currentTarget.files?.length) {
            onAddFiles(e.currentTarget.files);
          }
          e.currentTarget.value = "";
        }}
      />

      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger
          render={
            <ActionTooltip
              tooltip="添加图片、文档或复用历史文档（支持拖放或粘贴）"
              aria-label="添加附件"
              disabled={disabled}
              disabledReason="当前不可添加附件"
              data-testid="composer-attach-btn"
              className={`inline-flex h-8 items-center justify-center gap-1 rounded-full transition-[background-color,color] duration-[140ms] disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:hover:bg-transparent ${
                selectedHistoryCount > 0
                  ? "bg-[var(--oa-gold-soft)] px-2.5 text-oa-meta text-[var(--oa-gold)]"
                  : open
                    ? "size-8 bg-[var(--oa-fill)] text-[var(--oa-ink-1)]"
                    : "size-8 text-[var(--oa-ink-2)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
              }`}
            >
              <Paperclip className="size-4 shrink-0" aria-hidden="true" />
              {selectedHistoryCount > 0 ? (
                <span className="oa-tnum text-oa-micro font-medium">
                  {String(selectedHistoryCount)}
                </span>
              ) : null}
            </ActionTooltip>
          }
        />

        <Popover.Portal>
          <Popover.Positioner
            side="top"
            align="start"
            sideOffset={8}
            className="z-[var(--oa-z-popover)] w-[min(22rem,calc(100vw-2rem))]"
          >
            <Popover.Popup
              data-testid="session-attachments-popover"
              className="oa-menu-popup max-h-[min(70vh,28rem)] overflow-y-auto rounded-[var(--oa-r-panel)] border border-[var(--oa-line)] bg-[var(--oa-lift)] p-3.5 text-oa-meta text-[var(--oa-ink-2)] shadow-[var(--oa-shadow-float)] focus:outline-none focus-visible:outline-none"
            >
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <Popover.Title className="text-oa-ctl font-medium text-[var(--oa-ink-1)]">
                  添加附件
                </Popover.Title>
                {selectedDocCount > 0 ? (
                  <span className="oa-tnum font-mono text-oa-micro text-[var(--oa-ink-3)]">
                    文档 {String(selectedDocCount)}/{String(DOCUMENT_LIMITS.maxPerTurn)}
                  </span>
                ) : null}
              </div>

              <button
                type="button"
                data-testid="attachment-upload-trigger"
                disabled={disabled}
                onClick={() => {
                  setOpen(false);
                  inputRef.current?.click();
                }}
                className="flex w-full items-start gap-2.5 rounded-[var(--oa-r-card)] border border-transparent bg-[var(--oa-field)] px-3 py-2.5 text-left transition-[background-color,border-color] duration-[120ms] hover:border-[var(--oa-gold-line)] hover:bg-[var(--oa-gold-soft)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Upload
                  className="mt-0.5 size-4 shrink-0 text-[var(--oa-gold)]"
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="block text-oa-meta font-medium text-[var(--oa-ink-1)]">
                    上传图片或文档
                  </span>
                  <span className="block text-oa-micro leading-relaxed text-[var(--oa-ink-3)]">
                    支持 PNG / JPEG / WebP、PDF、DOCX、Markdown、CSV 与常见代码，也可直接拖放或粘贴。
                  </span>
                </span>
              </button>

              <div className="mt-3 space-y-2 border-t border-[var(--oa-rule)] pt-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-oa-micro font-medium text-[var(--oa-ink-2)]">
                    <History className="size-3.5 text-[var(--oa-ink-3)]" aria-hidden="true" />
                    <span>复用本会话历史文档</span>
                  </span>
                </div>

                {loading && visibleDocs.length === 0 ? (
                  <p className="py-3 text-center text-oa-micro text-[var(--oa-ink-3)]">
                    正在读取当前分支可见文档…
                  </p>
                ) : loadError ? (
                  <p className="py-3 text-center text-oa-micro text-[var(--oa-danger)]">
                    {loadError}
                  </p>
                ) : visibleDocs.length === 0 ? (
                  <p
                    data-testid="session-documents-empty"
                    className="py-2 text-oa-micro text-[var(--oa-ink-3)]"
                  >
                    当前分支暂无可复用的历史文档
                  </p>
                ) : (
                  <div className="max-h-[200px] space-y-1.5 overflow-y-auto pr-0.5">
                    {visibleDocs.map(({ document: doc }) => {
                      const isSelected = selectedAssetIds.has(doc.assetId);
                      const atLimit =
                        !isSelected && selectedDocCount >= DOCUMENT_LIMITS.maxPerTurn;
                      return (
                        <button
                          key={doc.id}
                          type="button"
                          disabled={atLimit}
                          data-testid={`history-doc-option-${doc.id}`}
                          aria-pressed={isSelected}
                          onClick={() => onToggleDocument(doc)}
                          className={`flex w-full items-start gap-2.5 rounded-[var(--oa-r-card)] border px-3 py-2.5 text-left transition-[background-color,border-color] duration-[120ms] disabled:cursor-not-allowed disabled:opacity-45 ${
                            isSelected
                              ? "border-[var(--oa-gold-line)] bg-[var(--oa-gold-soft)] text-[var(--oa-ink-1)]"
                              : "border-transparent bg-[var(--oa-field)] text-[var(--oa-ink-2)] hover:border-[var(--oa-line)] hover:bg-[var(--oa-fill)]"
                          }`}
                        >
                          <span
                            className={`mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded border ${
                              isSelected
                                ? "border-[var(--oa-gold)] bg-[var(--oa-gold)] text-[var(--oa-canvas)]"
                                : "border-[var(--oa-line)] bg-transparent"
                            }`}
                          >
                            {isSelected ? (
                              <Check className="size-3 stroke-[2.5]" aria-hidden="true" />
                            ) : null}
                          </span>
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate font-medium text-[var(--oa-ink-1)]">
                                {doc.filename}
                              </span>
                              <span className="shrink-0 rounded bg-[var(--oa-canvas)]/60 px-1 py-px font-mono text-[11px] text-[var(--oa-ink-3)]">
                                {DOCUMENT_FORMAT_LABELS[doc.format]}
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-x-1.5 text-oa-micro text-[var(--oa-ink-3)]">
                              <span>{formatDocumentSize(doc.bytes)}</span>
                              <span>·</span>
                              <span>{formatDocumentRangeSummary(doc)}</span>
                              <span>·</span>
                              <span>{formatDocumentModeLabel(doc.mode)}</span>
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <p
                data-testid="documents-scope-distinction-note"
                className="mt-3 border-t border-[var(--oa-rule)] pt-2.5 text-oa-micro leading-relaxed text-[var(--oa-ink-3)]"
              >
                仅主动勾选的当前分支历史文档会随本轮发送；工作台本地收藏与长期记忆/世界书不会自动发给模型。
              </p>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </>
  );
}
