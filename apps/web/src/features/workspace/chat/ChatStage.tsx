import { SpeechPlayback } from "../speech/SpeechPlayback.tsx";
import { type AssistantProfile, type CatalogTool, type CharacterDto, type MemoryItemDto, type MessageNodeDto, type ReasoningEffort, type SessionDetailDto, type ToolResultSummary, type ToolRetrievalArm, type UserPersonaDto } from "@parallax/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type SessionStreamEntry, type StreamExecutionRecord } from "../hooks/useSessionStreamMap.ts";
import { GENERAL_ASSISTANT_DISPLAY_NAME, GENERAL_USER_DISPLAY_NAME, resolveSessionProfile } from "../shared/assistantProfile.ts";
import { ConfirmDialog } from "../shared/ConfirmDialog.tsx";
import type { ToolResultBinding } from "./replyReferenceUtils.ts";
import { type SessionSkillDto } from "@parallax/shared";
import { buildScrubberTurns } from "./TurnScrubber.tsx";
import { buildTimelineRenderPlan } from "./timelinePlan.ts";

import { ChatHeader } from "./ChatHeader.tsx";
import { ChatTimeline } from "./ChatTimeline.tsx";
import { ChatComposer } from "./ChatComposer.tsx";
import { useChatScroll } from "./useChatScroll.ts";

export interface ChatStageProps {
  readonly sessionId: string | null;
  readonly chatSupportsImages?: boolean;
  readonly sessionProfile?: AssistantProfile;
  readonly isSwitchingSession?: boolean;
  readonly sessionDetail: SessionDetailDto | undefined;
  readonly sessionArchiveLabel?: string | null;
  readonly isInitialLoading: boolean;
  readonly isError: boolean;
  readonly errorMessage?: string;
  readonly onRetryLoad: () => void;
  readonly character: CharacterDto | null;
  readonly persona: UserPersonaDto | null;
  readonly hasConnectedProvider: boolean;
  readonly memories: readonly MemoryItemDto[];
  readonly pendingExtractionCount: number;
  readonly serverOffsetMs: number;
  readonly streamEntry: SessionStreamEntry | null;
  readonly isAssistStreaming: boolean;
  readonly showMarginNotes: boolean;
  readonly onToggleMarginNotes: () => void;
  readonly flashNodeId: string | null;
  readonly onOpenContext: () => void;
  readonly onOpenPersonaPicker: () => void;
  readonly onOpenCharacterSettings?: () => void;
  readonly onOpenTools?: () => void;
  readonly onOpenSkills?: () => void;
  readonly activeSessionSkills?: readonly SessionSkillDto[];
  readonly onOpenWorkspaces?: () => void;
  readonly onOpenPrograms?: () => void;
  readonly onOpenExecutions?: (executionId?: string) => void;
  readonly workbenchOpen?: boolean;
  readonly workbenchHasNewIndicator?: boolean;
  readonly workbenchHasAttention?: boolean;
  readonly onToggleWorkbench?: () => void;
  readonly onOpenWorkbenchRecords?: () => void;
  readonly sessionToolResults?: readonly ToolResultSummary[];
  readonly sessionToolBindings?: ReadonlyMap<string, readonly ToolResultBinding[]>;
  readonly onOpenToolResult?: (summary: ToolResultSummary) => void;
  readonly busyExecutionIds?: ReadonlySet<string>;
  readonly onApproveExecution?: (
    record: StreamExecutionRecord,
  ) => void | Promise<void>;
  readonly onDenyExecution?: (
    record: StreamExecutionRecord,
  ) => void | Promise<void>;
  readonly toolCatalog?: readonly CatalogTool[];
  readonly onChangeReasoningEffort?: (effort: ReasoningEffort | null) => void;
  readonly isUpdatingReasoningEffort?: boolean;
  readonly onChangeToolRetrievalArm?: (arm: ToolRetrievalArm | null) => void;
  readonly isUpdatingToolRetrievalArm?: boolean;
  readonly onSendTurn: (
    content: string,
    directorsNote: string,
    skillIds?: readonly string[],
    attachmentIds?: readonly string[],
    documentIds?: readonly string[],
  ) => Promise<{
    readonly ok: boolean;
    readonly aborted?: boolean;
    readonly rolledBack?: boolean;
    readonly autoSpeechNodeId?: string;
  }>;
  readonly onStopTurn: () => void;
  readonly onStartAssist: (
    draftHint: string,
    onText: (accumulated: string) => void,
  ) => Promise<{ readonly ok: boolean; readonly message?: string }>;
  readonly onStopAssist: () => void;
  readonly onSwipeNode: (targetNodeId: string, directorsNote?: string) => void;
  readonly onContinueNode: (
    targetNodeId: string,
    directorsNote?: string,
  ) => void;
  readonly onEditNode: (
    nodeId: string,
    content: string,
    version: number,
  ) => Promise<boolean>;
  readonly onToggleStar: (nodeId: string, starred: boolean) => void;
  readonly onSelectBranch: (nodeId: string) => void;
  readonly onSwitchGreeting: (greetingIndex: number) => void;
  readonly onForkFromNode: (nodeId: string) => void;
  readonly onLoopForkFromNode: (nodeId: string) => Promise<boolean>;
  readonly onDeleteSubtree: (nodeId: string) => Promise<boolean>;
  readonly onDismissAborted: () => void;
  readonly pinnedLoreEntryIds?: readonly string[];
  readonly mutedLoreEntryIds?: readonly string[];
  readonly busyLoreEntryIds?: ReadonlySet<string>;
  readonly onToggleLorePin?: (entryId: string, title?: string) => void;
  readonly onToggleLoreMute?: (entryId: string, title?: string) => void;
  readonly onJumpToSourceNode?: (nodeId: string) => void;
  readonly onEditMemory?: (memoryId: string) => void;
  readonly initialScrollTop?: number;
  readonly onScrollTopChange?: (scrollTop: number) => void;
}

