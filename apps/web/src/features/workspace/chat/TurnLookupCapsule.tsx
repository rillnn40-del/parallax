import { Collapsible } from "@base-ui/react/collapsible";
import {
  type CatalogTool,
  type EpistemicType,
  type RetrievedTraceItem,
} from "@parallax/shared";
import { BookOpen, ChevronRight, Pin, VolumeX } from "lucide-react";
import { useMemo, useState } from "react";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import { EclipseGlyph } from "../shared/Motifs.tsx";
import { MEMORY_EPISTEMIC_LABELS } from "../shared/copy.ts";
import { resolveToolDisplay } from "../tools/toolPresentation.ts";

const EPISTEMIC_LABELS = MEMORY_EPISTEMIC_LABELS;

function countLookupCapsuleItems(
  items: readonly RetrievedTraceItem[],
): number {
  const uniqueRefKeys = new Set<string>();
  for (const step of items) {
    for (const ref of step.refs) {
      uniqueRefKeys.add(`${ref.kind}:${ref.id}`);
    }
  }
  return uniqueRefKeys.size > 0 ? uniqueRefKeys.size : items.length;
}

function shouldShowStepQuery(step: RetrievedTraceItem): boolean {
  const q = step.query.trim();
  if (q.length === 0) {
    return false;
  }
  // Hide opaque internal record IDs when the query matches a returned ref identifier.
  if (step.refs.some((ref) => ref.id === q)) {
    return false;
  }
  if (/^(?:entry|lore|lbe|node|msg|mem)_[a-zA-Z0-9_-]+$/.test(q)) {
    return false;
  }
  return true;
}

const OUTER_QUERY_QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["「", "」"],
  ["『", "』"],
  ["“", "”"],
  ['"', '"'],
  ["'", "'"],
];

function formatStepQueryLabel(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1);
    const alreadyQuoted = OUTER_QUERY_QUOTE_PAIRS.some(
      ([open, close]) =>
        trimmed.startsWith(open) &&
        trimmed.endsWith(close) &&
        !inner.includes(close),
    );
    if (alreadyQuoted) {
      return trimmed;
    }
  }
  return `「${trimmed}」`;
}

