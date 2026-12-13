import type { ToolResultOverview } from "@parallax/shared";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { StreamExecutionRecord } from "../hooks/streamExecutionState.ts";
import { WorkbenchResultTab } from "./reader/WorkbenchResultTab.tsx";
import { WorkbenchRecordsTab } from "./WorkbenchRecordsTab.tsx";
import { WorkbenchStartPage } from "./WorkbenchStartPage.tsx";
import { WorkbenchTabBar } from "./WorkbenchTabBar.tsx";
import {
  cancelWaapiAnimation,
  prefersReducedMotion,
  startWaapiAnimation,
} from "./workbenchMotion.ts";
import {
  type OpenResultTabPayload,
  type SessionWorkbenchState,
  WORKBENCH_DEFAULT_WIDTH,
  WORKBENCH_MAX_WIDTH,
  WORKBENCH_MIN_WIDTH,
  WORKBENCH_SPLIT_WIDTH_CSS,
  type WorkbenchRecordsFilter,
  type WorkbenchSizeTier,
  clampWorkbenchWidth,
} from "./workbenchState.ts";

export interface ChatWorkbenchPaneProps {
  readonly sessionId: string;
  readonly sessionState: SessionWorkbenchState;
  readonly width: number;
  readonly sizeTier: WorkbenchSizeTier;
  readonly isMaximized: boolean;
  readonly isNarrowViewport: boolean;
  readonly railCollapsed?: boolean;
  readonly isClosing?: boolean;
  readonly closingWidthCss?: string;
  readonly onExitAnimationEnd?: () => void;
  readonly overview: ToolResultOverview | null;
  readonly attentionCount: number;
  readonly serverOffsetMs: number;
  readonly busyApprovalExecutionIds?: ReadonlySet<string>;
  readonly onApproveExecution?: (
    record: StreamExecutionRecord,
  ) => void | Promise<void>;
  readonly onDenyExecution?: (
    record: StreamExecutionRecord,
  ) => void | Promise<void>;
  readonly onActivateTab: (tabId: string) => void;
  readonly onCloseTab: (tabId: string) => void;
  readonly onOpenStartTab: () => void;
  readonly onOpenRecordsTab: (filter?: WorkbenchRecordsFilter) => void;
  readonly onOpenResultTab: (payload: OpenResultTabPayload) => void;
  readonly onRecordsFilterChange: (filter: WorkbenchRecordsFilter) => void;
  readonly onScrollTopChange: (tabId: string, scrollTop: number) => void;
  readonly onWidthChange: (
    nextWidth: number,
    options?: { readonly persist?: boolean },
  ) => void;
  readonly onToggleSplit: () => void;
  readonly onToggleMaximize: () => void;
  readonly onCloseWorkbench: () => void;
  readonly onJumpToSourceNode: (nodeId: string) => void;
  readonly onOpenFullExecutions?: (executionId?: string) => void;
}

