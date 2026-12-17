import { type MessageNodeDto } from "@parallax/shared";
import { type UIEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRestoreScroll } from "../shared/useRestoreScroll.ts";
import { LIVE_STREAM_ANCHOR_ID, type ScrubberTurnItem } from "./TurnScrubber.tsx";
import type { ChatStageProps } from "./ChatStage.tsx";

const REATTACH_BOTTOM_THRESHOLD_PX = 8;
const SHOW_SCROLL_PILL_THRESHOLD_PX = 24;

export function useChatScroll(props: ChatStageProps, ancestry: readonly MessageNodeDto[], turnCount: number) {
  const { sessionId,
    sessionDetail,
    isInitialLoading,
    streamEntry,
    flashNodeId,
    initialScrollTop,
    onScrollTopChange } = props;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrubberHostRef = useRef<HTMLDivElement | null>(null);
  const timelineColRef = useRef<HTMLDivElement | null>(null);
  const touchStartYRef = useRef<number | null>(null);
  const autoFollowRef = useRef(false);
  const programmaticScrollRef = useRef(false);
  const prevScrollTopRef = useRef(0);
  const scrollIdleTimerRef = useRef<number | null>(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [localFlashNodeId, setLocalFlashNodeId] = useState<string | null>(null);
  const localFlashTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (localFlashTimerRef.current !== null) {
        window.clearTimeout(localFlashTimerRef.current);
      }
    };
  }, []);
  const [preferLeftPopover, setPreferLeftPopover] = useState(false);
  const onScrollTopChangeRef = useRef(onScrollTopChange);
  onScrollTopChangeRef.current = onScrollTopChange;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  const setScrollTopProgrammatic = useCallback(
    (el: HTMLDivElement, top: number, smooth: boolean) => {
      const targetSessionId = sessionIdRef.current;
      programmaticScrollRef.current = true;
      prevScrollTopRef.current = top;
      const reduced =
        typeof window !== "undefined" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (smooth && !reduced && typeof el.scrollTo === "function") {
        el.scrollTo({ top, behavior: "smooth" });
      } else {
        el.scrollTop = top;
      }
      window.requestAnimationFrame(() => {
        programmaticScrollRef.current = false;
        if (scrollRef.current && sessionIdRef.current === targetSessionId) {
          prevScrollTopRef.current = scrollRef.current.scrollTop;
          onScrollTopChangeRef.current?.(scrollRef.current.scrollTop);
        }
      });
    },
    [],
  );

  const handleRestoredScroll = useCallback((appliedTop: number) => {
    autoFollowRef.current = false;
    prevScrollTopRef.current = appliedTop;
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    const distance = el.scrollHeight - appliedTop - el.clientHeight;
    setShowScrollBottom(distance > SHOW_SCROLL_PILL_THRESHOLD_PX);
  }, []);

  const hasSavedScroll = initialScrollTop !== undefined;
  const { handleScroll: reportRestorableScroll } = useRestoreScroll({
    scrollKey: sessionId ? `chat:${sessionId}` : "chat:none",
    initialScrollTop: initialScrollTop ?? 0,
    isReady: Boolean(sessionId && sessionDetail && !isInitialLoading),
    enabled: Boolean(sessionId) && hasSavedScroll && !flashNodeId,
    containerRef: scrollRef,
    onScrollTopChange,
    onRestored: handleRestoredScroll,
  });

  const scrollToBottom = useCallback(
    (smooth: boolean, enableFollow = true) => {
      const el = scrollRef.current;
      if (!el) {
        return;
      }
      autoFollowRef.current = enableFollow;
      setShowScrollBottom(false);
      setScrollTopProgrammatic(el, el.scrollHeight, smooth);
    },
    [setScrollTopProgrammatic],
  );

  const scrollNodeIntoViewIfHidden = useCallback((nodeId: string) => {
    const container = scrollRef.current;
    if (!container || container.clientHeight <= 0) {
      return;
    }
    let target: HTMLElement | null = null;
    for (const candidate of container.querySelectorAll<HTMLElement>(
      "[data-node-id]",
    )) {
      if (candidate.dataset.nodeId === nodeId) {
        target = candidate;
        break;
      }
    }
    if (!target) {
      return;
    }
    const cRect = container.getBoundingClientRect();
    const tRect = target.getBoundingClientRect();
    const completelyOutside =
      tRect.bottom <= cRect.top || tRect.top >= cRect.bottom;
    if (completelyOutside && typeof target.scrollIntoView === "function") {
      const reduced = window.matchMedia(
        "(prefers-reduced-motion: reduce)",
      ).matches;
      programmaticScrollRef.current = true;
      target.scrollIntoView({
        block: "nearest",
        behavior: reduced ? "auto" : "smooth",
      });
      window.requestAnimationFrame(() => {
        programmaticScrollRef.current = false;
        if (scrollRef.current) {
          prevScrollTopRef.current = scrollRef.current.scrollTop;
        }
      });
    }
  }, []);

  // Re-anchor bottom once when switching to an unvisited session (preserve saved offset otherwise).
  const lastSessionRef = useRef<string | null>(sessionId);
  useEffect(() => {
    if (lastSessionRef.current !== sessionId) {
      lastSessionRef.current = sessionId;
      autoFollowRef.current = false;
      setShowScrollBottom(false);
      setLocalFlashNodeId(null);
      if (localFlashTimerRef.current !== null) {
        window.clearTimeout(localFlashTimerRef.current);
        localFlashTimerRef.current = null;
      }
      if (initialScrollTop === undefined && !flashNodeId) {
        window.requestAnimationFrame(() => {
          scrollToBottom(false, false);
        });
      }
    }
  }, [flashNodeId, initialScrollTop, scrollToBottom, sessionId]);

  // Option A reading ownership: never force-scroll during generation unless the user
  // explicitly opted back into tail-follow via the pill or scrolling down to <= 8px.
  const streamTickKey = streamEntry
    ? `${streamEntry.status}:${String(streamEntry.content.length)}:${String(streamEntry.thinking.length)}`
    : "";
  useEffect(() => {
    if (flashNodeId) {
      return;
    }
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    if (autoFollowRef.current) {
      setScrollTopProgrammatic(el, el.scrollHeight, false);
      return;
    }
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distance > SHOW_SCROLL_PILL_THRESHOLD_PX) {
      setShowScrollBottom(true);
    }
  }, [ancestry.length, flashNodeId, setScrollTopProgrammatic, streamTickKey]);

  const scrolledFlashRef = useRef<string | null>(null);

  // Jump-to-source scroll & single flash highlight from Memory view.
  useEffect(() => {
    if (!flashNodeId) {
      scrolledFlashRef.current = null;
      return;
    }
    if (scrolledFlashRef.current === flashNodeId) {
      return;
    }
    const container = scrollRef.current;
    if (!container) {
      return;
    }
    let target: HTMLElement | null = null;
    for (const candidate of container.querySelectorAll<HTMLElement>(
      "[data-node-id]",
    )) {
      if (candidate.dataset.nodeId === flashNodeId) {
        target = candidate;
        break;
      }
    }
    if (!target) {
      return;
    }
    scrolledFlashRef.current = flashNodeId;
    autoFollowRef.current = false;
    const reduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    if (typeof target.scrollIntoView === "function") {
      target.scrollIntoView({
        block: "center",
        behavior: reduced ? "auto" : "smooth",
      });
    }
  }, [ancestry.length, flashNodeId]);

  const handleWheel = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
    if (event.deltaY < 0) {
      autoFollowRef.current = false;
      setShowScrollBottom(true);
    }
  }, []);

  const handleTouchStart = useCallback(
    (event: React.TouchEvent<HTMLDivElement>) => {
      touchStartYRef.current = event.touches[0]?.clientY ?? null;
    },
    [],
  );

  const handleTouchMove = useCallback(
    (event: React.TouchEvent<HTMLDivElement>) => {
      const startY = touchStartYRef.current;
      const curY = event.touches[0]?.clientY;
      if (startY !== null && curY !== undefined && curY - startY > 6) {
        autoFollowRef.current = false;
        setShowScrollBottom(true);
      }
    },
    [],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      delete el.dataset.scrolling;
    }
    return () => {
      if (scrollIdleTimerRef.current !== null) {
        window.clearTimeout(scrollIdleTimerRef.current);
        scrollIdleTimerRef.current = null;
      }
      if (scrollRef.current) {
        delete scrollRef.current.dataset.scrolling;
      }
    };
  }, [sessionId]);

  const handleScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      const el = scrollRef.current;
      if (!el) {
        return;
      }
      const currentTop = el.scrollTop;
      const prevTop = prevScrollTopRef.current;
      prevScrollTopRef.current = currentTop;
      if (programmaticScrollRef.current) {
        return;
      }
      el.dataset.scrolling = "true";
      if (scrollIdleTimerRef.current !== null) {
        window.clearTimeout(scrollIdleTimerRef.current);
      }
      scrollIdleTimerRef.current = window.setTimeout(() => {
        scrollIdleTimerRef.current = null;
        delete el.dataset.scrolling;
      }, 850);
      reportRestorableScroll(event);
      const distance = el.scrollHeight - currentTop - el.clientHeight;
      if (currentTop < prevTop) {
        const wasFollowing = autoFollowRef.current;
        autoFollowRef.current = false;
        if (wasFollowing || distance > SHOW_SCROLL_PILL_THRESHOLD_PX) {
          setShowScrollBottom(true);
        }
        return;
      }
      if (currentTop > prevTop && distance <= REATTACH_BOTTOM_THRESHOLD_PX) {
        autoFollowRef.current = true;
        setShowScrollBottom(false);
      } else if (
        distance > SHOW_SCROLL_PILL_THRESHOLD_PX &&
        !autoFollowRef.current
      ) {
        setShowScrollBottom(true);
      }
    },
    [reportRestorableScroll],
  );

  const handleJumpToScrubberTurn = useCallback(
    (turn: ScrubberTurnItem) => {
      autoFollowRef.current = false;
      if (turn.anchorNodeId === LIVE_STREAM_ANCHOR_ID) {
        scrollToBottom(true, false);
        return;
      }
      const container = scrollRef.current;
      if (!container) {
        return;
      }
      let target: HTMLElement | null = null;
      for (const candidate of container.querySelectorAll<HTMLElement>(
        "[data-node-id]",
      )) {
        if (candidate.dataset.nodeId === turn.anchorNodeId) {
          target = candidate;
          break;
        }
      }
      if (!target) {
        return;
      }
      const isLastTurn = turn.turnIndex >= turnCount;
      if (!isLastTurn) {
        setShowScrollBottom(true);
      }
      const reduced = window.matchMedia(
        "(prefers-reduced-motion: reduce)",
      ).matches;
      programmaticScrollRef.current = true;
      if (typeof target.scrollIntoView === "function") {
        target.scrollIntoView({
          block: "center",
          behavior: reduced ? "auto" : "smooth",
        });
      }
      window.requestAnimationFrame(() => {
        programmaticScrollRef.current = false;
        if (scrollRef.current) {
          prevScrollTopRef.current = scrollRef.current.scrollTop;
        }
      });

      if (localFlashTimerRef.current !== null) {
        window.clearTimeout(localFlashTimerRef.current);
      }
      setLocalFlashNodeId(null);
      window.requestAnimationFrame(() => {
        setLocalFlashNodeId(turn.anchorNodeId);
        localFlashTimerRef.current = window.setTimeout(() => {
          setLocalFlashNodeId(null);
          localFlashTimerRef.current = null;
        }, 1250);
      });
    },
    [scrollToBottom, turnCount],
  );

  // Keep the 28px TurnScrubber strip pixel-aligned over the timeline column's single meridian spine.
  useLayoutEffect(() => {
    const host = scrubberHostRef.current;
    const col = timelineColRef.current;
    if (!host || !col) {
      return;
    }
    const syncMeridianLeft = () => {
      const hRect = host.getBoundingClientRect();
      const cRect = col.getBoundingClientRect();
      if (hRect.width > 0 && cRect.width > 0) {
        const offset = Math.max(0, Math.round(cRect.left - hRect.left));
        host.style.setProperty("--oa-meridian-left", `${String(offset)}px`);
        const fitsLeft = offset >= 268;
        setPreferLeftPopover((prev) => (prev === fitsLeft ? prev : fitsLeft));
      }
    };
    syncMeridianLeft();
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(syncMeridianLeft)
        : null;
    ro?.observe(host);
    ro?.observe(col);
    window.addEventListener("resize", syncMeridianLeft);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", syncMeridianLeft);
    };
  }, [sessionId]);


  return {
    scrollRef,
    scrubberHostRef,
    timelineColRef,
    autoFollowRef,
    localFlashNodeId,
    showScrollBottom,
    setShowScrollBottom,
    preferLeftPopover,
    setScrollTopProgrammatic,
    scrollNodeIntoViewIfHidden,
    scrollToBottom,
    handleWheel,
    handleTouchStart,
    handleTouchMove,
    handleScroll,
    handleJumpToScrubberTurn,
  };
}
