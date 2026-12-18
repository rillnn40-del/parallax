import type { AssistantProfile, SessionSkillDto } from "@parallax/shared";
import { ArrowUp, Compass, Feather, Sparkles, Square, X } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import { OaKbd } from "../shared/Primitives.tsx";
import { workspaceStorage } from "../shared/storage.ts";
import { useImageDrafts } from "./imageDrafts.ts";
import { AttachmentStrip } from "./ChatImages.tsx";
import { DocumentAttachmentStrip } from "../documents/DocumentAttachmentStrip.tsx";
import { useDocumentDrafts } from "../documents/documentDrafts.ts";
import { SessionAttachmentsMenu } from "../documents/SessionDocumentsPicker.tsx";
import { useImeGuard } from "../shared/useImeGuard.ts";

const IMAGE_EXTENSION_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
function isImageAttachmentFile(file: File): boolean {
  return (
    file.type.startsWith("image/") ||
    (!file.type && IMAGE_EXTENSION_RE.test(file.name))
  );
}

export interface VoiceWrapResult {
  readonly nextValue: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
}

/**
 * Wraps the active selection with `open`/`close`, or inserts an empty pair
 * placing the caret directly between `open` and `close`.
 */
export function applyVoiceWrap(
  value: string,
  start: number,
  end: number,
  open: string,
  close: string,
): VoiceWrapResult {
  const safeStart = Math.max(0, Math.min(start, value.length));
  const safeEnd = Math.max(safeStart, Math.min(end, value.length));
  const before = value.slice(0, safeStart);
  const selected = value.slice(safeStart, safeEnd);
  const after = value.slice(safeEnd);

  if (safeStart === safeEnd) {
    const caret = safeStart + open.length;
    return {
      nextValue: `${before}${open}${close}${after}`,
      selectionStart: caret,
      selectionEnd: caret,
    };
  }
  return {
    nextValue: `${before}${open}${selected}${close}${after}`,
    selectionStart: safeStart + open.length,
    selectionEnd: safeEnd + open.length,
  };
}

const VOICE_CHIPS = [
  { id: "dialogue", label: "「」台词", open: "「", close: "」" },
  { id: "action", label: "*动作*", open: "*", close: "*" },
  { id: "thought", label: "（）内心", open: "（", close: "）" },
] as const;

export interface ComposerDockProps {
  readonly sessionId: string | null;
  readonly activeLeafId?: string | null;
  readonly assistantProfile?: AssistantProfile;
  readonly characterName: string;
  readonly isStreaming: boolean;
  readonly isAssistStreaming: boolean;
  readonly canSend: boolean;
  readonly chatSupportsImages?: boolean;
  readonly disabledReason?: string;
  readonly onSend: (
    content: string,
    directorsNote: string,
    attachmentIds?: readonly string[],
    documentIds?: readonly string[],
  ) => Promise<{
    readonly ok: boolean;
    readonly aborted?: boolean;
    readonly rolledBack?: boolean;
  }>;
  readonly onStop: () => void;
  readonly onStartAssist: (
    draftHint: string,
    onText: (accumulated: string) => void,
  ) => Promise<{ readonly ok: boolean; readonly message?: string }>;
  readonly onStopAssist: () => void;
  readonly onDirectorNoteChange?: (note: string) => void;
  readonly onAssistError?: (message: string) => void;
  readonly toolsSlot?: ReactNode;
  readonly skillsSlot?: ReactNode;
  readonly approvalModeSlot?: ReactNode;
  readonly selectedSkills?: readonly SessionSkillDto[];
  readonly slashSkills?: readonly SessionSkillDto[];
  readonly onSelectSlashSkill?: (skill: SessionSkillDto) => void;
  readonly onRemoveSelectedSkill?: (skillId: string) => void;
}

/**
 * Sole elevated surface (`--oa-lift`) in reading mode (`--oa-r-dock: 20px`).
 * Includes three-voice symbol wrap chips, collapsible director hint with active gold pip,
 * assist chip, IME-safe Enter submit, and per-session draft persistence.
 */
