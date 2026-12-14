import type {
  SessionDetailDto,
  ToolExecution,
  ToolResultOverview,
  ToolResultSummary,
} from "@parallax/shared";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { WorkspaceView } from "../navigation.ts";
import {
  useSessionToolResultBindings,
  useSessionToolResultOverview,
} from "./useToolResults.ts";
import { useWorkbenchStore } from "./useWorkbenchStore.ts";
import {
  cancelWaapiAnimation,
  prefersReducedMotion,
  startWaapiAnimation,
} from "./workbenchMotion.ts";
import {
  WORKBENCH_SPLIT_WIDTH_CSS,
  type WorkbenchSizeTier,
} from "./workbenchState.ts";

export type WorkspaceViewportMode = "narrow" | "medium" | "compact-wide" | "wide";

function readViewportMode(): WorkspaceViewportMode {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return "wide";
  }
  if (window.matchMedia("(max-width: 900px)").matches) {
    return "narrow";
  }
  if (window.matchMedia("(max-width: 1359px)").matches) {
    return "medium";
  }
  if (window.matchMedia("(max-width: 1599px)").matches) {
    return "compact-wide";
  }
  return "wide";
}

function measureMainContentLeft(mainEl: HTMLElement): number {
  const cols = mainEl.querySelectorAll<HTMLElement>(".oa-optical-col");
  for (const col of cols) {
    const rect = col.getBoundingClientRect();
    if (rect.width > 0) {
      return rect.left;
    }
  }
  return mainEl.getBoundingClientRect().left;
}

type PendingMainFlip =
  | {
      readonly kind: "slide";
      readonly prevLeft: number;
    }
  | {
      readonly kind: "reveal-from-maximized";
    };

export interface ClosingWorkbenchSnapshot {
  readonly sessionId: string;
  readonly widthCss: string;
  readonly sizeTier: WorkbenchSizeTier;
}

export interface UseWorkspaceWorkbenchCoordinatorOptions {
  readonly resolvedSessionId: string | null;
  readonly activeSessionDetail?: SessionDetailDto | null;
  readonly activeView: WorkspaceView;
  readonly railCollapsed: boolean;
  readonly expandRail: () => void;
  readonly onJumpToSourceNode: (nodeId: string) => void;
  /**
   * Fallback execution ledger list used only when `/tool-results/overview` is
   * unavailable (e.g. legacy mock harnesses without the P4.6 overview route).
   */
  readonly fallbackExecutions: readonly ToolExecution[];
}

const EMPTY_REFERENCES: readonly ToolResultSummary[] = [];

/**
 * Coordinates the right multi-tab workbench with the workspace shell:
 * - Consumes `GET /api/sessions/:id/tool-results/overview` for authoritative
 *   session counts, chat-turn references, and unseen-result indicators.
 * - Manages responsive size tiers (`docked` / `split` / `maximized`), medium-width
 *   rail auto-collapse, and zero-flicker GPU exit snapshots.
 * - Runs synchronous pure-compositor `translate3d` FLIP transitions on `<main>`
 *   for `docked <-> split` and exiting maximize (UI Issue #9), with zero `scaleX`,
 *   zero residual inline transform, `AbortError` safety, and reduced-motion compliance.
 */
