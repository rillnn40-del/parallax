import { useSpeechActions } from "../speech/SpeechPlayback.tsx";
import { type AssistantProfile } from "@parallax/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAppToast } from "../shared/AppToastProvider.tsx";
import { ComposerDock } from "./ComposerDock.tsx";
import { SessionApprovalModeMenu } from "./tools/SessionApprovalModeMenu.tsx";
import { SKILL_LIMITS, type SessionSkillDto } from "@parallax/shared";
import { SessionSkillsMenu } from "./skills/SessionSkillsMenu.tsx";
import { SessionToolsMenu } from "./tools/SessionToolsMenu.tsx";
import type { ChatStageProps } from "./ChatStage.tsx";
import type { useChatScroll } from "./useChatScroll.ts";

const EMPTY_SESSION_SKILLS: readonly SessionSkillDto[] = [];

type Props = Pick<ChatStageProps,
  "sessionId" |
  "character" |
  "hasConnectedProvider" |
  "chatSupportsImages" |
  "isSwitchingSession" |
  "isAssistStreaming" |
  "onOpenTools" |
  "onOpenSkills" |
  "activeSessionSkills" |
  "onOpenWorkspaces" |
  "onOpenPrograms" |
  "onSendTurn" |
  "onStopTurn" |
  "onStartAssist" |
  "onStopAssist"
> & {
  readonly activeLeafId?: string | null;
  readonly isGeneral: boolean;
  readonly isRp: boolean;
  readonly isStreaming: boolean;
  readonly characterName: string;
  readonly composerProfile: AssistantProfile;
  readonly canMountAssistantMenus: boolean;
  readonly handleDirectorNoteChange: (note: string) => void;
  readonly scroll: ReturnType<typeof useChatScroll>;
};