export function ChatWorkbenchPane({
  sessionId,
  sessionState,
  width,
  sizeTier,
  isMaximized,
  isNarrowViewport,
  railCollapsed = false,
  isClosing = false,
  closingWidthCss,
  onExitAnimationEnd,
  overview,
  attentionCount,
  serverOffsetMs,
  busyApprovalExecutionIds,
  onApproveExecution,
  onDenyExecution,
  onActivateTab,
  onCloseTab,
  onOpenStartTab,
  onOpenRecordsTab,
  onOpenResultTab,
  onRecordsFilterChange,
  onScrollTopChange,
  onWidthChange,
  onToggleSplit,
  onToggleMaximize,
  onCloseWorkbench,
  onJumpToSourceNode,
  onOpenFullExecutions,
}: ChatWorkbenchPaneProps) {
  const [dragging, setDragging] = useState(false);
  const asideRef = useRef<HTMLElement | null>(null);
  const activeAnimRef = useRef<Animation | null>(null);
  const enteredRef = useRef(false);
  const pendingFlipRef = useRef<{
    readonly left: number;
    readonly width: number;
    readonly tier: WorkbenchSizeTier;
  } | null>(null);
  const dragStartRef = useRef<{
    readonly pointerId: number;
    readonly startX: number;
    readonly startWidth: number;
    latestWidth: number;
  } | null>(null);

  const activeTab =
    sessionState.tabs.find((tab) => tab.id === sessionState.activeTabId) ??
    sessionState.tabs[0];

  // Play slide-in animation strictly once on initial open (never on tier switches).
  useLayoutEffect(() => {
    if (enteredRef.current) {
      return;
    }
    enteredRef.current = true;
    const el = asideRef.current;
    if (
      !el ||
      isClosing ||
      isMaximized ||
      prefersReducedMotion() ||
      typeof el.animate !== "function"
    ) {
      return;
    }
    cancelWaapiAnimation(activeAnimRef.current);
    activeAnimRef.current = startWaapiAnimation(
      el,
      [
        { transform: "translate3d(100%, 0, 0)", opacity: 0.45 },
        { transform: "translate3d(0, 0, 0)", opacity: 1 },
      ],
      {
        duration: 210,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      },
    );
  }, [isClosing, isMaximized]);

  // Cancel any in-flight WAAPI animation on unmount.
  useLayoutEffect(
    () => () => {
      cancelWaapiAnimation(activeAnimRef.current);
      activeAnimRef.current = null;
    },
    [],
  );

  const captureFlipStart = useCallback(() => {
    const el = asideRef.current;
    if (!el || isClosing || isNarrowViewport || prefersReducedMotion()) {
      pendingFlipRef.current = null;
      return;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width > 0) {
      pendingFlipRef.current = {
        left: rect.left,
        width: rect.width,
        tier: sizeTier,
      };
    }
  }, [isClosing, isNarrowViewport, sizeTier]);

  const handleToggleSplit = useCallback(() => {
    captureFlipStart();
    onToggleSplit();
  }, [captureFlipStart, onToggleSplit]);

  const handleToggleMaximize = useCallback(() => {
    captureFlipStart();
    onToggleMaximize();
  }, [captureFlipStart, onToggleMaximize]);

  // GPU FLIP sweep on docked <-> split <-> maximized without layout reflow or text stretch.
  useLayoutEffect(() => {
    const prev = pendingFlipRef.current;
    pendingFlipRef.current = null;
    const el = asideRef.current;
    if (
      !prev ||
      !el ||
      isClosing ||
      isNarrowViewport ||
      prefersReducedMotion() ||
      typeof el.animate !== "function"
    ) {
      return;
    }
    const next = el.getBoundingClientRect();
    if (next.width <= 0) {
      return;
    }
    cancelWaapiAnimation(activeAnimRef.current);
    if (next.width > prev.width + 4) {
      const deltaLeft = Math.max(0, Math.round(prev.left - next.left));
      activeAnimRef.current = startWaapiAnimation(
        el,
        [
          {
            clipPath: `inset(0 0 0 ${String(deltaLeft)}px)`,
            opacity: 0.88,
          },
          {
            clipPath: "inset(0 0 0 0px)",
            opacity: 1,
          },
        ],
        {
          duration: 230,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        },
      );
    } else if (next.width < prev.width - 4) {
      activeAnimRef.current = startWaapiAnimation(
        el,
        [
          {
            transform: "translate3d(-24px, 0, 0)",
            opacity: 0.72,
          },
          {
            transform: "translate3d(0, 0, 0)",
            opacity: 1,
          },
        ],
        {
          duration: 210,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        },
      );
    }
  }, [isClosing, isNarrowViewport, sizeTier]);

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || isMaximized || isNarrowViewport || isClosing) {
        return;
      }
      event.preventDefault();
      cancelWaapiAnimation(activeAnimRef.current);
      activeAnimRef.current = null;
      if (typeof event.currentTarget.setPointerCapture === "function") {
        event.currentTarget.setPointerCapture(event.pointerId);
      }
      const measured = asideRef.current?.getBoundingClientRect().width;
      const startWidth =
        sizeTier === "split" && measured && Number.isFinite(measured) && measured > 0
          ? Math.round(measured)
          : width;
      dragStartRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startWidth,
        latestWidth: clampWorkbenchWidth(startWidth),
      };
      setDragging(true);
    },
    [isClosing, isMaximized, isNarrowViewport, sizeTier, width],
  );

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragStartRef.current;
      if (!drag || drag.pointerId !== event.pointerId) {
        return;
      }
      const deltaX = drag.startX - event.clientX;
      const nextWidth = clampWorkbenchWidth(drag.startWidth + deltaX);
      drag.latestWidth = nextWidth;
      onWidthChange(nextWidth, { persist: false });
    },
    [onWidthChange],
  );

  const handlePointerEnd = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragStartRef.current;
      if (!drag || drag.pointerId !== event.pointerId) {
        return;
      }
      dragStartRef.current = null;
      setDragging(false);
      onWidthChange(drag.latestWidth, { persist: true });
    },
    [onWidthChange],
  );

  const handleDividerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        onWidthChange(width + 24, { persist: true });
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        onWidthChange(width - 24, { persist: true });
      }
    },
    [onWidthChange, width],
  );

  const handleDividerDoubleClick = useCallback(() => {
    onWidthChange(WORKBENCH_DEFAULT_WIDTH, { persist: true });
  }, [onWidthChange]);

  const isDocked = !isNarrowViewport && !isMaximized;
  const isCompact = isDocked && sizeTier === "docked" && width < 480;
  const showDivider = isDocked && !isClosing;

  const paneStyle =
    isClosing && closingWidthCss
      ? { width: closingWidthCss }
      : isNarrowViewport || isMaximized
        ? undefined
        : sizeTier === "split"
          ? { width: WORKBENCH_SPLIT_WIDTH_CSS }
          : { width: `${String(width)}px` };

  const paneClassName = isClosing
    ? "oa-workbench-exit pointer-events-none absolute inset-y-0 right-0 z-[var(--oa-z-sidebar)] flex min-h-0 flex-col overflow-hidden bg-[var(--oa-rail)]"
    : isNarrowViewport
      ? "fixed inset-0 z-[var(--oa-z-sidebar)] flex min-h-0 flex-col overflow-hidden bg-[var(--oa-canvas)]"
      : isMaximized
        ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--oa-canvas)]"
        : "flex min-h-0 shrink-0 flex-col overflow-hidden bg-[var(--oa-rail)]";

  return (
    <>
      {showDivider ? (
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="调整工作台宽度"
          aria-valuemin={WORKBENCH_MIN_WIDTH}
          aria-valuemax={WORKBENCH_MAX_WIDTH}
          aria-valuenow={width}
          title="拖动调整宽度，双击恢复默认"
          data-testid="workbench-resize-divider"
          data-dragging={dragging ? "true" : "false"}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
          onKeyDown={handleDividerKeyDown}
          onDoubleClick={handleDividerDoubleClick}
          className="oa-workbench-divider"
        />
      ) : null}

      <aside
        ref={asideRef}
        aria-label="右侧工作台"
        aria-hidden={isClosing || undefined}
        data-testid={
          isClosing ? "chat-workbench-pane-closing" : "chat-workbench-pane"
        }
        data-size-tier={sizeTier}
        data-maximized={isMaximized ? "true" : "false"}
        data-narrow={isNarrowViewport ? "true" : "false"}
        data-surface={isDocked ? "rail" : "canvas"}
        data-compact={isCompact ? "true" : "false"}
        onAnimationEnd={
          isClosing && onExitAnimationEnd
            ? (event) => {
                if (event.target === event.currentTarget) {
                  onExitAnimationEnd();
                }
              }
            : undefined
        }
        style={paneStyle}
        className={paneClassName}
      >
        <WorkbenchTabBar
          tabs={sessionState.tabs}
          activeTabId={activeTab?.id ?? "start"}
          sizeTier={sizeTier}
          isMaximized={isMaximized}
          isNarrowViewport={isNarrowViewport}
          isDocked={isDocked}
          railCollapsed={railCollapsed}
          onActivateTab={onActivateTab}
          onCloseTab={onCloseTab}
          onOpenStartTab={onOpenStartTab}
          onToggleSplit={handleToggleSplit}
          onToggleMaximize={handleToggleMaximize}
          onCloseWorkbench={onCloseWorkbench}
        />

        {activeTab?.kind === "records" ? (
          <WorkbenchRecordsTab
            key={`${sessionId}:records`}
            sessionId={sessionId}
            filter={sessionState.recordsFilter}
            overviewAttentionCount={overview?.attentionCount ?? null}
            isDocked={isDocked}
            isCompact={isCompact}
            isMaximized={isMaximized}
            onFilterChange={onRecordsFilterChange}
            serverOffsetMs={serverOffsetMs}
            savedScrollTop={sessionState.scrollTopByTabId["records"] ?? 0}
            onScrollTopChange={onScrollTopChange}
            busyApprovalExecutionIds={busyApprovalExecutionIds}
            onApproveExecution={onApproveExecution}
            onDenyExecution={onDenyExecution}
            onOpenResultTab={onOpenResultTab}
            onJumpToSourceNode={onJumpToSourceNode}
            onOpenFullExecutions={onOpenFullExecutions}
          />
        ) : activeTab?.kind === "result" ? (
          <WorkbenchResultTab
            key={`${sessionId}:${activeTab.id}`}
            sessionId={sessionId}
            tabId={activeTab.id}
            executionId={activeTab.executionId}
            fallbackTitle={activeTab.title}
            isDocked={isDocked}
            isCompact={isCompact}
            isMaximized={isMaximized}
            serverOffsetMs={serverOffsetMs}
            savedScrollTop={sessionState.scrollTopByTabId[activeTab.id] ?? 0}
            onScrollTopChange={onScrollTopChange}
            onJumpToSourceNode={onJumpToSourceNode}
            onCloseTab={onCloseTab}
          />
        ) : (
          <WorkbenchStartPage
            key={`${sessionId}:start`}
            sessionId={sessionId}
            openTabs={sessionState.tabs}
            overview={overview}
            attentionCount={attentionCount}
            isDocked={isDocked}
            isCompact={isCompact}
            isMaximized={isMaximized}
            serverOffsetMs={serverOffsetMs}
            onActivateTab={onActivateTab}
            onOpenRecords={(filter) => onOpenRecordsTab(filter)}
            onOpenResult={onOpenResultTab}
          />
        )}
      </aside>
    </>
  );
}
