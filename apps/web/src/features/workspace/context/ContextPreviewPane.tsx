import { Collapsible } from "@base-ui/react/collapsible";
import type {
  AssistantProfile,
  PromptInspectorPayload,
} from "@parallax/shared";
import { Check, ChevronRight, Copy } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAppToast } from "../shared/AppToastProvider.tsx";
import {
  OaBadge,
  OaButton,
  copyTextWithFallback,
} from "../shared/Primitives.tsx";
import {
  type ContextBudgetBreakdown,
  type PreviewSegment,
  TIER_LABELS,
  buildPreviewSegments,
  formatNumber,
  formatSectionReason,
} from "./contextHelpers.ts";

export interface ContextPreviewPaneProps {
  readonly inspector: PromptInspectorPayload | undefined;
  readonly breakdown: ContextBudgetBreakdown | null;
  readonly assistantProfile?: AssistantProfile;
}

export function ContextPreviewPane({
  inspector,
  breakdown,
  assistantProfile = "rp",
}: ContextPreviewPaneProps) {
  const isGeneral = assistantProfile === "general";
  const toast = useAppToast();
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const previewSegments = useMemo(
    () => (inspector ? buildPreviewSegments(inspector, assistantProfile) : []),
    [assistantProfile, inspector],
  );

  const handleCopySegment = useCallback(
    async (segment: PreviewSegment) => {
      if (segment.content.length === 0) {
        toast.info(`「${segment.title}」当前为空`);
        return;
      }
      const ok = await copyTextWithFallback(segment.content);
      if (ok) {
        setCopiedId(segment.id);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopiedId(null);
        }, 1600);
        toast.success(`已复制「${segment.title}」`);
      } else {
        toast.error("复制失败，请手动选中文本复制");
      }
    },
    [toast],
  );

  return (
    <>
      {inspector && breakdown ? (
        <section
          aria-labelledby="context-hits-heading"
          data-testid="context-hit-breakdown"
          className="space-y-4"
        >
          <h2
            id="context-hits-heading"
            className="text-oa-lead font-medium text-[var(--oa-ink-1)]"
          >
            本轮命中明细
          </h2>

          <div
            className={`grid grid-cols-1 gap-6 ${isGeneral ? "" : "lg:grid-cols-2"}`}
          >
            {/* Lorebook Hits (hidden on general assistant) */}
            {!isGeneral ? (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h3 className="text-oa-ctl font-medium text-[var(--oa-ink-2)]">
                    世界书词条
                  </h3>
                  <span className="font-mono text-oa-meta tabular-nums text-[var(--oa-ink-3)]">
                    {String(inspector.triggeredLorebookIds.length)} /{" "}
                    {String(breakdown.loreSections.length)}
                  </span>
                </div>
                {breakdown.loreSections.length === 0 ? (
                  <p className="border-t border-[var(--oa-line-soft)] py-4 text-oa-note text-[var(--oa-ink-3)]">
                    本轮没有触发世界书词条。
                  </p>
                ) : (
                  <ul className="divide-y divide-[var(--oa-line-soft)] border-y border-[var(--oa-line-soft)]">
                    {breakdown.loreSections.map((sec) => {
                      const reasonLabel = formatSectionReason(sec.reason);
                      const title = sec.label.replace(/^世界书：/, "");
                      return (
                        <li
                          key={sec.id}
                          data-testid={`lore-hit-${sec.id}`}
                          className="space-y-1 py-2.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="min-w-0 truncate text-oa-body font-medium text-[var(--oa-ink-1)]">
                              {title}
                            </span>
                            <div className="flex shrink-0 items-center gap-1.5">
                              {reasonLabel ? (
                                <OaBadge tone={sec.included ? "gold" : "warn"}>
                                  {reasonLabel}
                                </OaBadge>
                              ) : null}
                              <OaBadge
                                tone={
                                  sec.truncated
                                    ? "warn"
                                    : sec.included
                                      ? "ok"
                                      : "neutral"
                                }
                              >
                                {sec.truncated
                                  ? "已截断"
                                  : sec.included
                                    ? "已注入"
                                    : "未注入"}
                              </OaBadge>
                              <span className="font-mono text-oa-meta tabular-nums text-[var(--oa-ink-3)]">
                                {formatNumber(sec.tokens)}
                              </span>
                            </div>
                          </div>
                          {sec.preview.trim().length > 0 ? (
                            <p className="line-clamp-2 text-oa-meta text-[var(--oa-ink-3)]">
                              {sec.preview}
                            </p>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            ) : null}

            {/* Memory Recalls */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-oa-ctl font-medium text-[var(--oa-ink-2)]">
                  {isGeneral ? "本会话召回记忆" : "召回记忆"}
                </h3>
                <span className="font-mono text-oa-meta tabular-nums text-[var(--oa-ink-3)]">
                  {String(inspector.injectedMemoryIds.length)} /{" "}
                  {String(breakdown.memorySections.length)}
                </span>
              </div>
              {breakdown.memorySections.length === 0 ? (
                <p className="border-t border-[var(--oa-line-soft)] py-4 text-oa-note text-[var(--oa-ink-3)]">
                  {isGeneral
                    ? "本轮未启用或未召回本会话记忆。"
                    : "本轮没有召回长期记忆。"}
                </p>
              ) : (
                <ul className="divide-y divide-[var(--oa-line-soft)] border-y border-[var(--oa-line-soft)]">
                  {breakdown.memorySections.map((sec) => {
                    const reasonLabel = formatSectionReason(sec.reason);
                    return (
                      <li
                        key={sec.id}
                        data-testid={`memory-hit-${sec.id}`}
                        className="space-y-1 py-2.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="min-w-0 truncate text-oa-body font-medium text-[var(--oa-ink-1)]">
                            {sec.label}
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {reasonLabel ? (
                              <OaBadge tone={sec.included ? "cyan" : "warn"}>
                                {reasonLabel}
                              </OaBadge>
                            ) : null}
                            <OaBadge
                              tone={
                                sec.truncated
                                  ? "warn"
                                  : sec.included
                                    ? "ok"
                                    : "neutral"
                              }
                            >
                              {sec.truncated
                                ? "已截断"
                                : sec.included
                                  ? "已注入"
                                  : "未注入"}
                            </OaBadge>
                            <span className="font-mono text-oa-meta tabular-nums text-[var(--oa-ink-3)]">
                              {formatNumber(sec.tokens)}
                            </span>
                          </div>
                        </div>
                        {sec.preview.trim().length > 0 ? (
                          <p className="line-clamp-2 text-oa-meta text-[var(--oa-ink-3)]">
                            {sec.preview}
                          </p>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>

          {breakdown.otherSections.length > 0 ? (
            <Collapsible.Root>
              <Collapsible.Trigger className="group inline-flex items-center gap-1.5 text-oa-meta text-[var(--oa-ink-3)] transition-colors duration-[120ms] hover:text-[var(--oa-ink-1)]">
                <ChevronRight
                  className="size-3.5 transition-transform duration-[140ms] group-data-[panel-open]:rotate-90"
                  aria-hidden="true"
                />
                <span>
                  查看其他编译分段（{String(breakdown.otherSections.length)} 项）
                </span>
              </Collapsible.Trigger>
              <Collapsible.Panel className="mt-2.5">
                <ul className="divide-y divide-[var(--oa-line-soft)] border-y border-[var(--oa-line-soft)]">
                  {breakdown.otherSections.map((sec) => {
                    const reasonLabel = formatSectionReason(sec.reason);
                    return (
                      <li
                        key={sec.id}
                        className="flex flex-wrap items-center justify-between gap-2 py-2 text-oa-meta"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <OaBadge tone="neutral">
                            {TIER_LABELS[sec.tier]}
                          </OaBadge>
                          <span className="truncate text-[var(--oa-ink-2)]">
                            {sec.label}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          {reasonLabel ? (
                            <span className="text-[var(--oa-warn)]">
                              {reasonLabel}
                            </span>
                          ) : null}
                          <span className="font-mono tabular-nums text-[var(--oa-ink-3)]">
                            {formatNumber(sec.tokens)} Token
                          </span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </Collapsible.Panel>
            </Collapsible.Root>
          ) : null}
        </section>
      ) : null}

      {/* Three-Segment Read-Only Safe Preview */}
      {inspector ? (
        <section
          aria-labelledby="context-preview-heading"
          data-testid="context-preview-section"
          className="space-y-3 border-t border-[var(--oa-line-soft)] pt-7"
        >
          <div className="space-y-1">
            <h2
              id="context-preview-heading"
              className="text-oa-lead font-medium text-[var(--oa-ink-1)]"
            >
              三段式编译预览
            </h2>
            <p className="text-oa-meta text-[var(--oa-ink-3)]">
              以纯文本只读方式展示当前编译结果，便于核对注入顺序与单段复制。
            </p>
          </div>

          {inspector.prefixDiagnostics ? (
            <div
              data-testid="context-prefix-diagnostics"
              className="space-y-2.5 rounded-[var(--oa-r-panel)] border border-[var(--oa-line-soft)] bg-[var(--oa-fill-soft)] p-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-oa-ctl font-medium text-[var(--oa-ink-1)]">
                  静态前缀一致性
                </span>
                <OaBadge
                  tone={
                    inspector.prefixDiagnostics.matched === true
                      ? "ok"
                      : inspector.prefixDiagnostics.matched === false
                        ? "warn"
                        : "neutral"
                  }
                >
                  {inspector.prefixDiagnostics.matched === true
                    ? "与上轮一致"
                    : inspector.prefixDiagnostics.matched === false
                      ? "较上轮有变化"
                      : "仅记录 1 轮"}
                </OaBadge>
              </div>
              <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-oa-micro text-[var(--oa-ink-3)]">
                <span className="font-mono tabular-nums">
                  当前指纹：
                  {inspector.prefixDiagnostics.latest.hash.slice(0, 12)}
                </span>
                <span className="font-mono tabular-nums">
                  上轮指纹：
                  {inspector.prefixDiagnostics.previous
                    ? inspector.prefixDiagnostics.previous.hash.slice(0, 12)
                    : "—"}
                </span>
                <span className="font-mono tabular-nums">
                  长度：
                  {formatNumber(inspector.prefixDiagnostics.latest.charLength)}{" "}
                  字
                </span>
              </div>
              {inspector.prefixDiagnostics.matched === false ? (
                <div className="space-y-1.5 border-t border-[var(--oa-line-soft)] pt-2">
                  <p className="tabular-nums text-oa-micro text-[var(--oa-warn)]">
                    {inspector.prefixDiagnostics.comparisonTruncated
                      ? "差异出现在超出对比长度上限的后段内容中。"
                      : inspector.prefixDiagnostics.firstDiffOffset !== null
                        ? `首处差异位于第 ${formatNumber(inspector.prefixDiagnostics.firstDiffOffset + 1)} 个字符。`
                        : "最近两轮前缀内容不一致。"}
                  </p>
                  {inspector.prefixDiagnostics.previousExcerpt !== null ||
                  inspector.prefixDiagnostics.latestExcerpt !== null ? (
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div className="space-y-1">
                        <span className="block text-oa-micro text-[var(--oa-ink-3)]">
                          上轮片段
                        </span>
                        <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-[var(--oa-r-ctl)] bg-[var(--oa-field)] px-2.5 py-1.5 font-mono text-oa-micro text-[var(--oa-ink-2)]">
                          {inspector.prefixDiagnostics.previousExcerpt ?? "—"}
                        </pre>
                      </div>
                      <div className="space-y-1">
                        <span className="block text-oa-micro text-[var(--oa-ink-3)]">
                          本轮片段
                        </span>
                        <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-[var(--oa-r-ctl)] bg-[var(--oa-field)] px-2.5 py-1.5 font-mono text-oa-micro text-[var(--oa-ink-2)]">
                          {inspector.prefixDiagnostics.latestExcerpt ?? "—"}
                        </pre>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="divide-y divide-[var(--oa-line-soft)] border-y border-[var(--oa-line-soft)]">
            {previewSegments.map((segment) => {
              const isCopied = copiedId === segment.id;
              const isEmpty = segment.content.trim().length === 0;
              return (
                <Collapsible.Root
                  key={`${assistantProfile}:${segment.id}`}
                  defaultOpen={segment.defaultOpen}
                  data-testid={`preview-segment-${segment.id}`}
                >
                  <div className="flex items-center justify-between gap-3 py-3">
                    <Collapsible.Trigger className="group flex min-w-0 flex-1 items-center gap-2 text-left">
                      <ChevronRight
                        className="size-4 shrink-0 text-[var(--oa-ink-3)] transition-transform duration-[140ms] group-data-[panel-open]:rotate-90 group-hover:text-[var(--oa-ink-1)]"
                        aria-hidden="true"
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-oa-body font-medium text-[var(--oa-ink-1)]">
                            {segment.title}
                          </span>
                          <span className="font-mono text-oa-micro tabular-nums text-[var(--oa-ink-3)]">
                            {isEmpty
                              ? "空"
                              : `${formatNumber(segment.content.length)} 字`}
                          </span>
                        </div>
                        <p className="truncate text-oa-meta text-[var(--oa-ink-3)]">
                          {segment.subtitle}
                        </p>
                      </div>
                    </Collapsible.Trigger>
                    <OaButton
                      variant="ghost"
                      size="sm"
                      disabled={isEmpty}
                      data-testid={`copy-preview-${segment.id}`}
                      onClick={() => {
                        void handleCopySegment(segment);
                      }}
                    >
                      {isCopied ? (
                        <>
                          <Check
                            className="size-3.5 text-[var(--oa-ok)]"
                            aria-hidden="true"
                          />
                          <span>已复制</span>
                        </>
                      ) : (
                        <>
                          <Copy className="size-3.5" aria-hidden="true" />
                          <span>复制</span>
                        </>
                      )}
                    </OaButton>
                  </div>
                  <Collapsible.Panel className="pb-3.5 pl-6">
                    {isEmpty ? (
                      <p className="text-oa-meta text-[var(--oa-ink-3)]">
                        该分段当前无内容注入。
                      </p>
                    ) : (
                      <pre className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--oa-r-card)] bg-[var(--oa-field)] p-3.5 font-mono text-oa-meta leading-relaxed text-[var(--oa-ink-2)]">
                        {segment.content}
                      </pre>
                    )}
                  </Collapsible.Panel>
                </Collapsible.Root>
              );
            })}
          </div>

          {inspector.compiledMessages.length > 0 ? (
            <Collapsible.Root>
              <Collapsible.Trigger className="group inline-flex items-center gap-1.5 text-oa-meta text-[var(--oa-ink-3)] transition-colors duration-[120ms] hover:text-[var(--oa-ink-1)]">
                <ChevronRight
                  className="size-3.5 transition-transform duration-[140ms] group-data-[panel-open]:rotate-90"
                  aria-hidden="true"
                />
                <span>
                  编译后对话消息（{String(inspector.compiledMessages.length)}{" "}
                  条）
                </span>
              </Collapsible.Trigger>
              <Collapsible.Panel className="mt-2.5 space-y-2">
                {inspector.compiledMessages.map((msg, idx) => (
                  <div
                    key={`${msg.role}-${String(idx)}`}
                    className="space-y-1 rounded-[var(--oa-r-card)] bg-[var(--oa-field)] p-3"
                  >
                    <div className="flex items-center justify-between text-oa-micro text-[var(--oa-ink-3)]">
                      <span>
                        {msg.role === "user"
                          ? "用户"
                          : isGeneral
                            ? "助手"
                            : "角色"}{" "}
                        #{String(idx + 1)}
                      </span>
                      <span className="font-mono tabular-nums">
                        {formatNumber(msg.tokens)} Token
                      </span>
                    </div>
                    <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-mono text-oa-meta leading-relaxed text-[var(--oa-ink-2)]">
                      {msg.content}
                    </pre>
                  </div>
                ))}
              </Collapsible.Panel>
            </Collapsible.Root>
          ) : null}
        </section>
      ) : null}
    </>
  );
}