const EMPTY_ANCESTRY: readonly MessageNodeDto[] = [];

export function ChatStage(props: ChatStageProps) {
  const {
    sessionId,
    sessionProfile,
    isSwitchingSession = false,
    sessionDetail,
    character,
    persona,
    memories,
    streamEntry,
    onSwipeNode,
    onContinueNode,
    onLoopForkFromNode,
    onDeleteSubtree,
  } = props;
  const directorNoteRef = useRef("");
  const [pendingLoop, setPendingLoop] = useState<{
    readonly node: MessageNodeDto;
    readonly turnNumber: number;
  } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{
    readonly node: MessageNodeDto;
    readonly turnNumber: number;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const ancestry = sessionDetail?.ancestry ?? EMPTY_ANCESTRY;
  const displayProfile = resolveSessionProfile(sessionDetail?.session);
  const hasMatchingSessionDetail =
    !isSwitchingSession && Boolean(sessionId) && sessionDetail?.session.id === sessionId;
  const composerProfile =
    sessionProfile ?? (hasMatchingSessionDetail ? displayProfile : "rp");
  const assistantProfile = hasMatchingSessionDetail
    ? displayProfile
    : composerProfile;
  const isGeneral = assistantProfile === "general";
  const isCharacterAssistant = assistantProfile === "character_assistant";
  const isRp = assistantProfile === "rp";
  const canMountAssistantMenus =
    Boolean(sessionId) && composerProfile !== "rp";
  useEffect(() => {
    setPendingDelete(null);
    setPendingLoop(null);
  }, [sessionId]);
  const isStreaming = streamEntry?.status === "streaming";
  const characterName = isGeneral
    ? GENERAL_ASSISTANT_DISPLAY_NAME
    : (character?.name ?? "角色");
  const personaName = isGeneral
    ? GENERAL_USER_DISPLAY_NAME
    : (persona?.name ?? "旅人");
  const greetingCount = isGeneral
    ? 0
    : character
      ? 1 + character.alternateGreetings.length
      : 1;

  const memoriesByNodeId = useMemo(() => {
    const map = new Map<string, MemoryItemDto[]>();
    for (const mem of memories) {
      if (mem.isSuperseded || !mem.sourceNodeId) {
        continue;
      }
      const list = map.get(mem.sourceNodeId);
      if (list) {
        list.push(mem);
      } else {
        map.set(mem.sourceNodeId, [mem]);
      }
    }
    return map;
  }, [memories]);

  const timelinePlan = useMemo(
    () => buildTimelineRenderPlan(ancestry, streamEntry),
    [ancestry, streamEntry],
  );
  const showOverlayRow = timelinePlan.overlayInsertIndex !== null;
  const showOptimisticUser = timelinePlan.showOptimisticUser;
  const scrubberTurns = useMemo(
    () =>
      buildScrubberTurns({
        visibleNodes: timelinePlan.visibleNodes,
        memoriesByNodeId,
        characterName,
        personaName,
        isStreaming: Boolean(isStreaming),
        streamingTargetNodeId:
          timelinePlan.continueTargetNodeId ?? streamEntry?.targetNodeId ?? null,
        hasLiveOverlayRow: showOverlayRow,
        optimisticUserText: showOptimisticUser
          ? (streamEntry?.optimisticUserText ??
              (streamEntry?.optimisticUserAttachments?.length
                ? "图片消息"
                : null))
          : null,
      }),
    [
      characterName,
      isStreaming,
      memoriesByNodeId,
      personaName,
      showOptimisticUser,
      showOverlayRow,
      streamEntry?.optimisticUserAttachments?.length,
      streamEntry?.optimisticUserText,
      streamEntry?.targetNodeId,
      timelinePlan.continueTargetNodeId,
      timelinePlan.visibleNodes,
    ],
  );

  const scroll = useChatScroll(props, ancestry, scrubberTurns.length);
  const { autoFollowRef, scrollNodeIntoViewIfHidden } = scroll;
  const handleDirectorNoteChange = useCallback((note: string) => {
    directorNoteRef.current = note;
  }, []);

  const handleSwipe = useCallback(
    (nodeId: string) => {
      autoFollowRef.current = false;
      scrollNodeIntoViewIfHidden(nodeId);
      onSwipeNode(nodeId, isRp ? directorNoteRef.current : "");
    },
    [isRp, onSwipeNode, scrollNodeIntoViewIfHidden],
  );

  const handleContinue = useCallback(
    (nodeId: string) => {
      autoFollowRef.current = false;
      scrollNodeIntoViewIfHidden(nodeId);
      onContinueNode(nodeId, isRp ? directorNoteRef.current : "");
    },
    [isRp, onContinueNode, scrollNodeIntoViewIfHidden],
  );

  const handleRequestLoopFork = useCallback(
    (node: MessageNodeDto, turnNumber: number) => {
      setPendingLoop({ node, turnNumber });
    },
    [],
  );

  const handleRequestDelete = useCallback(
    (node: MessageNodeDto, turnNumber: number) => {
      setPendingDelete({ node, turnNumber });
    },
    [],
  );

  const deleteImpact = useMemo(() => {
    if (!pendingDelete) {
      return { messageCount: 0, memoryCount: 0 };
    }
    const startIdx = ancestry.findIndex((n) => n.id === pendingDelete.node.id);
    if (startIdx < 0) {
      return { messageCount: 1, memoryCount: 0 };
    }
    const affectedIds = new Set(ancestry.slice(startIdx).map((n) => n.id));
    const affectedMemories = memories.filter(
      (m) => !m.isGlobal && m.sourceNodeId && affectedIds.has(m.sourceNodeId),
    ).length;
    return {
      messageCount: affectedIds.size,
      memoryCount: affectedMemories,
    };
  }, [ancestry, memories, pendingDelete]);

  return (
    <div
      data-testid="chat-stage"
      data-assistant-profile={assistantProfile}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <ChatHeader {...props}
        isGeneral={isGeneral}
        isCharacterAssistant={isCharacterAssistant}
        characterName={characterName}
        personaName={personaName}
      />
      <SpeechPlayback
        sessionId={hasMatchingSessionDetail ? sessionId : null}
        characterId={hasMatchingSessionDetail ? (sessionDetail?.session.characterId ?? null) : null}
        nodes={ancestry} leafId={sessionDetail?.session.activeLeafId ?? null}
        composer={
          <ChatComposer {...props}
            activeLeafId={hasMatchingSessionDetail ? (sessionDetail?.session.activeLeafId ?? null) : null}
            isGeneral={isGeneral}
            isRp={isRp}
            isStreaming={isStreaming}
            characterName={characterName}
            composerProfile={composerProfile}
            canMountAssistantMenus={canMountAssistantMenus}
            handleDirectorNoteChange={handleDirectorNoteChange}
            scroll={scroll}
          />
        }>
        <ChatTimeline {...props}
          isGeneral={isGeneral}
          isCharacterAssistant={isCharacterAssistant}
          isRp={isRp}
          isStreaming={isStreaming}
          characterName={characterName}
          personaName={personaName}
          hasMatchingSessionDetail={hasMatchingSessionDetail}
          greetingCount={greetingCount}
          ancestry={ancestry}
          timelinePlan={timelinePlan}
          scrubberTurns={scrubberTurns}
          memoriesByNodeId={memoriesByNodeId}
          handleSwipe={handleSwipe}
          handleContinue={handleContinue}
          handleRequestLoopFork={handleRequestLoopFork}
          handleRequestDelete={handleRequestDelete}
          scroll={scroll}
        />
      </SpeechPlayback>
      {/* Loop-fork confirmation */}
      <ConfirmDialog
        open={hasMatchingSessionDetail && pendingLoop?.node.sessionId === sessionId}
        onOpenChange={(open) => {
          if (!open && !confirmBusy) {
            setPendingLoop(null);
          }
        }}
        title={isGeneral ? "从此轮创建新分支？" : "从此轮开启轮回？"}
        description={
          pendingLoop
            ? isGeneral
              ? `将从第 ${String(pendingLoop.turnNumber)} 轮创建新的通用对话分支，保留该轮及之前的消息，不复制记忆库或行动授权。`
              : `将创建一个新会话并回退至第 ${String(pendingLoop.turnNumber)} 轮，仅你保留后续记忆，${characterName} 对后续经历不知情（行动工具授权不会复制到新会话）。`
            : ""
        }
        confirmLabel="开启轮回"
        cancelLabel="取消"
        busy={confirmBusy}
        testId="loop-fork-dialog"
        onConfirm={async () => {
          if (!hasMatchingSessionDetail || pendingLoop?.node.sessionId !== sessionId || confirmBusy) {
            return;
          }
          setConfirmBusy(true);
          try {
            const ok = await onLoopForkFromNode(pendingLoop.node.id);
            if (ok) {
              setPendingLoop(null);
            }
          } finally {
            setConfirmBusy(false);
          }
        }}
      />

      {/* Delete subtree confirmation */}
      <ConfirmDialog
        open={hasMatchingSessionDetail && pendingDelete?.node.sessionId === sessionId}
        onOpenChange={(open) => {
          if (!open && !confirmBusy) {
            setPendingDelete(null);
          }
        }}
        title="删除此轮及后续消息？"
        description={
          pendingDelete
            ? `将删除此轮及后续共 ${String(deleteImpact.messageCount)} 条消息${
                deleteImpact.memoryCount > 0
                  ? `与 ${String(deleteImpact.memoryCount)} 条分支记忆`
                  : ""
              }，此操作无法撤销（全局设定不受影响）。`
            : ""
        }
        confirmLabel="确认删除"
        cancelLabel="取消"
        tone="danger"
        busy={confirmBusy}
        testId="delete-subtree-dialog"
        onConfirm={async () => {
          if (!hasMatchingSessionDetail || pendingDelete?.node.sessionId !== sessionId || confirmBusy) {
            return;
          }
          setConfirmBusy(true);
          try {
            if (await onDeleteSubtree(pendingDelete.node.id)) setPendingDelete(null);
          } finally {
            setConfirmBusy(false);
          }
        }}
      />
    </div>
  );
}
