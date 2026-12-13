import type { ToolResultSummary } from "@parallax/shared";

export type WorkbenchRecordsFilter = "all" | "saved" | "attention";
export type WorkbenchSizeTier = "docked" | "split" | "maximized";

export type WorkbenchTab =
  | {
      readonly id: "start";
      readonly kind: "start";
      readonly title: string;
    }
  | {
      readonly id: "records";
      readonly kind: "records";
      readonly title: string;
    }
  | {
      readonly id: string;
      readonly kind: "result";
      readonly executionId: string;
      readonly title: string;
      readonly resultKind?: ToolResultSummary["kind"];
      readonly sourceNodeId?: string;
    };

export interface SessionWorkbenchState {
  readonly tabs: readonly WorkbenchTab[];
  readonly activeTabId: string;
  readonly recordsFilter: WorkbenchRecordsFilter;
  readonly scrollTopByTabId: Readonly<Record<string, number>>;
}

export interface WorkbenchStoreState {
  readonly isOpen: boolean;
  readonly sizeTier: WorkbenchSizeTier;
  readonly restoreTier: "docked" | "split";
  readonly width: number;
  readonly bySession: Readonly<Record<string, SessionWorkbenchState>>;
  readonly seenResultsBySession: Readonly<Record<string, readonly string[]>>;
}

export const WORKBENCH_MIN_WIDTH = 280;
export const WORKBENCH_MAX_WIDTH = 720;
export const WORKBENCH_DEFAULT_WIDTH = 320;
export const WORKBENCH_SPLIT_WIDTH_CSS = "clamp(480px, 48vw, 920px)";

export const START_TAB: WorkbenchTab = {
  id: "start",
  kind: "start",
  title: "开始页",
};

export const RECORDS_TAB: WorkbenchTab = {
  id: "records",
  kind: "records",
  title: "记录",
};

export function makeResultTabId(executionId: string): string {
  return `result:${executionId}`;
}

export function clampWorkbenchWidth(width: number): number {
  if (!Number.isFinite(width)) {
    return WORKBENCH_DEFAULT_WIDTH;
  }
  return Math.round(
    Math.min(WORKBENCH_MAX_WIDTH, Math.max(WORKBENCH_MIN_WIDTH, width)),
  );
}

export function createDefaultSessionWorkbenchState(): SessionWorkbenchState {
  return {
    tabs: [START_TAB],
    activeTabId: START_TAB.id,
    recordsFilter: "all",
    scrollTopByTabId: {},
  };
}

export function createInitialWorkbenchState(
  initialWidth: number = WORKBENCH_DEFAULT_WIDTH,
): WorkbenchStoreState {
  return {
    isOpen: false,
    sizeTier: "docked",
    restoreTier: "docked",
    width: clampWorkbenchWidth(initialWidth),
    bySession: {},
    seenResultsBySession: {},
  };
}

export function getSessionWorkbench(
  state: WorkbenchStoreState,
  sessionId: string | null,
): SessionWorkbenchState {
  if (!sessionId) {
    return DEFAULT_EMPTY_SESSION_STATE;
  }
  return state.bySession[sessionId] ?? DEFAULT_EMPTY_SESSION_STATE;
}

const DEFAULT_EMPTY_SESSION_STATE: SessionWorkbenchState =
  createDefaultSessionWorkbenchState();

function updateSession(
  state: WorkbenchStoreState,
  sessionId: string,
  updater: (current: SessionWorkbenchState) => SessionWorkbenchState,
): WorkbenchStoreState {
  const current =
    state.bySession[sessionId] ?? createDefaultSessionWorkbenchState();
  const next = updater(current);
  if (next === current && sessionId in state.bySession) {
    return state;
  }
  return {
    ...state,
    bySession: {
      ...state.bySession,
      [sessionId]: next,
    },
  };
}

export function openStartTabState(
  state: WorkbenchStoreState,
  sessionId: string,
  options?: { readonly openPane?: boolean },
): WorkbenchStoreState {
  const updated = updateSession(state, sessionId, (cur) => {
    const hasStart = cur.tabs.some((tab) => tab.id === START_TAB.id);
    const nextTabs = hasStart ? cur.tabs : [...cur.tabs, START_TAB];
    if (hasStart && cur.activeTabId === START_TAB.id) {
      return cur;
    }
    return {
      ...cur,
      tabs: nextTabs,
      activeTabId: START_TAB.id,
    };
  });
  return options?.openPane === false
    ? updated
    : { ...updated, isOpen: true };
}

export function openRecordsTabState(
  state: WorkbenchStoreState,
  sessionId: string,
  options?: {
    readonly filter?: WorkbenchRecordsFilter;
    readonly openPane?: boolean;
  },
): WorkbenchStoreState {
  const updated = updateSession(state, sessionId, (cur) => {
    const hasRecords = cur.tabs.some((tab) => tab.id === RECORDS_TAB.id);
    const nextTabs = hasRecords ? cur.tabs : [...cur.tabs, RECORDS_TAB];
    const nextFilter = options?.filter ?? cur.recordsFilter;
    if (
      hasRecords &&
      cur.activeTabId === RECORDS_TAB.id &&
      cur.recordsFilter === nextFilter
    ) {
      return cur;
    }
    return {
      ...cur,
      tabs: nextTabs,
      activeTabId: RECORDS_TAB.id,
      recordsFilter: nextFilter,
    };
  });
  return options?.openPane === false
    ? updated
    : { ...updated, isOpen: true };
}

