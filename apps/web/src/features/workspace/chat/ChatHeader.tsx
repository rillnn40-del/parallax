import { Menu } from "@base-ui/react/menu";
import { ArrowUpRight, Check, Gauge, MessageSquare, MoreHorizontal, PanelRightClose, PanelRightOpen, ScanSearch, SlidersHorizontal } from "lucide-react";
import { useCallback, useState } from "react";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import { EclipseGlyph } from "../shared/Motifs.tsx";
import { StageHeader } from "../shared/Primitives.tsx";
import { REASONING_EFFORT_PILL_OPTIONS, REASONING_EFFORT_TITLE, TOOL_RETRIEVAL_ARM_PILL_OPTIONS, TOOL_RETRIEVAL_ARM_TITLE, getReasoningEffortPillLabel, getToolRetrievalArmPillLabel } from "../shared/copy.ts";
import { dedupeSessionTitle } from "../shared/sessionLabel.ts";
import type { ChatStageProps } from "./ChatStage.tsx";

type Props = Pick<ChatStageProps,
  "sessionId" |
  "sessionDetail" |
  "sessionArchiveLabel" |
  "character" |
  "memories" |
  "pendingExtractionCount" |
  "streamEntry" |
  "showMarginNotes" |
  "onToggleMarginNotes" |
  "onOpenContext" |
  "onOpenPersonaPicker" |
  "onOpenCharacterSettings" |
  "workbenchOpen" |
  "workbenchHasNewIndicator" |
  "workbenchHasAttention" |
  "onToggleWorkbench" |
  "onChangeReasoningEffort" |
  "isUpdatingReasoningEffort" |
  "onChangeToolRetrievalArm" |
  "isUpdatingToolRetrievalArm"
> & {
  readonly isGeneral: boolean;
  readonly isCharacterAssistant: boolean;
  readonly characterName: string;
  readonly personaName: string;
};

