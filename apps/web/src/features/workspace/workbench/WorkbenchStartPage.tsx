import {
  PINNED_TOOL_RESULT_LIMIT,
  type ToolResultOverview,
  type ToolResultSummary,
} from "@parallax/shared";
import { Bookmark, History, Search, X } from "lucide-react";
import { type CSSProperties, useEffect, useMemo } from "react";
import { formatCalibratedRelativeTime } from "../../../lib/api.ts";
import { useImeDebouncedSearch } from "../shared/useImeGuard.ts";
import { ResultKindIcon } from "./ResultKindIcon.tsx";
import {
  TOOL_RESULT_KIND_LABELS,
  TOOL_RESULT_RETENTION_NOTICE,
  formatResultAuthoritativeMeta,
  formatResultDisplayTitle,
  formatResultShortStatus,
} from "./resultPresentation.ts";
import { useSessionToolResults } from "./useToolResults.ts";
import type {
  OpenResultTabPayload,
  WorkbenchRecordsFilter,
  WorkbenchTab,
} from "./workbenchState.ts";

export interface WorkbenchStartPageProps {
  readonly sessionId: string;
  readonly openTabs: readonly WorkbenchTab[];
  readonly overview: ToolResultOverview | null;
  readonly attentionCount: number;
  readonly isDocked: boolean;
  readonly isCompact: boolean;
  readonly isMaximized: boolean;
  readonly serverOffsetMs: number;
  readonly onActivateTab: (tabId: string) => void;
  readonly onOpenRecords: (filter: WorkbenchRecordsFilter) => void;
  readonly onOpenResult: (payload: OpenResultTabPayload) => void;
}

const EMPTY_REFERENCES: readonly ToolResultSummary[] = [];

