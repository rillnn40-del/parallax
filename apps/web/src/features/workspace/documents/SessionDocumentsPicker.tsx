import { Paperclip } from "lucide-react";
import { useRef } from "react";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import { DOCUMENT_FILE_ACCEPT } from "./documentDrafts.ts";

const UNIFIED_ATTACHMENT_ACCEPT = `image/png,image/jpeg,image/webp,${DOCUMENT_FILE_ACCEPT}`;

export interface AttachmentUploadButtonProps {
  readonly disabled: boolean;
  readonly onAddFiles: (files: FileList) => void;
}

/**
 * Direct 1-click composer attachment trigger (`📎`) accepting both images (P7)
 * and documents/code (P9). Previously uploaded documents on the active branch
 * remain searchable on demand by the model automatically on follow-up turns.
 */
export function AttachmentUploadButton({
  disabled,
  onAddFiles,
}: AttachmentUploadButtonProps) {
  const inputRef = useRef<HTMLInputElement>(null);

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
      <ActionTooltip
        tooltip="添加图片或文档（支持拖放或粘贴）"
        aria-label="添加附件"
        disabled={disabled}
        disabledReason="当前不可添加附件"
        data-testid="composer-attach-btn"
        onClick={() => inputRef.current?.click()}
        className="inline-flex size-8 items-center justify-center rounded-full text-[var(--oa-ink-2)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:hover:bg-transparent aria-disabled:hover:text-[var(--oa-ink-2)]"
      >
        <Paperclip className="size-4 shrink-0" aria-hidden="true" />
      </ActionTooltip>
    </>
  );
}
