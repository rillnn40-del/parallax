import { Popover } from "@base-ui/react/popover";
import {
  type AssistantProfile,
  SKILL_LIMITS,
  type SessionSkillDto,
  type SkillSessionChoice,
} from "@parallax/shared";
import { ArrowUpRight, Check, RefreshCw, Sparkles } from "lucide-react";
import { useState } from "react";
import { ActionTooltip } from "../../shared/ActionTooltip.tsx";
import { DelayedSkeleton, OaBadge } from "../../shared/Primitives.tsx";
import { useSessionSkillActions, useSessionSkills } from "../../skills/useSkills.ts";

const CHOICE_OPTIONS: ReadonlyArray<{
  readonly value: SkillSessionChoice;
  readonly label: string;
}> = [
  { value: "inherit", label: "继承" },
  { value: "enabled", label: "开启" },
  { value: "disabled", label: "关闭" },
];

export interface SessionSkillsMenuProps {
  readonly sessionId: string | null;
  readonly assistantProfile?: AssistantProfile;
  readonly isStreaming: boolean;
  readonly selectedSkillIds: readonly string[];
  readonly onToggleSelectedSkill: (skill: SessionSkillDto) => void;
  readonly onOpenSkills: () => void;
}

export function SessionSkillsMenu({
  sessionId,
  assistantProfile = "rp",
  isStreaming,
  selectedSkillIds,
  onToggleSelectedSkill,
  onOpenSkills,
}: SessionSkillsMenuProps) {
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const query = useSessionSkills(sessionId, {
    enabled: Boolean(sessionId) && assistantProfile !== "rp",
  });
  const actions = useSessionSkillActions(sessionId);

  const skills =
    query.data?.sessionId === sessionId ? query.data.skills : [];
  const enabledCount = skills.filter((s) => s.effectiveEnabled).length;
  const selectedSet = new Set(selectedSkillIds);
  const hasSelected = selectedSkillIds.length > 0;

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await query.refetch();
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        type="button"
        disabled={!sessionId}
        data-testid="session-skills-trigger"
        aria-label="当前会话技能"
        className={`inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-oa-meta transition-[background-color,color] duration-[140ms] disabled:cursor-not-allowed disabled:opacity-40 ${
          hasSelected
            ? "bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
            : open
              ? "bg-[var(--oa-fill)] text-[var(--oa-ink-1)]"
              : "text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
        }`}
      >
        <Sparkles className="size-3.5" aria-hidden="true" />
        <span>技能</span>
        {hasSelected ? (
          <span className="oa-tnum rounded-full bg-[var(--oa-gold)]/20 px-1.5 text-oa-micro font-medium text-[var(--oa-gold)]">
            {selectedSkillIds.length}
          </span>
        ) : enabledCount > 0 ? (
          <span className="oa-tnum text-oa-micro text-[var(--oa-ink-3)]">
            {enabledCount}
          </span>
        ) : null}
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner
          side="top"
          align="start"
          sideOffset={8}
          className="z-[var(--oa-z-popover)]"
        >
          <Popover.Popup
            data-testid="session-skills-popover"
            className="oa-menu-popup w-[min(380px,calc(100vw-24px))] rounded-[var(--oa-r-panel)] border border-[var(--oa-line)] bg-[var(--oa-lift)] p-3 text-oa-ctl text-[var(--oa-ink-2)] shadow-[var(--oa-shadow-float)] focus:outline-none focus-visible:outline-none"
          >
            <div className="mb-2 flex items-center justify-between gap-2 border-b border-[var(--oa-rule)] pb-2">
              <div>
                <div className="text-oa-ctl font-medium text-[var(--oa-ink-1)]">
                  会话可用技能
                </div>
                <p className="text-oa-micro text-[var(--oa-ink-3)]">
                  只读工作流说明书，不授予工具、工作区或审批权限
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <ActionTooltip
                  tooltip="刷新技能列表"
                  aria-label="刷新技能列表"
                  disabled={refreshing}
                  onClick={() => {
                    void handleRefresh();
                  }}
                  className="inline-flex size-7 items-center justify-center rounded-[var(--oa-r-in)] text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                >
                  <RefreshCw
                    className={`size-3.5 ${refreshing ? "animate-spin" : ""}`}
                    aria-hidden="true"
                  />
                </ActionTooltip>
                <ActionTooltip
                  tooltip="打开工坊技能管理页"
                  aria-label="管理技能"
                  onClick={() => {
                    setOpen(false);
                    onOpenSkills();
                  }}
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[var(--oa-r-in)] px-2 text-oa-micro whitespace-nowrap text-[var(--oa-ink-2)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                >
                  <span>管理</span>
                  <ArrowUpRight className="size-3 shrink-0" aria-hidden="true" />
                </ActionTooltip>
              </div>
            </div>

            {query.isPending && !query.data ? (
              <div className="space-y-2 py-2">
                <DelayedSkeleton className="h-14 w-full" />
              </div>
            ) : skills.length === 0 ? (
              <div className="py-5 text-center text-oa-meta text-[var(--oa-ink-3)]">
                暂未发现可用技能，可在工坊「技能」页查看目录说明
              </div>
            ) : (
              <ul className="max-h-[300px] space-y-2 overflow-y-auto pr-0.5">
                {skills.map((skill) => {
                  const busy = actions.busySkillIds.has(skill.id);
                  const isAttached = selectedSet.has(skill.id);
                  const attachLimitHit =
                    !isAttached &&
                    selectedSkillIds.length >= SKILL_LIMITS.maxExplicitPerTurn;
                  return (
                    <li
                      key={skill.id}
                      data-testid={`session-skill-row-${skill.id}`}
                      className="space-y-2 rounded-[var(--oa-r-ctl)] border border-[var(--oa-line-soft)] bg-[var(--oa-fill-soft)] px-3 py-2.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate font-medium text-[var(--oa-ink-1)]">
                              {skill.title}
                            </span>
                            <OaBadge
                              tone={skill.source === "builtin" ? "gold" : "neutral"}
                            >
                              {skill.source === "builtin" ? "内置" : "本地"}
                            </OaBadge>
                          </div>
                          <p className="mt-0.5 line-clamp-2 text-oa-micro text-[var(--oa-ink-3)]">
                            {skill.description}
                          </p>
                        </div>

                        {skill.effectiveEnabled ? (
                          <ActionTooltip
                            tooltip={
                              isAttached
                                ? "取消本轮显式附带"
                                : "本轮发送时直接附带此技能正文"
                            }
                            disabled={isStreaming || attachLimitHit}
                            disabledReason={
                              isStreaming
                                ? "回复生成中，请稍候"
                                : `单轮最多指定 ${String(SKILL_LIMITS.maxExplicitPerTurn)} 项技能`
                            }
                            data-testid={`attach-skill-btn-${skill.id}`}
                            aria-pressed={isAttached}
                            onClick={() => onToggleSelectedSkill(skill)}
                            className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-full border px-2.5 text-oa-micro transition-[background-color,border-color,color] duration-[120ms] disabled:cursor-not-allowed disabled:opacity-40 ${
                              isAttached
                                ? "border-[var(--oa-gold-line)] bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
                                : "border-[var(--oa-line-soft)] text-[var(--oa-ink-2)] hover:border-[var(--oa-line)] hover:text-[var(--oa-ink-1)]"
                            }`}
                          >
                            {isAttached ? (
                              <Check className="size-3" aria-hidden="true" />
                            ) : null}
                            <span>{isAttached ? "已选本轮" : "本轮使用"}</span>
                          </ActionTooltip>
                        ) : null}
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        <span className="text-oa-micro text-[var(--oa-ink-3)]">
                          {skill.effectiveEnabled
                            ? skill.choice === "enabled"
                              ? "本会话已开启"
                              : "继承可用"
                            : skill.reason === "global_disabled"
                              ? "全局已关闭"
                              : skill.reason === "session_disabled"
                                ? "本会话已关闭"
                                : "当前模式默认关闭"}
                        </span>
                        <div className="inline-flex items-center gap-0.5 rounded-full bg-[var(--oa-canvas)]/60 p-0.5">
                          {CHOICE_OPTIONS.map((opt) => {
                            const active = skill.choice === opt.value;
                            const blocked =
                              opt.value === "enabled" && !skill.globalEnabled;
                            return (
                              <ActionTooltip
                                key={opt.value}
                                disabled={busy || blocked}
                                disabledReason={
                                  blocked
                                    ? "全局已关闭，请先在工坊「技能」中开启"
                                    : undefined
                                }
                                data-testid={`session-skill-choice-${skill.id}-${opt.value}`}
                                aria-pressed={active}
                                onClick={() => {
                                  void actions.setChoice(skill.id, opt.value);
                                }}
                                className={`h-6 rounded-full px-2 text-oa-micro transition-[background-color,color] duration-[120ms] disabled:cursor-not-allowed disabled:opacity-40 ${
                                  active
                                    ? "bg-[var(--oa-fill-strong)] font-medium text-[var(--oa-ink-1)]"
                                    : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                                }`}
                              >
                                {opt.label}
                              </ActionTooltip>
                            );
                          })}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            <div className="mt-2 border-t border-[var(--oa-rule)] pt-2 text-oa-micro text-[var(--oa-ink-3)]">
              提示：在空输入框键入 <span className="font-mono text-[var(--oa-ink-2)]">/</span> 也可快捷选取本会话已启用的技能
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