export function ChatComposer(props: Props) {
  const {
    sessionId,
    character,
    hasConnectedProvider,
    isAssistStreaming,
    onOpenTools,
    onOpenSkills,
    activeSessionSkills = EMPTY_SESSION_SKILLS,
    onOpenWorkspaces,
    onOpenPrograms,
    onSendTurn,
    onStopTurn,
    onStartAssist,
    onStopAssist,
  } = props;
  const { isGeneral, isRp, isStreaming, characterName, composerProfile, canMountAssistantMenus, handleDirectorNoteChange, scroll } = props;
  const { scrollRef, autoFollowRef, setShowScrollBottom, setScrollTopProgrammatic } = scroll;
  const speech = useSpeechActions();
  const toast = useAppToast();
  const [selectedSkillIds, setSelectedSkillIds] = useState<readonly string[]>(
    [],
  );

  const selectedSkills = useMemo(
    () =>
      canMountAssistantMenus
        ? activeSessionSkills.filter((s) => selectedSkillIds.includes(s.id))
        : [],
    [activeSessionSkills, canMountAssistantMenus, selectedSkillIds],
  );
  useEffect(() => {
    setSelectedSkillIds([]);
  }, [sessionId]);
  const handleToggleSelectedSkill = useCallback((skill: SessionSkillDto) => {
    setSelectedSkillIds((prev) => {
      if (prev.includes(skill.id)) {
        return prev.filter((id) => id !== skill.id);
      }
      if (prev.length >= SKILL_LIMITS.maxExplicitPerTurn) {
        return prev;
      }
      return [...prev, skill.id];
    });
  }, []);
  const handleSelectSlashSkill = useCallback((skill: SessionSkillDto) => {
    setSelectedSkillIds((prev) => {
      if (prev.includes(skill.id) || prev.length >= SKILL_LIMITS.maxExplicitPerTurn) {
        return prev;
      }
      return [...prev, skill.id];
    });
  }, []);
  const handleRemoveSelectedSkill = useCallback((skillId: string) => {
    setSelectedSkillIds((prev) => prev.filter((id) => id !== skillId));
  }, []);

  const canSend =
    hasConnectedProvider &&
    Boolean(sessionId) &&
    (isGeneral || Boolean(character));
  const sendDisabledReason = !hasConnectedProvider
    ? "请先在「模型连接」配置可用端点"
    : !isGeneral && !character
      ? "请先导入或选择角色卡"
      : undefined;


  return (
      <ComposerDock
        sessionId={sessionId}
        activeLeafId={props.activeLeafId ?? null}
        assistantProfile={composerProfile}
        characterName={characterName}
        isStreaming={Boolean(isStreaming)}
        isAssistStreaming={isAssistStreaming}
        canSend={canSend && !props.isSwitchingSession}
        chatSupportsImages={props.chatSupportsImages}
        disabledReason={sendDisabledReason}
        onSend={async (content, note, attachmentIds, documentIds) => {
          autoFollowRef.current = false;
          setShowScrollBottom(false);
          window.requestAnimationFrame(() => {
            const el = scrollRef.current;
            if (!el) {
              return;
            }
            const userRow = el.querySelector<HTMLElement>(
              '[data-testid="optimistic-user-row"]',
            );
            if (userRow && userRow.offsetTop > 0) {
              setScrollTopProgrammatic(el, Math.max(0, userRow.offsetTop - 16), true);
            } else {
              setScrollTopProgrammatic(el, el.scrollHeight, false);
            }
          });
          const snapshotSkillIds = canMountAssistantMenus
            ? selectedSkills.map((s) => s.id)
            : [];
          if (snapshotSkillIds.length > 0) {
            setSelectedSkillIds([]);
          }
          const skillArg =
            snapshotSkillIds.length > 0 ? snapshotSkillIds : undefined;
          const sendResult = documentIds?.length
            ? await onSendTurn(
                content,
                isRp ? note : "",
                skillArg,
                attachmentIds?.length ? attachmentIds : undefined,
                documentIds,
              )
            : attachmentIds?.length
              ? await onSendTurn(
                  content,
                  isRp ? note : "",
                  skillArg,
                  attachmentIds,
                )
              : await onSendTurn(content, isRp ? note : "", skillArg);
          if (
            canMountAssistantMenus &&
            sendResult.rolledBack === true &&
            snapshotSkillIds.length > 0
          ) {
            setSelectedSkillIds(snapshotSkillIds);
          }
          if (sendResult.ok && !sendResult.aborted && sendResult.autoSpeechNodeId) {
            speech?.automatic(sendResult.autoSpeechNodeId);
          }
          return sendResult;
        }}
        onStop={onStopTurn}
        onStartAssist={onStartAssist}
        onStopAssist={onStopAssist}
        onDirectorNoteChange={handleDirectorNoteChange}
        onAssistError={(msg) => toast.error("帮写失败", msg)}
        toolsSlot={
          canMountAssistantMenus && onOpenTools ? (
            <SessionToolsMenu
              sessionId={sessionId}
              assistantProfile={composerProfile}
              isStreaming={Boolean(isStreaming)}
              onOpenTools={onOpenTools}
              onOpenWorkspaces={onOpenWorkspaces}
              onOpenPrograms={onOpenPrograms}
            />
          ) : undefined
        }
        skillsSlot={
          canMountAssistantMenus && onOpenSkills ? (
            <SessionSkillsMenu
              sessionId={sessionId}
              assistantProfile={composerProfile}
              isStreaming={Boolean(isStreaming)}
              selectedSkillIds={selectedSkillIds}
              onToggleSelectedSkill={handleToggleSelectedSkill}
              onOpenSkills={onOpenSkills}
            />
          ) : undefined
        }
        selectedSkills={canMountAssistantMenus ? selectedSkills : undefined}
        slashSkills={canMountAssistantMenus ? activeSessionSkills : undefined}
        onSelectSlashSkill={
          canMountAssistantMenus ? handleSelectSlashSkill : undefined
        }
        onRemoveSelectedSkill={
          canMountAssistantMenus ? handleRemoveSelectedSkill : undefined
        }
        approvalModeSlot={
          canMountAssistantMenus && onOpenTools ? (
            <SessionApprovalModeMenu
              sessionId={sessionId}
              assistantProfile={composerProfile}
              onOpenTools={onOpenTools}
            />
          ) : undefined
        }
      />
  );
}