export function ChatHeader(props: Props) {
  const {
    sessionId,
    sessionDetail,
    sessionArchiveLabel = null,
    character,
    memories,
    pendingExtractionCount,
    streamEntry,
    showMarginNotes,
    onToggleMarginNotes,
    onOpenContext,
    onOpenPersonaPicker,
    onOpenCharacterSettings,
    workbenchOpen = false,
    workbenchHasNewIndicator = false,
    workbenchHasAttention = false,
    onToggleWorkbench,
    onChangeReasoningEffort,
    isUpdatingReasoningEffort = false,
    onChangeToolRetrievalArm,
    isUpdatingToolRetrievalArm = false,
  } = props;
  const { isGeneral, isCharacterAssistant, characterName, personaName } = props;
  const [charTriggerHovered, setCharTriggerHovered] = useState(false);
  const showMarginNotesControl =
    !isGeneral ||
    memories.length > 0 ||
    sessionDetail?.session.samplingParams.memoryExtractionEnabled === true;
  const currentReasoningEffort =
    sessionDetail?.session.samplingParams.reasoningEffort;
  const reasoningLabel = getReasoningEffortPillLabel(currentReasoningEffort);
  const hasReasoningOverride = currentReasoningEffort !== undefined;
  const currentRetrievalArm =
    sessionDetail?.session.samplingParams.toolRetrievalArm;
  const retrievalLabel = getToolRetrievalArmPillLabel(currentRetrievalArm);
  const hasRetrievalOverride = currentRetrievalArm !== undefined;
  const isStreaming = streamEntry?.status === "streaming";
  const reasoningDisabled =
    !onChangeReasoningEffort ||
    !sessionId ||
    isStreaming ||
    isUpdatingReasoningEffort;
  const reasoningDisabledReason = isStreaming
    ? "正在生成回复，请等待完成后再切换推理深度"
    : isUpdatingReasoningEffort
      ? "正在保存推理深度…"
      : "当前暂不可调整推理深度";
  const retrievalDisabled =
    !onChangeToolRetrievalArm ||
    !sessionId ||
    isStreaming ||
    isUpdatingToolRetrievalArm;
  const retrievalDisabledReason = isStreaming
    ? "正在生成回复，请等待完成后再切换检索方式"
    : isUpdatingToolRetrievalArm
      ? "正在保存检索方式…"
      : "当前暂不可调整检索方式";
  const makeHeaderPillClass = (disabled: boolean, active: boolean) =>
    `hidden h-8 shrink-0 items-center gap-1.5 rounded-[var(--oa-r-ctl)] px-2.5 text-oa-ctl transition-[background-color,color,opacity] duration-[140ms] @[768px]:inline-flex ${
      disabled
        ? "cursor-not-allowed text-[var(--oa-ink-3)] opacity-45"
        : active
          ? "bg-[var(--oa-fill-soft)] text-[var(--oa-ink-1)] hover:bg-[var(--oa-fill)]"
          : "text-[var(--oa-ink-2)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
    }`;
  const reasoningPillClass = makeHeaderPillClass(
    reasoningDisabled,
    hasReasoningOverride,
  );
  const retrievalPillClass = makeHeaderPillClass(
    retrievalDisabled,
    hasRetrievalOverride,
  );

  const charSettingsClickable =
    !isGeneral && Boolean(character) && Boolean(onOpenCharacterSettings);
  const handleOpenCharacterSettings = useCallback(() => {
    setCharTriggerHovered(false);
    onOpenCharacterSettings?.();
  }, [onOpenCharacterSettings]);
  const headerTitleText = sessionDetail
    ? dedupeSessionTitle(sessionDetail.session.title) || characterName
    : characterName;
  function options(kind: "reasoning" | "retrieval", overflow = false) {
    const items = kind === "reasoning"
      ? REASONING_EFFORT_PILL_OPTIONS.map(opt => ({
          ...opt, selected: (currentReasoningEffort ?? null) === opt.value,
          disabled: reasoningDisabled, select: () => onChangeReasoningEffort?.(opt.value),
        }))
      : TOOL_RETRIEVAL_ARM_PILL_OPTIONS.map(opt => ({
          ...opt, selected: (currentRetrievalArm ?? null) === opt.value,
          disabled: retrievalDisabled, select: () => onChangeToolRetrievalArm?.(opt.value),
        }));
    return items.map(opt => (
      <Menu.Item key={opt.key} disabled={opt.disabled} aria-checked={opt.selected}
        data-testid={(overflow ? "overflow-" + kind : kind + "-option") + "-" + opt.key}
        onClick={opt.select}
        className="flex cursor-pointer items-center justify-between gap-3 rounded-[10px] px-2.5 py-1.5 outline-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45 data-[highlighted]:bg-[var(--oa-fill)] data-[highlighted]:text-[var(--oa-ink-1)]"
      >
        <span className={opt.selected ? "font-medium text-[var(--oa-gold)]" : undefined}>{opt.label}</span>
        {opt.selected ? <Check className="size-3.5 shrink-0 text-[var(--oa-gold)]" aria-hidden="true" />
          : !overflow && <span className="size-3.5 shrink-0" aria-hidden="true" />}
      </Menu.Item>
    ));
  }

  return (
      <StageHeader
        left={
          <div className="flex min-w-0 items-center gap-3">
            {isGeneral ? (
              <span
                aria-hidden="true"
                data-testid="chat-header-general-emblem"
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-[var(--oa-r-ctl)] border border-[var(--oa-line-soft)] bg-[var(--oa-fill)] text-[var(--oa-ink-2)]"
              >
                <MessageSquare className="size-4" />
              </span>
            ) : charSettingsClickable ? (
              <ActionTooltip
                side="bottom"
                tooltip={`角色设置 · ${characterName}`}
                aria-label={`打开 ${characterName} 的角色设置`}
                tabIndex={-1}
                data-testid="chat-character-avatar-btn"
                onClick={handleOpenCharacterSettings}
                onMouseEnter={() => setCharTriggerHovered(true)}
                onMouseLeave={() => setCharTriggerHovered(false)}
                className="shrink-0 cursor-pointer rounded-[var(--oa-r-ctl)]"
              >
                {character?.hasAvatar && character.avatarUrl ? (
                  <img
                    src={character.avatarUrl}
                    alt=""
                    aria-hidden="true"
                    data-testid="chat-header-avatar"
                    className={`size-8 rounded-[var(--oa-r-ctl)] border object-cover object-top transition-[border-color] duration-[140ms] ${
                      charTriggerHovered
                        ? "border-[var(--oa-gold-line)]"
                        : "border-[var(--oa-line-soft)]"
                    }`}
                  />
                ) : (
                  <span
                    aria-hidden="true"
                    data-testid="chat-header-avatar-fallback"
                    className={`inline-flex size-8 items-center justify-center rounded-[var(--oa-r-ctl)] border text-oa-ctl font-medium text-[var(--oa-gold)] transition-[border-color,background-color] duration-[140ms] ${
                      charTriggerHovered
                        ? "border-[var(--oa-gold-line)] bg-[var(--oa-gold-soft)]"
                        : "border-[var(--oa-gold-line)]/60 bg-[var(--oa-gold-soft)]"
                    }`}
                  >
                    {characterName.trim().slice(0, 1) || "角"}
                  </span>
                )}
              </ActionTooltip>
            ) : character?.hasAvatar && character.avatarUrl ? (
              <img
                src={character.avatarUrl}
                alt=""
                aria-hidden="true"
                data-testid="chat-header-avatar"
                className="size-8 shrink-0 rounded-[var(--oa-r-ctl)] border border-[var(--oa-line-soft)] object-cover object-top"
              />
            ) : (
              <span
                aria-hidden="true"
                data-testid="chat-header-avatar-fallback"
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-[var(--oa-r-ctl)] border border-[var(--oa-gold-line)]/60 bg-[var(--oa-gold-soft)] text-oa-ctl font-medium text-[var(--oa-gold)]"
              >
                {characterName.trim().slice(0, 1) || "角"}
              </span>
            )}
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                {charSettingsClickable ? (
                  <h1 className="min-w-0 text-oa-title leading-[1.3] font-semibold tracking-[-0.01em] text-[var(--oa-ink-1)]">
                    <ActionTooltip
                      side="bottom"
                      tooltip={`角色设置 · ${characterName}`}
                      aria-label={`打开 ${characterName} 的角色设置`}
                      data-testid="chat-character-settings-btn"
                      onClick={handleOpenCharacterSettings}
                      onMouseEnter={() => setCharTriggerHovered(true)}
                      onMouseLeave={() => setCharTriggerHovered(false)}
                      className={`block max-w-full cursor-pointer truncate rounded-[var(--oa-r-in)] text-left transition-colors duration-[140ms] ${
                        charTriggerHovered
                          ? "text-[var(--oa-gold)]"
                          : "text-[var(--oa-ink-1)] hover:text-[var(--oa-gold)]"
                      }`}
                    >
                      {headerTitleText}
                    </ActionTooltip>
                  </h1>
                ) : (
                  <h1 className="truncate text-oa-title leading-[1.3] font-semibold tracking-[-0.01em] text-[var(--oa-ink-1)]">
                    {headerTitleText}
                  </h1>
                )}
                {isCharacterAssistant ? (
                  <span
                    data-testid="chat-profile-badge"
                    className="shrink-0 rounded-full border border-[var(--oa-line)] bg-[var(--oa-fill-soft)] px-2 py-0.5 text-oa-micro text-[var(--oa-ink-2)]"
                  >
                    角色助手
                  </span>
                ) : null}
                {sessionDetail &&
                !isGeneral &&
                sessionDetail.session.loopCount > 0 ? (
                  <span className="oa-tnum shrink-0 rounded-full border border-[var(--oa-gold-line)] bg-[var(--oa-gold-soft)] px-2.5 py-0.5 text-oa-meta text-[var(--oa-gold)]">
                    轮回 {String(sessionDetail.session.loopCount)}
                  </span>
                ) : null}
                {pendingExtractionCount > 0 ? (
                  <span
                    data-testid="extraction-indicator"
                    className="hidden items-center gap-1 text-oa-meta text-[var(--oa-cyan)] md:inline-flex"
                  >
                    <span
                      aria-hidden="true"
                      className="oa-pulse-dot size-1.5 rounded-full bg-[var(--oa-cyan)]"
                    />
                    <span>沉淀记忆</span>
                  </span>
                ) : null}
              </div>
              {isGeneral ? (
                <p
                  data-testid="chat-general-subtitle"
                  className="mt-0.5 truncate text-oa-ctl leading-[1.35] text-[var(--oa-ink-3)]"
                >
                  {sessionArchiveLabel ? `${sessionArchiveLabel} · ` : ""}
                  通用助手
                </p>
              ) : (
                <button
                  type="button"
                  data-testid="chat-persona-trigger"
                  onClick={onOpenPersonaPicker}
                  className="mt-0.5 inline-flex max-w-full items-center gap-0.5 text-oa-ctl leading-[1.35] text-[var(--oa-ink-3)] transition-colors duration-[140ms] hover:text-[var(--oa-gold)]"
                >
                  <span className="truncate">
                    {sessionArchiveLabel ? `${sessionArchiveLabel} · ` : ""}扮演{" "}
                    {personaName}
                  </span>
                  <ArrowUpRight className="size-3.5 shrink-0" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        }
        right={
          <div
            data-testid="chat-header-controls"
            className="flex shrink-0 items-center gap-1.5"
          >
            {/* Fixed-width reasoning depth quick button (0px shift across labels; collapses into overflow menu <768px) */}
            {reasoningDisabled ? (
              <ActionTooltip
                disabled
                disabledReason={reasoningDisabledReason}
                aria-label={`${REASONING_EFFORT_TITLE}：${reasoningLabel}`}
                data-testid="chat-reasoning-pill"
                className={reasoningPillClass}
              >
                <Gauge
                  className="size-3.5 shrink-0 text-[var(--oa-ink-3)]"
                  aria-hidden="true"
                />
                <span className="inline-block w-[4em] truncate text-left">
                  {reasoningLabel}
                </span>
              </ActionTooltip>
            ) : (
              <Menu.Root>
                <Menu.Trigger
                  data-testid="chat-reasoning-pill"
                  title={REASONING_EFFORT_TITLE}
                  aria-label={`${REASONING_EFFORT_TITLE}：${reasoningLabel}`}
                  className={reasoningPillClass}
                >
                  <Gauge
                    className={`size-3.5 shrink-0 ${
                      hasReasoningOverride
                        ? "text-[var(--oa-gold)]"
                        : "text-[var(--oa-ink-3)]"
                    }`}
                    aria-hidden="true"
                  />
                  <span className="inline-block w-[4em] truncate text-left">
                    {reasoningLabel}
                  </span>
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Positioner
                    side="bottom"
                    align="end"
                    sideOffset={6}
                    className="z-[var(--oa-z-popover)]"
                  >
                    <Menu.Popup className="oa-menu-popup min-w-[148px] rounded-[var(--oa-r-panel)] border border-[var(--oa-line)] bg-[var(--oa-lift)] p-1.5 text-oa-ctl text-[var(--oa-ink-2)] shadow-[var(--oa-shadow-float)] focus:outline-none focus-visible:outline-none">
                      <div className="px-2.5 py-1 text-oa-micro text-[var(--oa-ink-3)]">
                        {REASONING_EFFORT_TITLE}
                      </div>
                      {options("reasoning")}
                    </Menu.Popup>
                  </Menu.Positioner>
                </Menu.Portal>
              </Menu.Root>
            )}

            {/* Fixed-width retrieval arm quick button (hidden in general chat; 0px shift across labels) */}
            {!isGeneral ? (
              retrievalDisabled ? (
                <ActionTooltip
                  disabled
                  disabledReason={retrievalDisabledReason}
                  aria-label={`${TOOL_RETRIEVAL_ARM_TITLE}：${retrievalLabel}`}
                  data-testid="chat-retrieval-pill"
                  className={retrievalPillClass}
                >
                  <ScanSearch
                    className="size-3.5 shrink-0 text-[var(--oa-ink-3)]"
                    aria-hidden="true"
                  />
                  <span className="inline-block w-[4em] truncate text-left">
                    {retrievalLabel}
                  </span>
                </ActionTooltip>
              ) : (
                <Menu.Root>
                  <Menu.Trigger
                    data-testid="chat-retrieval-pill"
                    title={TOOL_RETRIEVAL_ARM_TITLE}
                    aria-label={`${TOOL_RETRIEVAL_ARM_TITLE}：${retrievalLabel}`}
                    className={retrievalPillClass}
                  >
                    <ScanSearch
                      className={`size-3.5 shrink-0 ${
                        hasRetrievalOverride
                          ? "text-[var(--oa-gold)]"
                          : "text-[var(--oa-ink-3)]"
                      }`}
                      aria-hidden="true"
                    />
                    <span className="inline-block w-[4em] truncate text-left">
                      {retrievalLabel}
                    </span>
                  </Menu.Trigger>
                  <Menu.Portal>
                    <Menu.Positioner
                      side="bottom"
                      align="end"
                      sideOffset={6}
                      className="z-[var(--oa-z-popover)]"
                    >
                      <Menu.Popup className="oa-menu-popup min-w-[168px] rounded-[var(--oa-r-panel)] border border-[var(--oa-line)] bg-[var(--oa-lift)] p-1.5 text-oa-ctl text-[var(--oa-ink-2)] shadow-[var(--oa-shadow-float)] focus:outline-none focus-visible:outline-none">
                        <div className="px-2.5 py-1 text-oa-micro text-[var(--oa-ink-3)]">
                          {TOOL_RETRIEVAL_ARM_TITLE}
                        </div>
                      {options("retrieval")}
                      </Menu.Popup>
                    </Menu.Positioner>
                  </Menu.Portal>
                </Menu.Root>
              )
            ) : null}

            <span
              aria-hidden="true"
              className="mx-0.5 hidden h-3.5 w-px shrink-0 bg-[var(--oa-axis)] @[640px]:inline-block"
            />

            {/* Margin notes toggle — always unlocked when applicable */}
            {showMarginNotesControl ? (
              <ActionTooltip
                tooltip={
                  showMarginNotes ? "隐藏内联视差边注" : "显示内联视差边注"
                }
                aria-pressed={showMarginNotes}
                data-testid="chat-margin-notes-toggle"
                onClick={onToggleMarginNotes}
                className={`hidden h-8 shrink-0 items-center gap-1.5 rounded-[var(--oa-r-ctl)] px-2.5 text-oa-ctl transition-[background-color,color] duration-[140ms] @[640px]:inline-flex ${
                  showMarginNotes
                    ? "bg-[var(--oa-fill-soft)] text-[var(--oa-ink-1)] hover:bg-[var(--oa-fill)]"
                    : "text-[var(--oa-ink-2)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                }`}
              >
                <EclipseGlyph
                  phase="belief"
                  className={`size-3.5 shrink-0 ${
                    showMarginNotes
                      ? "text-[var(--oa-gold)]"
                      : "text-[var(--oa-ink-3)]"
                  }`}
                />
                <span>边注</span>
              </ActionTooltip>
            ) : null}

            <button
              type="button"
              data-testid="chat-context-btn"
              onClick={onOpenContext}
              className="hidden h-8 shrink-0 items-center gap-1.5 rounded-[var(--oa-r-ctl)] px-2.5 text-oa-ctl text-[var(--oa-ink-2)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] @[768px]:inline-flex"
            >
              <SlidersHorizontal
                className="size-3.5 shrink-0 text-[var(--oa-ink-3)]"
                aria-hidden="true"
              />
              <span>上下文</span>
            </button>

            {/* Priority+ overflow menu for controls collapsed when stage container is < 768px */}
            <Menu.Root>
              <Menu.Trigger
                data-testid="chat-header-overflow-btn"
                aria-label="更多对话操作"
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--oa-r-ctl)] text-[var(--oa-ink-2)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] @[768px]:hidden [@media(hover:none)]:size-10"
              >
                <MoreHorizontal className="size-4" aria-hidden="true" />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Positioner
                  side="bottom"
                  align="end"
                  sideOffset={6}
                  className="z-[var(--oa-z-popover)]"
                >
                  <Menu.Popup className="oa-menu-popup min-w-[184px] rounded-[var(--oa-r-panel)] border border-[var(--oa-line)] bg-[var(--oa-lift)] p-1.5 text-oa-ctl text-[var(--oa-ink-2)] shadow-[var(--oa-shadow-float)] focus:outline-none focus-visible:outline-none">
                    <div className="flex items-center justify-between gap-2 px-2.5 py-1 text-oa-micro text-[var(--oa-ink-3)]">
                      <span>{REASONING_EFFORT_TITLE}</span>
                      <span>{reasoningLabel}</span>
                    </div>
                    {reasoningDisabled ? (
                      <p className="px-2.5 pb-1 text-oa-micro text-[var(--oa-ink-3)]">
                        {isStreaming
                          ? "生成中暂不可调整"
                          : isUpdatingReasoningEffort
                            ? "正在保存…"
                            : "暂不可调整"}
                      </p>
                    ) : null}
                      {options("reasoning", true)}
                    {!isGeneral ? (
                      <>
                        <Menu.Separator className="my-1.5 h-px bg-[var(--oa-rule)]" />
                        <div className="flex items-center justify-between gap-2 px-2.5 py-1 text-oa-micro text-[var(--oa-ink-3)]">
                          <span>{TOOL_RETRIEVAL_ARM_TITLE}</span>
                          <span>{retrievalLabel}</span>
                        </div>
                      {options("retrieval", true)}
                      </>
                    ) : null}
                    <Menu.Separator className="my-1.5 h-px bg-[var(--oa-rule)]" />
                    {showMarginNotesControl ? (
                      <Menu.Item
                        data-testid="overflow-margin-notes-toggle"
                        onClick={onToggleMarginNotes}
                        className="flex cursor-pointer items-center justify-between gap-3 rounded-[10px] px-2.5 py-1.5 outline-none data-[highlighted]:bg-[var(--oa-fill)] data-[highlighted]:text-[var(--oa-ink-1)]"
                      >
                        <span>
                          {showMarginNotes ? "隐藏记忆边注" : "显示记忆边注"}
                        </span>
                      </Menu.Item>
                    ) : null}
                    <Menu.Item
                      data-testid="overflow-context-btn"
                      onClick={onOpenContext}
                      className="flex cursor-pointer items-center justify-between gap-3 rounded-[10px] px-2.5 py-1.5 outline-none data-[highlighted]:bg-[var(--oa-fill)] data-[highlighted]:text-[var(--oa-ink-1)]"
                    >
                      <span>上下文与参数</span>
                    </Menu.Item>
                    {!isGeneral && character && onOpenCharacterSettings ? (
                      <Menu.Item
                        data-testid="overflow-character-settings-btn"
                        onClick={onOpenCharacterSettings}
                        className="flex cursor-pointer items-center justify-between gap-3 rounded-[10px] px-2.5 py-1.5 outline-none data-[highlighted]:bg-[var(--oa-fill)] data-[highlighted]:text-[var(--oa-ink-1)]"
                      >
                        <span>角色设置</span>
                      </Menu.Item>
                    ) : null}
                    {onToggleWorkbench ? (
                      <>
                        <Menu.Separator className="my-1.5 h-px bg-[var(--oa-rule)]" />
                        <Menu.Item
                          data-testid="overflow-workbench-toggle"
                          onClick={onToggleWorkbench}
                          className="flex cursor-pointer items-center justify-between gap-3 rounded-[10px] px-2.5 py-1.5 outline-none data-[highlighted]:bg-[var(--oa-fill)] data-[highlighted]:text-[var(--oa-ink-1)]"
                        >
                          <span>
                            {workbenchOpen ? "收起工作台" : "打开工作台"}
                          </span>
                        </Menu.Item>
                      </>
                    ) : null}
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>

            {/* Symmetric far-right minimal icon toggle for right workbench pane */}
            {onToggleWorkbench ? (
              <ActionTooltip
                tooltip={workbenchOpen ? "收起右侧工作台" : "打开右侧工作台"}
                side="bottom"
                aria-label={workbenchOpen ? "收起右侧工作台" : "打开右侧工作台"}
                aria-pressed={workbenchOpen}
                data-testid="chat-workbench-toggle-btn"
                onClick={onToggleWorkbench}
                className={`relative inline-flex size-8 shrink-0 items-center justify-center rounded-[var(--oa-r-ctl)] transition-[background-color,color] duration-[140ms] ${
                  workbenchOpen
                    ? "bg-[var(--oa-fill-soft)] text-[var(--oa-gold)] hover:bg-[var(--oa-fill)]"
                    : "text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                }`}
              >
                {workbenchOpen ? (
                  <PanelRightClose className="size-4" aria-hidden="true" />
                ) : (
                  <PanelRightOpen className="size-4" aria-hidden="true" />
                )}
                {!workbenchOpen &&
                (workbenchHasAttention || workbenchHasNewIndicator) ? (
                  <span
                    aria-hidden="true"
                    data-testid="chat-workbench-indicator-dot"
                    data-kind={workbenchHasAttention ? "attention" : "new"}
                    className={`pointer-events-none absolute top-1.5 right-1.5 size-1.5 rounded-full ${
                      workbenchHasAttention
                        ? "bg-[var(--oa-warn)]"
                        : "bg-[var(--oa-gold)]"
                    }`}
                  />
                ) : null}
              </ActionTooltip>
            ) : null}
          </div>
        }
      />
  );
}
