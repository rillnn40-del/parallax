import { Collapsible } from "@base-ui/react/collapsible";
import { type MemoryItemDto, type MessageNodeDto, type ToolResultSummary, expandNameMacros } from "@parallax/shared";
import { ArrowDown, BookOpen, ChevronRight, RotateCcw, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { selectOrderedExecutions } from "../hooks/useSessionStreamMap.ts";
import { MeridianReticle } from "../shared/Motifs.tsx";
import { DelayedSkeleton, OaButton } from "../shared/Primitives.tsx";
import { MessageImages } from "./ChatImages.tsx";
import { MessageDocumentChips } from "../documents/MessageDocumentChips.tsx";
import { SafeRpMarkdown } from "./SafeRpMarkdown.tsx";
import { TurnRow } from "./TurnRow.tsx";
import { SessionRecoveredExecutionsStrip, TurnExecutionList } from "./tools/InlineApprovalCard.tsx";
import { TurnScrubber, buildScrubberTurns } from "./TurnScrubber.tsx";
import { buildTimelineRenderPlan } from "./timelinePlan.ts";
import type { ChatStageProps } from "./ChatStage.tsx";
import type { useChatScroll } from "./useChatScroll.ts";

function extractFirstSentence(text: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= 42) {
    return singleLine;
  }
  return `${singleLine.slice(0, 42)}…`;
}

// Capture events from portalled row menus as well as the inert timeline.
function blockStaleAction(event: React.SyntheticEvent) {
  event.preventDefault();
  event.stopPropagation();
}


type Props = Pick<ChatStageProps,
  "sessionId" |
  "sessionDetail" |
  "isInitialLoading" |
  "isError" |
  "errorMessage" |
  "onRetryLoad" |
  "serverOffsetMs" |
  "streamEntry" |
  "showMarginNotes" |
  "flashNodeId" |
  "onOpenContext" |
  "onOpenTools" |
  "onOpenExecutions" |
  "onOpenWorkbenchRecords" |
  "sessionToolResults" |
  "sessionToolBindings" |
  "onOpenToolResult" |
  "busyExecutionIds" |
  "onApproveExecution" |
  "onDenyExecution" |
  "toolCatalog" |
  "onEditNode" |
  "onToggleStar" |
  "onSelectBranch" |
  "onSwitchGreeting" |
  "onForkFromNode" |
  "onDismissAborted" |
  "pinnedLoreEntryIds" |
  "mutedLoreEntryIds" |
  "busyLoreEntryIds" |
  "onToggleLorePin" |
  "onToggleLoreMute" |
  "onJumpToSourceNode" |
  "onEditMemory"
> & {
  readonly isGeneral: boolean;
  readonly isCharacterAssistant: boolean;
  readonly isRp: boolean;
  readonly isStreaming: boolean;
  readonly characterName: string;
  readonly personaName: string;
  readonly hasMatchingSessionDetail: boolean;
  readonly greetingCount: number;
  readonly ancestry: readonly MessageNodeDto[];
  readonly timelinePlan: ReturnType<typeof buildTimelineRenderPlan>;
  readonly scrubberTurns: ReturnType<typeof buildScrubberTurns>;
  readonly memoriesByNodeId: ReadonlyMap<string, readonly MemoryItemDto[]>;
  readonly handleSwipe: (id: string) => void;
  readonly handleContinue: (id: string) => void;
  readonly handleRequestLoopFork: (node: MessageNodeDto, turn: number) => void;
  readonly handleRequestDelete: (node: MessageNodeDto, turn: number) => void;
  readonly scroll: ReturnType<typeof useChatScroll>;
};

