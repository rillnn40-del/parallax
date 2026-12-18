import { useCallback, useMemo, useState } from "react";
import { workspaceStorage } from "../shared/storage.ts";
import {
  type OpenResultTabPayload,
  type WorkbenchRecordsFilter,
  type WorkbenchSizeTier,
  type WorkbenchStoreState,
  activateTabState,
  clampWorkbenchWidth,
  clearSessionWorkbenchState,
  closeTabState,
  createInitialWorkbenchState,
  getSessionWorkbench,
  markResultsSeenState,
  openRecordsTabState,
  openResultTabState,
  openStartTabState,
  saveTabScrollTopState,
  setRecordsFilterState,
} from "./workbenchState.ts";

/**
 * In-memory per-session workbench store.
 * Strictly never persists tab lists, active document IDs, or result bodies to
 * localStorage; only the non-sensitive desktop pane width preference is stored.
 */
export function useWorkbenchStore(activeSessionId: string | null) {
  const [state, setState] = useState<WorkbenchStoreState>(() =>
    createInitialWorkbenchState(workspaceStorage.readWorkbenchWidth()),
  );

  const sessionState = useMemo(
    () => getSessionWorkbench(state, activeSessionId),
    [activeSessionId, state],
  );

  const seenResultIds = useMemo(
    () =>
      activeSessionId
        ? (state.seenResultsBySession[activeSessionId] ?? null)
        : null,
    [activeSessionId, state.seenResultsBySession],
  );

  const openWorkbench = useCallback(() => {
    setState((prev) => (prev.isOpen ? prev : { ...prev, isOpen: true }));
  }, []);

  const closeWorkbench = useCallback(() => {
    setState((prev) =>
      !prev.isOpen &&
      prev.sizeTier === "docked" &&
      prev.restoreTier === "docked"
        ? prev
        : {
            ...prev,
            isOpen: false,
            sizeTier: "docked",
            restoreTier: "docked",
          },
    );
  }, []);

  const toggleSplit = useCallback(() => {
    setState((prev) => {
      if (prev.isOpen && prev.sizeTier === "split") {
        return {
          ...prev,
          sizeTier: "docked",
          restoreTier: "docked",
        };
      }
      return {
        ...prev,
        isOpen: true,
        sizeTier: "split",
        restoreTier: "split",
      };
    });
  }, []);

  const toggleMaximize = useCallback(() => {
    setState((prev) => {
      if (prev.isOpen && prev.sizeTier === "maximized") {
        return {
          ...prev,
          sizeTier: prev.restoreTier,
        };
      }
      const nextRestore: "docked" | "split" =
        prev.sizeTier === "split" ? "split" : "docked";
      return {
        ...prev,
        isOpen: true,
        sizeTier: "maximized",
        restoreTier: nextRestore,
      };
    });
  }, []);

  const setMaximized = useCallback((maximized: boolean) => {
    setState((prev) => {
      if (maximized) {
        if (prev.isOpen && prev.sizeTier === "maximized") {
          return prev;
        }
        return {
          ...prev,
          isOpen: true,
          sizeTier: "maximized",
          restoreTier: prev.sizeTier === "split" ? "split" : "docked",
        };
      }
      if (prev.sizeTier !== "maximized") {
        return prev;
      }
      return {
        ...prev,
        sizeTier: prev.restoreTier,
      };
    });
  }, []);

  const setSizeTier = useCallback((tier: WorkbenchSizeTier) => {
    setState((prev) => {
      if (prev.sizeTier === tier) {
        return prev;
      }
      if (tier === "maximized") {
        return {
          ...prev,
          isOpen: true,
          sizeTier: "maximized",
          restoreTier: prev.sizeTier === "split" ? "split" : "docked",
        };
      }
      return {
        ...prev,
        sizeTier: tier,
        restoreTier: tier,
      };
    });
  }, []);

  const setWidth = useCallback(
    (nextWidth: number, options?: { readonly persist?: boolean }) => {
      const clamped = clampWorkbenchWidth(nextWidth);
      setState((prev) =>
        prev.width === clamped &&
        prev.sizeTier === "docked" &&
        prev.restoreTier === "docked"
          ? prev
          : {
              ...prev,
              width: clamped,
              sizeTier: "docked",
              restoreTier: "docked",
            },
      );
      if (options?.persist) {
        workspaceStorage.writeWorkbenchWidth(clamped);
      }
    },
    [],
  );

  const openStartTab = useCallback(
    (sessionId?: string | null) => {
      const target = sessionId ?? activeSessionId;
      if (!target) {
        return;
      }
      setState((prev) => openStartTabState(prev, target, { openPane: true }));
    },
    [activeSessionId],
  );

  const openRecordsTab = useCallback(
    (options?: {
      readonly sessionId?: string | null;
      readonly filter?: WorkbenchRecordsFilter;
    }) => {
      const target = options?.sessionId ?? activeSessionId;
      if (!target) {
        return;
      }
      setState((prev) =>
        openRecordsTabState(prev, target, {
          filter: options?.filter,
          openPane: true,
        }),
      );
    },
    [activeSessionId],
  );

  const openResultTab = useCallback(
    (payload: OpenResultTabPayload, sessionId?: string | null) => {
      const target = sessionId ?? activeSessionId;
      if (!target) {
        return;
      }
      setState((prev) =>
        openResultTabState(prev, target, payload, { openPane: true }),
      );
    },
    [activeSessionId],
  );

  const activateTab = useCallback(
    (tabId: string) => {
      if (!activeSessionId) {
        return;
      }
      setState((prev) => activateTabState(prev, activeSessionId, tabId));
    },
    [activeSessionId],
  );

  const closeTab = useCallback(
    (tabId: string) => {
      if (!activeSessionId) {
        return;
      }
      setState((prev) => closeTabState(prev, activeSessionId, tabId));
    },
    [activeSessionId],
  );

  const setRecordsFilter = useCallback(
    (filter: WorkbenchRecordsFilter) => {
      if (!activeSessionId) {
        return;
      }
      setState((prev) => setRecordsFilterState(prev, activeSessionId, filter));
    },
    [activeSessionId],
  );

  const saveTabScrollTop = useCallback(
    (tabId: string, scrollTop: number) => {
      if (!activeSessionId) {
        return;
      }
      setState((prev) =>
        saveTabScrollTopState(prev, activeSessionId, tabId, scrollTop),
      );
    },
    [activeSessionId],
  );

  const markResultsSeen = useCallback(
    (sessionId: string, executionIds: readonly string[]) => {
      setState((prev) => markResultsSeenState(prev, sessionId, executionIds));
    },
    [],
  );

  const clearSession = useCallback((sessionId: string) => {
    setState((prev) => clearSessionWorkbenchState(prev, sessionId));
  }, []);

  return {
    isOpen: state.isOpen,
    sizeTier: state.sizeTier,
    isSplit: state.sizeTier === "split",
    isMaximized: state.sizeTier === "maximized",
    width: state.width,
    sessionState,
    seenResultIds,
    openWorkbench,
    closeWorkbench,
    toggleSplit,
    toggleMaximize,
    setMaximized,
    setSizeTier,
    setWidth,
    openStartTab,
    openRecordsTab,
    openResultTab,
    activateTab,
    closeTab,
    setRecordsFilter,
    saveTabScrollTop,
    markResultsSeen,
    clearSession,
  } as const;
}
