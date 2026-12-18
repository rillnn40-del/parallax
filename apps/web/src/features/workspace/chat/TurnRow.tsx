import { SpeechButton } from "../speech/SpeechPlayback.tsx";
import { Collapsible } from "@base-ui/react/collapsible";
import { Menu } from "@base-ui/react/menu";
import {
  type CatalogTool,
  type GenerationUsage,
  HIGH_THINKING_RATIO_THRESHOLD,
  type MemoryItemDto,
  type MessageNodeDto,
  type ToolResultSummary,
  expandNameMacros,
  formatThinkingOverheadLabel,
  resolveThinkingOverhead,
} from "@parallax/shared";
import {
  ArrowRightCircle,
  ChevronLeft,
  ChevronRight,
  Copy,
  GitBranch,
  History,
  MoreHorizontal,
  Pencil,
  RotateCcw,
  Star,
  Trash2,
} from "lucide-react";
import { memo, useMemo, useState } from "react";
import { ReplyImages } from "../media/SessionImages.tsx";
import type { ReplySources } from "./ReplyReferences.tsx";
import type { ToolResultBinding } from "./replyReferenceUtils.ts";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import { useAppToast } from "../shared/AppToastProvider.tsx";
import {
  MeridianReticle,
  MeridianWaypoint,
} from "../shared/Motifs.tsx";
import { copyTextWithFallback } from "../shared/Primitives.tsx";
import { ReplyUsageButton } from "../usage/ReplyUsageButton.tsx";
import { RelativeTimestamp } from "./RelativeTimestamp.tsx";
import { SkillTraceCapsule } from "./SkillTraceCapsule.tsx";
import { TurnLookupCapsule } from "./TurnLookupCapsule.tsx";
import { TurnMarginNotes } from "./TurnMarginNotes.tsx";
import { TurnProseSection } from "./TurnProseSection.tsx";
import { TurnResultsSection } from "./TurnResultsSection.tsx";

export interface TurnRowProps {
  readonly node: MessageNodeDto;
  readonly usage?: GenerationUsage;
  readonly turnNumber: number;
  readonly isFirst: boolean;
  readonly isLast: boolean;
  readonly isActiveLeaf: boolean;
  readonly isFlashing: boolean;
  readonly showMarginNotes: boolean;
  readonly isStreamingSession: boolean;
  /** Optional streaming continuation suffix appended to this node while continuing. */
  readonly continuingDelta?: string;
  readonly continuingThinking?: string;
  readonly continuingAborted?: boolean;
  readonly onDismissAborted?: () => void;
  readonly characterName: string;
  readonly personaName: string;
  readonly greetingCount: number;
  readonly linkedMemories: readonly MemoryItemDto[];
  readonly siblingPreviews: ReadonlyMap<string, string>;
  /** Optional deterministic clock override; defaults to `RelativeTimestamp`'s shared 30s ticker. */
  readonly nowMs?: number;
  readonly serverOffsetMs: number;
  readonly onSwipe: (nodeId: string) => void;
  readonly onContinue?: (nodeId: string) => void;
  readonly onEdit: (
    nodeId: string,
    content: string,
    version: number,
  ) => Promise<boolean>;
  readonly onToggleStar: (nodeId: string, starred: boolean) => void;
  readonly onSelectBranch: (nodeId: string) => void;
  readonly onSwitchGreeting: (greetingIndex: number) => void;
  readonly onFork: (nodeId: string) => void;
  readonly onRequestLoopFork: (node: MessageNodeDto, turnNumber: number) => void;
  readonly onRequestDelete: (node: MessageNodeDto, turnNumber: number) => void;
  readonly onOpenContextParams: () => void;
  readonly pinnedLoreIdSet?: ReadonlySet<string>;
  readonly mutedLoreIdSet?: ReadonlySet<string>;
  readonly busyLoreIdSet?: ReadonlySet<string>;
  readonly onToggleLorePin?: (entryId: string, title?: string) => void;
  readonly onToggleLoreMute?: (entryId: string, title?: string) => void;
  readonly onJumpToSourceNode?: (nodeId: string) => void;
  readonly onEditMemory?: (memoryId: string) => void;
  readonly toolCatalog?: readonly CatalogTool[];
  readonly nodeToolResults?: readonly ToolResultSummary[];
  readonly nodeToolBindings?: readonly ToolResultBinding[];
  readonly onOpenToolResult?: (summary: ToolResultSummary) => void;
  readonly disableNameMacros?: boolean;
  readonly disableGreetingSwitch?: boolean;
  readonly hideLoopFork?: boolean;
}

