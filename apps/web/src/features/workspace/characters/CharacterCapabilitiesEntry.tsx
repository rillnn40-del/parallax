import type { ToolChoice } from "@parallax/shared";
import { ArrowUpRight, RefreshCw, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import { DelayedSkeleton, OaBadge, OaButton } from "../shared/Primitives.tsx";
import {
  buildToolDisplayRow,
} from "../tools/toolPresentation.ts";
import {
  useCharacterToolPolicy,
  useScopedToolPolicyDraft,
  useToolCatalog,
} from "../tools/useTools.ts";

const CHARACTER_CHOICE_OPTIONS: ReadonlyArray<{
  readonly value: ToolChoice;
  readonly label: string;
}> = [
  { value: "inherit", label: "继承" },
  { value: "enabled", label: "允许" },
  { value: "disabled", label: "关闭" },
];

export function useCharacterCapabilitiesController(
  characterId: string | null,
  isCreate: boolean,
  isTabActive: boolean,
) {
  const [activatedOwnerId, setActivatedOwnerId] = useState<string | null>(() =>
    isTabActive && !isCreate ? characterId : null,
  );

  useEffect(() => {
    if (
      isTabActive &&
      !isCreate &&
      characterId &&
      activatedOwnerId !== characterId
    ) {
      setActivatedOwnerId(characterId);
    }
  }, [activatedOwnerId, characterId, isCreate, isTabActive]);

  const shouldLoad =
    !isCreate &&
    Boolean(characterId) &&
    (isTabActive || activatedOwnerId === characterId);
  const catalogQuery = useToolCatalog({ enabled: shouldLoad });
  const policyQuery = useCharacterToolPolicy(characterId, {
    enabled: shouldLoad,
  });

  const catalog = useMemo(
    () => catalogQuery.data?.tools ?? [],
    [catalogQuery.data],
  );
  const policy = policyQuery.policy;
  const reloadLatest = useCallback(async () => {
    if (!shouldLoad) {
      return;
    }
    await Promise.all([catalogQuery.refetch(), policyQuery.refetch()]);
  }, [catalogQuery, policyQuery, shouldLoad]);

  const draft = useScopedToolPolicyDraft({
    scope: "character",
    ownerId: characterId,
    catalog,
    policy,
    onReload: reloadLatest,
  });

  const isInitialLoading =
    shouldLoad &&
    ((!catalogQuery.data && catalogQuery.isPending) ||
      (!policy && policyQuery.isPending));
  const isError =
    shouldLoad &&
    ((!catalogQuery.data && catalogQuery.isError) ||
      (!policy && policyQuery.isError));
  const errorMessage =
    catalogQuery.error instanceof Error
      ? catalogQuery.error.message
      : policyQuery.error instanceof Error
        ? policyQuery.error.message
        : undefined;

  return {
    catalog,
    policy,
    isInitialLoading,
    isError,
    errorMessage,
    isDirty: draft.isDirty,
    isSaving: draft.isSaving,
    conflictMessage: draft.conflictMessage,
    conflictCode: draft.conflictCode,
    draftChoices: draft.draftChoices,
    setToolChoice: draft.setToolChoice,
    discard: draft.discard,
    save: draft.save,
    reloadLatest,
  } as const;
}

export type CharacterCapabilitiesController = ReturnType<
  typeof useCharacterCapabilitiesController
>;

export interface CharacterCapabilitiesEntryProps {
  readonly isCreate: boolean;
  readonly hasCharacter: boolean;
  readonly controller: CharacterCapabilitiesController;
  readonly onOpenTools?: () => void;
}

/**
 * Character-scoped tool authorization panel separated from `CharacterEditView`
 * so profile fields and capability permissions stay cleanly decoupled.
 */
export function CharacterCapabilitiesEntry({
  isCreate,
  hasCharacter,
  controller,
  onOpenTools,
}: CharacterCapabilitiesEntryProps) {
  const [refreshing, setRefreshing] = useState(false);
  const policyById = useMemo(() => {
    const map = new Map<
      string,
      NonNullable<typeof controller.policy>["tools"][number]
    >();
    for (const item of controller.policy?.tools ?? []) {
      map.set(item.toolId, item);
    }
    return map;
  }, [controller.policy]);

  const rows = useMemo(
    () =>
      controller.catalog.map((def) =>
        buildToolDisplayRow(
          def,
          policyById.get(def.toolId) ?? null,
          "character",
          controller.draftChoices[def.toolId],
          "rp",
        ),
      ),
    [
      controller.catalog,
      controller.draftChoices,
      policyById,
    ],
  );

  if (isCreate || !hasCharacter) {
    return (
      <p className="py-10 text-center text-oa-ctl text-[var(--oa-ink-3)]">
        请先保存新建角色，之后即可为其配置可用工具与权限范围。
      </p>
    );
  }

  return (
    <div data-testid="character-capabilities-panel" className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-oa-body font-medium text-[var(--oa-ink-1)]">
            角色可用工具
          </h2>
          <p className="mt-0.5 text-oa-meta leading-relaxed text-[var(--oa-ink-3)]">
            导入角色卡不会授予工具权限。这里仅设置内置工具，外部工具由全局开关和对话设置控制。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <OaButton
            variant="ghost"
            size="sm"
            data-testid="char-tools-refresh-btn"
            disabled={refreshing}
            onClick={async () => {
              setRefreshing(true);
              try {
                await controller.reloadLatest();
              } finally {
                setRefreshing(false);
              }
            }}
          >
            <RefreshCw
              className={`size-3.5 ${refreshing ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            <span>刷新</span>
          </OaButton>
          {onOpenTools ? (
            <OaButton
              variant="secondary"
              size="sm"
              data-testid="char-open-global-tools-btn"
              onClick={onOpenTools}
            >
              <span>全局工具</span>
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </OaButton>
          ) : null}
        </div>
      </div>

      {controller.isInitialLoading && rows.length === 0 ? (
        <div className="space-y-3 py-2" aria-label="正在加载角色工具权限">
          <DelayedSkeleton className="h-16 w-full" />
          <DelayedSkeleton className="h-16 w-full" />
          <DelayedSkeleton className="h-16 w-full" />
        </div>
      ) : controller.isError && rows.length === 0 ? (
        <div className="rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] px-5 py-8 text-center">
          <p className="text-oa-ctl text-[var(--oa-ink-1)]">
            加载角色工具权限失败
          </p>
          {controller.errorMessage ? (
            <p className="mt-1 text-oa-meta text-[var(--oa-ink-3)]">
              {controller.errorMessage}
            </p>
          ) : null}
          <div className="mt-4">
            <OaButton
              variant="secondary"
              size="sm"
              onClick={() => void controller.reloadLatest()}
            >
              重试
            </OaButton>
          </div>
        </div>
      ) : rows.length === 0 ? (
        <div className="rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] px-5 py-8 text-center">
          <ShieldCheck
            className="mx-auto size-5 text-[var(--oa-ink-4)]"
            aria-hidden="true"
          />
          <p className="mt-2 text-oa-ctl text-[var(--oa-ink-2)]">
            当前暂无可配置的工具
          </p>
        </div>
      ) : (
        <ul
          aria-label="角色工具权限列表"
          className="divide-y divide-[var(--oa-rule)]"
        >
          {rows.map((row) => {
            const { definition } = row;
            const needsReconfirm = row.reason === "definition_changed";
            const metaSegments = [
              row.categoryLabel,
              row.sourceLabel,
              ...row.effectLabels,
            ];
            return (
              <li
                key={definition.toolId}
                data-testid={`char-tool-row-${definition.toolId}`}
                className="flex flex-col gap-3 py-3.5 sm:flex-row sm:items-start sm:justify-between sm:gap-4"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span
                      aria-hidden="true"
                      className={`size-1.5 shrink-0 rounded-full ${
                        row.statusTone === "warn"
                          ? "bg-[var(--oa-warn)]"
                          : row.effective
                            ? "bg-[var(--oa-ok)]"
                            : "bg-[var(--oa-ink-4)]"
                      }`}
                    />
                    <span
                      className={`text-oa-body font-medium ${
                        row.effective
                          ? "text-[var(--oa-ink-1)]"
                          : "text-[var(--oa-ink-2)]"
                      }`}
                    >
                      {row.cleanDisplayName}
                    </span>
                    <span
                      data-testid={`char-tool-status-${definition.toolId}`}
                      className={`text-oa-micro ${
                        row.statusTone === "warn"
                          ? "text-[var(--oa-warn)]"
                          : "text-[var(--oa-ink-3)]"
                      }`}
                    >
                      {row.statusLabel}
                    </span>
                    {row.isBuiltinManualOnly ? (
                      <OaBadge tone="warn" className="font-normal">
                        暂不向模型开放
                      </OaBadge>
                    ) : null}
                  </div>

                  <p className="pl-3.5 text-oa-meta leading-relaxed text-[var(--oa-ink-3)]">
                    {definition.description}
                  </p>

                  <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-3.5 text-oa-micro text-[var(--oa-ink-3)]">
                    {metaSegments.map((seg, idx) => (
                      <span
                        key={`${definition.toolId}-meta-${String(idx)}`}
                        className="inline-flex items-center gap-1.5"
                      >
                        {idx > 0 ? (
                          <span
                            aria-hidden="true"
                            className="text-[var(--oa-ink-4)]"
                          >
                            ·
                          </span>
                        ) : null}
                        <span>{seg}</span>
                      </span>
                    ))}
                    {row.reason === "global_disabled" ? (
                      <span className="inline-flex items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className="text-[var(--oa-ink-4)]"
                        >
                          ·
                        </span>
                        <span>请先在工坊「工具」开启全局开关</span>
                      </span>
                    ) : row.reason === "definition_changed" ? (
                      <span className="inline-flex items-center gap-1.5 text-[var(--oa-warn)]">
                        <span
                          aria-hidden="true"
                          className="text-[var(--oa-ink-4)]"
                        >
                          ·
                        </span>
                        <span>
                          工具定义已更新，请重新选择「允许」并保存以确认
                        </span>
                      </span>
                    ) : null}
                  </div>
                </div>

                <div
                  role="group"
                  aria-label={`${row.cleanDisplayName} 角色权限`}
                  className="inline-flex shrink-0 items-center gap-0.5 self-start rounded-[var(--oa-r-ctl)] bg-[var(--oa-fill-soft)] p-0.5"
                >
                  {CHARACTER_CHOICE_OPTIONS.map((opt) => {
                    const selected = row.choice === opt.value;
                    const disableEnable =
                      opt.value === "enabled" && !row.canEnableInScope;
                    const disabled =
                      controller.isSaving ||
                      !controller.policy ||
                      disableEnable;
                    const label =
                      opt.value === "enabled" && needsReconfirm
                        ? "重新确认"
                        : opt.label;
                    return (
                      <ActionTooltip
                        key={opt.value}
                        disabled={disabled}
                        disabledReason={
                          disableEnable
                            ? row.enableDisabledReason
                            : undefined
                        }
                        aria-pressed={selected}
                        data-testid={`char-tool-choice-${definition.toolId}-${opt.value}`}
                        onClick={() => {
                          if (selected && !needsReconfirm) {
                            return;
                          }
                          controller.setToolChoice(
                            definition.toolId,
                            opt.value,
                            {
                              reconfirm:
                                needsReconfirm && opt.value === "enabled",
                            },
                          );
                        }}
                        className={`inline-flex h-7 items-center justify-center rounded-[var(--oa-r-in)] px-2.5 text-oa-meta whitespace-nowrap transition-[background-color,color,opacity] duration-[120ms] disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-transparent ${
                          selected
                            ? opt.value === "enabled"
                              ? "bg-[var(--oa-gold-soft)] font-medium text-[var(--oa-gold)]"
                              : "bg-[var(--oa-fill)] font-medium text-[var(--oa-ink-1)]"
                            : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                        }`}
                      >
                        {label}
                      </ActionTooltip>
                    );
                  })}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