export function WorkbenchStartPage({
  sessionId,
  openTabs,
  overview,
  attentionCount,
  isDocked,
  isCompact,
  isMaximized,
  serverOffsetMs,
  onActivateTab,
  onOpenRecords,
  onOpenResult,
}: WorkbenchStartPageProps) {
  const {
    inputValue: searchInput,
    setInputValue: setSearchInput,
    debouncedValue,
    setImmediate,
    ime,
  } = useImeDebouncedSearch("", 180);
  const debouncedQuery = debouncedValue.trim();
  const nowMs = Date.now();

  useEffect(() => {
    setImmediate("");
  }, [sessionId, setImmediate]);

  const searchQuery = useSessionToolResults(sessionId, {
    enabled: debouncedQuery.length > 0,
    q: debouncedQuery,
    limit: 20,
  });

  const recordCount = overview?.recordCount ?? 0;
  const visibleResultCount = overview?.visibleResultCount ?? 0;
  const pinnedCount = overview?.pinnedCount ?? 0;
  const effectiveAttentionCount = overview?.attentionCount ?? attentionCount;
  const recentResults = useMemo(
    () => (overview?.references ?? EMPTY_REFERENCES).slice(0, 6),
    [overview?.references],
  );

  const matchingOpenTabs = useMemo(() => {
    const needle = debouncedQuery.toLowerCase();
    if (!needle) {
      return [];
    }
    return openTabs.filter(
      (tab) =>
        tab.kind !== "start" && tab.title.toLowerCase().includes(needle),
    );
  }, [debouncedQuery, openTabs]);

  const isSearching = debouncedQuery.length > 0;

  return (
    <div
      data-testid="workbench-start-page"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <div
          className={`flex min-h-0 flex-1 flex-col overflow-y-auto ${
            isCompact
              ? "px-3 pt-3.5 pb-5"
              : isMaximized
                ? "px-5 py-10 sm:px-8"
                : "px-6 py-8"
          }`}
        >
          <div
            style={
              isMaximized
                ? ({ "--_col-w": "580px" } as CSSProperties)
                : undefined
            }
            className={
              isCompact
                ? "flex w-full flex-col gap-5"
                : isMaximized
                  ? `oa-optical-col flex flex-col gap-6 ${
                      isSearching ? "pt-2" : "my-auto pb-[8vh]"
                    }`
                  : `mx-auto flex w-full max-w-[540px] flex-col gap-6 ${
                      isSearching ? "pt-2" : "my-auto pb-[6vh]"
                    }`
            }
          >
            {/* Header & unified quiet search input */}
            <div className={isCompact ? "space-y-3" : "space-y-4"}>
              {isCompact ? null : (
                <div className="space-y-1 text-center">
                  <h2 className="text-oa-title font-medium tracking-tight text-[var(--oa-ink-1)]">
                    会话工作台
                  </h2>
                  <p className="text-oa-meta text-[var(--oa-ink-3)]">
                    查看当前会话的操作记录、结果文档与收藏资料
                  </p>
                </div>
              )}

              <div className="relative">
                <Search
                  className={`pointer-events-none absolute top-1/2 -translate-y-1/2 text-[var(--oa-ink-3)] ${
                    isCompact ? "left-2.5 size-3.5" : "left-3.5 size-4"
                  }`}
                  aria-hidden="true"
                />
                <input
                  type="text"
                  value={searchInput}
                  aria-label="搜索本会话结果、收藏资料或已打开标签"
                  data-testid="workbench-start-search-input"
                  placeholder={
                    isCompact
                      ? "搜索结果、收藏资料或标签…"
                      : "搜索本会话结果、收藏资料或已打开标签…"
                  }
                  onChange={(e) => {
                    setSearchInput(e.target.value);
                  }}
                  {...ime.compositionProps}
                  onKeyDown={(e) => {
                    if (ime.isConfirmBlocked(e)) {
                      return;
                    }
                    if (e.key === "Enter") {
                      e.preventDefault();
                      setImmediate(searchInput.trim());
                    } else if (e.key === "Escape" && searchInput.length > 0) {
                      e.preventDefault();
                      setImmediate("");
                    }
                  }}
                  className={
                    isCompact
                      ? "h-9 w-full rounded-[var(--oa-r-ctl)] border border-transparent bg-[var(--oa-fill-soft)] pr-8 pl-8 text-oa-ctl text-[var(--oa-ink-1)] placeholder:text-[var(--oa-ink-3)] transition-[border-color,background-color] duration-[140ms] hover:bg-[var(--oa-fill)] focus:border-[var(--oa-line-hover)] focus:bg-[var(--oa-fill)] focus:outline-none focus-visible:outline-none"
                      : "h-10 w-full rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] bg-[var(--oa-field)] pr-9 pl-10 text-oa-ctl text-[var(--oa-ink-1)] placeholder:text-[var(--oa-ink-3)] transition-[border-color,background-color] duration-[140ms] hover:border-[var(--oa-line-soft)] focus:border-[var(--oa-line-hover)] focus:bg-[var(--oa-field-focus)] focus:outline-none focus-visible:outline-none"
                  }
                />
                {searchInput.length > 0 ? (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    onClick={() => {
                      setImmediate("");
                    }}
                    className="absolute top-1/2 right-2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-full text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill-strong)] hover:text-[var(--oa-ink-1)]"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            </div>

            {isSearching ? (
              <div
                data-testid="workbench-start-search-results"
                className="space-y-4"
              >
                {matchingOpenTabs.length > 0 ? (
                  <section className="space-y-1">
                    <h3 className="px-2 text-oa-micro text-[var(--oa-ink-3)]">
                      已打开标签
                    </h3>
                    <ul className="divide-y divide-[var(--oa-rule)] rounded-[var(--oa-r-card)] bg-[var(--oa-fill-soft)]">
                      {matchingOpenTabs.map((tab) => (
                        <li key={tab.id}>
                          <button
                            type="button"
                            onClick={() => onActivateTab(tab.id)}
                            className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-oa-meta text-[var(--oa-ink-1)] transition-colors hover:bg-[var(--oa-fill)]"
                          >
                            <span className="truncate">{tab.title}</span>
                            <span className="shrink-0 text-oa-micro text-[var(--oa-gold)]">
                              切换标签
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}

                <section className="space-y-1">
                  <div className="flex items-center justify-between px-2 text-oa-micro text-[var(--oa-ink-3)]">
                    <span>本会话可见结果</span>
                    {searchQuery.isFetching ? <span>检索中…</span> : null}
                  </div>

                  {searchQuery.items.length > 0 ? (
                    <ul className="divide-y divide-[var(--oa-rule)] rounded-[var(--oa-r-card)] bg-[var(--oa-fill-soft)]">
                      {searchQuery.items.map((item) => {
                        const displayTitle = formatResultDisplayTitle(item);
                        const sourceMeta = formatResultAuthoritativeMeta(item);
                        return (
                        <li key={item.executionId}>
                          <button
                            type="button"
                            data-testid={`workbench-search-hit-${item.executionId}`}
                            title={sourceMeta ? `${displayTitle} · ${sourceMeta}` : displayTitle}
                            onClick={() =>
                              onOpenResult({
                                executionId: item.executionId,
                                title: displayTitle,
                                resultKind: item.kind,
                                sourceNodeId: item.sourceNodeId,
                              })
                            }
                            className="flex w-full items-center justify-between gap-2.5 px-3 py-2 text-left transition-colors hover:bg-[var(--oa-fill)]"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="text-[var(--oa-gold)]">
                                <ResultKindIcon kind={item.kind} />
                              </span>
                              <div className="min-w-0">
                                <span className="block truncate text-oa-meta text-[var(--oa-ink-1)]">
                                  {displayTitle}
                                </span>
                                {sourceMeta ? (
                                  <span className="block truncate text-oa-micro text-[var(--oa-ink-4)]">
                                    {sourceMeta}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5 text-oa-micro text-[var(--oa-ink-3)]">
                              <span
                                className={
                                  item.saved
                                    ? "text-[var(--oa-gold)]"
                                    : undefined
                                }
                              >
                                {formatResultShortStatus(item)}
                              </span>
                              <span>{TOOL_RESULT_KIND_LABELS[item.kind]}</span>
                            </div>
                          </button>
                        </li>
                        );
                      })}
                    </ul>
                  ) : !searchQuery.isFetching &&
                    matchingOpenTabs.length === 0 ? (
                    <p className="rounded-[var(--oa-r-card)] bg-[var(--oa-fill-soft)] px-3.5 py-5 text-center text-oa-meta text-[var(--oa-ink-3)]">
                      未找到包含「{debouncedQuery}」的可见结果或标签
                    </p>
                  ) : null}
                </section>
              </div>
            ) : (
              <>
                {/* Launch entries: single-column tonal rows at 320px; two-column grid when wide/maximized */}
                <section className={isCompact ? "space-y-1.5" : "space-y-2.5"}>
                  {isCompact ? (
                    <div className="px-2 pb-0.5 text-oa-meta text-[var(--oa-ink-3)]">
                      会话工作台
                    </div>
                  ) : null}
                  <div
                    className={
                      isCompact
                        ? "flex flex-col gap-1.5"
                        : "grid grid-cols-2 gap-3"
                    }
                  >
                    <button
                      type="button"
                      data-testid="workbench-launch-records"
                      onClick={() => onOpenRecords("all")}
                      className={
                        isCompact
                          ? "group flex w-full items-start gap-2.5 rounded-[var(--oa-r-card)] bg-[var(--oa-fill-soft)] px-3 py-2.5 text-left transition-[background-color] duration-[140ms] hover:bg-[var(--oa-fill)]"
                          : "group flex flex-col items-start gap-2.5 rounded-[var(--oa-r-card)] border border-transparent bg-[var(--oa-fill-soft)] p-4 text-left transition-[border-color,background-color] duration-[140ms] hover:border-[var(--oa-gold-line)] hover:bg-[var(--oa-fill)]"
                      }
                    >
                      {isCompact ? (
                        <>
                          <span className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--oa-r-ctl)] bg-[var(--oa-fill)] text-[var(--oa-ink-2)] transition-colors duration-[140ms] group-hover:text-[var(--oa-gold)]">
                            <History className="size-3.5" aria-hidden="true" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-oa-ctl font-medium text-[var(--oa-ink-1)]">
                                操作与结果记录
                              </span>
                              <div className="flex shrink-0 items-center gap-1.5">
                                {effectiveAttentionCount > 0 ? (
                                  <span
                                    data-testid="workbench-start-attention-count"
                                    className="oa-tnum text-oa-micro font-medium text-[var(--oa-warn)]"
                                  >
                                    待处理 {String(effectiveAttentionCount)}
                                  </span>
                                ) : null}
                                <span
                                  data-testid="workbench-start-record-count"
                                  className="oa-tnum text-oa-micro text-[var(--oa-ink-3)]"
                                >
                                  {String(recordCount)} 条
                                </span>
                              </div>
                            </div>
                            <p className="mt-0.5 text-oa-micro leading-[1.5] text-[var(--oa-ink-3)]">
                              浏览本会话全部操作、自动保留结果与来源定位
                            </p>
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="flex w-full items-center justify-between gap-2">
                            <span className="inline-flex size-8 items-center justify-center rounded-[var(--oa-r-ctl)] bg-[var(--oa-fill)] text-[var(--oa-ink-2)] transition-colors duration-[140ms] group-hover:text-[var(--oa-gold)]">
                              <History className="size-4" aria-hidden="true" />
                            </span>
                            <div className="flex items-center gap-2">
                              {effectiveAttentionCount > 0 ? (
                                <span
                                  data-testid="workbench-start-attention-count"
                                  className="oa-tnum text-oa-micro font-medium text-[var(--oa-warn)]"
                                >
                                  待处理 {String(effectiveAttentionCount)}
                                </span>
                              ) : null}
                              <span
                                data-testid="workbench-start-record-count"
                                className="oa-tnum text-oa-micro text-[var(--oa-ink-3)]"
                              >
                                {String(recordCount)} 条记录
                              </span>
                            </div>
                          </div>
                          <div className="space-y-0.5">
                            <div className="text-oa-ctl font-medium text-[var(--oa-ink-1)]">
                              操作与结果记录
                            </div>
                            <p className="text-oa-micro leading-[1.55] text-[var(--oa-ink-3)]">
                              浏览本会话全部操作、自动保留结果与来源定位
                            </p>
                          </div>
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      data-testid="workbench-launch-saved"
                      onClick={() => onOpenRecords("saved")}
                      className={
                        isCompact
                          ? "group flex w-full items-start gap-2.5 rounded-[var(--oa-r-card)] bg-[var(--oa-fill-soft)] px-3 py-2.5 text-left transition-[background-color] duration-[140ms] hover:bg-[var(--oa-fill)]"
                          : "group flex flex-col items-start gap-2.5 rounded-[var(--oa-r-card)] border border-transparent bg-[var(--oa-fill-soft)] p-4 text-left transition-[border-color,background-color] duration-[140ms] hover:border-[var(--oa-gold-line)] hover:bg-[var(--oa-fill)]"
                      }
                    >
                      {isCompact ? (
                        <>
                          <span className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--oa-r-ctl)] bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]">
                            <Bookmark className="size-3.5" aria-hidden="true" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-oa-ctl font-medium text-[var(--oa-ink-1)]">
                                收藏资料
                              </span>
                              <span
                                data-testid="workbench-start-pinned-count"
                                className="oa-tnum shrink-0 text-oa-micro text-[var(--oa-gold-dim)]"
                              >
                                {String(pinnedCount)} 份
                              </span>
                            </div>
                            <p className="mt-0.5 text-oa-micro leading-[1.5] text-[var(--oa-ink-3)]">
                              不随容量清理的收藏资料（上限 {String(PINNED_TOOL_RESULT_LIMIT)} 份）
                            </p>
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="flex w-full items-center justify-between">
                            <span className="inline-flex size-8 items-center justify-center rounded-[var(--oa-r-ctl)] bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]">
                              <Bookmark className="size-4" aria-hidden="true" />
                            </span>
                            <span
                              data-testid="workbench-start-pinned-count"
                              className="oa-tnum text-oa-micro text-[var(--oa-gold-dim)]"
                            >
                              {String(pinnedCount)} 份
                            </span>
                          </div>
                          <div className="space-y-0.5">
                            <div className="text-oa-ctl font-medium text-[var(--oa-ink-1)]">
                              收藏资料
                            </div>
                            <p className="text-oa-micro leading-[1.55] text-[var(--oa-ink-3)]">
                              集中查阅当前会话收藏资料，不随普通容量清理（上限 {String(PINNED_TOOL_RESULT_LIMIT)} 份）
                            </p>
                          </div>
                        </>
                      )}
                    </button>
                  </div>

                  <p
                    data-testid="workbench-retention-notice"
                    className={`text-oa-micro leading-[1.55] text-[var(--oa-ink-4)] ${
                      isCompact ? "px-2 pt-0.5" : "text-center"
                    }`}
                  >
                    {TOOL_RESULT_RETENTION_NOTICE}
                  </p>
                </section>

                {/* Quiet recent visible results list */}
                {recentResults.length > 0 ? (
                  <section className="space-y-1">
                    <div className="flex items-center justify-between px-2 pb-0.5 text-oa-meta text-[var(--oa-ink-3)]">
                      <span className="inline-flex items-baseline gap-1.5">
                        <span>近期可见结果</span>
                        {visibleResultCount > 0 ? (
                          <span
                            data-testid="workbench-start-visible-count"
                            className="oa-tnum text-oa-micro text-[var(--oa-ink-4)]"
                          >
                            共 {String(visibleResultCount)} 份
                          </span>
                        ) : null}
                      </span>
                      <button
                        type="button"
                        onClick={() => onOpenRecords("all")}
                        className="text-oa-micro transition-colors hover:text-[var(--oa-gold)]"
                      >
                        查看全部
                      </button>
                    </div>
                    <ul className="flex flex-col gap-0.5">
                      {recentResults.map((item) => {
                        const displayTitle = formatResultDisplayTitle(item);
                        const sourceMeta = formatResultAuthoritativeMeta(item);
                        return (
                        <li key={item.executionId}>
                          <button
                            type="button"
                            data-testid={`workbench-start-recent-${item.executionId}`}
                            title={sourceMeta ? `${displayTitle} · ${sourceMeta}` : displayTitle}
                            onClick={() =>
                              onOpenResult({
                                executionId: item.executionId,
                                title: displayTitle,
                                resultKind: item.kind,
                                sourceNodeId: item.sourceNodeId,
                              })
                            }
                            className="group/item flex w-full items-center justify-between gap-2.5 rounded-[var(--oa-r-ctl)] px-2 py-2 text-left transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)]"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="text-[var(--oa-gold)]">
                                <ResultKindIcon kind={item.kind} />
                              </span>
                              <div className="min-w-0">
                                <span className="block truncate text-oa-ctl text-[var(--oa-ink-2)] group-hover/item:text-[var(--oa-ink-1)]">
                                  {displayTitle}
                                </span>
                                {sourceMeta ? (
                                  <span className="block truncate text-oa-micro text-[var(--oa-ink-4)]">
                                    {sourceMeta}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5 text-oa-micro text-[var(--oa-ink-3)]">
                              <span
                                className={
                                  item.saved
                                    ? "text-[var(--oa-gold)]"
                                    : undefined
                                }
                              >
                                {formatResultShortStatus(item)}
                              </span>
                              <span className="oa-tnum">
                                {formatCalibratedRelativeTime(
                                  item.createdAtMs,
                                  nowMs,
                                  serverOffsetMs,
                                )}
                              </span>
                            </div>
                          </button>
                        </li>
                        );
                      })}
                    </ul>
                  </section>
                ) : null}
              </>
            )}
          </div>
        </div>
        <div
          aria-hidden="true"
          className={`${isDocked ? "oa-rail-bottom-fade" : "oa-dock-fade"} pointer-events-none absolute inset-x-0 bottom-0 h-4`}
        />
      </div>
    </div>
  );
}
