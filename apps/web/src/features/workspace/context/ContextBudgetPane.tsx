import type {
  LorebookDto,
  PromptInspectorPayload,
  RetrievedTraceItem,
  RetrievalDegradedReason,
  SessionSummaryDto,
} from "@parallax/shared";
import { BookOpen, Pin, VolumeX, X } from "lucide-react";
import { useMemo } from "react";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import { resolveSessionProfile } from "../shared/assistantProfile.ts";
import { DelayedSkeleton, OaBadge, OaButton } from "../shared/Primitives.tsx";
import {
  type ContextBudgetBreakdown,
  LOOKUP_REF_KIND_LABELS,
  ON_DEMAND_LOOKUP_CAP_TOKENS,
  SESSION_LORE_PREF_CAP,
  formatNumber,
} from "./contextHelpers.ts";

const retrievalNotices: Record<RetrievalDegradedReason, string> = {
  no_embedding_slot: "未配置语义向量模型，仅按关键词检索",
  embedding_timeout: "向量请求超时，已改用关键词检索",
  no_indexed_entries: "没有可用的向量索引，可在世界书中重建索引",
  vector_dim_mismatch: "向量维度与当前模型不匹配，请检查模型设置",
  sqlite_vec_unavailable: "本地向量扩展不可用，已使用备用检索方式",
  sqlite_vec_query_error: "本地向量查询失败，已使用备用检索方式",
};

export interface ContextBudgetPaneProps {
  readonly session: SessionSummaryDto | null;
  readonly inspector: PromptInspectorPayload | undefined;
  readonly breakdown: ContextBudgetBreakdown | null;
  readonly isInitialLoading: boolean;
  readonly isError: boolean;
  readonly errorMessage?: string;
  readonly onRetry: () => void;
  readonly lorebooks?: readonly LorebookDto[];
  readonly busyLoreEntryIds?: ReadonlySet<string>;
  readonly lastTurnRetrievedTrace?: readonly RetrievedTraceItem[];
  readonly isStreaming: boolean;
  readonly hasRemovePinnedHandler: boolean;
  readonly hasRemoveMutedHandler: boolean;
  readonly onRemoveLorePref: (kind: "pin" | "mute", entryId: string) => void;
}