export function ChatTimeline(props: Props) {
  const {
    sessionId,
    sessionDetail,
    isInitialLoading,
    isError,
    errorMessage,
    onRetryLoad,
    serverOffsetMs,
    streamEntry,
    showMarginNotes,
    flashNodeId,
    onOpenContext,
    onOpenTools,
    onOpenExecutions,
    onOpenWorkbenchRecords,
    sessionToolResults,
    sessionToolBindings,
    onOpenToolResult,
    busyExecutionIds,
    onApproveExecution,
    onDenyExecution,
    toolCatalog,
    onEditNode,
    onToggleStar,
    onSelectBranch,
    onSwitchGreeting,
    onForkFromNode,
    onDismissAborted,
    pinnedLoreEntryIds,
    mutedLoreEntryIds,
    busyLoreEntryIds,
    onToggleLorePin,
    onToggleLoreMute,
    onJumpToSourceNode,
    onEditMemory,
  } = props;
  const { isGeneral, isCharacterAssistant, isRp, isStreaming, characterName, personaName, hasMatchingSessionDetail, greetingCount, ancestry, timelinePlan, scrubberTurns, memoriesByNodeId, handleSwipe, handleContinue, handleRequestLoopFork, handleRequestDelete, scroll } = props;
  const { scrollRef, scrubberHostRef, timelineColRef, localFlashNodeId, showScrollBottom, preferLeftPopover, scrollToBottom, handleWheel, handleTouchStart, handleTouchMove, handleScroll, handleJumpToScrubberTurn } = scroll;
  const [liveTraceOpen, setLiveTraceOpen] = useState(false);
  const [liveLookupOpen, setLiveLookupOpen] = useState(false);
  const liveTurnKey = streamEntry
    ? (streamEntry.turnKey ??
      `${streamEntry.turnId ?? "pending"}:${String(streamEntry.startedAtMs)}`)
    : null;
  useEffect(() => {
    setLiveTraceOpen(false);
    setLiveLookupOpen(false);
  }, [liveTurnKey]);
  const previous = useRef({ sessionId, previews: new Map<string, string>() });
  const siblingPreviews = useMemo(() => {
    const cache = new Map(previous.current.sessionId === sessionId ? previous.current.previews : []);
    for (const node of ancestry) {
      if (node.content.trim()) {
        cache.set(node.id, extractFirstSentence(isGeneral
          ? node.content : expandNameMacros(node.content, characterName, personaName)));
      }
    }
    return cache;
  }, [ancestry, characterName, isGeneral, personaName, sessionId]);
  useEffect(() => {
    if (hasMatchingSessionDetail) previous.current = { sessionId, previews: siblingPreviews };
  }, [hasMatchingSessionDetail, sessionId, siblingPreviews]);
  const pinnedLoreIdSet = useMemo(
    () =>
      new Set(
        pinnedLoreEntryIds ??
          sessionDetail?.session.samplingParams.pinnedLoreEntryIds ??
          [],
      ),
    [pinnedLoreEntryIds, sessionDetail?.session.samplingParams.pinnedLoreEntryIds],
  );
  const mutedLoreIdSet = useMemo(
    () =>
      new Set(
        mutedLoreEntryIds ??
          sessionDetail?.session.samplingParams.mutedLoreEntryIds ??
          [],
      ),
    [mutedLoreEntryIds, sessionDetail?.session.samplingParams.mutedLoreEntryIds],
  );

  // Group visible tool results by sourceNodeId for antique-brass inline turn references.
  const resultsByNodeId = useMemo(() => {
    const map = new Map<string, ToolResultSummary[]>();
    if (!sessionToolResults || sessionToolResults.length === 0) {
      return map;
    }
    for (const item of sessionToolResults) {
      if (!item.sourceNodeId) {
        continue;
      }
      const list = map.get(item.sourceNodeId);
      if (list) {
        list.push(item);
      } else {
        map.set(item.sourceNodeId, [item]);
      }
    }
    return map;
  }, [sessionToolResults]);

  // Group non-superseded session memories by sourceNodeId for inline parallax margin notes.
  const liveExecutions = useMemo(
    () => selectOrderedExecutions(streamEntry?.executions),
    [streamEntry?.executions],
  );
  const liveExecutionIdSet = useMemo(
    () => new Set(liveExecutions.map((item) => item.executionId)),
    [liveExecutions],
  );
  const showOverlayRow = timelinePlan.overlayInsertIndex !== null;
  const showOptimisticUser = timelinePlan.showOptimisticUser;
  const effectiveFlashNodeId = flashNodeId ?? localFlashNodeId;

  return (
    <>
      {/* Reading timeline scroll surface */}
      {/* Scrollable reading river with symmetric 24px top fade beneath header */}
      <div
        ref={scrubberHostRef}
        className="oa-chat-scrubber-host relative flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {!isInitialLoading && !isError ? (
          <TurnScrubber
            key={sessionId ?? "none"}
            turns={scrubberTurns}
            scrollContainerRef={scrollRef}
            serverOffsetMs={serverOffsetMs}
            preferLeftPopover={preferLeftPopover}
            onJumpToTurn={handleJumpToScrubberTurn}
          />
        ) : null}
        <div
          aria-hidden="true"
          data-testid="chat-top-fade"
          className="oa-top-fade pointer-events-none absolute inset-x-0 top-0 z-[var(--oa-z-fade)] h-6"
        />
        <div
          ref={scrollRef}
          data-testid="chat-scroll-container"
          onWheel={handleWheel}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onScroll={handleScroll}
          className="oa-quiet-scroll relative min-h-0 flex-1 overflow-y-auto px-5 pt-5 pb-10 sm:px-8"
        >
        <div
          ref={timelineColRef}
          key={sessionId ?? "none"}
          data-testid="chat-timeline-column"
          className="oa-optical-col oa-col oa-stage-enter relative"
        >
          {!isInitialLoading &&
          !isError &&
          (ancestry.length > 0 || showOverlayRow) ? (
            <div
              aria-hidden="true"
              data-testid="meridian-spine"
              className="oa-meridian-spine pointer-events-none absolute top-[12px] bottom-[24px] left-[13.5px] w-px bg-[var(--oa-axis)]"
            />
          ) : null}
          {isInitialLoading ? (
            <div className="space-y-6 py-4" aria-label="正在加载对话">
              <div className="space-y-2.5">
                <DelayedSkeleton className="h-3.5 w-24" />
                <DelayedSkeleton className="h-4 w-11/12" />
                <DelayedSkeleton className="h-4 w-4/5" />
              </div>
              <div className="space-y-2.5">
                <DelayedSkeleton className="h-3.5 w-20" />
                <DelayedSkeleton className="h-4 w-5/6" />
                <DelayedSkeleton className="h-4 w-2/3" />
              </div>
            </div>
          ) : isError ? (
            <div className="py-16 text-center">
              <p className="text-oa-ctl text-[var(--oa-ink-1)]">
                加载对话内容失败
              </p>
              {errorMessage ? (
                <p className="mt-1 text-oa-meta text-[var(--oa-ink-3)]">
                  {errorMessage}
                </p>
              ) : null}
              <div className="mt-4">
                <OaButton variant="secondary" size="sm" onClick={onRetryLoad}>
                  重试
                </OaButton>
              </div>
            </div>
          ) : ancestry.length === 0 && !showOverlayRow ? (
            <div className="py-16 text-center text-oa-ctl text-[var(--oa-ink-3)]">
              {isGeneral
                ? "输入问题或想法，直接开始对话。"
                : isCharacterAssistant
                  ? `向 ${characterName} 提出问题或任务，直接开始协作对话。`
                  : "在下方输入第一句台词或行动，故事将由此展开。"}
            </div>
          ) : (
            <div
              inert={!hasMatchingSessionDetail}
              onClickCapture={hasMatchingSessionDetail ? undefined : blockStaleAction}
              onKeyDownCapture={hasMatchingSessionDetail ? undefined : blockStaleAction}
            >
              {timelinePlan.visibleNodes.map((node, idx) => {
                const isContinueTarget =
                  timelinePlan.continueTargetNodeId === node.id;
                const isLastNode =
                  idx === timelinePlan.visibleNodes.length - 1 &&
                  !showOverlayRow;
                const isActiveLeaf = hasMatchingSessionDetail &&
                  node.id === sessionDetail?.session.activeLeafId;
                const canContinue = isLastNode && isActiveLeaf &&
                  node.role === "assistant" && !sessionDetail.activeLeafHasChildren;
                return (
                  <TurnRow
                    key={node.id}
                    node={node}
                    usage={hasMatchingSessionDetail ? sessionDetail?.latestUsage?.[node.id] : undefined}
                    turnNumber={idx + 1}
                    isFirst={idx === 0}
                    isLast={isLastNode}
                    isActiveLeaf={isActiveLeaf}
                    isFlashing={effectiveFlashNodeId === node.id}
                    showMarginNotes={showMarginNotes}
                    isStreamingSession={Boolean(isStreaming)}
                    continuingDelta={
                      isContinueTarget ? streamEntry?.content : undefined
                    }
                    continuingThinking={
                      isContinueTarget ? streamEntry?.thinking : undefined
                    }
                    continuingAborted={
                      isContinueTarget ? timelinePlan.continueAborted : false
                    }
                    onDismissAborted={
                      isContinueTarget ? onDismissAborted : undefined
                    }
                    characterName={characterName}
                    personaName={personaName}
                    greetingCount={greetingCount}
                    linkedMemories={memoriesByNodeId.get(node.id) ?? EMPTY_MEMORIES}
                    siblingPreviews={siblingPreviews}
                    serverOffsetMs={serverOffsetMs}
                    onSwipe={handleSwipe}
                    onContinue={canContinue ? handleContinue : undefined}
                    onEdit={onEditNode}
                    onToggleStar={onToggleStar}
                    onSelectBranch={onSelectBranch}
                    onSwitchGreeting={onSwitchGreeting}
                    onFork={onForkFromNode}
                    onRequestLoopFork={handleRequestLoopFork}
                    onRequestDelete={handleRequestDelete}
                    onOpenContextParams={onOpenContext}
                    pinnedLoreIdSet={pinnedLoreIdSet}
                    mutedLoreIdSet={mutedLoreIdSet}
                    busyLoreIdSet={busyLoreEntryIds}
                    onToggleLorePin={onToggleLorePin}
                    onToggleLoreMute={onToggleLoreMute}
                    onJumpToSourceNode={onJumpToSourceNode}
                    onEditMemory={onEditMemory}
                    toolCatalog={toolCatalog}
                    nodeToolResults={resultsByNodeId.get(node.id)}
                    nodeToolBindings={sessionToolBindings?.get(node.id)}
                    onOpenToolResult={onOpenToolResult}
                    disableNameMacros={isGeneral}
                    disableGreetingSwitch={isGeneral}
                    hideLoopFork={isGeneral}
                  />
                );
              })}

              {/* Optimistic user message while turn SSE has not yet refetched */}
              {showOptimisticUser &&
              streamEntry &&
              (streamEntry.optimisticUserText ||
                streamEntry.optimisticUserAttachments?.length ||
                streamEntry.optimisticUserDocuments?.length) ? (
                <article
                  data-testid="optimistic-user-row"
                  className="relative grid grid-cols-[28px_minmax(0,1fr)] gap-x-4 pb-8"
                >
                  <div
                    className="relative flex justify-center pt-[3px]"
                    aria-hidden="true"
                  >
                    <span className="relative z-[var(--oa-z-base)] mt-[6px] size-[6px] rounded-full bg-[var(--oa-ink-3)] ring-[3px] ring-[var(--oa-canvas)]" />
                  </div>
                  <div className="min-w-0 -mx-3 -my-2 rounded-[var(--oa-r-card)] bg-[var(--oa-user-turn)] px-4 py-3">
                    <div className="mb-1.5 flex items-center gap-2">
                      <span className="text-oa-body font-medium text-[var(--oa-ink-2)]">
                        {personaName}
                      </span>
                      <span className="text-oa-meta text-[var(--oa-ink-3)]">
                        刚刚
                      </span>
                    </div>
                    {streamEntry.optimisticUserAttachments?.length ? (
                      <MessageImages
                        sessionId={streamEntry.sessionId}
                        images={streamEntry.optimisticUserAttachments}
                        hasText={Boolean(streamEntry.optimisticUserText)}
                      />
                    ) : null}
                    {streamEntry.optimisticUserDocuments?.length ? (
                      <MessageDocumentChips
                        documents={streamEntry.optimisticUserDocuments}
                        hasText={Boolean(streamEntry.optimisticUserText)}
                      />
                    ) : null}
                    {streamEntry.optimisticUserText ? (
                      <SafeRpMarkdown
                        content={
                          isGeneral
                            ? streamEntry.optimisticUserText
                            : expandNameMacros(
                                streamEntry.optimisticUserText,
                                characterName,
                                personaName,
                              )
                        }
                        className="opacity-95"
                      />
                    ) : null}
                  </div>
                </article>
              ) : null}

              {/* Active streaming or retained aborted partial assistant row */}
              {showOverlayRow && streamEntry ? (
                <article
                  data-testid={
                    streamEntry.status === "aborted"
                      ? "aborted-stream-row"
                      : "active-stream-row"
                  }
                  className="relative grid grid-cols-[28px_minmax(0,1fr)] gap-x-4 pb-4"
                >
                  <div
                    className="relative flex justify-center pt-[3px]"
                    aria-hidden="true"
                  >
                    <span
                      className={`relative z-[var(--oa-z-base)] flex size-[18px] items-center justify-center rounded-full bg-[var(--oa-canvas)] ${
                        streamEntry.status === "streaming"
                          ? "text-[var(--oa-cyan)]"
                          : "text-[var(--oa-gold)]"
                      }`}
                    >
                      <MeridianReticle className="size-[18px]" />
                    </span>
                  </div>

                  <div className="min-w-0">
                    <div className="mb-1.5 flex items-center gap-2">
                      <span className="text-oa-body font-medium text-[var(--oa-ink-1)]">
                        {characterName}
                      </span>
                      {streamEntry.status === "streaming" ? (
                        <span className="inline-flex items-center gap-1.5 text-oa-meta text-[var(--oa-ink-3)]">
                          <span
                            aria-hidden="true"
                            className="oa-pulse-dot size-[5px] rounded-full bg-[var(--oa-cyan)]"
                          />
                          <span>
                            {streamEntry.activeToolLabel ??
                              (streamEntry.content.length > 0
                                ? streamEntry.kind === "swipe"
                                  ? "重掷中"
                                  : isRp
                                    ? "演绎中"
                                    : "回复中"
                                : streamEntry.thinking.length > 0
                                  ? "思考中…"
                                  : streamEntry.kind === "swipe"
                                    ? "重掷中…"
                                    : "连接中…")}
                          </span>
                        </span>
                      ) : (
                        <span
                          data-testid="stream-aborted-label"
                          className="text-oa-meta text-[var(--oa-warn)]"
                        >
                          · 已中止
                        </span>
                      )}
                    </div>

                    {streamEntry.liveLookupSteps &&
                    streamEntry.liveLookupSteps.length > 0 ? (
                      <Collapsible.Root
                        open={liveLookupOpen}
                        onOpenChange={setLiveLookupOpen}
                        className="mb-2"
                      >
                        <Collapsible.Trigger
                          data-testid="live-lookup-capsule"
                          className="inline-flex items-center gap-1.5 py-0.5 text-oa-meta text-[var(--oa-ink-3)] transition-colors duration-[140ms] hover:text-[var(--oa-ink-1)]"
                        >
                          <ChevronRight
                            aria-hidden="true"
                            className={`size-3 transition-transform duration-[140ms] ${
                              liveLookupOpen ? "rotate-90" : "rotate-0"
                            }`}
                          />
                          <BookOpen className="size-3" aria-hidden="true" />
                          <span className="oa-tnum">
                            查阅记录 · {String(streamEntry.liveLookupSteps.length)}{" "}
                            项
                          </span>
                        </Collapsible.Trigger>
                        <Collapsible.Panel className="oa-collapsible-panel mt-1.5 space-y-1.5 border-l border-[var(--oa-axis)] py-1 pl-3.5 text-oa-meta text-[var(--oa-ink-3)]">
                          {streamEntry.liveLookupSteps.map((step) => (
                            <div
                              key={step.callId}
                              className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5"
                            >
                              <span className="font-medium text-[var(--oa-ink-2)]">
                                {step.categoryLabel}
                              </span>
                              {step.query ? (
                                <span className="truncate">「{step.query}」</span>
                              ) : null}
                              <span className="text-oa-micro text-[var(--oa-ink-3)]">
                                {step.done
                                  ? (step.summary ?? "查阅完成")
                                  : step.streamingLabel}
                              </span>
                            </div>
                          ))}
                        </Collapsible.Panel>
                      </Collapsible.Root>
                    ) : null}

                    {streamEntry.sceneBrief || streamEntry.thinking ? (
                      <Collapsible.Root
                        open={liveTraceOpen}
                        onOpenChange={setLiveTraceOpen}
                        className="mb-2"
                      >
                        <Collapsible.Trigger className="inline-flex items-center gap-1.5 py-0.5 text-oa-meta text-[var(--oa-ink-3)] transition-colors duration-[140ms] hover:text-[var(--oa-ink-1)]">
                          <ChevronRight
                            aria-hidden="true"
                            className={`size-3 transition-transform duration-[140ms] ${
                              liveTraceOpen ? "rotate-90" : "rotate-0"
                            }`}
                          />
                          <span>
                            {streamEntry.sceneBrief && streamEntry.thinking
                              ? "幕后推演 · 思考过程"
                              : streamEntry.sceneBrief
                                ? "幕后推演"
                                : "思考过程"}
                          </span>
                          {streamEntry.usedPrewarmedBrief ? (
                            <span className="opacity-75">· 已预热</span>
                          ) : null}
                        </Collapsible.Trigger>
                        <Collapsible.Panel className="oa-collapsible-panel mt-1.5 space-y-2 border-l border-[var(--oa-axis)] py-1 pl-3.5 text-oa-ctl leading-[1.8] whitespace-pre-wrap text-[var(--oa-ink-3)]">
                          {streamEntry.sceneBrief ? (
                            <div>{streamEntry.sceneBrief}</div>
                          ) : null}
                          {streamEntry.thinking ? (
                            <div>{streamEntry.thinking}</div>
                          ) : null}
                        </Collapsible.Panel>
                      </Collapsible.Root>
                    ) : null}

                    <TurnExecutionList
                      executions={liveExecutions}
                      serverOffsetMs={serverOffsetMs}
                      busyExecutionIds={busyExecutionIds}
                      readOnly={streamEntry.status !== "streaming"}
                      onApproveExecution={
                        streamEntry.status === "streaming"
                          ? onApproveExecution
                          : undefined
                      }
                      onDenyExecution={
                        streamEntry.status === "streaming"
                          ? onDenyExecution
                          : undefined
                      }
                      onInspectExecution={onOpenExecutions}
                    />

                    {streamEntry.content.length > 0 ? (
                      <SafeRpMarkdown
                        streaming={streamEntry.status === "streaming"}
                        content={
                          isGeneral
                            ? streamEntry.content
                            : expandNameMacros(
                                streamEntry.content,
                                characterName,
                                personaName,
                              )
                        }
                      />
                    ) : streamEntry.status === "streaming" ? (
                      <p className="text-oa-ctl text-[var(--oa-ink-3)]">…</p>
                    ) : null}

                    {streamEntry.status === "aborted" ? (
                      <div className="mt-2.5 flex items-center gap-1.5">
                        {ancestry[ancestry.length - 1] ? (
                          <OaButton
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              const target =
                                streamEntry.targetNodeId ??
                                ancestry[ancestry.length - 1]?.id;
                              if (target) {
                                handleSwipe(target);
                              }
                            }}
                          >
                            <RotateCcw className="size-3.5" aria-hidden="true" />
                            <span>重掷</span>
                          </OaButton>
                        ) : null}
                        <OaButton
                          variant="ghost"
                          size="sm"
                          onClick={onDismissAborted}
                        >
                          <X className="size-3.5" aria-hidden="true" />
                          <span>收起草稿</span>
                        </OaButton>
                      </div>
                    ) : null}
                  </div>
                </article>
              ) : null}

              {timelinePlan.hiddenFollowingCount > 0 ? (
                <div
                  data-testid="swipe-collapsed-downstream"
                  className="grid grid-cols-[28px_minmax(0,1fr)] gap-x-4 pb-6"
                >
                  <div
                    className="relative flex justify-center"
                    aria-hidden="true"
                  >
                    <span className="mt-2 size-1.5 rounded-full bg-[var(--oa-axis)] ring-[3px] ring-[var(--oa-canvas)]" />
                  </div>
                  <p className="text-oa-meta text-[var(--oa-ink-3)]">
                    原后续 {String(timelinePlan.hiddenFollowingCount)}{" "}
                    条消息保留在旧分支中，完成后可通过分支星点切回
                  </p>
                </div>
              ) : null}
            </div>
          )}

          {!isInitialLoading && !isError && onOpenTools ? (
            <SessionRecoveredExecutionsStrip
              sessionId={sessionId}
              liveExecutionIds={liveExecutionIdSet}
              serverOffsetMs={serverOffsetMs}
              busyExecutionIds={busyExecutionIds}
              onApproveExecution={onApproveExecution}
              onDenyExecution={onDenyExecution}
              onOpenWorkbenchRecords={onOpenWorkbenchRecords}
              onOpenHistory={onOpenExecutions}
            />
          ) : null}
        </div>
      </div>
      </div>

      {/* Floating scroll-to-bottom pill centered just above the composer dock */}
      {showScrollBottom ? (
        <div className="pointer-events-none relative z-[var(--oa-z-float)] h-0 px-4 sm:px-8">
          <div className="oa-optical-col oa-col flex justify-center">
            <button
              type="button"
              data-testid="scroll-to-bottom-pill"
              onClick={() => scrollToBottom(true)}
              className="pointer-events-auto -translate-y-9 inline-flex items-center gap-1.5 rounded-full border border-[var(--oa-line)] bg-[var(--oa-lift)] px-3.5 py-1 text-oa-meta text-[var(--oa-ink-1)] shadow-[var(--oa-shadow-float)] transition-[border-color,color,transform] duration-[140ms] hover:border-[var(--oa-gold-line)] hover:text-[var(--oa-gold)] active:scale-[0.97]"
            >
              <ArrowDown className="size-3.5" aria-hidden="true" />
              <span>{isStreaming ? "正在生成 · 回到底部" : "回到底部"}</span>
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}
const EMPTY_MEMORIES: readonly MemoryItemDto[] = [];
