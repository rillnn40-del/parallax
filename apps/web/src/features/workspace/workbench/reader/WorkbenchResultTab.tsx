import { Collapsible } from "@base-ui/react/collapsible";
import { Popover } from "@base-ui/react/popover";
import type { ToolResultContent, ToolResultDetail } from "@parallax/shared";
import {
  Bookmark,
  BookmarkCheck,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Code2,
  Copy,
  Dices,
  FileText,
  FileWarning,
  ListTree,
  LocateFixed,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { formatCalibratedRelativeTime } from "../../../../lib/api.ts";
import { ActionTooltip } from "../../shared/ActionTooltip.tsx";
import { ConfirmDialog } from "../../shared/ConfirmDialog.tsx";
import {
  DelayedSkeleton,
  OaButton,
  copyTextWithFallback,
} from "../../shared/Primitives.tsx";
import { useImeGuard } from "../../shared/useImeGuard.ts";
import { formatCleanToolTitle } from "../../tools/toolPresentation.ts";
import {
  TOOL_RESULT_KIND_LABELS,
  TOOL_RESULT_UNAVAILABLE_REASONS,
  formatResultAuthoritativeMeta,
  formatResultDisplayTitle,
} from "../resultPresentation.ts";
import {
  useSessionToolResultDetail,
  useToolResultMutations,
} from "../useToolResults.ts";
import {
  extractMarkdownHeadings,
  formatPrettyJsonText,
  wrapJsonAsMarkdownFence,
} from "./docHeadings.ts";
import { DocumentReaderErrorBoundary } from "./DocumentReaderErrorBoundary.tsx";
import {
  extractReadableJsonDocument,
} from "./jsonDocument.ts";
import { splitHighlightedText } from "./findHighlight.tsx";
import { ImageZoomOverlay } from "./ImageZoomOverlay.tsx";
import { JsonCitationsList, JsonMetadataCollapsible } from "./JsonReadingExtras.tsx";
import { ProgramRunView } from "./ProgramRunView.tsx";
import { DocumentSourceView } from "./DocumentSourceView.tsx";
import { WorkspaceDiffView } from "./WorkspaceDiffView.tsx";
import { WorkspaceFileView } from "./WorkspaceFileView.tsx";

const LazyRichDocumentRenderer = lazy(
  () => import("./RichDocumentRenderer.tsx"),
);

export interface WorkbenchResultTabProps {
  readonly sessionId: string;
  readonly tabId: string;
  readonly executionId: string;
  readonly fallbackTitle: string;
  readonly isDocked: boolean;
  readonly isCompact: boolean;
  readonly isMaximized: boolean;
  readonly serverOffsetMs: number;
  readonly savedScrollTop: number;
  readonly onScrollTopChange: (tabId: string, scrollTop: number) => void;
  readonly onJumpToSourceNode: (nodeId: string) => void;
  readonly onCloseTab: (tabId: string) => void;
}

function DiceReadoutView({
  content,
  isDocked,
}: {
  readonly content: Extract<ToolResultContent, { kind: "dice" }>;
  readonly isDocked: boolean;
}) {
  const [rawOpen, setRawOpen] = useState(false);
  const { dice } = content;
  const wellSurface = isDocked ? "bg-[var(--oa-canvas)]/50" : "bg-[var(--oa-field)]";

  return (
    <div data-testid="doc-dice-view" className="space-y-4">
      <div
        className={`rounded-[var(--oa-r-card)] border border-[var(--oa-gold-line)] p-4 ${wellSurface}`}
      >
        <div className="flex items-center gap-2 text-oa-micro text-[var(--oa-gold)]">
          <Dices className="size-3.5" aria-hidden="true" />
          <span>结构化掷骰读数</span>
        </div>

        <div className="mt-2.5 font-mono text-oa-title font-semibold tracking-tight text-[var(--oa-ink-1)]">
          {dice.expression}
        </div>

        <dl className="mt-4 space-y-3 border-t border-[var(--oa-rule)] pt-3 text-oa-meta">
          <div>
            <dt className="text-oa-micro text-[var(--oa-ink-3)]">逐颗点数</dt>
            <dd
              data-testid="doc-dice-rolls"
              className="mt-1.5 flex flex-wrap gap-1.5"
            >
              {dice.rolls.map((roll, idx) => (
                <span
                  key={`${String(idx)}-${String(roll)}`}
                  className="oa-tnum inline-flex min-w-[2rem] items-center justify-center rounded-[var(--oa-r-in)] border border-[var(--oa-line-soft)] bg-[var(--oa-canvas)] px-2 py-0.5 font-mono text-oa-ctl text-[var(--oa-ink-1)]"
                >
                  {String(roll)}
                </span>
              ))}
            </dd>
          </div>

          {dice.total !== undefined ? (
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-oa-micro text-[var(--oa-ink-3)]">总计</dt>
              <dd
                data-testid="doc-dice-total"
                className="oa-tnum font-mono text-oa-lead font-semibold text-[var(--oa-gold)]"
              >
                {String(dice.total)}
              </dd>
            </div>
          ) : null}

          {dice.verdict !== undefined ? (
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-oa-micro text-[var(--oa-ink-3)]">判定</dt>
              <dd
                data-testid="doc-dice-verdict"
                className="font-medium text-[var(--oa-ink-1)]"
              >
                {dice.verdict}
              </dd>
            </div>
          ) : null}
        </dl>
      </div>

      <Collapsible.Root open={rawOpen} onOpenChange={setRawOpen}>
        <Collapsible.Trigger
          type="button"
          className="inline-flex items-center gap-1 text-oa-meta text-[var(--oa-ink-3)] transition-colors hover:text-[var(--oa-ink-1)]"
        >
          {rawOpen ? (
            <ChevronDown className="size-3.5" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3.5" aria-hidden="true" />
          )}
          <span>{rawOpen ? "收起原始返回文本" : "查看原始返回文本"}</span>
        </Collapsible.Trigger>
        <Collapsible.Panel className="mt-2">
          <pre
            className={`overflow-x-auto rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] p-3.5 font-mono text-oa-meta leading-[1.65] whitespace-pre-wrap text-[var(--oa-ink-2)] ${wellSurface}`}
          >
            {content.text}
          </pre>
        </Collapsible.Panel>
      </Collapsible.Root>
    </div>
  );
}

export function WorkbenchResultTab({
  sessionId,
  tabId,
  executionId,
  fallbackTitle,
  isDocked,
  isCompact,
  isMaximized,
  serverOffsetMs,
  savedScrollTop,
  onScrollTopChange,
  onJumpToSourceNode,
  onCloseTab,
}: WorkbenchResultTabProps) {
  const detailQuery = useSessionToolResultDetail(sessionId, executionId);
  const mutations = useToolResultMutations(sessionId);
  const ime = useImeGuard();

  const [mode, setMode] = useState<"read" | "raw">("read");
  const [findOpen, setFindOpen] = useState(false);
  const [findInput, setFindInput] = useState("");
  const [activeFindQuery, setActiveFindQuery] = useState("");
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [matchCount, setMatchCount] = useState(0);
  const [tocOpen, setTocOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [copiedRaw, setCopiedRaw] = useState(false);
  const [zoomImage, setZoomImage] = useState<{
    readonly src: string;
    readonly alt: string;
  } | null>(null);
  const nowMs = Date.now();

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentHostRef = useRef<HTMLDivElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);

  const detail: ToolResultDetail | null = detailQuery.detail;
  const isBusy = mutations.busyExecutionIds.has(executionId);

  // Restore saved scrollTop once this tab's detail has mounted.
  const restoredForKeyRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !detail) {
      restoredForKeyRef.current = null;
      setZoomImage(null);
      setConfirmDeleteOpen(false);
      return;
    }
    const key = `${sessionId}:${tabId}:${detail.executionId}`;
    if (restoredForKeyRef.current === key) {
      return;
    }
    restoredForKeyRef.current = key;
    el.scrollTop = savedScrollTop;
  }, [detail, savedScrollTop, sessionId, tabId]);

  const rawText = useMemo(() => {
    if (!detail) {
      return "";
    }
    if (
      detail.content.kind === "unavailable" ||
      detail.content.kind === "workspace_file" ||
      detail.content.kind === "workspace_diff" ||
      detail.content.kind === "program_run" ||
      detail.content.kind === "document_excerpt"
    ) {
      return detail.content.kind === "workspace_file"
        ? (detail.content.text ?? "")
        : detail.content.kind === "workspace_diff"
          ? (detail.content.diffText ?? "")
          : detail.content.kind === "program_run"
            ? (detail.content.outputText ?? "")
            : detail.content.kind === "document_excerpt"
              ? (detail.content.segments?.map((s) => s.text).join("\n\n") ?? "")
              : "";
    }
    return detail.content.text;
  }, [detail]);

  const readableJson = useMemo(() => {
    if (!detail || detail.content.kind !== "json") {
      return null;
    }
    const extracted = extractReadableJsonDocument(detail.content.text);
    return extracted.hasReadableContent ? extracted : null;
  }, [detail]);

  const markdownForReader = useMemo(() => {
    if (!detail) {
      return "";
    }
    if (detail.content.kind === "text") {
      return detail.content.text;
    }
    if (detail.content.kind === "json") {
      if (readableJson) {
        return readableJson.markdown;
      }
      const { formatted } = formatPrettyJsonText(detail.content.text);
      return wrapJsonAsMarkdownFence(formatted);
    }
    return "";
  }, [detail, readableJson]);

  const headings = useMemo(() => {
    if (!detail) {
      return [];
    }
    if (detail.content.kind === "text") {
      return extractMarkdownHeadings(detail.content.text);
    }
    if (detail.content.kind === "json" && readableJson?.markdown) {
      return extractMarkdownHeadings(readableJson.markdown);
    }
    return [];
  }, [detail, readableJson]);

  const supportsReaderToolbar =
    detail !== null &&
    (detail.content.kind === "text" || detail.content.kind === "json");

  // Re-count DOM find matches whenever query/mode/content settles.
  useEffect(() => {
    if (!activeFindQuery.trim()) {
      setMatchCount(0);
      setActiveMatchIndex(0);
      return;
    }
    const syncMatches = () => {
      const host = contentHostRef.current;
      if (!host) {
        setMatchCount(0);
        return;
      }
      const marks = host.querySelectorAll<HTMLElement>("[data-doc-find-idx]");
      setMatchCount(marks.length);
      if (marks.length > 0) {
        const clamped = Math.min(activeMatchIndex, marks.length - 1);
        if (clamped !== activeMatchIndex) {
          setActiveMatchIndex(clamped);
        }
        const target = marks[clamped];
        if (target && typeof target.scrollIntoView === "function") {
          target.scrollIntoView({ block: "center" });
        }
      }
    };
    const raf = window.requestAnimationFrame(syncMatches);
    return () => {
      window.cancelAnimationFrame(raf);
    };
  }, [activeFindQuery, activeMatchIndex, markdownForReader, mode, detail?.kind]);

  const stepMatch = useCallback(
    (delta: number) => {
      if (matchCount <= 0) {
        return;
      }
      setActiveMatchIndex((prev) => (prev + delta + matchCount) % matchCount);
    },
    [matchCount],
  );

  const handleHeadingJump = useCallback((headingId: string) => {
    setTocOpen(false);
    const host = contentHostRef.current;
    if (!host) {
      return;
    }
    const target = host.querySelector<HTMLElement>(`#${headingId}`);
    if (target && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ block: "start" });
    }
  }, []);

  const handleCopyAll = useCallback(async () => {
    if (!rawText) {
      return;
    }
    const ok = await copyTextWithFallback(rawText);
    if (ok) {
      setCopiedRaw(true);
      window.setTimeout(() => {
        setCopiedRaw(false);
      }, 1400);
    }
  }, [rawText]);

  const title = detail
    ? formatResultDisplayTitle(detail)
    : formatCleanToolTitle(fallbackTitle);
  const authoritativeToolMeta =
    detail &&
    detail.kind !== "workspace_file" &&
    detail.kind !== "workspace_diff" &&
    detail.kind !== "program_run" &&
    detail.kind !== "document_excerpt"
      ? formatResultAuthoritativeMeta(detail)
      : null;

  const handleConfirmDelete = useCallback(async () => {
    if (!detail) {
      return;
    }
    const outcome = await mutations.deleteResult(executionId, {
      title: formatResultDisplayTitle(detail),
      wasPinned: detail.saved,
    });
    setConfirmDeleteOpen(false);
    if (outcome.ok) {
      onCloseTab(tabId);
    }
  }, [detail, executionId, mutations, onCloseTab, tabId]);
  const retentionLabel = detail
    ? detail.kind === "unavailable"
      ? "未保留正文"
      : detail.kind === "workspace_file"
        ? "本机工作区按需核验"
        : detail.kind === "workspace_diff"
          ? "已提交只读差异"
        : detail.kind === "program_run"
          ? "只读运行摘要"
        : detail.kind === "document_excerpt"
          ? "文档定位只读核验"
        : detail.saved
          ? "已收藏资料"
          : null
    : null;

  const wellSurface = isDocked
    ? "bg-[var(--oa-canvas)]/50"
    : "bg-[var(--oa-field)]";

  return (
    <div
      data-testid={`workbench-result-tab-${executionId}`}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {/* Compact document header */}
      <div
        className={`shrink-0 border-b border-[var(--oa-rule)] py-3 ${
          isCompact ? "px-3.5" : isMaximized ? "px-5 sm:px-8" : "px-5"
        }`}
      >
        <div
          style={
            isMaximized
              ? ({ "--_col-w": "780px" } as CSSProperties)
              : undefined
          }
          className={isMaximized ? "oa-optical-col" : undefined}
        >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-oa-lead font-medium text-[var(--oa-ink-1)]">
              {title}
            </h2>
            {detail ? (
              <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-oa-micro text-[var(--oa-ink-3)]">
                <span>{TOOL_RESULT_KIND_LABELS[detail.kind]}</span>
                {authoritativeToolMeta ? (
                  <>
                    <span>·</span>
                    <span
                      data-testid="doc-result-tool-meta"
                      className="truncate text-[var(--oa-ink-3)]"
                    >
                      {authoritativeToolMeta}
                    </span>
                  </>
                ) : null}
                {retentionLabel ? (
                  <>
                    <span>·</span>
                    <span
                      data-testid="doc-result-retention-label"
                      className={
                        detail.saved
                          ? "font-medium text-[var(--oa-gold)]"
                          : "text-[var(--oa-ink-3)]"
                      }
                    >
                      {retentionLabel}
                    </span>
                  </>
                ) : null}
                <span>·</span>
                <span className="oa-tnum">
                  {formatCalibratedRelativeTime(
                    detail.createdAtMs,
                    nowMs,
                    serverOffsetMs,
                  )}
                </span>
              </div>
            ) : null}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-0.5">
            {detail &&
            detail.kind !== "unavailable" &&
            detail.kind !== "workspace_file" &&
            detail.kind !== "workspace_diff" &&
            detail.kind !== "program_run" &&
            detail.kind !== "document_excerpt" ? (
              detail.saved ? (
                <OaButton
                  variant="ghost"
                  size="sm"
                  disabled={isBusy}
                  data-testid="doc-unpin-result-btn"
                  onClick={() => {
                    void mutations.unpinResult(executionId, { title });
                  }}
                >
                  <BookmarkCheck
                    className="size-3.5 text-[var(--oa-gold)]"
                    aria-hidden="true"
                  />
                  <span className="text-[var(--oa-gold)]">
                    {isBusy ? "处理中…" : "取消收藏"}
                  </span>
                </OaButton>
              ) : (
                <OaButton
                  variant="ghost"
                  size="sm"
                  disabled={isBusy}
                  data-testid="doc-pin-result-btn"
                  onClick={() => {
                    void mutations.pinResult(executionId, { title });
                  }}
                >
                  <Bookmark className="size-3.5" aria-hidden="true" />
                  <span>{isBusy ? "收藏中…" : "收藏"}</span>
                </OaButton>
              )
            ) : null}

            {detail ? (
              <ActionTooltip
                tooltip="定位来源消息"
                aria-label="定位来源消息"
                data-testid="doc-jump-source-btn"
                onClick={() => onJumpToSourceNode(detail.sourceNodeId)}
                className="inline-flex h-7 items-center gap-1 rounded-[var(--oa-r-ctl)] px-2 text-oa-micro text-[var(--oa-ink-3)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-gold)]"
              >
                <LocateFixed className="size-3.5" aria-hidden="true" />
                <span>来源</span>
              </ActionTooltip>
            ) : null}

            {detail &&
            detail.kind !== "unavailable" &&
            detail.kind !== "workspace_file" &&
            detail.kind !== "workspace_diff" &&
            detail.kind !== "program_run" &&
            detail.kind !== "document_excerpt" ? (
              <ActionTooltip
                tooltip="删除该结果正文（不影响执行记录）"
                aria-label="删除结果"
                data-testid="doc-delete-result-btn"
                disabled={isBusy}
                onClick={() => setConfirmDeleteOpen(true)}
                className="inline-flex size-7 items-center justify-center rounded-[var(--oa-r-ctl)] text-[var(--oa-ink-3)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-danger-soft)] hover:text-[var(--oa-danger)] disabled:opacity-40"
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
              </ActionTooltip>
            ) : null}

            <ActionTooltip
              tooltip="重新核验最新内容"
              aria-label="刷新结果"
              data-testid="doc-refresh-result-btn"
              disabled={detailQuery.isFetching}
              onClick={() => {
                void detailQuery.refetch();
              }}
              className="inline-flex size-7 items-center justify-center rounded-[var(--oa-r-ctl)] text-[var(--oa-ink-3)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:opacity-40"
            >
              <RefreshCw
                className={`size-3.5 ${detailQuery.isFetching ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
            </ActionTooltip>
          </div>
        </div>

        {/* Single-row light reader toolbar: Read/Raw, TOC outline, in-page Find, Copy */}
        {supportsReaderToolbar ? (
          <div
            data-testid="doc-reader-toolbar"
            className="mt-2.5 flex flex-wrap items-center justify-between gap-1.5 border-t border-[var(--oa-rule)] pt-2"
          >
            <div className="flex items-center gap-1">
              <div
                role="group"
                aria-label="文档显示方式"
                className="inline-flex rounded-[var(--oa-r-ctl)] bg-[var(--oa-fill-soft)] p-0.5"
              >
                <button
                  type="button"
                  data-testid="doc-mode-read"
                  aria-pressed={mode === "read"}
                  onClick={() => setMode("read")}
                  className={`inline-flex h-6 items-center gap-1 rounded-[var(--oa-r-in)] px-2 text-oa-micro transition-[background-color,color] duration-[140ms] ${
                    mode === "read"
                      ? "bg-[var(--oa-fill)] font-medium text-[var(--oa-ink-1)]"
                      : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                  }`}
                >
                  <FileText className="size-3" aria-hidden="true" />
                  <span>阅读</span>
                </button>
                <button
                  type="button"
                  data-testid="doc-mode-raw"
                  aria-pressed={mode === "raw"}
                  onClick={() => setMode("raw")}
                  className={`inline-flex h-6 items-center gap-1 rounded-[var(--oa-r-in)] px-2 text-oa-micro transition-[background-color,color] duration-[140ms] ${
                    mode === "raw"
                      ? "bg-[var(--oa-fill)] font-medium text-[var(--oa-ink-1)]"
                      : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                  }`}
                >
                  <Code2 className="size-3" aria-hidden="true" />
                  <span>原文</span>
                </button>
              </div>

              {headings.length > 0 && mode === "read" ? (
                <Popover.Root open={tocOpen} onOpenChange={setTocOpen}>
                  <Popover.Trigger
                    data-testid="doc-toc-btn"
                    className="inline-flex h-7 items-center gap-1 rounded-[var(--oa-r-ctl)] px-2 text-oa-micro text-[var(--oa-ink-3)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                  >
                    <ListTree className="size-3.5" aria-hidden="true" />
                    <span>目录</span>
                  </Popover.Trigger>
                  <Popover.Portal>
                    <Popover.Positioner
                      side="bottom"
                      align="start"
                      sideOffset={6}
                      className="z-[var(--oa-z-popover)]"
                    >
                      <Popover.Popup
                        data-testid="doc-toc-popover"
                        className="oa-menu-popup max-h-[320px] w-[260px] overflow-y-auto rounded-[var(--oa-r-panel)] border border-[var(--oa-line)] bg-[var(--oa-lift)] p-2 shadow-[var(--oa-shadow-float)] focus:outline-none"
                      >
                        <div className="px-2 pb-1 text-oa-micro text-[var(--oa-ink-3)]">
                          文档目录 · {String(headings.length)} 节
                        </div>
                        <nav aria-label="文档目录" className="space-y-0.5">
                          {headings.map((h) => (
                            <button
                              key={h.id}
                              type="button"
                              data-testid={`doc-toc-item-${h.id}`}
                              onClick={() => handleHeadingJump(h.id)}
                              style={{
                                paddingLeft: `${String((h.level - 1) * 10 + 8)}px`,
                              }}
                              className="block w-full truncate rounded-[var(--oa-r-in)] py-1.5 pr-2 text-left text-oa-meta text-[var(--oa-ink-2)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                            >
                              {h.text}
                            </button>
                          ))}
                        </nav>
                      </Popover.Popup>
                    </Popover.Positioner>
                  </Popover.Portal>
                </Popover.Root>
              ) : null}
            </div>

            <div className="flex items-center gap-1">
              {findOpen ? (
                <div className="flex items-center gap-1 rounded-[var(--oa-r-ctl)] border border-[var(--oa-gold-line)] bg-[var(--oa-fill-soft)] px-2 py-0.5">
                  <Search
                    className="size-3 shrink-0 text-[var(--oa-ink-3)]"
                    aria-hidden="true"
                  />
                  <input
                    ref={findInputRef}
                    type="text"
                    value={findInput}
                    aria-label="页内查找"
                    data-testid="doc-find-input"
                    placeholder="页内查找…"
                    onChange={(e) => {
                      const next = e.target.value;
                      setFindInput(next);
                      if (!ime.isComposingRef.current) {
                        setActiveFindQuery(next);
                        setActiveMatchIndex(0);
                      }
                    }}
                    onCompositionStart={ime.compositionProps.onCompositionStart}
                    onCompositionEnd={(e) => {
                      ime.compositionProps.onCompositionEnd(e);
                      setActiveFindQuery(e.currentTarget.value);
                      setActiveMatchIndex(0);
                    }}
                    onKeyDown={(e) => {
                      if (ime.isConfirmBlocked(e)) {
                        return;
                      }
                      if (e.key === "Enter") {
                        e.preventDefault();
                        stepMatch(e.shiftKey ? -1 : 1);
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        setFindOpen(false);
                        setFindInput("");
                        setActiveFindQuery("");
                      }
                    }}
                    className={`${isCompact ? "w-[84px]" : "w-[120px]"} bg-transparent text-oa-micro text-[var(--oa-ink-1)] placeholder:text-[var(--oa-ink-4)] focus:outline-none`}
                  />
                  {activeFindQuery.trim().length > 0 ? (
                    <span
                      data-testid="doc-find-count"
                      className="oa-tnum text-oa-micro text-[var(--oa-ink-3)]"
                    >
                      {matchCount > 0
                        ? `${String(activeMatchIndex + 1)}/${String(matchCount)}`
                        : "0"}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    aria-label="上一处匹配"
                    data-testid="doc-find-prev"
                    disabled={matchCount === 0}
                    onClick={() => stepMatch(-1)}
                    className="inline-flex size-5 items-center justify-center rounded-[4px] text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:opacity-35"
                  >
                    <ChevronUp className="size-3" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label="下一处匹配"
                    data-testid="doc-find-next"
                    disabled={matchCount === 0}
                    onClick={() => stepMatch(1)}
                    className="inline-flex size-5 items-center justify-center rounded-[4px] text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:opacity-35"
                  >
                    <ChevronDown className="size-3" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label="关闭查找"
                    onClick={() => {
                      setFindOpen(false);
                      setFindInput("");
                      setActiveFindQuery("");
                    }}
                    className="inline-flex size-5 items-center justify-center rounded-[4px] text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                  >
                    <X className="size-3" aria-hidden="true" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  data-testid="doc-find-toggle-btn"
                  onClick={() => {
                    setFindOpen(true);
                    window.requestAnimationFrame(() => {
                      findInputRef.current?.focus();
                    });
                  }}
                  className="inline-flex h-7 items-center gap-1 rounded-[var(--oa-r-ctl)] px-2 text-oa-micro text-[var(--oa-ink-3)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                >
                  <Search className="size-3" aria-hidden="true" />
                  <span>查找</span>
                </button>
              )}

              <button
                type="button"
                data-testid="doc-copy-all-btn"
                onClick={() => {
                  void handleCopyAll();
                }}
                className="inline-flex h-7 items-center gap-1 rounded-[var(--oa-r-ctl)] px-2 text-oa-micro text-[var(--oa-ink-3)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
              >
                {copiedRaw ? (
                  <>
                    <Check
                      className="size-3 text-[var(--oa-ok)]"
                      aria-hidden="true"
                    />
                    <span className="text-[var(--oa-ok)]">已复制</span>
                  </>
                ) : (
                  <>
                    <Copy className="size-3" aria-hidden="true" />
                    <span>复制</span>
                  </>
                )}
              </button>
            </div>
          </div>
        ) : null}
        </div>
      </div>

      {/* Scrollable reading canvas */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <div
          ref={scrollRef}
          data-testid={`workbench-scroll-${tabId}`}
          onScroll={(e) => {
            if (detail) onScrollTopChange(tabId, e.currentTarget.scrollTop);
          }}
          className={`min-h-0 flex-1 overflow-y-auto ${
            isCompact ? "px-3.5 py-4" : isMaximized ? "px-5 py-6 sm:px-8" : "px-5 py-5"
          }`}
        >
          <div
            ref={contentHostRef}
            style={
              isMaximized
                ? ({ "--_col-w": "780px" } as CSSProperties)
                : undefined
            }
            className={
              isMaximized ? "oa-optical-col" : "mx-auto w-full max-w-[760px]"
            }
          >
            {(detailQuery.isPending || detailQuery.isFetching) && !detail ? (
              <div className="space-y-3 py-2">
                <DelayedSkeleton className="h-6 w-2/3" />
                <DelayedSkeleton className="h-4 w-full" />
                <DelayedSkeleton className="h-4 w-5/6" />
                <DelayedSkeleton className="h-24 w-full" />
              </div>
            ) : detailQuery.isNotFound ? (
              <div
                data-testid="doc-result-not-found"
                className={`mx-auto mt-10 max-w-[420px] space-y-3 rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] p-5 text-center ${wellSurface}`}
              >
                <FileWarning
                  className="mx-auto size-6 text-[var(--oa-ink-3)]"
                  aria-hidden="true"
                />
                <p className="text-oa-body font-medium text-[var(--oa-ink-1)]">
                  该结果已不可查看
                </p>
                <p className="text-oa-meta leading-[1.65] text-[var(--oa-ink-3)]">
                  {detailQuery.errorInfo?.message ??
                    "该结果已删除、已被清理，或来源消息不在当前分支。系统不会自动重放对应工具。"}
                </p>
                <div className="flex items-center justify-center gap-2 pt-1">
                  <OaButton
                    variant="ghost"
                    size="sm"
                    onClick={() => void detailQuery.refetch()}
                  >
                    重新核验
                  </OaButton>
                  <OaButton
                    variant="ghost"
                    size="sm"
                    onClick={() => onCloseTab(tabId)}
                  >
                    关闭标签
                  </OaButton>
                </div>
              </div>
            ) : detailQuery.isError && !detail ? (
              <div
                data-testid="doc-result-error"
                className={`mx-auto mt-10 max-w-[420px] space-y-3 rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] p-5 text-center ${wellSurface}`}
              >
                <p className="text-oa-body font-medium text-[var(--oa-ink-1)]">
                  读取结果失败
                </p>
                <p className="text-oa-meta text-[var(--oa-ink-3)]">
                  {detailQuery.errorInfo?.message ?? "请稍后重试。"}
                </p>
                <OaButton
                  variant="ghost"
                  size="sm"
                  onClick={() => void detailQuery.refetch()}
                >
                  重试
                </OaButton>
              </div>
            ) : detail ? (
              detail.content.kind === "workspace_file" ? (
                <WorkspaceFileView content={detail.content} isDocked={isDocked} />
              ) : detail.content.kind === "workspace_diff" ? (
                <WorkspaceDiffView content={detail.content} isDocked={isDocked} />
              ) : detail.content.kind === "program_run" ? (
                <ProgramRunView content={detail.content} isDocked={isDocked} />
              ) : detail.content.kind === "document_excerpt" ? (
                <DocumentSourceView content={detail.content} isDocked={isDocked} />
              ) : detail.content.kind === "dice" ? (
                <DiceReadoutView content={detail.content} isDocked={isDocked} />
              ) : detail.content.kind === "unavailable" ? (
                <div
                  data-testid="doc-result-unavailable"
                  className={`mx-auto mt-8 max-w-[440px] space-y-2.5 rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] p-5 ${wellSurface}`}
                >
                  <div className="flex items-center gap-2 text-oa-body font-medium text-[var(--oa-ink-1)]">
                    <FileWarning
                      className="size-4 text-[var(--oa-warn)]"
                      aria-hidden="true"
                    />
                    <span>
                      {TOOL_RESULT_UNAVAILABLE_REASONS[detail.content.reason].title}
                    </span>
                  </div>
                  <p className="text-oa-meta leading-[1.68] text-[var(--oa-ink-3)]">
                    {TOOL_RESULT_UNAVAILABLE_REASONS[detail.content.reason].detail}
                  </p>
                </div>
              ) : mode === "raw" ? (
                <pre
                  data-testid="doc-raw-content"
                  className={`overflow-x-auto rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] p-4 font-mono text-oa-meta leading-[1.7] whitespace-pre-wrap text-[var(--oa-ink-1)] ${wellSurface}`}
                >
                  {splitHighlightedText(
                    rawText,
                    activeFindQuery.trim(),
                    { count: 0 },
                    activeMatchIndex,
                  )}
                </pre>
              ) : (
                <div className="space-y-5">
                  {markdownForReader.length > 0 ? (
                    <DocumentReaderErrorBoundary
                      fallbackText={rawText}
                      resetKey={`${sessionId}:${executionId}:${mode}`}
                    >
                      <Suspense
                        fallback={
                          <div className="space-y-3 py-2">
                            <DelayedSkeleton className="h-5 w-1/2" />
                            <DelayedSkeleton className="h-4 w-full" />
                            <DelayedSkeleton className="h-4 w-4/5" />
                          </div>
                        }
                      >
                        <LazyRichDocumentRenderer
                          content={markdownForReader}
                          isDocked={isDocked}
                          findQuery={activeFindQuery}
                          activeMatchIndex={activeMatchIndex}
                          onOpenImageZoom={setZoomImage}
                        />
                      </Suspense>
                    </DocumentReaderErrorBoundary>
                  ) : null}
                  {readableJson && readableJson.citations.length > 0 ? (
                    <JsonCitationsList
                      citations={readableJson.citations}
                      isDocked={isDocked}
                    />
                  ) : null}
                  {readableJson && readableJson.metadata.length > 0 ? (
                    <JsonMetadataCollapsible
                      metadata={readableJson.metadata}
                      isDocked={isDocked}
                    />
                  ) : null}
                </div>
              )
            ) : null}
          </div>
        </div>
        <div
          aria-hidden="true"
          className={`${isDocked ? "oa-rail-bottom-fade" : "oa-dock-fade"} pointer-events-none absolute inset-x-0 bottom-0 h-4`}
        />
      </div>

      {detail && zoomImage ? (
        <ImageZoomOverlay
          image={zoomImage}
          onClose={() => setZoomImage(null)}
        />
      ) : null}

      <ConfirmDialog
        open={confirmDeleteOpen}
        onOpenChange={setConfirmDeleteOpen}
        title={detail?.saved ? "删除该收藏资料正文？" : "删除该结果正文？"}
        description={
          detail?.saved
            ? "删除后将永久移除该结果正文（若仅需移出收藏请使用「取消收藏」），不影响原有对话消息与执行记录。"
            : "删除后将立即移除该结果正文，不影响原有对话消息与执行记录。"
        }
        confirmLabel="确认删除"
        tone="danger"
        busy={isBusy}
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
}