export function ContextBudgetPane({
  session,
  inspector,
  breakdown,
  isInitialLoading,
  isError,
  errorMessage,
  onRetry,
  lorebooks,
  busyLoreEntryIds,
  lastTurnRetrievedTrace,
  isStreaming,
  hasRemovePinnedHandler,
  hasRemoveMutedHandler,
  onRemoveLorePref,
}: ContextBudgetPaneProps) {
  const assistantProfile = resolveSessionProfile(session);
  const isGeneral = assistantProfile === "general";
  const isRp = assistantProfile === "rp";
  const generalMemoryEnabled =
    session?.samplingParams.memoryExtractionEnabled === true;

  const pinnedLoreIds = useMemo(
    () =>
      session?.samplingParams.pinnedLoreEntryIds ??
      inspector?.pinnedLorebookIds ??
      [],
    [inspector?.pinnedLorebookIds, session?.samplingParams.pinnedLoreEntryIds],
  );

  const mutedLoreIds = useMemo(
    () =>
      session?.samplingParams.mutedLoreEntryIds ??
      inspector?.mutedLorebookIds ??
      [],
    [inspector?.mutedLorebookIds, session?.samplingParams.mutedLoreEntryIds],
  );

  const loreEntryMetaById = useMemo(() => {
    const map = new Map<
      string,
      { readonly title: string; readonly bookName?: string }
    >();
    if (lorebooks) {
      for (const book of lorebooks) {
        for (const entry of book.entries) {
          const title =
            entry.name.trim() || entry.keys[0]?.trim() || "未命名词条";
          map.set(entry.id, { title, bookName: book.name });
        }
      }
    }
    if (inspector?.dossierRefs) {
      for (const ref of inspector.dossierRefs) {
        if (ref.kind === "lorebook" && !map.has(ref.id) && ref.title.trim()) {
          map.set(ref.id, { title: ref.title.trim() });
        }
      }
    }
    if (lastTurnRetrievedTrace) {
      for (const step of lastTurnRetrievedTrace) {
        for (const ref of step.refs) {
          if (ref.kind === "lorebook" && !map.has(ref.id) && ref.title.trim()) {
            map.set(ref.id, { title: ref.title.trim() });
          }
        }
      }
    }
    return map;
  }, [inspector?.dossierRefs, lastTurnRetrievedTrace, lorebooks]);

  const lastTurnLookupRefCount = useMemo(() => {
    if (!lastTurnRetrievedTrace || lastTurnRetrievedTrace.length === 0) {
      return 0;
    }
    const seen = new Set<string>();
    for (const step of lastTurnRetrievedTrace) {
      for (const ref of step.refs) {
        seen.add(`${ref.kind}:${ref.id}`);
      }
    }
    return seen.size;
  }, [lastTurnRetrievedTrace]);

  return (
    <>
      <section aria-labelledby="context-budget-heading" className="space-y-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2
            id="context-budget-heading"
            className="text-oa-lead font-medium text-[var(--oa-ink-1)]"
          >
            上下文预算分配
          </h2>
          {inspector ? (
            <span className="font-mono text-oa-meta tabular-nums text-[var(--oa-ink-3)]">
              估算校准 ×{inspector.calibrationFactor.toFixed(2)}
            </span>
          ) : null}
        </div>

        {isInitialLoading ? (
          <div className="space-y-3 py-2">
            <DelayedSkeleton className="h-3 w-48" />
            <DelayedSkeleton className="h-2.5 w-full rounded-full" />
            <DelayedSkeleton className="h-16 w-full rounded-[var(--oa-r-panel)]" />
          </div>
        ) : isError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--oa-r-panel)] border border-[var(--oa-danger-line)] bg-[var(--oa-danger-soft)] px-4 py-3 text-oa-body text-[var(--oa-danger)]"
          >
            <span>{errorMessage ?? "无法加载上下文编译预览。"}</span>
            <OaButton variant="secondary" size="sm" onClick={onRetry}>
              重试
            </OaButton>
          </div>
        ) : inspector && breakdown ? (
          <div className="space-y-5">
            {/* Total Budget Bar */}
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="font-mono text-oa-title font-medium tabular-nums text-[var(--oa-ink-1)]">
                    {formatNumber(inspector.usedTokens)}
                  </span>
                  <span className="font-mono text-oa-meta tabular-nums text-[var(--oa-ink-3)]">
                    / {formatNumber(inspector.budgetTokens)} Token（
                    {String(breakdown.usedPct)}%）
                  </span>
                </div>
                <span className="font-mono text-oa-meta tabular-nums text-[var(--oa-ink-2)]">
                  剩余 {formatNumber(inspector.remainingTokens)} Token
                </span>
              </div>

              <div
                data-testid="total-budget-bar"
                role="meter"
                aria-label="总上下文预算占用"
                aria-valuemin={0}
                aria-valuemax={inspector.budgetTokens}
                aria-valuenow={inspector.usedTokens}
                className="relative h-2.5 w-full overflow-hidden rounded-full bg-[var(--oa-fill)]"
              >
                <div
                  data-testid="total-budget-fill"
                  className="absolute inset-0 origin-left bg-[var(--oa-ink-3)] transition-[transform] duration-[220ms] ease-[var(--motion-ease-default)]"
                  style={{
                    transform: `scaleX(${String(breakdown.usedRatio)})`,
                    transformOrigin: "left center",
                  }}
                />
                <div
                  className="absolute inset-0 origin-left bg-[var(--oa-gold)] transition-[transform] duration-[220ms] ease-[var(--motion-ease-default)]"
                  style={{
                    transform: `scaleX(${String(breakdown.corePlusKnowledgeRatio)})`,
                    transformOrigin: "left center",
                  }}
                />
                <div
                  className="absolute inset-0 origin-left bg-[var(--oa-cyan)] transition-[transform] duration-[220ms] ease-[var(--motion-ease-default)]"
                  style={{
                    transform: `scaleX(${String(breakdown.corePlusMemRatio)})`,
                    transformOrigin: "left center",
                  }}
                />
                <div
                  className="absolute inset-0 origin-left bg-[var(--oa-ink-2)] transition-[transform] duration-[220ms] ease-[var(--motion-ease-default)]"
                  style={{
                    transform: `scaleX(${String(breakdown.coreRatio)})`,
                    transformOrigin: "left center",
                  }}
                />
              </div>

              <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-oa-meta text-[var(--oa-ink-3)]">
                <span className="inline-flex items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className="size-2 rounded-full bg-[var(--oa-ink-2)]"
                  />
                  {isGeneral ? "核心指令" : "核心与后置"}{" "}
                  <span className="font-mono tabular-nums text-[var(--oa-ink-2)]">
                    {formatNumber(breakdown.coreTokens + breakdown.tailTokens)}
                  </span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className="size-2 rounded-full bg-[var(--oa-cyan)]"
                  />
                  {isGeneral ? "会话记忆" : "长期记忆"}{" "}
                  <span className="font-mono tabular-nums text-[var(--oa-ink-2)]">
                    {formatNumber(breakdown.memoryTokens)}
                  </span>
                </span>
                {!isGeneral ? (
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className="size-2 rounded-full bg-[var(--oa-gold)]"
                    />
                    世界书{" "}
                    <span className="font-mono tabular-nums text-[var(--oa-ink-2)]">
                      {formatNumber(breakdown.loreTokens)}
                    </span>
                  </span>
                ) : null}
                {!isGeneral && breakdown.lookupTokens > 0 ? (
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className="size-2 rounded-full border border-[var(--oa-cyan)] bg-transparent"
                    />
                    按需查阅{" "}
                    <span className="font-mono tabular-nums text-[var(--oa-ink-2)]">
                      {formatNumber(breakdown.lookupTokens)}
                    </span>
                  </span>
                ) : null}
                <span className="inline-flex items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className="size-2 rounded-full bg-[var(--oa-ink-3)]"
                  />
                  {isGeneral ? "历史对话" : "历史与摘要"}{" "}
                  <span className="font-mono tabular-nums text-[var(--oa-ink-2)]">
                    {formatNumber(breakdown.historyTokens)}
                  </span>
                </span>
              </div>

              <p className="text-oa-meta text-[var(--oa-ink-3)] tabular-nums">
                保留完整对话 {String(inspector.includedVerbatimTurns)} 轮
                {inspector.droppedVerbatimTurns > 0
                  ? `（已裁减 ${String(inspector.droppedVerbatimTurns)} 轮）`
                  : ""}
                {!isGeneral ? (
                  <>
                    {" · "}前情摘要{" "}
                    {String(inspector.includedEpisodeSummaries)} 段
                  </>
                ) : null}
                {isRp ? (
                  <>
                    {" · "}对话示例{" "}
                    {inspector.mesExampleIncluded ? "已注入" : "未注入"}
                  </>
                ) : null}
              </p>
            </div>

            {inspector.memoryDegradedReason && (
              <p className="text-oa-meta text-[var(--oa-ink-2)]">
                记忆召回 · {retrievalNotices[inspector.memoryDegradedReason]}
              </p>
            )}
            {inspector.lastSearchDegradation?.memory && (
              <p className="text-oa-meta text-[var(--oa-ink-2)]">
                上次查档 · 记忆 · {retrievalNotices[inspector.lastSearchDegradation.memory]}
              </p>
            )}
            {inspector.lastSearchDegradation?.lorebook && (
              <p className="text-oa-meta text-[var(--oa-ink-2)]">
                上次查档 · 世界书 · {retrievalNotices[inspector.lastSearchDegradation.lorebook]}
              </p>
            )}

            {isGeneral ? (
              <div
                data-testid="context-general-memory-card"
                className="space-y-1.5 rounded-[var(--oa-r-panel)] bg-[var(--oa-fill-soft)] p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-oa-body font-medium text-[var(--oa-ink-1)]">
                    本会话记忆状态
                  </h3>
                  <OaBadge tone={generalMemoryEnabled ? "cyan" : "neutral"}>
                    {generalMemoryEnabled ? "已开启" : "默认关闭"}
                  </OaBadge>
                </div>
                <p className="text-oa-meta text-[var(--oa-ink-3)]">
                  {generalMemoryEnabled
                    ? `本轮已注入 ${String(inspector.injectedMemoryIds.length)} 条会话记忆（${formatNumber(breakdown.memoryTokens)} Token）；通用助手不加载角色世界书与档案检索。`
                    : "通用助手默认关闭长期记忆提取与召回，不加载世界书与档案检索；可在「采样与记忆」中为本会话单独开启。"}
                </p>
              </div>
            ) : (
              <>
                {/* Dual-Pool Elastic Knowledge Bar */}
                <div className="space-y-3 rounded-[var(--oa-r-panel)] bg-[var(--oa-fill-soft)] p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <h3 className="text-oa-body font-medium text-[var(--oa-ink-1)]">
                        知识双池弹性配额
                      </h3>
                      <p className="text-oa-meta text-[var(--oa-ink-3)]">
                        上限为总预算的 35%（记忆保底 30% · 世界书保底
                        70%，余量互相弹性借用）。
                      </p>
                    </div>
                    <span className="font-mono text-oa-meta tabular-nums text-[var(--oa-ink-2)]">
                      {formatNumber(
                        breakdown.memoryTokens + breakdown.loreTokens,
                      )}{" "}
                      / {formatNumber(breakdown.knowledgeCap)} Token
                    </span>
                  </div>

                  <div
                    data-testid="dual-pool-budget-bar"
                    className="relative h-2.5 w-full overflow-hidden rounded-full bg-[var(--oa-fill)]"
                  >
                    <div
                      data-testid="dual-pool-lore-fill"
                      className="absolute inset-0 origin-left bg-[var(--oa-gold)] transition-[transform] duration-[220ms] ease-[var(--motion-ease-default)]"
                      style={{
                        transform: `scaleX(${String(breakdown.knowledgeCombinedRatio)})`,
                        transformOrigin: "left center",
                      }}
                    />
                    <div
                      data-testid="dual-pool-memory-fill"
                      className="absolute inset-0 origin-left bg-[var(--oa-cyan)] transition-[transform] duration-[220ms] ease-[var(--motion-ease-default)]"
                      style={{
                        transform: `scaleX(${String(breakdown.knowledgeMemoryRatio)})`,
                        transformOrigin: "left center",
                      }}
                    />
                    {/* 30% memory / 70% lorebook guaranteed floor divider tick */}
                    <div
                      aria-hidden="true"
                      title="记忆 30% / 世界书 70% 保底分界线"
                      className="pointer-events-none absolute inset-y-0 w-px bg-[var(--oa-ink-1)] opacity-55"
                      style={{ left: "30%" }}
                    />
                  </div>

                  <div className="grid grid-cols-1 gap-x-8 gap-y-2 text-oa-meta sm:grid-cols-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-[var(--oa-ink-2)]">
                        <span
                          aria-hidden="true"
                          className="size-2 rounded-full bg-[var(--oa-cyan)]"
                        />
                        长期记忆 · {String(inspector.injectedMemoryIds.length)}{" "}
                        条注入
                      </span>
                      <span className="inline-flex items-center gap-1.5 font-mono tabular-nums text-[var(--oa-ink-3)]">
                        {formatNumber(breakdown.memoryTokens)} / 保底{" "}
                        {formatNumber(breakdown.memoryFloor)}
                        {breakdown.memorySpilled ? (
                          <OaBadge tone="cyan">弹性借用</OaBadge>
                        ) : null}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-[var(--oa-ink-2)]">
                        <span
                          aria-hidden="true"
                          className="size-2 rounded-full bg-[var(--oa-gold)]"
                        />
                        世界书 · {String(inspector.triggeredLorebookIds.length)}{" "}
                        条注入
                      </span>
                      <span className="inline-flex items-center gap-1.5 font-mono tabular-nums text-[var(--oa-ink-3)]">
                        {formatNumber(breakdown.loreTokens)} / 保底{" "}
                        {formatNumber(breakdown.loreFloor)}
                        {breakdown.loreSpilled ? (
                          <OaBadge tone="gold">弹性借用</OaBadge>
                        ) : null}
                      </span>
                    </div>
                  </div>
                </div>

                {/* On-demand Lookup Token Breakdown (separate from passive 35% dual-pool) */}
                <div
                  data-testid="context-dossier-breakdown"
                  className="space-y-3 rounded-[var(--oa-r-panel)] bg-[var(--oa-fill-soft)] p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <h3 className="inline-flex items-center gap-1.5 text-oa-body font-medium text-[var(--oa-ink-1)]">
                        <BookOpen
                          className="size-3.5 text-[var(--oa-cyan)]"
                          aria-hidden="true"
                        />
                        <span>按需查阅资料配额</span>
                      </h3>
                      <p className="text-oa-meta text-[var(--oa-ink-3)]">
                        按需检索翻阅的资料独立计费，单轮上限{" "}
                        {formatNumber(ON_DEMAND_LOOKUP_CAP_TOKENS)}{" "}
                        Token，不占用被动知识双池配额。
                      </p>
                    </div>
                    <span className="font-mono text-oa-meta tabular-nums text-[var(--oa-ink-2)]">
                      {formatNumber(breakdown.lookupTokens)} /{" "}
                      {formatNumber(ON_DEMAND_LOOKUP_CAP_TOKENS)} Token
                    </span>
                  </div>

                  <div
                    role="meter"
                    aria-label="按需查阅资料配额占用"
                    aria-valuemin={0}
                    aria-valuemax={ON_DEMAND_LOOKUP_CAP_TOKENS}
                    aria-valuenow={breakdown.lookupTokens}
                    className="relative h-2 w-full overflow-hidden rounded-full bg-[var(--oa-fill)]"
                  >
                    <div
                      className="absolute inset-0 origin-left bg-[var(--oa-cyan)] transition-[transform] duration-[220ms] ease-[var(--motion-ease-default)]"
                      style={{
                        transform: `scaleX(${String(breakdown.lookupRatio)})`,
                        transformOrigin: "left center",
                      }}
                    />
                  </div>

                  {breakdown.lookupRefs.length > 0 ? (
                    <ul className="divide-y divide-[var(--oa-line-soft)] border-t border-[var(--oa-line-soft)] pt-1">
                      {breakdown.lookupRefs.map((ref) => (
                        <li
                          key={`${ref.kind}:${ref.id}`}
                          className="flex flex-wrap items-center justify-between gap-2 py-2 text-oa-meta"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <OaBadge
                              tone={
                                ref.kind === "lorebook"
                                  ? "gold"
                                  : ref.kind === "memory"
                                    ? "cyan"
                                    : "neutral"
                              }
                            >
                              {LOOKUP_REF_KIND_LABELS[ref.kind]}
                            </OaBadge>
                            <span className="truncate text-[var(--oa-ink-2)]">
                              {ref.title}
                            </span>
                          </div>
                          {ref.snippet && ref.snippet.trim().length > 0 ? (
                            <span className="max-w-full truncate text-oa-micro text-[var(--oa-ink-3)] sm:max-w-[45%]">
                              {ref.snippet}
                            </span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-oa-meta text-[var(--oa-ink-3)]">
                      {lastTurnLookupRefCount > 0
                        ? `当前静态预览未附带按需查阅片段；最近一次查阅实际引用了 ${String(lastTurnLookupRefCount)} 项查阅资料，可在对话气泡的「查阅记录」中查看。`
                        : "当前静态预览未注入按需查阅资料；启用按需检索并发送新消息后，翻阅到的设定与记忆将显示在此。"}
                    </p>
                  )}
                </div>
              </>
            )}
          </div>
        ) : null}
      </section>

      {/* Session Pinned / Muted Lorebook Preferences (character sessions only) */}
      {session && !isGeneral ? (
        <section
          aria-labelledby="context-lore-prefs-heading"
          data-testid="context-lore-prefs-section"
          className="space-y-4 border-t border-[var(--oa-line-soft)] pt-7"
        >
          <div className="space-y-1">
            <h2
              id="context-lore-prefs-heading"
              className="text-oa-lead font-semibold text-[var(--oa-ink-1)]"
            >
              本会话常驻与静音词条
            </h2>
            <p className="text-oa-meta text-[var(--oa-ink-3)]">
              仅作用于当前对话，不改动世界书原库；可在任意回复气泡的「查阅记录」中快速切换。移除操作即时生效，不影响「采样与检索」中未保存的参数草稿。
            </p>
          </div>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            {/* Pinned Column */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="inline-flex items-center gap-1.5 text-oa-ctl font-medium text-[var(--oa-ink-2)]">
                  <Pin
                    className="size-3.5 text-[var(--oa-gold)]"
                    aria-hidden="true"
                  />
                  <span>本会话常驻</span>
                </h3>
                <span className="font-mono text-oa-meta tabular-nums text-[var(--oa-ink-3)]">
                  {String(pinnedLoreIds.length)} /{" "}
                  {String(SESSION_LORE_PREF_CAP)}
                </span>
              </div>
              {pinnedLoreIds.length === 0 ? (
                <p className="border-t border-[var(--oa-line-soft)] py-4 text-oa-note text-[var(--oa-ink-3)]">
                  尚未固定任何常驻词条。
                </p>
              ) : (
                <ul className="divide-y divide-[var(--oa-line-soft)] border-y border-[var(--oa-line-soft)]">
                  {pinnedLoreIds.map((entryId) => {
                    const meta = loreEntryMetaById.get(entryId);
                    const title = meta?.title ?? "世界书词条";
                    const isEntryBusy =
                      busyLoreEntryIds?.has(entryId) ?? false;
                    const isDisabled =
                      !hasRemovePinnedHandler || isStreaming || isEntryBusy;
                    const disabledReason = isStreaming
                      ? "对话生成中，请稍后再调整"
                      : isEntryBusy
                        ? "正在保存…"
                        : undefined;
                    return (
                      <li
                        key={entryId}
                        className="flex items-center justify-between gap-3 py-2.5"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-oa-body text-[var(--oa-ink-1)]">
                            {title}
                          </p>
                          {meta?.bookName ? (
                            <p className="truncate text-oa-micro text-[var(--oa-ink-3)]">
                              {meta.bookName}
                            </p>
                          ) : null}
                        </div>
                        <ActionTooltip
                          data-testid={`remove-pinned-${entryId}`}
                          disabled={isDisabled}
                          disabledReason={disabledReason}
                          tooltip={`取消常驻「${title}」`}
                          onClick={() => {
                            onRemoveLorePref("pin", entryId);
                          }}
                          className="inline-flex shrink-0 items-center gap-1 rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] px-2.5 py-1 text-oa-micro text-[var(--oa-ink-2)] transition-[border-color,color,background-color] duration-[120ms] hover:border-[var(--oa-line-hover)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          <X className="size-3" aria-hidden="true" />
                          <span>{isEntryBusy ? "保存中…" : "移除"}</span>
                        </ActionTooltip>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {/* Muted Column */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="inline-flex items-center gap-1.5 text-oa-ctl font-medium text-[var(--oa-ink-2)]">
                  <VolumeX
                    className="size-3.5 text-[var(--oa-ink-3)]"
                    aria-hidden="true"
                  />
                  <span>本会话静音</span>
                </h3>
                <span className="font-mono text-oa-meta tabular-nums text-[var(--oa-ink-3)]">
                  {String(mutedLoreIds.length)} /{" "}
                  {String(SESSION_LORE_PREF_CAP)}
                </span>
              </div>
              {mutedLoreIds.length === 0 ? (
                <p className="border-t border-[var(--oa-line-soft)] py-4 text-oa-note text-[var(--oa-ink-3)]">
                  尚未静音任何词条。
                </p>
              ) : (
                <ul className="divide-y divide-[var(--oa-line-soft)] border-y border-[var(--oa-line-soft)]">
                  {mutedLoreIds.map((entryId) => {
                    const meta = loreEntryMetaById.get(entryId);
                    const title = meta?.title ?? "世界书词条";
                    const isEntryBusy =
                      busyLoreEntryIds?.has(entryId) ?? false;
                    const isDisabled =
                      !hasRemoveMutedHandler || isStreaming || isEntryBusy;
                    const disabledReason = isStreaming
                      ? "对话生成中，请稍后再调整"
                      : isEntryBusy
                        ? "正在保存…"
                        : undefined;
                    return (
                      <li
                        key={entryId}
                        className="flex items-center justify-between gap-3 py-2.5"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-oa-body text-[var(--oa-ink-1)]">
                            {title}
                          </p>
                          {meta?.bookName ? (
                            <p className="truncate text-oa-micro text-[var(--oa-ink-3)]">
                              {meta.bookName}
                            </p>
                          ) : null}
                        </div>
                        <ActionTooltip
                          data-testid={`remove-muted-${entryId}`}
                          disabled={isDisabled}
                          disabledReason={disabledReason}
                          tooltip={`恢复「${title}」参与检索`}
                          onClick={() => {
                            onRemoveLorePref("mute", entryId);
                          }}
                          className="inline-flex shrink-0 items-center gap-1 rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] px-2.5 py-1 text-oa-micro text-[var(--oa-ink-2)] transition-[border-color,color,background-color] duration-[120ms] hover:border-[var(--oa-line-hover)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          <X className="size-3" aria-hidden="true" />
                          <span>{isEntryBusy ? "保存中…" : "移除"}</span>
                        </ActionTooltip>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </section>
      ) : null}
    </>
  );
}
