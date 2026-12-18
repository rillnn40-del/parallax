import type { MessageNodeDto } from "@parallax/shared";
import { ArrowRightCircle, X } from "lucide-react";
import { OaButton, OaKbd } from "../shared/Primitives.tsx";
import { useImeGuard } from "../shared/useImeGuard.ts";
import { MessageImages } from "./ChatImages.tsx";
import { MessageDocumentChips } from "../documents/MessageDocumentChips.tsx";
import { DiagnosticEmptyCard } from "./DiagnosticEmptyCard.tsx";
import type { ReplySources } from "./ReplyReferences.tsx";
import { SafeRpMarkdown } from "./SafeRpMarkdown.tsx";

export interface TurnProseSectionProps {
  readonly node: MessageNodeDto;
  readonly isUser: boolean;
  readonly isEditing: boolean;
  readonly editDraft: string;
  readonly savingEdit: boolean;
  readonly isDiagnosticEmpty: boolean;
  readonly isStreamingSession: boolean;
  readonly expandedContent: string;
  readonly sources?: ReplySources;
  readonly continuingDelta?: string;
  readonly continuingAborted?: boolean;
  readonly onEditDraftChange: (value: string) => void;
  readonly onCancelEdit: () => void;
  readonly onCommitEdit: () => Promise<void>;
  readonly onOpenContextParams: () => void;
  readonly onSwipe: (nodeId: string) => void;
  readonly onContinue?: (nodeId: string) => void;
  readonly onDismissAborted?: () => void;
}

export function TurnProseSection({
  node,
  isUser,
  isEditing,
  editDraft,
  savingEdit,
  isDiagnosticEmpty,
  isStreamingSession,
  expandedContent,
  sources,
  continuingDelta,
  continuingAborted,
  onEditDraftChange,
  onCancelEdit,
  onCommitEdit,
  onOpenContextParams,
  onSwipe,
  onContinue,
  onDismissAborted,
}: TurnProseSectionProps) {
  const ime = useImeGuard();

  if (isEditing) {
    return (
      <div className="mt-1 space-y-2">
        <textarea
          autoFocus
          rows={Math.max(3, Math.min(14, editDraft.split("\n").length + 1))}
          value={editDraft}
          aria-label="编辑消息正文"
          onChange={(e) => onEditDraftChange(e.target.value)}
          {...ime.compositionProps}
          onKeyDown={(e) => {
            if (ime.isConfirmBlocked(e)) {
              if (e.key === "Escape" || e.key === "Enter") {
                e.stopPropagation();
              }
              return;
            }
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
              e.preventDefault();
              void onCommitEdit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              onCancelEdit();
            }
          }}
          className="w-full resize-y rounded-[var(--oa-r-panel)] border border-[var(--oa-line-hover)] bg-[var(--oa-field-focus)] p-3.5 text-oa-input leading-[1.82] text-[var(--oa-ink-1)] focus:outline-none focus-visible:outline-none"
        />
        <div className="flex items-center justify-end gap-2">
          <OaButton
            variant="ghost"
            size="sm"
            disabled={savingEdit}
            onClick={onCancelEdit}
          >
            取消
          </OaButton>
          <OaButton
            variant="primary"
            size="sm"
            disabled={savingEdit || editDraft.trim().length === 0}
            onClick={() => {
              void onCommitEdit();
            }}
          >
            {savingEdit ? (
              "保存中…"
            ) : (
              <>
                <span>保存</span>
                <OaKbd tone="inverted">Ctrl+Enter</OaKbd>
              </>
            )}
          </OaButton>
        </div>
      </div>
    );
  }

  if (isDiagnosticEmpty) {
    return (
      <DiagnosticEmptyCard
        finishReason={node.metadata.finishReason}
        emptyReason={node.metadata.emptyReason}
        thinking={node.metadata.thinking}
        disabled={isStreamingSession}
        onOpenContextParams={onOpenContextParams}
        onRetrySwipe={() => onSwipe(node.id)}
      />
    );
  }

  return (
    <>
      {node.attachments?.length ? (
        <MessageImages
          sessionId={node.sessionId}
          images={node.attachments}
          hasText={expandedContent.trim().length > 0}
        />
      ) : null}
      {node.documents?.length ? (
        <MessageDocumentChips
          documents={node.documents}
          hasText={expandedContent.trim().length > 0}
        />
      ) : null}
      {expandedContent.trim().length > 0 ? (
        <SafeRpMarkdown
          content={expandedContent}
          sources={sources}
          streaming={!!continuingDelta && isStreamingSession}
          className={isUser ? "opacity-95" : ""}
        />
      ) : null}
      {continuingAborted ? (
        <div className="mt-2.5 flex items-center gap-1.5">
          {onContinue ? (
            <OaButton variant="ghost" size="sm" onClick={() => onContinue(node.id)}>
              <ArrowRightCircle className="size-3.5" aria-hidden="true" />
              <span>重试续写</span>
            </OaButton>
          ) : null}
          {onDismissAborted ? (
            <OaButton
              variant="ghost"
              size="sm"
              onClick={onDismissAborted}
            >
              <X className="size-3.5" aria-hidden="true" />
              <span>收起草稿</span>
            </OaButton>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