export function TurnLookupCapsule({
  nodeId,
  items,
  isStreamingSession,
  pinnedLoreIdSet,
  mutedLoreIdSet,
  busyLoreIdSet,
  onToggleLorePin,
  onToggleLoreMute,
  onJumpToSourceNode,
  onEditMemory,
  toolCatalog,
}: {
  readonly nodeId: string;
  readonly items: readonly RetrievedTraceItem[];
  readonly isStreamingSession: boolean;
  readonly pinnedLoreIdSet?: ReadonlySet<string>;
  readonly mutedLoreIdSet?: ReadonlySet<string>;
  readonly busyLoreIdSet?: ReadonlySet<string>;
  readonly onToggleLorePin?: (entryId: string, title?: string) => void;
  readonly onToggleLoreMute?: (entryId: string, title?: string) => void;
  readonly onJumpToSourceNode?: (nodeId: string) => void;
  readonly onEditMemory?: (memoryId: string) => void;
  readonly toolCatalog?: readonly CatalogTool[];
}) {
  const [open, setOpen] = useState(false);
  const totalCount = useMemo(() => countLookupCapsuleItems(items), [items]);

  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} className="mb-2">
      <Collapsible.Trigger
        data-testid={`lookup-capsule-${nodeId}`}
        className="inline-flex items-center gap-1.5 py-0.5 text-oa-meta text-[var(--oa-ink-3)] transition-colors duration-[140ms] hover:text-[var(--oa-ink-1)]"
      >
        <ChevronRight
          aria-hidden="true"
          className={`size-3 transition-transform duration-[140ms] ${
            open ? "rotate-90" : "rotate-0"
          }`}
        />
        <BookOpen aria-hidden="true" className="size-3" />
        <span className="oa-tnum">查阅记录 · {String(totalCount)} 项</span>
      </Collapsible.Trigger>
      <Collapsible.Panel
        data-testid={`lookup-capsule-panel-${nodeId}`}
        className="oa-collapsible-panel mt-1.5 space-y-3 border-l border-[var(--oa-axis)] py-1 pl-3.5"
      >
        {items.map((step, stepIndex) => {
          const categoryLabel = resolveToolDisplay(
            step.toolName,
            toolCatalog,
          ).displayName;
          const showQuery = shouldShowStepQuery(step);
          return (
            <div
              key={`${step.toolName}-${String(step.round)}-${String(stepIndex)}`}
              className="space-y-1.5"
            >
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-oa-meta">
                <span className="font-medium text-[var(--oa-ink-2)]">
                  {categoryLabel}
                </span>
                {showQuery ? (
                  <span className="truncate text-[var(--oa-ink-3)]">
                    {formatStepQueryLabel(step.query)}
                  </span>
                ) : null}
                <span className="oa-tnum text-oa-micro text-[var(--oa-ink-3)]">
                  {step.hitCount > 0
                    ? `命中 ${String(step.hitCount)} 条`
                    : "未命中"}
                </span>
                {step.round > 1 ? (
                  <span className="oa-tnum text-oa-micro text-[var(--oa-ink-3)]">
                    · 第 {String(step.round)} 轮补查
                  </span>
                ) : null}
              </div>

              {step.nestedTools && step.nestedTools.length > 0 ? (
                <p className="oa-tnum text-oa-micro text-[var(--oa-ink-3)]">
                  {step.nestedTools
                    .map(
                      (sub) =>
                        `${resolveToolDisplay(sub.toolName, toolCatalog).displayName} ${String(sub.hitCount)}`,
                    )
                    .join(" · ")}
                </p>
              ) : null}

              {step.refs.length > 0 ? (
                <ul className="divide-y divide-[var(--oa-rule)]">
                  {step.refs.map((ref, refIndex) => {
                    if (ref.kind === "lorebook") {
                      const isPinned = pinnedLoreIdSet?.has(ref.id) ?? false;
                      const isMuted = mutedLoreIdSet?.has(ref.id) ?? false;
                      const isBusy = busyLoreIdSet?.has(ref.id) ?? false;
                      const disabled = isStreamingSession || isBusy;
                      const disabledReason = isStreamingSession
                        ? "正在生成中，请稍后再调整"
                        : "正在保存偏好…";
                      return (
                        <li
                          key={`lore-${ref.id}-${String(refIndex)}`}
                          className="flex flex-col gap-1.5 py-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5 text-oa-ctl">
                              <span className="text-oa-micro text-[var(--oa-ink-3)]">
                                世界书
                              </span>
                              <span className="truncate font-medium text-[var(--oa-ink-1)]">
                                {ref.title || "未命名词条"}
                              </span>
                            </div>
                            {ref.snippet ? (
                              <p className="line-clamp-2 text-oa-meta leading-[1.6] text-[var(--oa-ink-3)]">
                                {ref.snippet}
                              </p>
                            ) : null}
                          </div>
                          {onToggleLorePin || onToggleLoreMute ? (
                            <div className="flex shrink-0 items-center gap-1.5">
                              {onToggleLorePin ? (
                                <ActionTooltip
                                  tooltip={
                                    isPinned
                                      ? "取消本会话常驻"
                                      : "每轮优先注入（预算紧张时可能让位）"
                                  }
                                  disabled={disabled}
                                  disabledReason={disabledReason}
                                  aria-pressed={isPinned}
                                  data-testid={`lore-pin-${ref.id}`}
                                  onClick={() =>
                                    onToggleLorePin(ref.id, ref.title)
                                  }
                                  className={`inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-oa-micro transition-[background-color,border-color,color] duration-[120ms] disabled:cursor-not-allowed disabled:opacity-45 ${
                                    isPinned
                                      ? "border-[var(--oa-gold-line)] bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
                                      : "border-[var(--oa-line-soft)] text-[var(--oa-ink-3)] hover:border-[var(--oa-line)] hover:text-[var(--oa-ink-1)]"
                                  }`}
                                >
                                  <Pin className="size-3" aria-hidden="true" />
                                  <span>{isPinned ? "已常驻" : "常驻"}</span>
                                </ActionTooltip>
                              ) : null}
                              {onToggleLoreMute ? (
                                <ActionTooltip
                                  tooltip={
                                    isMuted
                                      ? "取消本会话静音"
                                      : "在本会话中屏蔽此词条"
                                  }
                                  disabled={disabled}
                                  disabledReason={disabledReason}
                                  aria-pressed={isMuted}
                                  data-testid={`lore-mute-${ref.id}`}
                                  onClick={() =>
                                    onToggleLoreMute(ref.id, ref.title)
                                  }
                                  className={`inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-oa-micro transition-[background-color,border-color,color] duration-[120ms] disabled:cursor-not-allowed disabled:opacity-45 ${
                                    isMuted
                                      ? "border-[var(--oa-line-hover)] bg-[var(--oa-fill)] text-[var(--oa-ink-1)]"
                                      : "border-[var(--oa-line-soft)] text-[var(--oa-ink-3)] hover:border-[var(--oa-line)] hover:text-[var(--oa-ink-1)]"
                                  }`}
                                >
                                  <VolumeX
                                    className="size-3"
                                    aria-hidden="true"
                                  />
                                  <span>{isMuted ? "已静音" : "静音"}</span>
                                </ActionTooltip>
                              ) : null}
                            </div>
                          ) : null}
                        </li>
                      );
                    }

                    if (ref.kind === "memory") {
                      const phase: EpistemicType = ref.epistemicType ?? "fact";
                      const sourceId = ref.sourceNodeId ?? null;
                      return (
                        <li
                          key={`mem-${ref.id}-${String(refIndex)}`}
                          className="flex flex-col gap-1.5 py-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5 text-oa-micro text-[var(--oa-ink-3)]">
                              <EclipseGlyph phase={phase} />
                              <span>相关记忆 · {EPISTEMIC_LABELS[phase]}</span>
                            </div>
                            <p className="line-clamp-2 text-oa-meta leading-[1.6] text-[var(--oa-ink-2)]">
                              {ref.snippet || ref.title}
                            </p>
                          </div>
                          {onJumpToSourceNode || onEditMemory ? (
                            <div className="flex shrink-0 items-center gap-1.5">
                              {sourceId && onJumpToSourceNode ? (
                                <button
                                  type="button"
                                  data-testid={`lookup-memory-jump-${ref.id}`}
                                  onClick={() => onJumpToSourceNode(sourceId)}
                                  className="inline-flex h-7 items-center rounded-full border border-[var(--oa-line-soft)] px-2.5 text-oa-micro text-[var(--oa-ink-3)] transition-[border-color,color] duration-[120ms] hover:border-[var(--oa-gold-line)] hover:text-[var(--oa-gold)]"
                                >
                                  查看来源
                                </button>
                              ) : null}
                              {onEditMemory ? (
                                <button
                                  type="button"
                                  data-testid={`lookup-memory-edit-${ref.id}`}
                                  onClick={() => onEditMemory(ref.id)}
                                  className="inline-flex h-7 items-center rounded-full border border-[var(--oa-line-soft)] px-2.5 text-oa-micro text-[var(--oa-ink-3)] transition-[border-color,color] duration-[120ms] hover:border-[var(--oa-line)] hover:text-[var(--oa-ink-1)]"
                                >
                                  编辑
                                </button>
                              ) : null}
                            </div>
                          ) : null}
                        </li>
                      );
                    }

                    return (
                      <li
                        key={`turn-${ref.id}-${String(refIndex)}`}
                        className="flex flex-col gap-1.5 py-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5 text-oa-micro text-[var(--oa-ink-3)]">
                            <span>早期对话</span>
                            <span className="oa-tnum text-[var(--oa-ink-2)]">
                              {ref.title}
                            </span>
                          </div>
                          {ref.snippet ? (
                            <p className="line-clamp-2 text-oa-meta leading-[1.6] text-[var(--oa-ink-3)]">
                              {ref.snippet}
                            </p>
                          ) : null}
                        </div>
                        {onJumpToSourceNode ? (
                          <div className="flex shrink-0 items-center">
                            <button
                              type="button"
                              data-testid={`lookup-turn-jump-${ref.id}`}
                              onClick={() => onJumpToSourceNode(ref.id)}
                              className="inline-flex h-7 items-center rounded-full border border-[var(--oa-line-soft)] px-2.5 text-oa-micro text-[var(--oa-ink-3)] transition-[border-color,color] duration-[120ms] hover:border-[var(--oa-gold-line)] hover:text-[var(--oa-gold)]"
                            >
                              跳至该轮
                            </button>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </div>
          );
        })}
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}