export interface OpenResultTabPayload {
  readonly executionId: string;
  readonly title: string;
  readonly resultKind?: ToolResultSummary["kind"];
  readonly sourceNodeId?: string;
}

export function openResultTabState(
  state: WorkbenchStoreState,
  sessionId: string,
  payload: OpenResultTabPayload,
  options?: { readonly openPane?: boolean },
): WorkbenchStoreState {
  const tabId = makeResultTabId(payload.executionId);
  const nextTab: WorkbenchTab = {
    id: tabId,
    kind: "result",
    executionId: payload.executionId,
    title: payload.title.trim() || "操作结果",
    ...(payload.resultKind ? { resultKind: payload.resultKind } : {}),
    ...(payload.sourceNodeId ? { sourceNodeId: payload.sourceNodeId } : {}),
  };

  let next = updateSession(state, sessionId, (cur) => {
    const existingIndex = cur.tabs.findIndex((tab) => tab.id === tabId);
    if (existingIndex >= 0) {
      const existing = cur.tabs[existingIndex];
      const nextTabs =
        existing &&
        existing.kind === "result" &&
        existing.title === nextTab.title &&
        existing.resultKind === nextTab.resultKind &&
        existing.sourceNodeId === nextTab.sourceNodeId
          ? cur.tabs
          : cur.tabs.map((tab, idx) => (idx === existingIndex ? nextTab : tab));
      if (nextTabs === cur.tabs && cur.activeTabId === tabId) {
        return cur;
      }
      return {
        ...cur,
        tabs: nextTabs,
        activeTabId: tabId,
      };
    }
    return {
      ...cur,
      tabs: [...cur.tabs, nextTab],
      activeTabId: tabId,
    };
  });

  next = markResultsSeenState(next, sessionId, [payload.executionId]);
  return options?.openPane === false ? next : { ...next, isOpen: true };
}

export function activateTabState(
  state: WorkbenchStoreState,
  sessionId: string,
  tabId: string,
): WorkbenchStoreState {
  return updateSession(state, sessionId, (cur) => {
    if (cur.activeTabId === tabId) {
      return cur;
    }
    if (!cur.tabs.some((tab) => tab.id === tabId)) {
      return cur;
    }
    return {
      ...cur,
      activeTabId: tabId,
    };
  });
}

export function closeTabState(
  state: WorkbenchStoreState,
  sessionId: string,
  tabId: string,
): WorkbenchStoreState {
  return updateSession(state, sessionId, (cur) => {
    const idx = cur.tabs.findIndex((tab) => tab.id === tabId);
    if (idx < 0) {
      return cur;
    }
    const remaining = cur.tabs.filter((tab) => tab.id !== tabId);
    const nextScroll = { ...cur.scrollTopByTabId };
    delete nextScroll[tabId];

    if (remaining.length === 0) {
      return {
        ...cur,
        tabs: [START_TAB],
        activeTabId: START_TAB.id,
        scrollTopByTabId: nextScroll,
      };
    }

    let nextActiveId = cur.activeTabId;
    if (cur.activeTabId === tabId) {
      const fallback = remaining[Math.min(idx, remaining.length - 1)]!;
      nextActiveId = fallback.id;
    }

    return {
      ...cur,
      tabs: remaining,
      activeTabId: nextActiveId,
      scrollTopByTabId: nextScroll,
    };
  });
}

export function setRecordsFilterState(
  state: WorkbenchStoreState,
  sessionId: string,
  filter: WorkbenchRecordsFilter,
): WorkbenchStoreState {
  return updateSession(state, sessionId, (cur) => {
    if (cur.recordsFilter === filter) {
      return cur;
    }
    return {
      ...cur,
      recordsFilter: filter,
    };
  });
}

export function saveTabScrollTopState(
  state: WorkbenchStoreState,
  sessionId: string,
  tabId: string,
  scrollTop: number,
): WorkbenchStoreState {
  const safeTop = Math.max(0, Math.round(scrollTop));
  return updateSession(state, sessionId, (cur) => {
    if (cur.scrollTopByTabId[tabId] === safeTop) {
      return cur;
    }
    return {
      ...cur,
      scrollTopByTabId: {
        ...cur.scrollTopByTabId,
        [tabId]: safeTop,
      },
    };
  });
}

export function markResultsSeenState(
  state: WorkbenchStoreState,
  sessionId: string,
  executionIds: readonly string[],
): WorkbenchStoreState {
  if (executionIds.length === 0) {
    return state;
  }
  const existing = state.seenResultsBySession[sessionId];
  const existingSet = new Set(existing ?? []);
  let changed = false;
  for (const id of executionIds) {
    if (id && !existingSet.has(id)) {
      existingSet.add(id);
      changed = true;
    }
  }
  if (!changed && existing !== undefined) {
    return state;
  }
  return {
    ...state,
    seenResultsBySession: {
      ...state.seenResultsBySession,
      [sessionId]: Array.from(existingSet),
    },
  };
}

export function clearSessionWorkbenchState(
  state: WorkbenchStoreState,
  sessionId: string,
): WorkbenchStoreState {
  if (
    !(sessionId in state.bySession) &&
    !(sessionId in state.seenResultsBySession)
  ) {
    return state;
  }
  const nextBySession = { ...state.bySession };
  delete nextBySession[sessionId];
  const nextSeen = { ...state.seenResultsBySession };
  delete nextSeen[sessionId];
  return {
    ...state,
    bySession: nextBySession,
    seenResultsBySession: nextSeen,
  };
}