export function ComposerDock({
  sessionId,
  activeLeafId = null,
  assistantProfile = "rp",
  characterName,
  isStreaming,
  isAssistStreaming,
  canSend,
  chatSupportsImages = false,
  disabledReason,
  onSend,
  onStop,
  onStartAssist,
  onStopAssist,
  onDirectorNoteChange,
  onAssistError,
  toolsSlot,
  skillsSlot,
  approvalModeSlot,
  selectedSkills,
  slashSkills,
  onSelectSlashSkill,
  onRemoveSelectedSkill,
}: ComposerDockProps) {
  const isRp = assistantProfile === "rp";
  const isGeneral = assistantProfile === "general";
  const images = useImageDrafts(sessionId, activeLeafId, chatSupportsImages, isStreaming);
  const documents = useDocumentDrafts(sessionId, activeLeafId, isStreaming);
  const [imageError, setImageError] = useState<string>();
  const [documentError, setDocumentError] = useState<string>();
  useEffect(() => {
    setImageError(undefined);
    setDocumentError(undefined);
  }, [sessionId, activeLeafId]);
  const addAttachments = (files: FileList | readonly File[]) => {
    const imageFiles: File[] = [];
    const docFiles: File[] = [];
    for (const file of Array.from(files)) {
      if (isImageAttachmentFile(file)) {
        imageFiles.push(file);
      } else {
        docFiles.push(file);
      }
    }
    if (imageFiles.length > 0) {
      setImageError(images.add(imageFiles));
    }
    if (docFiles.length > 0) {
      setDocumentError(documents.addFiles(docFiles));
    }
  };
  const [draft, setDraft] = useState(() =>
    sessionId ? workspaceStorage.readSessionDraft(sessionId) : "",
  );
  const [directorNote, setDirectorNote] = useState(() =>
    sessionId ? workspaceStorage.readDirectorDraft(sessionId) : "",
  );
  const [directorOpen, setDirectorOpen] = useState(false);
  const [slashDismissed, setSlashDismissed] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const ime = useImeGuard();
  const directorIme = useImeGuard();
  const prevSessionIdRef = useRef<string | null>(sessionId);
  const activeSessionIdRef = useRef<string | null>(sessionId);
  activeSessionIdRef.current = sessionId;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const directorNoteRef = useRef(directorNote);
  directorNoteRef.current = directorNote;
  const onDirectorNoteChangeRef = useRef(onDirectorNoteChange);
  onDirectorNoteChangeRef.current = onDirectorNoteChange;

  // Sync persisted director note to parent on initial mount so Swipe/Continue inherit it after reload.
  useEffect(() => {
    onDirectorNoteChangeRef.current?.(isRp ? directorNoteRef.current : "");
  }, [isRp]);

  // Restore saved drafts when switching between sessions.
  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      const loadedDraft = sessionId
        ? workspaceStorage.readSessionDraft(sessionId)
        : "";
      const loadedDirector = sessionId
        ? workspaceStorage.readDirectorDraft(sessionId)
        : "";
      draftRef.current = loadedDraft;
      directorNoteRef.current = loadedDirector;
      setDraft(loadedDraft);
      setDirectorNote(loadedDirector);
      setSlashDismissed(false);
      onDirectorNoteChange?.(isRp ? loadedDirector : "");
    }
  }, [isRp, onDirectorNoteChange, sessionId]);

  // Smooth auto-height without layout animation.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) {
      return;
    }
    el.style.height = "auto";
    el.style.height = `${String(Math.min(220, Math.max(44, el.scrollHeight)))}px`;
  }, [draft]);

  const writeDraftForSession = useCallback(
    (targetSessionId: string | null, next: string) => {
      if (targetSessionId) {
        workspaceStorage.writeSessionDraft(targetSessionId, next);
      }
      if (activeSessionIdRef.current === targetSessionId) {
        draftRef.current = next;
        setDraft(next);
      }
    },
    [],
  );

  const writeDirectorForSession = useCallback(
    (targetSessionId: string | null, next: string) => {
      if (targetSessionId) {
        workspaceStorage.writeDirectorDraft(targetSessionId, next);
      }
      if (activeSessionIdRef.current === targetSessionId) {
        directorNoteRef.current = next;
        setDirectorNote(next);
        onDirectorNoteChangeRef.current?.(next);
      }
    },
    [],
  );

  const updateDraft = useCallback(
    (next: string) => {
      writeDraftForSession(sessionId, next);
    },
    [sessionId, writeDraftForSession],
  );

  const updateDirectorNote = useCallback(
    (next: string) => {
      writeDirectorForSession(sessionId, next);
    },
    [sessionId, writeDirectorForSession],
  );

  const handleWrap = (open: string, close: string) => {
    const el = textareaRef.current;
    const start = el?.selectionStart ?? draft.length;
    const end = el?.selectionEnd ?? draft.length;
    const wrapped = applyVoiceWrap(draft, start, end, open, close);
    updateDraft(wrapped.nextValue);
    window.requestAnimationFrame(() => {
      const target = textareaRef.current;
      if (target) {
        target.focus();
        target.setSelectionRange(wrapped.selectionStart, wrapped.selectionEnd);
      }
    });
  };

  const handleSubmit = useCallback(async () => {
    if (isStreaming || !canSend) {
      return;
    }
    const trimmed = draft.trim();
    if (
      images.reason ||
      documents.reason ||
      (!trimmed && !images.ids.length && !documents.ids.length)
    ) {
      return;
    }
    const originSessionId = sessionId;
    const snapshotDraft = draft;
    const snapshotDirector = isRp ? directorNote : "";
    writeDraftForSession(originSessionId, "");
    const restoreImages = images.take();
    const restoreDocuments = documents.take();
    setImageError(undefined);
    setDocumentError(undefined);
    const result = documents.ids.length
      ? await onSend(
          trimmed,
          snapshotDirector,
          images.ids.length ? images.ids : undefined,
          documents.ids,
        )
      : images.ids.length
        ? await onSend(trimmed, snapshotDirector, images.ids)
        : await onSend(trimmed, snapshotDirector);
    if (result.rolledBack === true || (!result.ok && result.rolledBack === undefined)) {
      restoreImages();
      restoreDocuments();
      const originCurrent =
        activeSessionIdRef.current === originSessionId
          ? draftRef.current
          : originSessionId
            ? workspaceStorage.readSessionDraft(originSessionId)
            : "";
      if (originCurrent === "") {
        writeDraftForSession(originSessionId, snapshotDraft);
      }
    } else if (
      isRp &&
      result.ok &&
      !result.aborted &&
      snapshotDirector.trim().length > 0
    ) {
      const originDirector =
        activeSessionIdRef.current === originSessionId
          ? directorNoteRef.current
          : originSessionId
            ? workspaceStorage.readDirectorDraft(originSessionId)
            : "";
      if (originDirector === snapshotDirector) {
        writeDirectorForSession(originSessionId, "");
      }
    }
  }, [
    canSend,
    documents,
    images,
    directorNote,
    draft,
    isRp,
    isStreaming,
    onSend,
    sessionId,
    writeDirectorForSession,
    writeDraftForSession,
  ]);

  const handleAssistClick = async () => {
    if (isAssistStreaming) {
      onStopAssist();
      return;
    }
    if (isStreaming || !canSend) {
      return;
    }
    const originSessionId = sessionId;
    const hint = draft.trim();
    const res = await onStartAssist(hint, (accumulated) => {
      writeDraftForSession(originSessionId, accumulated);
    });
    if (!res.ok && res.message) {
      onAssistError?.(res.message);
    }
  };

  const allowAssistantChrome = !isRp;
  const effectiveSelectedSkills = allowAssistantChrome
    ? selectedSkills
    : undefined;
  const effectiveSlashSkills = allowAssistantChrome ? slashSkills : undefined;
  const slashQuery =
    allowAssistantChrome &&
    !slashDismissed &&
    draft.startsWith("/") &&
    !draft.includes("\n") &&
    !draft.includes(" ") &&
    (effectiveSlashSkills?.length ?? 0) > 0
      ? draft.slice(1).trim().toLowerCase()
      : null;
  const slashMatches =
    slashQuery !== null
      ? (effectiveSlashSkills ?? []).filter(
          (s) =>
            slashQuery.length === 0 ||
            s.name.toLowerCase().includes(slashQuery) ||
            s.title.toLowerCase().includes(slashQuery) ||
            s.description.toLowerCase().includes(slashQuery),
        )
      : [];
  const showSlashPicker = slashQuery !== null && slashMatches.length > 0;
  const hasDirectorNote = isRp && directorNote.trim().length > 0;
  const empty = !draft.trim() && !images.items.length && !documents.items.length;
  const effectiveSendDisabled = !canSend || !!images.reason || !!documents.reason || empty;
  const effectiveSendReason = !canSend
    ? (disabledReason ??
      (isGeneral ? "请先连接模型端点" : "请先连接模型端点并选择角色"))
    : images.reason ?? documents.reason ?? (empty
      ? isRp
        ? "请输入台词或行动后再发送"
        : "请输入消息后再发送"
      : undefined);

  return (
    <div
      className="relative shrink-0 px-4 pb-4 sm:px-8"
      style={{ paddingBottom: "max(16px, env(safe-area-inset-bottom))" }}
    >
      {/* Subtle 24px fade softening scrolling prose above the sole elevated dock */}
      <div
        aria-hidden="true"
        className="oa-dock-fade pointer-events-none absolute inset-x-0 -top-6 z-[var(--oa-z-fade)] h-6"
      />

      <div className="oa-optical-col oa-col">
        <div
          data-testid="composer-dock"
          onDragOver={e => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); }}
          onDrop={e => {
            if (e.dataTransfer.files.length) {
              e.preventDefault();
              addAttachments(e.dataTransfer.files);
            }
          }}
          className="rounded-[var(--oa-r-dock)] border border-[var(--oa-line-whisper)] bg-[var(--oa-lift)] px-4 pt-3 pb-2.5 shadow-[var(--oa-shadow-dock)] transition-[border-color] duration-[140ms] ease-[var(--motion-ease-default)] focus-within:border-[var(--oa-line-hover)]"
        >
          {isRp && directorOpen ? (
            <div className="mb-2.5 flex items-center gap-2 border-b border-[var(--oa-rule)] pb-2">
              <Compass
                className="size-3.5 shrink-0 text-[var(--oa-gold)]"
                aria-hidden="true"
              />
              <input
                type="text"
                data-testid="director-note-input"
                value={directorNote}
                aria-label="单轮导演提示"
                placeholder="单轮幕后指引（仅本轮生效，发送后清空）…"
                onChange={(e) => updateDirectorNote(e.target.value)}
                {...directorIme.compositionProps}
                onKeyDown={(e) => {
                  if (directorIme.isConfirmBlocked(e)) {
                    if (e.key === "Escape" || e.key === "Enter") {
                      e.stopPropagation();
                    }
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    setDirectorOpen(false);
                  }
                }}
                className="min-w-0 flex-1 bg-transparent text-oa-ctl text-[var(--oa-ink-1)] placeholder:text-[var(--oa-ink-3)] focus:outline-none focus-visible:outline-none"
              />
              {hasDirectorNote ? (
                <button
                  type="button"
                  onClick={() => updateDirectorNote("")}
                  className="shrink-0 text-oa-micro text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                >
                  清空
                </button>
              ) : null}
            </div>
          ) : null}

          {effectiveSelectedSkills && effectiveSelectedSkills.length > 0 ? (
            <div
              data-testid="composer-selected-skills"
              className="mb-2 flex flex-wrap items-center gap-1.5"
            >
              {effectiveSelectedSkills.map((skill) => (
                <span
                  key={skill.id}
                  data-testid={`selected-skill-chip-${skill.id}`}
                  className="inline-flex h-7 items-center gap-1.5 rounded-full border border-[var(--oa-gold-line)] bg-[var(--oa-gold-soft)] px-2.5 text-oa-micro text-[var(--oa-gold)]"
                >
                  <Sparkles className="size-3 shrink-0" aria-hidden="true" />
                  <span>{skill.title}</span>
                  {onRemoveSelectedSkill ? (
                    <button
                      type="button"
                      aria-label={`移除本轮技能：${skill.title}`}
                      data-testid={`remove-skill-chip-${skill.id}`}
                      onClick={() => onRemoveSelectedSkill(skill.id)}
                      className="inline-flex size-4 items-center justify-center rounded-full text-[var(--oa-gold)]/80 hover:bg-[var(--oa-gold)]/20 hover:text-[var(--oa-gold)]"
                    >
                      <X className="size-3" aria-hidden="true" />
                    </button>
                  ) : null}
                </span>
              ))}
            </div>
          ) : null}

          {showSlashPicker ? (
            <div
              role="listbox"
              aria-label="快捷选择本轮技能"
              data-testid="composer-slash-skills"
              className="mb-2 max-h-[180px] space-y-1 overflow-y-auto rounded-[var(--oa-r-ctl)] border border-[var(--oa-line)] bg-[var(--oa-rail)] p-1.5"
            >
              {slashMatches.slice(0, 6).map((skill) => (
                <button
                  key={skill.id}
                  type="button"
                  role="option"
                  aria-selected={false}
                  data-testid={`slash-skill-option-${skill.id}`}
                  onClick={() => {
                    onSelectSlashSkill?.(skill);
                    updateDraft("");
                    setSlashDismissed(false);
                    textareaRef.current?.focus();
                  }}
                  className="flex w-full items-center justify-between gap-2 rounded-[10px] px-2.5 py-1.5 text-left text-oa-meta text-[var(--oa-ink-1)] transition-colors duration-[120ms] hover:bg-[var(--oa-fill)]"
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <Sparkles className="size-3.5 shrink-0 text-[var(--oa-gold)]" aria-hidden="true" />
                    <span className="truncate font-medium">{skill.title}</span>
                  </span>
                  <span className="min-w-0 flex-1 truncate text-right text-oa-micro text-[var(--oa-ink-3)]">
                    {skill.description}
                  </span>
                </button>
              ))}
            </div>
          ) : null}

          <AttachmentStrip session={sessionId ?? ""} drafts={images} error={imageError} />
          <DocumentAttachmentStrip
            items={documents.items}
            error={documentError}
            onRemove={documents.remove}
            onRetry={documents.retry}
          />
          <textarea
            onPaste={e => {
              if (e.clipboardData.files.length) {
                e.preventDefault();
                addAttachments(e.clipboardData.files);
              }
            }}
            ref={textareaRef}
            rows={1}
            data-testid="composer-textarea"
            value={draft}
            aria-label={
              isGeneral
                ? "输入给通用助手的消息"
                : `写给 ${characterName} 的回应`
            }
            placeholder={
              canSend
                ? isGeneral
                  ? "向通用助手提问或输入指令…"
                  : assistantProfile === "character_assistant"
                    ? `向 ${characterName} 提问或交代任务…`
                    : `回应 ${characterName}…`
                : (disabledReason ?? "请先连接模型端点后再开始对话")
            }
            onChange={(e) => {
              setSlashDismissed(false);
              updateDraft(e.target.value);
            }}
            {...ime.compositionProps}
            onKeyDown={(e) => {
              if (ime.isConfirmBlocked(e)) {
                if (e.key === "Enter" || e.key === "Escape") {
                  e.stopPropagation();
                }
                return;
              }
              if (showSlashPicker && e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setSlashDismissed(true);
                return;
              }
              if (showSlashPicker && e.key === "Enter" && !e.shiftKey) {
                const first = slashMatches[0];
                if (first) {
                  e.preventDefault();
                  onSelectSlashSkill?.(first);
                  updateDraft("");
                  setSlashDismissed(false);
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            className="max-h-[220px] min-h-[46px] w-full resize-none bg-transparent text-oa-input leading-[1.68] text-[var(--oa-ink-1)] placeholder:text-[var(--oa-ink-3)] focus:outline-none focus-visible:outline-none"
          />

          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            {/* Left chips: unified attachments + RP voice wrappers & director note (RP only) + assist + tools */}
            <div className="flex flex-wrap items-center gap-1">
              <SessionAttachmentsMenu
                sessionId={sessionId}
                activeLeafId={activeLeafId}
                disabled={!sessionId || isStreaming}
                selectedAssetIds={documents.selectedAssetIds}
                selectedDocCount={documents.items.length}
                onAddFiles={addAttachments}
                onToggleDocument={(doc) => {
                  setDocumentError(documents.toggleHistoricalDocument(doc));
                }}
              />
              {isRp ? (
                <>
                  {VOICE_CHIPS.map((chip) => (
                    <button
                      key={chip.id}
                      type="button"
                      data-testid={`voice-chip-${chip.id}`}
                      onClick={() => handleWrap(chip.open, chip.close)}
                      className="inline-flex h-8 items-center rounded-full px-2.5 text-oa-meta text-[var(--oa-ink-3)] transition-[background-color,color,transform] duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] active:scale-[0.97]"
                    >
                      {chip.label}
                    </button>
                  ))}

                  <span
                    aria-hidden="true"
                    className="mx-0.5 hidden h-3.5 w-px bg-[var(--oa-axis)] sm:inline-block"
                  />

                  <button
                    type="button"
                    data-testid="director-toggle-btn"
                    aria-expanded={directorOpen}
                    onClick={() => setDirectorOpen((prev) => !prev)}
                    className={`inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-oa-meta transition-[background-color,color] duration-[140ms] ${
                      directorOpen || hasDirectorNote
                        ? "bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
                        : "text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                    }`}
                  >
                    {hasDirectorNote ? (
                      <span
                        data-testid="director-active-dot"
                        aria-label="已填写导演提示"
                        className="size-1.5 rounded-full bg-[var(--oa-gold)]"
                      />
                    ) : (
                      <Compass className="size-3" aria-hidden="true" />
                    )}
                    <span>导演提示</span>
                  </button>
                </>
              ) : null}

              {assistantProfile !== "general" ? (
                <ActionTooltip
                  tooltip={
                    isAssistStreaming
                      ? "停止帮写"
                      : isRp
                        ? "根据当前草稿或剧情帮写"
                        : "根据当前对话起草下一条消息"
                  }
                  disabled={!isAssistStreaming && (!canSend || isStreaming)}
                  disabledReason={
                    isStreaming
                      ? "回复生成中，请稍候"
                      : (disabledReason ?? "请先连接模型端点")
                  }
                  data-testid="assist-btn"
                  onClick={() => {
                    void handleAssistClick();
                  }}
                  className={`inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-oa-meta transition-[background-color,color] duration-[140ms] disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:hover:bg-transparent aria-disabled:hover:text-[var(--oa-ink-3)] ${
                    isAssistStreaming
                      ? "bg-[var(--oa-cyan-soft)] text-[var(--oa-cyan)]"
                      : "text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                  }`}
                >
                  <Feather className="size-3.5" aria-hidden="true" />
                  <span>{isAssistStreaming ? "停止帮写" : "帮写"}</span>
                </ActionTooltip>
              ) : null}

              {allowAssistantChrome ? toolsSlot : null}
              {allowAssistantChrome ? skillsSlot : null}
              {allowAssistantChrome ? approvalModeSlot : null}
            </div>

            {/* Right shortcut hint + primary send / in-place stop button */}
            <div className="flex items-center gap-3">
              {!isStreaming ? (
                <span
                  data-testid="composer-shortcut-hint"
                  className="hidden items-center gap-1 text-oa-micro text-[var(--oa-ink-3)] sm:inline-flex"
                >
                  <OaKbd>Enter</OaKbd>
                  <span>发送</span>
                  <span aria-hidden="true">·</span>
                  <OaKbd>Shift+Enter</OaKbd>
                  <span>换行</span>
                </span>
              ) : null}
              {isStreaming ? (
                <ActionTooltip
                  tooltip="停止生成并保留已有正文"
                  aria-label="停止生成"
                  data-testid="composer-stop-btn"
                  onClick={onStop}
                  className="inline-flex size-9 shrink-0 items-center justify-center rounded-full border border-[var(--oa-line-hover)] bg-[var(--oa-fill-strong)] text-[var(--oa-ink-1)] transition-[background-color,transform] duration-[120ms] hover:bg-[var(--oa-danger-soft)] hover:text-[var(--oa-danger)] active:scale-[0.97]"
                >
                  <Square className="size-3.5 fill-current" aria-hidden="true" />
                </ActionTooltip>
              ) : (
                <ActionTooltip
                  tooltip="发送 (Enter)"
                  disabled={effectiveSendDisabled}
                  disabledReason={effectiveSendReason}
                  aria-label="发送消息"
                  data-testid="composer-send-btn"
                  onClick={() => {
                    void handleSubmit();
                  }}
                  className="inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-[var(--oa-btn-bg)] text-[var(--oa-btn-fg)] transition-[background-color,transform,opacity] duration-[120ms] hover:bg-[var(--oa-btn-bg-hover)] active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-35 aria-disabled:hover:bg-[var(--oa-btn-bg)]"
                >
                  <ArrowUp className="size-4 stroke-[2.2]" aria-hidden="true" />
                </ActionTooltip>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