export function useWorkspaceWorkbenchCoordinator({
  resolvedSessionId,
  activeSessionDetail,
  activeView,
  railCollapsed,
  expandRail,
  onJumpToSourceNode,
  fallbackExecutions,
}: UseWorkspaceWorkbenchCoordinatorOptions) {
  const workbench = useWorkbenchStore(resolvedSessionId);
  const overviewQuery = useSessionToolResultOverview(resolvedSessionId, {
    enabled: Boolean(resolvedSessionId),
  });
  const matchingDetail =
    activeSessionDetail && activeSessionDetail.session.id === resolvedSessionId
      ? activeSessionDetail
      : null;
  const bindingsQuery = useSessionToolResultBindings(
    resolvedSessionId,
    matchingDetail?.ancestry,
    {
      enabled: Boolean(resolvedSessionId) && activeView === "chat",
      activeLeafId: matchingDetail?.session.activeLeafId ?? null,
    },
  );

  const [viewportMode, setViewportMode] = useState<WorkspaceViewportMode>(() =>
    readViewportMode(),
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const narrowMql = window.matchMedia("(max-width: 900px)");
    const mediumMql = window.matchMedia("(max-width: 1359px)");
    const compactWideMql = window.matchMedia("(max-width: 1599px)");
    const sync = () => setViewportMode(readViewportMode());
    sync();
    narrowMql.addEventListener("change", sync);
    mediumMql.addEventListener("change", sync);
    compactWideMql.addEventListener("change", sync);
    return () => {
      narrowMql.removeEventListener("change", sync);
      mediumMql.removeEventListener("change", sync);
      compactWideMql.removeEventListener("change", sync);
    };
  }, []);

  const workbenchVisible =
    activeView === "chat" && Boolean(resolvedSessionId) && workbench.isOpen;
  const isNarrowViewport = viewportMode === "narrow";
  const isMediumViewport = viewportMode === "medium";
  const isCompactWideViewport = viewportMode === "compact-wide";
  const effectiveRailCollapsed =
    railCollapsed ||
    (workbenchVisible &&
      (isMediumViewport || (isCompactWideViewport && workbench.isSplit)));
  const effectiveRightWidthCss =
    workbenchVisible && !workbench.isMaximized && !isNarrowViewport
      ? workbench.isSplit
        ? WORKBENCH_SPLIT_WIDTH_CSS
        : `${String(workbench.width)}px`
      : "0px";
  const isDesktopWorkbenchMaximized =
    workbenchVisible && workbench.isMaximized && !isNarrowViewport;

  const [closingWorkbench, setClosingWorkbench] =
    useState<ClosingWorkbenchSnapshot | null>(null);

  // Immediately clear any in-flight exit animation before paint if reopened,
  // navigated away, narrowed, or switched to another session.
  useLayoutEffect(() => {
    if (!closingWorkbench) {
      return;
    }
    if (
      workbenchVisible ||
      activeView !== "chat" ||
      isNarrowViewport ||
      !resolvedSessionId ||
      closingWorkbench.sessionId !== resolvedSessionId
    ) {
      setClosingWorkbench(null);
    }
  }, [
    activeView,
    closingWorkbench,
    isNarrowViewport,
    resolvedSessionId,
    workbenchVisible,
  ]);

  // Safety fallback cleanup when animationend cannot fire (e.g. background tab).
  useEffect(() => {
    if (!closingWorkbench) {
      return;
    }
    const timer = window.setTimeout(() => {
      setClosingWorkbench(null);
    }, 210);
    return () => {
      window.clearTimeout(timer);
    };
  }, [closingWorkbench]);

  // UI Issue #9: Main-stage synchronous GPU FLIP (`translate3d` only, zero `scaleX`).
  const mainRef = useRef<HTMLElement | null>(null);
  const mainAnimRef = useRef<Animation | null>(null);
  const pendingMainFlipRef = useRef<PendingMainFlip | null>(null);

  const captureMainFlipBeforeTierChange = useCallback(
    (target: WorkbenchSizeTier | "close") => {
      const mainEl = mainRef.current;
      if (!mainEl || isNarrowViewport || prefersReducedMotion()) {
        pendingMainFlipRef.current = null;
        return;
      }
      if (isDesktopWorkbenchMaximized && target !== "maximized") {
        pendingMainFlipRef.current = { kind: "reveal-from-maximized" };
        return;
      }
      if (
        !isDesktopWorkbenchMaximized &&
        (target === "docked" || target === "split")
      ) {
        pendingMainFlipRef.current = {
          kind: "slide",
          prevLeft: measureMainContentLeft(mainEl),
        };
        return;
      }
      pendingMainFlipRef.current = null;
    },
    [isDesktopWorkbenchMaximized, isNarrowViewport],
  );

  useLayoutEffect(() => {
    const flip = pendingMainFlipRef.current;
    pendingMainFlipRef.current = null;
    const mainEl = mainRef.current;
    if (
      !flip ||
      !mainEl ||
      isNarrowViewport ||
      isDesktopWorkbenchMaximized ||
      prefersReducedMotion() ||
      typeof mainEl.animate !== "function"
    ) {
      return;
    }
    cancelWaapiAnimation(mainAnimRef.current);
    if (flip.kind === "reveal-from-maximized") {
      mainAnimRef.current = startWaapiAnimation(
        mainEl,
        [
          { transform: "translate3d(-14px, 0, 0)", opacity: 0.72 },
          { transform: "translate3d(0, 0, 0)", opacity: 1 },
        ],
        {
          duration: 180,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        },
      );
      return;
    }
    const nextLeft = measureMainContentLeft(mainEl);
    const deltaX = Math.round(flip.prevLeft - nextLeft);
    if (Math.abs(deltaX) < 2) {
      return;
    }
    const duration = workbench.sizeTier === "split" ? 230 : 210;
    mainAnimRef.current = startWaapiAnimation(
      mainEl,
      [
        { transform: `translate3d(${String(deltaX)}px, 0, 0)` },
        { transform: "translate3d(0, 0, 0)" },
      ],
      {
        duration,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      },
    );
  }, [
    effectiveRailCollapsed,
    isDesktopWorkbenchMaximized,
    isNarrowViewport,
    workbench.sizeTier,
    workbenchVisible,
  ]);

  useLayoutEffect(
    () => () => {
      cancelWaapiAnimation(mainAnimRef.current);
      mainAnimRef.current = null;
    },
    [],
  );

  const requestCloseWorkbench = useCallback(() => {
    if (isDesktopWorkbenchMaximized) {
      captureMainFlipBeforeTierChange("close");
    }
    if (
      workbenchVisible &&
      resolvedSessionId &&
      activeView === "chat" &&
      !isNarrowViewport &&
      workbench.sizeTier !== "maximized" &&
      !prefersReducedMotion()
    ) {
      setClosingWorkbench({
        sessionId: resolvedSessionId,
        widthCss: effectiveRightWidthCss,
        sizeTier: workbench.sizeTier,
      });
    } else {
      setClosingWorkbench(null);
    }
    workbench.closeWorkbench();
  }, [
    activeView,
    captureMainFlipBeforeTierChange,
    effectiveRightWidthCss,
    isDesktopWorkbenchMaximized,
    isNarrowViewport,
    resolvedSessionId,
    workbench,
    workbenchVisible,
  ]);

  const handleToggleWorkbench = useCallback(() => {
    if (workbenchVisible) {
      requestCloseWorkbench();
      return;
    }
    setClosingWorkbench(null);
    workbench.openWorkbench();
  }, [requestCloseWorkbench, workbench, workbenchVisible]);

  const handleToggleSplit = useCallback(() => {
    captureMainFlipBeforeTierChange(workbench.isSplit ? "docked" : "split");
    workbench.toggleSplit();
  }, [captureMainFlipBeforeTierChange, workbench]);

  const handleToggleMaximize = useCallback(() => {
    captureMainFlipBeforeTierChange(
      workbench.isMaximized ? "docked" : "maximized",
    );
    workbench.toggleMaximize();
  }, [captureMainFlipBeforeTierChange, workbench]);

  const handleExpandRailClick = useCallback(() => {
    if (workbenchVisible && isMediumViewport) {
      requestCloseWorkbench();
      if (railCollapsed) {
        expandRail();
      }
      return;
    }
    if (workbenchVisible && isCompactWideViewport && workbench.isSplit) {
      captureMainFlipBeforeTierChange("docked");
      workbench.setSizeTier("docked");
      if (railCollapsed) {
        expandRail();
      }
      return;
    }
    expandRail();
  }, [
    captureMainFlipBeforeTierChange,
    expandRail,
    isCompactWideViewport,
    isMediumViewport,
    railCollapsed,
    requestCloseWorkbench,
    workbench,
    workbenchVisible,
  ]);

  const handleJumpToSourceNodeFromWorkbench = useCallback(
    (nodeId: string) => {
      if (isNarrowViewport) {
        workbench.closeWorkbench();
      } else if (workbench.isMaximized) {
        captureMainFlipBeforeTierChange("docked");
        workbench.setMaximized(false);
      }
      onJumpToSourceNode(nodeId);
    },
    [
      captureMainFlipBeforeTierChange,
      isNarrowViewport,
      onJumpToSourceNode,
      workbench,
    ],
  );

  const overview: ToolResultOverview | null = overviewQuery.overview;
  const chatReferences = overview?.references ?? EMPTY_REFERENCES;

  const initializedSeenSessionsRef = useRef<Set<string>>(new Set());
  const { markResultsSeen } = workbench;
  useEffect(() => {
    if (
      !resolvedSessionId ||
      !overviewQuery.isSuccess ||
      overviewQuery.isFetching ||
      !overview
    ) {
      return;
    }
    const ids = overview.references.map((item) => item.executionId);
    if (!initializedSeenSessionsRef.current.has(resolvedSessionId)) {
      initializedSeenSessionsRef.current.add(resolvedSessionId);
      if (ids.length > 0) {
        markResultsSeen(resolvedSessionId, ids);
      }
      return;
    }
    if (
      workbenchVisible &&
      (workbench.sessionState.activeTabId === "records" ||
        workbench.sessionState.activeTabId === "start") &&
      ids.length > 0
    ) {
      markResultsSeen(resolvedSessionId, ids);
    }
  }, [
    markResultsSeen,
    overview,
    overviewQuery.isFetching,
    overviewQuery.isSuccess,
    resolvedSessionId,
    workbench.sessionState.activeTabId,
    workbenchVisible,
  ]);

  const workbenchAttentionCount = useMemo(() => {
    if (overview) {
      return overview.attentionCount;
    }
    return fallbackExecutions.filter(
      (item) =>
        item.status === "pending_approval" || item.status === "unknown",
    ).length;
  }, [fallbackExecutions, overview]);

  const workbenchHasNewIndicator = useMemo(() => {
    if (!resolvedSessionId || chatReferences.length === 0) {
      return false;
    }
    if (!initializedSeenSessionsRef.current.has(resolvedSessionId)) {
      return false;
    }
    const seenSet = new Set(workbench.seenResultIds ?? []);
    return chatReferences.some((item) => !seenSet.has(item.executionId));
  }, [chatReferences, resolvedSessionId, workbench.seenResultIds]);

  const clearClosingWorkbench = useCallback(() => {
    setClosingWorkbench(null);
  }, []);

  return {
    workbench,
    mainRef,
    overview,
    chatReferences,
    chatBindingsByNodeId: bindingsQuery.bindingsByNodeId,
    workbenchVisible,
    isNarrowViewport,
    effectiveRailCollapsed,
    effectiveRightWidthCss,
    isDesktopWorkbenchMaximized,
    closingWorkbench,
    clearClosingWorkbench,
    workbenchAttentionCount,
    workbenchHasNewIndicator,
    handleToggleWorkbench,
    requestCloseWorkbench,
    handleToggleSplit,
    handleToggleMaximize,
    handleExpandRailClick,
    handleJumpToSourceNodeFromWorkbench,
    clearSession: workbench.clearSession,
  } as const;
}