const EMPTY_NODE_TOOL_RESULTS: readonly ToolResultSummary[] = [];

export const TurnRow = memo(function TurnRow({
  node,
  usage,
  turnNumber,
  isFirst,
  isLast,
  isActiveLeaf,
  isFlashing,
  showMarginNotes,
  isStreamingSession,
  continuingDelta,
  continuingThinking,
  continuingAborted = false,
  onDismissAborted,
  characterName,
  personaName,
  greetingCount,
  linkedMemories,
  siblingPreviews,
  nowMs,
  serverOffsetMs,
  onSwipe,
  onContinue,
  onEdit,
  onToggleStar,
  onSelectBranch,
  onSwitchGreeting,
  onFork,
  onRequestLoopFork,
  onRequestDelete,
  onOpenContextParams,
  pinnedLoreIdSet,
  mutedLoreIdSet,
  busyLoreIdSet,
  onToggleLorePin,
  onToggleLoreMute,
  onJumpToSourceNode,
  onEditMemory,
  toolCatalog,
  nodeToolResults,
  nodeToolBindings,
  onOpenToolResult,
  disableNameMacros = false,
  disableGreetingSwitch = false,
  hideLoopFork = false,
}: TurnRowProps) {
  const toast = useAppToast();
  const [isEditing, setIsEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(node.content);
  const [savingEdit, setSavingEdit] = useState(false);
  const [traceOpen, setTraceOpen] = useState(false);

  const isAssistant = node.role === "assistant";
  const isUser = node.role === "user";
  const isRootGreeting = isAssistant && node.greetingIndex !== null && isFirst;
  const isAborted = node.metadata.finishReason === "aborted";

  const rawContent = continuingDelta
    ? node.content + continuingDelta
    : node.content;
  const expandedContent = useMemo(
    () =>
      disableNameMacros
        ? rawContent
        : expandNameMacros(rawContent, characterName, personaName),
    [characterName, disableNameMacros, personaName, rawContent],
  );

  const hasInlineMarker = isAssistant && node.content.includes("[[ref:");
  const hasImages = Boolean(node.metadata.imageSources?.length);
  const sources: ReplySources | undefined =
    isAssistant &&
    (hasImages || (onOpenToolResult &&
    (Boolean(nodeToolResults?.length) ||
      Boolean(nodeToolBindings?.length) ||
      hasInlineMarker)))
      ? {
          node,
          results: nodeToolResults ?? EMPTY_NODE_TOOL_RESULTS,
          bindings: nodeToolBindings,
          open: onOpenToolResult,
          characterName,
          personaName,
          disableNameMacros,
        }
      : undefined;

  const combinedThinking = useMemo(() => {
    const base = node.metadata.thinking ?? "";
    const extra = continuingThinking ?? "";
    return (base + extra).trim();
  }, [continuingThinking, node.metadata.thinking]);

  const thinkingOverheadLabel = useMemo(() => {
    if (!isAssistant) {
      return null;
    }
    const trimmedVisible = rawContent.trim();
    const estimate = resolveThinkingOverhead({
      visibleChars: trimmedVisible.length,
      thinkingChars: combinedThinking.length,
      reasoningTokens: node.metadata.reasoningTokens,
      completionTokens: node.metadata.completionTokens,
      visibleText: trimmedVisible,
    });
    if (!estimate) {
      return null;
    }
    if (estimate.tier === "exact") {
      return estimate.ratio >= 0.1 ? formatThinkingOverheadLabel(estimate) : null;
    }
    if (estimate.tier === "visible_chars") {
      return estimate.ratio > HIGH_THINKING_RATIO_THRESHOLD
        ? formatThinkingOverheadLabel(estimate)
        : null;
    }
    return estimate.ratio >= 1.5 ? formatThinkingOverheadLabel(estimate) : null;
  }, [
    combinedThinking.length,
    isAssistant,
    node.metadata.completionTokens,
    node.metadata.reasoningTokens,
    rawContent,
  ]);

  const sceneBrief = node.metadata.sceneBrief?.trim() ?? "";
  const retrievedItems = node.metadata.retrievedTrace ?? [];
  const hasTrace =
    isAssistant && (combinedThinking.length > 0 || sceneBrief.length > 0);
  const hasLookupRecords = isAssistant && retrievedItems.length > 0;

  const isDiagnosticEmpty =
    isAssistant &&
    !continuingDelta &&
    node.content.trim().length === 0 &&
    (node.metadata.finishReason === "length" ||
      node.metadata.emptyReason === "reasoning_exhausted" ||
      node.metadata.emptyReason === "empty_completion");

  const sortedNotes = useMemo(() => {
    if (!showMarginNotes || linkedMemories.length === 0) {
      return [];
    }
    return [...linkedMemories].sort((a, b) => b.salience - a.salience);
  }, [linkedMemories, showMarginNotes]);

  const abandonedSiblings = useMemo(() => {
    if (node.siblingCount <= 1) {
      return [];
    }
    return node.siblingIds
      .map((id, idx) => ({ id, index: idx }))
      .filter((item) => item.id !== node.id);
  }, [node.id, node.siblingCount, node.siblingIds]);

  const speakerLabel = isAssistant
    ? characterName
    : isUser
      ? personaName
      : "旁白";

  const commitInlineEdit = async () => {
    const trimmed = editDraft.trim();
    if (trimmed.length === 0) {
      return;
    }
    if (editDraft === node.content) {
      setIsEditing(false);
      return;
    }
    setSavingEdit(true);
    const ok = await onEdit(node.id, editDraft, node.version);
    setSavingEdit(false);
    if (ok) {
      setIsEditing(false);
    }
  };

  const handleCopy = async () => {
    const ok = await copyTextWithFallback(expandedContent);
    if (ok) {
      toast.success("已复制正文");
    } else {
      toast.error("复制失败", "当前环境不允许访问剪贴板");
    }
  };

  const primaryNote = sortedNotes[0];
  const hiddenNotes = sortedNotes.slice(1);

  return (
    <article
      data-node-id={node.id}
      data-testid={`turn-row-${node.id}`}
      data-role={node.role}
      className={`group relative grid grid-cols-[28px_minmax(0,1fr)] gap-x-4 pb-8 last:pb-4 ${
        isFlashing ? "oa-turn-flash" : ""
      }`}
    >
      {/* M1 · Left meridian waypoint (continuous spine is rendered on timeline column) */}
      <div
        className="relative flex justify-center pt-[3px]"
        aria-hidden="true"
      >
        {isActiveLeaf ? (
          <span
            data-testid="active-leaf-reticle"
            className="relative z-[var(--oa-z-base)] flex size-[18px] items-center justify-center rounded-full bg-[var(--oa-canvas)] text-[var(--oa-gold)]"
          >
            <MeridianReticle className="size-[18px]" />
          </span>
        ) : node.starred ? (
          <span className="relative z-[var(--oa-z-base)] mt-[1px] inline-flex size-[15px] items-center justify-center rounded-full bg-[var(--oa-canvas)] text-[var(--oa-gold)]">
            <MeridianWaypoint kind="starred" className="size-[15px]" />
          </span>
        ) : (
          <span
            className={`relative z-[var(--oa-z-base)] mt-[6px] size-[6px] rounded-full ring-[3px] ring-[var(--oa-canvas)] ${
              isUser ? "bg-[var(--oa-ink-3)]" : "bg-[var(--oa-ink-4)]"
            }`}
          />
        )}
      </div>

      {/* Right narrative column (left-aligned; soft borderless tint for player turns) */}
      <div
        className={`min-w-0 ${
          isUser
            ? "-mx-3 -my-2 rounded-[var(--oa-r-card)] bg-[var(--oa-user-turn)] px-4 py-3"
            : ""
        }`}
      >
        {/* Abandoned sibling branch fork cue */}
        {abandonedSiblings.length === 1 && abandonedSiblings[0] ? (
          <div className="mb-1.5 flex items-center gap-2">
            <span
              aria-hidden="true"
              className="h-px w-5 border-t border-dashed border-[var(--oa-tick)]"
            />
            <span
              aria-hidden="true"
              className="size-[5px] rounded-full bg-[var(--oa-ink-4)]"
            />
            <button
              type="button"
              disabled={isStreamingSession}
              data-testid={`single-sibling-fork-${node.id}`}
              onClick={() => {
                const sibling = abandonedSiblings[0];
                if (sibling) {
                  onSelectBranch(sibling.id);
                }
              }}
              className="truncate text-oa-meta text-[var(--oa-ink-3)] transition-colors duration-[140ms] hover:text-[var(--oa-gold)] disabled:cursor-not-allowed disabled:opacity-45"
            >
              {siblingPreviews.get(abandonedSiblings[0].id)
                ? `分支 ${String(abandonedSiblings[0].index + 1)}：${siblingPreviews.get(abandonedSiblings[0].id)}`
                : `切换至分支 ${String(abandonedSiblings[0].index + 1)}`}
            </button>
          </div>
        ) : abandonedSiblings.length >= 2 ? (
          <div className="mb-1.5 flex items-center gap-2">
            <span
              aria-hidden="true"
              className="h-px w-5 border-t border-dashed border-[var(--oa-tick)]"
            />
            <span
              aria-hidden="true"
              className="size-[5px] rounded-full bg-[var(--oa-ink-4)]"
            />
            <Menu.Root>
              <Menu.Trigger
                disabled={isStreamingSession}
                data-testid={`collapsed-siblings-${node.id}`}
                className="text-oa-meta text-[var(--oa-ink-3)] transition-colors duration-[140ms] hover:text-[var(--oa-gold)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                另有 {String(abandonedSiblings.length)} 条已放弃分支
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Positioner
                  side="bottom"
                  align="start"
                  sideOffset={4}
                  className="z-[var(--oa-z-popover)]"
                >
                  <Menu.Popup className="oa-menu-popup max-w-xs min-w-[200px] rounded-[var(--oa-r-panel)] border border-[var(--oa-line)] bg-[var(--oa-lift)] p-1.5 text-oa-meta text-[var(--oa-ink-2)] shadow-[var(--oa-shadow-float)] focus:outline-none focus-visible:outline-none">
                    {abandonedSiblings.map((sib) => {
                      const preview = siblingPreviews.get(sib.id);
                      return (
                        <Menu.Item
                          key={sib.id}
                          onClick={() => onSelectBranch(sib.id)}
                          className="flex cursor-pointer flex-col gap-0.5 rounded-[10px] px-2.5 py-2 outline-none data-[highlighted]:bg-[var(--oa-fill)] data-[highlighted]:text-[var(--oa-ink-1)]"
                        >
                          <span className="oa-tnum font-medium text-[var(--oa-ink-1)]">
                            分支 {String(sib.index + 1)}
                          </span>
                          <span className="line-clamp-1 text-[var(--oa-ink-3)]">
                            {preview ?? "点击切入查看此分支"}
                          </span>
                        </Menu.Item>
                      );
                    })}
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
          </div>
        ) : null}

        {/* Speaker & metadata row */}
        <div className="mb-1.5 flex flex-wrap items-center gap-2">
          <span
            className={`text-oa-body font-medium ${
              isUser ? "text-[var(--oa-ink-2)]" : "text-[var(--oa-ink-1)]"
            }`}
          >
            {speakerLabel}
          </span>
          <span className="oa-tnum text-oa-meta text-[var(--oa-ink-3)]">
            <RelativeTimestamp
              targetMs={node.createdAtMs}
              serverOffsetMs={serverOffsetMs}
              nowMs={nowMs}
            />
          </span>
          {isAssistant && usage ? (
            <ReplyUsageButton key={usage.turnId} item={usage} sessionId={node.sessionId} nodeId={node.id} />
          ) : null}
          {!hasTrace && !isDiagnosticEmpty && thinkingOverheadLabel !== null ? (
            <span
              data-testid={`thinking-ratio-${node.id}`}
              className="font-mono text-oa-micro tabular-nums text-[var(--oa-ink-3)]"
            >
              · {thinkingOverheadLabel}
            </span>
          ) : null}
          {isAborted ? (
            <span
              data-testid={`aborted-badge-${node.id}`}
              className="text-oa-meta text-[var(--oa-warn)]"
            >
              · 已中止
            </span>
          ) : null}
          {continuingDelta !== undefined && !continuingAborted ? (
            <span className="inline-flex items-center gap-1 text-oa-meta text-[var(--oa-cyan)]">
              <span
                aria-hidden="true"
                className="oa-pulse-dot size-1.5 rounded-full bg-[var(--oa-cyan)]"
              />
              <span>续写中</span>
            </span>
          ) : null}
          {continuingAborted ? (
            <span
              data-testid="stream-aborted-label"
              className="text-oa-meta text-[var(--oa-warn)]"
            >
              · 已中止
            </span>
          ) : null}
          {!disableGreetingSwitch &&
          isRootGreeting &&
          greetingCount > 1 &&
          node.greetingIndex !== null ? (
            <span className="inline-flex items-center gap-0.5 rounded-full border border-[var(--oa-line-soft)] px-1.5 py-0.5 text-oa-micro text-[var(--oa-ink-3)]">
              <button
                type="button"
                aria-label="上一条开场白"
                disabled={isStreamingSession}
                onClick={() =>
                  onSwitchGreeting(
                    ((node.greetingIndex ?? 0) - 1 + greetingCount) %
                      greetingCount,
                  )
                }
                className="inline-flex size-4 items-center justify-center rounded-full hover:text-[var(--oa-ink-1)] disabled:opacity-40"
              >
                <ChevronLeft className="size-3" aria-hidden="true" />
              </button>
              <span className="oa-tnum px-1">
                开场白 {String(node.greetingIndex + 1)}/{String(greetingCount)}
              </span>
              <button
                type="button"
                aria-label="下一条开场白"
                disabled={isStreamingSession}
                onClick={() =>
                  onSwitchGreeting(
                    ((node.greetingIndex ?? 0) + 1) % greetingCount,
                  )
                }
                className="inline-flex size-4 items-center justify-center rounded-full hover:text-[var(--oa-ink-1)] disabled:opacity-40"
              >
                <ChevronRight className="size-3" aria-hidden="true" />
              </button>
            </span>
          ) : null}
        </div>

        {/* Collapsible live engine thought / legacy scene brief capsule */}
        {hasTrace && !isDiagnosticEmpty ? (
          <Collapsible.Root
            open={traceOpen}
            onOpenChange={setTraceOpen}
            className="mb-2"
          >
            <Collapsible.Trigger className="inline-flex items-center gap-1.5 py-0.5 text-oa-meta text-[var(--oa-ink-3)] transition-colors duration-[140ms] hover:text-[var(--oa-ink-1)]">
              <ChevronRight
                aria-hidden="true"
                className={`size-3 transition-transform duration-[140ms] ${
                  traceOpen ? "rotate-90" : "rotate-0"
                }`}
              />
              <span>
                {sceneBrief && combinedThinking
                  ? "幕后推演 · 思考过程"
                  : sceneBrief
                    ? "幕后推演"
                    : "思考过程"}
              </span>
              {node.metadata.usedPrewarmedBrief ? (
                <span className="opacity-75">· 已预热</span>
              ) : null}
              {thinkingOverheadLabel !== null ? (
                <span
                  data-testid={`thinking-ratio-${node.id}`}
                  className="font-mono tabular-nums opacity-75"
                >
                  · {thinkingOverheadLabel}
                </span>
              ) : null}
            </Collapsible.Trigger>
            <Collapsible.Panel className="oa-collapsible-panel mt-1.5 space-y-2 border-l border-[var(--oa-axis)] py-1 pl-3.5 text-oa-ctl leading-[1.8] text-[var(--oa-ink-3)]">
              {sceneBrief ? (
                <div className="whitespace-pre-wrap">{sceneBrief}</div>
              ) : null}
              {combinedThinking ? (
                <div className="whitespace-pre-wrap">{combinedThinking}</div>
              ) : null}
            </Collapsible.Panel>
          </Collapsible.Root>
        ) : null}

        {/* Collapsible lightweight skill reference capsule */}
        {node.role === "assistant" &&
        node.metadata.skillTrace &&
        node.metadata.skillTrace.length > 0 ? (
          <SkillTraceCapsule
            nodeId={node.id}
            items={node.metadata.skillTrace}
          />
        ) : null}

        {/* Collapsible transparent lookup records capsule */}
        {hasLookupRecords ? (
          <TurnLookupCapsule
            nodeId={node.id}
            items={retrievedItems}
            isStreamingSession={isStreamingSession}
            pinnedLoreIdSet={pinnedLoreIdSet}
            mutedLoreIdSet={mutedLoreIdSet}
            busyLoreIdSet={busyLoreIdSet}
            onToggleLorePin={onToggleLorePin}
            onToggleLoreMute={onToggleLoreMute}
            onJumpToSourceNode={onJumpToSourceNode}
            onEditMemory={onEditMemory}
            toolCatalog={toolCatalog}
          />
        ) : null}

        {/* Turn content or inline editor or diagnostic empty card */}
        <TurnProseSection
          node={node}
          isUser={isUser}
          isEditing={isEditing}
          editDraft={editDraft}
          savingEdit={savingEdit}
          isDiagnosticEmpty={isDiagnosticEmpty}
          isStreamingSession={isStreamingSession}
          expandedContent={expandedContent}
          sources={sources}
          continuingDelta={continuingDelta}
          continuingAborted={continuingAborted}
          onEditDraftChange={setEditDraft}
          onCancelEdit={() => {
            setEditDraft(node.content);
            setIsEditing(false);
          }}
          onCommitEdit={commitInlineEdit}
          onOpenContextParams={onOpenContextParams}
          onSwipe={onSwipe}
          onContinue={onContinue}
          onDismissAborted={onDismissAborted}
        />

        <ReplyImages sessionId={node.sessionId} nodeId={node.id} />
        <TurnResultsSection
          isDiagnosticEmpty={isDiagnosticEmpty}
          isEditing={isEditing}
          sources={sources}
        />

        {/* Inline Parallax Margin Notes (1 direct, >=2 collapsed after top salience) */}
        {primaryNote && !isEditing ? (
          <TurnMarginNotes
            nodeId={node.id}
            primaryNote={primaryNote}
            hiddenNotes={hiddenNotes}
          />
        ) : null}

        {/* Two-tier action bar */}
        {!isEditing ? (
          <div
            data-always-visible={isLast ? "true" : undefined}
            className="oa-hover-reveal mt-2.5 flex flex-wrap items-center gap-1"
          >
            {/* Connected star-dot brancher (<=7 dots; compact stepper for >7 siblings) */}
            {node.siblingCount > 1 ? (
              node.siblingCount > 7 ? (
                <div
                  aria-label="分支切换"
                  data-testid={`branch-stepper-${node.id}`}
                  className="mr-2 inline-flex items-center gap-0.5 text-oa-meta text-[var(--oa-ink-3)]"
                >
                  <button
                    type="button"
                    aria-label="上一分支"
                    disabled={isStreamingSession || node.siblingIndex <= 0}
                    onClick={() => {
                      const prevId = node.siblingIds[node.siblingIndex - 1];
                      if (prevId) {
                        onSelectBranch(prevId);
                      }
                    }}
                    className="inline-flex size-6 items-center justify-center rounded-[var(--oa-r-in)] transition-colors hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <ChevronLeft className="size-3.5" aria-hidden="true" />
                  </button>
                  <span className="oa-tnum px-1 font-mono text-oa-micro">
                    {String(node.siblingIndex + 1)} / {String(node.siblingCount)}
                  </span>
                  <button
                    type="button"
                    aria-label="下一分支"
                    disabled={
                      isStreamingSession ||
                      node.siblingIndex >= node.siblingIds.length - 1
                    }
                    onClick={() => {
                      const nextId = node.siblingIds[node.siblingIndex + 1];
                      if (nextId) {
                        onSelectBranch(nextId);
                      }
                    }}
                    className="inline-flex size-6 items-center justify-center rounded-[var(--oa-r-in)] transition-colors hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <ChevronRight className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              ) : (
                <div
                  aria-label="分支切换"
                  className="mr-2 inline-flex items-center gap-1"
                >
                  {node.siblingIds.map((sibId, idx) => {
                    const isCurrent = sibId === node.id;
                    return (
                      <span key={sibId} className="inline-flex items-center">
                        {idx > 0 ? (
                          <span
                            aria-hidden="true"
                            className="h-px w-2.5 bg-[var(--oa-axis)]"
                          />
                        ) : null}
                        <button
                          type="button"
                          disabled={isStreamingSession || isCurrent}
                          aria-label={`切换到分支 ${String(idx + 1)}`}
                          aria-current={isCurrent ? "true" : undefined}
                          onClick={() => onSelectBranch(sibId)}
                          className="inline-flex h-6 w-[18px] items-center justify-center rounded-[var(--oa-r-in)] disabled:cursor-default"
                        >
                          <span
                            className={`rounded-full transition-[background-color,transform] duration-[120ms] ${
                              isCurrent
                                ? "size-2 bg-[var(--oa-gold)] ring-2 ring-[var(--oa-gold-soft)]"
                                : "size-1.5 bg-[var(--oa-ink-4)] hover:scale-125 hover:bg-[var(--oa-ink-2)]"
                            }`}
                          />
                        </button>
                      </span>
                    );
                  })}
                  <span className="oa-tnum ml-1 text-oa-micro text-[var(--oa-ink-3)]">
                    {String(node.siblingIndex + 1)} / {String(node.siblingCount)}
                  </span>
                </div>
              )
            ) : null}

            {/* Inline actions */}
            {isAssistant && !isDiagnosticEmpty && !isStreamingSession && node.content.trim() ? (
              <SpeechButton node={node} />
            ) : null}
            <ActionTooltip
              tooltip={isUser ? "基于此消息重新生成回复" : "重掷此回复"}
              disabled={isStreamingSession}
              disabledReason="正在生成中，请先停止"
              aria-label={isUser ? "重掷生成角色回复" : "重掷"}
              onClick={() => onSwipe(node.id)}
              className="oa-touch-target inline-flex h-8 items-center justify-center gap-1 rounded-[var(--oa-r-in)] px-2.5 text-oa-meta text-[var(--oa-ink-3)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:opacity-40"
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">重掷</span>
            </ActionTooltip>

            <ActionTooltip
              tooltip="行内编辑"
              disabled={isStreamingSession}
              disabledReason="正在生成中，请先停止"
              aria-label="编辑"
              onClick={() => {
                setEditDraft(node.content);
                setIsEditing(true);
              }}
              className="oa-touch-target inline-flex h-8 items-center justify-center gap-1 rounded-[var(--oa-r-in)] px-2.5 text-oa-meta text-[var(--oa-ink-3)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:opacity-40"
            >
              <Pencil className="size-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">编辑</span>
            </ActionTooltip>

            {isAssistant ? (
              <ActionTooltip
                tooltip={node.starred ? "取消星标" : "星标并沉淀记忆"}
                aria-label={node.starred ? "取消星标" : "星标"}
                aria-pressed={node.starred}
                onClick={() => onToggleStar(node.id, !node.starred)}
                className={`oa-touch-target inline-flex h-8 items-center justify-center rounded-[var(--oa-r-in)] px-2.5 text-oa-meta transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] ${
                  node.starred
                    ? "text-[var(--oa-gold)]"
                    : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                }`}
              >
                <Star
                  className="size-3.5"
                  fill={node.starred ? "currentColor" : "none"}
                  aria-hidden="true"
                />
              </ActionTooltip>
            ) : null}

            {isAssistant && isLast && onContinue && !isDiagnosticEmpty ? (
              <ActionTooltip
                tooltip="继续写下去"
                disabled={isStreamingSession}
                disabledReason="正在生成中，请先停止"
                aria-label="续写"
                onClick={() => onContinue(node.id)}
                className="oa-touch-target inline-flex h-8 items-center justify-center gap-1 rounded-[var(--oa-r-in)] px-2.5 text-oa-meta text-[var(--oa-ink-3)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:opacity-40"
              >
                <ArrowRightCircle className="size-3.5" aria-hidden="true" />
                <span>续写</span>
              </ActionTooltip>
            ) : null}

            {/* Secondary overflow menu */}
            <Menu.Root>
              <Menu.Trigger
                aria-label="更多消息操作"
                className="oa-touch-target inline-flex size-7 items-center justify-center rounded-[var(--oa-r-in)] text-[var(--oa-ink-3)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
              >
                <MoreHorizontal className="size-3.5" aria-hidden="true" />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Positioner
                  side="bottom"
                  align="start"
                  sideOffset={4}
                  className="z-[var(--oa-z-popover)]"
                >
                  <Menu.Popup className="oa-menu-popup min-w-[172px] rounded-[var(--oa-r-panel)] border border-[var(--oa-line)] bg-[var(--oa-lift)] p-1.5 text-oa-ctl text-[var(--oa-ink-2)] shadow-[var(--oa-shadow-float)] focus:outline-none focus-visible:outline-none">
                    <Menu.Item
                      onClick={() => {
                        void handleCopy();
                      }}
                      className="flex cursor-pointer items-center gap-2 rounded-[10px] px-2.5 py-1.5 outline-none data-[highlighted]:bg-[var(--oa-fill)] data-[highlighted]:text-[var(--oa-ink-1)]"
                    >
                      <Copy className="size-3.5" aria-hidden="true" />
                      <span>复制</span>
                    </Menu.Item>
                    <Menu.Item
                      disabled={isStreamingSession}
                      onClick={() => onFork(node.id)}
                      className="flex cursor-pointer items-center gap-2 rounded-[10px] px-2.5 py-1.5 outline-none data-[disabled]:opacity-40 data-[highlighted]:bg-[var(--oa-fill)] data-[highlighted]:text-[var(--oa-ink-1)]"
                    >
                      <GitBranch className="size-3.5" aria-hidden="true" />
                      <span>分叉新对话</span>
                    </Menu.Item>
                    {!hideLoopFork ? (
                      <Menu.Item
                        disabled={isStreamingSession}
                        onClick={() => onRequestLoopFork(node, turnNumber)}
                        className="flex cursor-pointer items-center gap-2 rounded-[10px] px-2.5 py-1.5 text-[var(--oa-gold)] outline-none data-[disabled]:opacity-40 data-[highlighted]:bg-[var(--oa-gold-soft)]"
                      >
                        <History className="size-3.5" aria-hidden="true" />
                        <span>从此轮轮回</span>
                      </Menu.Item>
                    ) : null}
                    <Menu.Separator className="my-1 h-px bg-[var(--oa-rule)]" />
                    <Menu.Item
                      disabled={isStreamingSession}
                      onClick={() => onRequestDelete(node, turnNumber)}
                      className="flex cursor-pointer items-center gap-2 rounded-[10px] px-2.5 py-1.5 text-[var(--oa-danger)] outline-none data-[disabled]:opacity-40 data-[highlighted]:bg-[var(--oa-danger-soft)]"
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                      <span>删除此轮及后续</span>
                    </Menu.Item>
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
          </div>
        ) : null}
      </div>
    </article>
  );
});
