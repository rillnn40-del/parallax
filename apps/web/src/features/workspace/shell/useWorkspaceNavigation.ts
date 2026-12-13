import type {
  AssistantProfile,
  BootstrapResponse,
  SessionSummaryDto,
} from "@parallax/shared";
import { useQueryClient } from "@tanstack/react-query";
import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { queryKeys } from "../../../lib/queryKeys.ts";
import {
  type RailTab,
  type StudioNavKey,
  type WorkspaceSearch,
  type WorkspaceView,
  buildWorkspaceSearch,
  getRailTabForView,
  isSameWorkspaceSearch,
  parseWorkspaceSearch,
} from "../navigation.ts";
import { workspaceStorage } from "../shared/storage.ts";

export interface UseWorkspaceNavigationOptions {
  readonly initialFlashNodeId?: string | null;
}

export function useWorkspaceNavigation({
  initialFlashNodeId = null,
}: UseWorkspaceNavigationOptions = {}) {
  const rawSearch = useSearch({ from: "/app" });
  const search = useMemo(
    () => parseWorkspaceSearch(rawSearch as Readonly<Record<string, unknown>>),
    [rawSearch],
  );
  const navigate = useNavigate({ from: "/app" });

  const [railTab, setRailTab] = useState<RailTab>(() =>
    getRailTabForView(search.view),
  );
  const [railCollapsed, setRailCollapsed] = useState<boolean>(() =>
    workspaceStorage.readRailCollapsed(),
  );
  const [mobileRailOpen, setMobileRailOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [pinnedSessionIds, setPinnedSessionIds] = useState<string[]>(() =>
    workspaceStorage.readPinnedSessions(),
  );
  const [collapsedCharIds, setCollapsedCharIds] = useState<string[]>(() =>
    workspaceStorage.readCollapsedChars(),
  );
  const [showMarginNotes, setShowMarginNotes] = useState<boolean>(() =>
    workspaceStorage.readShowMarginNotes(),
  );
  const [flashNodeId, setFlashNodeId] = useState<string | null>(
    initialFlashNodeId,
  );
  const [pendingLorebookCharId, setPendingLorebookCharId] = useState<
    string | null
  >(null);
  const [pendingNewChatProfile, setPendingNewChatProfile] =
    useState<AssistantProfile | null>(null);

  const latestSearchRef = useRef<WorkspaceSearch>(search);
  latestSearchRef.current = search;
  const pendingFlashNodeRef = useRef<string | null>(null);
  const prevViewRef = useRef<WorkspaceView>(search.view);

  const commitNavigate = useCallback(
    (next: WorkspaceSearch, replace = false) => {
      setMobileRailOpen(false);
      if (next.view === "chat" && pendingFlashNodeRef.current) {
        setFlashNodeId(pendingFlashNodeRef.current);
        pendingFlashNodeRef.current = null;
      } else if (next.view !== "chat") {
        pendingFlashNodeRef.current = null;
      }
      if (isSameWorkspaceSearch(search, next)) {
        return;
      }
      void navigate({
        to: "/app",
        search: next,
        replace,
      });
    },
    [navigate, search],
  );

  // Reverse linkage: auto-sync rail tab ONLY when view crosses between chats and studio domains.
  useEffect(() => {
    if (prevViewRef.current !== search.view) {
      const prevDomain = getRailTabForView(prevViewRef.current);
      const nextDomain = getRailTabForView(search.view);
      prevViewRef.current = search.view;
      if (prevDomain !== nextDomain) {
        setRailTab(nextDomain);
      }
    }
  }, [search.view]);

  useEffect(() => {
    if (!flashNodeId) {
      return;
    }
    const timer = window.setTimeout(() => {
      setFlashNodeId(null);
    }, 1350);
    return () => {
      window.clearTimeout(timer);
    };
  }, [flashNodeId]);

  const toggleRailCollapsed = useCallback(() => {
    setRailCollapsed((prev) => {
      const next = !prev;
      workspaceStorage.writeRailCollapsed(next);
      return next;
    });
  }, []);

  const expandRail = useCallback(() => {
    if (window.matchMedia("(max-width: 900px)").matches) {
      setMobileRailOpen(true);
    } else {
      toggleRailCollapsed();
    }
  }, [toggleRailCollapsed]);

  const collapseRail = useCallback(() => {
    if (window.matchMedia("(max-width: 900px)").matches) {
      setMobileRailOpen(false);
    } else {
      toggleRailCollapsed();
    }
  }, [toggleRailCollapsed]);

  const handleTogglePin = useCallback((sessionId: string) => {
    setPinnedSessionIds((prev) => {
      const next = prev.includes(sessionId)
        ? prev.filter((id) => id !== sessionId)
        : [sessionId, ...prev];
      workspaceStorage.writePinnedSessions(next);
      return next;
    });
  }, []);

  const removePinnedSession = useCallback((sessionId: string) => {
    setPinnedSessionIds((prev) => {
      if (!prev.includes(sessionId)) {
        return prev;
      }
      const next = prev.filter((id) => id !== sessionId);
      workspaceStorage.writePinnedSessions(next);
      return next;
    });
  }, []);

  const handleToggleCharCollapsed = useCallback((characterId: string) => {
    setCollapsedCharIds((prev) => {
      const next = prev.includes(characterId)
        ? prev.filter((id) => id !== characterId)
        : [...prev, characterId];
      workspaceStorage.writeCollapsedChars(next);
      return next;
    });
  }, []);

  const expandCharacterGroup = useCallback((characterId: string) => {
    setCollapsedCharIds((prev) => {
      if (!prev.includes(characterId)) {
        return prev;
      }
      const next = prev.filter((id) => id !== characterId);
      workspaceStorage.writeCollapsedChars(next);
      return next;
    });
  }, []);

  const handleToggleMarginNotes = useCallback(() => {
    setShowMarginNotes((prev) => {
      const next = !prev;
      workspaceStorage.writeShowMarginNotes(next);
      return next;
    });
  }, []);

  const needsCatalogCounts =
    railTab === "studio" ||
    commandPaletteOpen ||
    search.view === "context" ||
    search.view === "characters" ||
    search.view === "character-edit" ||
    search.view === "lorebooks" ||
    search.view === "lorebook-detail" ||
    search.view === "lore-entry-edit" ||
    search.view === "presets" ||
    search.view === "preset-edit";

  return {
    search,
    latestSearchRef,
    railTab,
    setRailTab,
    railCollapsed,
    toggleRailCollapsed,
    expandRail,
    collapseRail,
    mobileRailOpen,
    setMobileRailOpen,
    commandPaletteOpen,
    setCommandPaletteOpen,
    pinnedSessionIds,
    handleTogglePin,
    removePinnedSession,
    collapsedCharIds,
    handleToggleCharCollapsed,
    expandCharacterGroup,
    showMarginNotes,
    handleToggleMarginNotes,
    flashNodeId,
    setFlashNodeId,
    pendingFlashNodeRef,
    pendingLorebookCharId,
    setPendingLorebookCharId,
    pendingNewChatProfile,
    setPendingNewChatProfile,
    commitNavigate,
    needsCatalogCounts,
  } as const;
}

export interface UseSessionRouteSyncOptions {
  readonly search: WorkspaceSearch;
  readonly bootstrap: BootstrapResponse | undefined;
  readonly isBootstrapFetching: boolean;
  readonly commitNavigate: (next: WorkspaceSearch, replace?: boolean) => void;
}

/**
 * Resolves the effective active session ID and keeps `?session=` synchronized
 * while honoring GR-01 (never overriding a URL whose detail cache already exists
 * or while bootstrap is actively refetching).
 */
export function useSessionRouteSync({
  search,
  bootstrap,
  isBootstrapFetching,
  commitNavigate,
}: UseSessionRouteSyncOptions): string | null {
  const queryClient = useQueryClient();
  const sessions = bootstrap?.sessions ?? [];

  const hasCachedSessionDetail = Boolean(
    search.session &&
      queryClient.getQueryData(queryKeys.sessionDetail(search.session)),
  );

  // Resolve the effective active session ID (fallback to most recently updated session if none in URL).
  const resolvedSessionId = useMemo(() => {
    if (
      search.session &&
      (sessions.some((s) => s.id === search.session) ||
        hasCachedSessionDetail ||
        isBootstrapFetching)
    ) {
      return search.session;
    }
    if (sessions.length === 0) {
      return search.session ?? null;
    }
    const sorted = [...sessions].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return sorted[0]?.id ?? null;
  }, [hasCachedSessionDetail, isBootstrapFetching, search.session, sessions]);

  // Sync resolved session into URL when bootstrap lands without a valid `?session=`.
  useEffect(() => {
    if (!bootstrap) {
      return;
    }
    if (search.session && (hasCachedSessionDetail || isBootstrapFetching)) {
      return;
    }
    if (
      resolvedSessionId &&
      search.session !== resolvedSessionId &&
      sessions.some((s) => s.id === resolvedSessionId)
    ) {
      commitNavigate(
        buildWorkspaceSearch({ ...search, session: resolvedSessionId }),
        true,
      );
    } else if (
      search.session &&
      sessions.length === 0 &&
      !sessions.some((s) => s.id === search.session)
    ) {
      commitNavigate(
        buildWorkspaceSearch({ ...search, session: undefined }),
        true,
      );
    }
  }, [
    bootstrap,
    commitNavigate,
    hasCachedSessionDetail,
    isBootstrapFetching,
    resolvedSessionId,
    search,
    sessions,
  ]);

  return resolvedSessionId;
}

export function buildDeletedSessionFallbackSearch(
  search: WorkspaceSearch,
  sessions: readonly SessionSummaryDto[],
  deletedId: string,
): WorkspaceSearch {
  const remaining = sessions
    .filter((s) => s.id !== deletedId)
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  const fallback = remaining[0]?.id;
  const isSessionScopedView =
    search.view === "chat" ||
    search.view === "memory" ||
    search.view === "memory-edit" ||
    search.view === "context";
  return isSessionScopedView
    ? buildWorkspaceSearch({ view: "chat", session: fallback })
    : buildWorkspaceSearch({ ...search, session: fallback });
}

export interface UseWorkspaceNavActionsOptions {
  readonly search: WorkspaceSearch;
  readonly resolvedSessionId: string | null;
  readonly flashNodeId: string | null;
  readonly setFlashNodeId: (nodeId: string | null) => void;
  readonly setMobileRailOpen: (open: boolean) => void;
  readonly setPendingNewChatProfile: (profile: AssistantProfile | null) => void;
  readonly pendingFlashNodeRef: MutableRefObject<string | null>;
  readonly requestNavigate: (
    next: WorkspaceSearch,
    options?: { readonly replace?: boolean },
  ) => void;
}

export function useWorkspaceNavActions({
  search,
  resolvedSessionId,
  flashNodeId,
  setFlashNodeId,
  setMobileRailOpen,
  setPendingNewChatProfile,
  pendingFlashNodeRef,
  requestNavigate,
}: UseWorkspaceNavActionsOptions) {
  const handleNavigateStudio = useCallback(
    (key: StudioNavKey) => {
      const target =
        key === "memory"
          ? buildWorkspaceSearch(
              { view: "memory", tab: "cosmos" },
              resolvedSessionId,
            )
          : buildWorkspaceSearch({ view: key }, resolvedSessionId);
      requestNavigate(target);
    },
    [requestNavigate, resolvedSessionId],
  );

  const handleOpenNewChat = useCallback(
    (characterId?: string, profile?: AssistantProfile) => {
      setPendingNewChatProfile(profile ?? null);
      requestNavigate(
        buildWorkspaceSearch(
          {
            view: "new-chat",
            id: profile === "general" ? undefined : characterId,
          },
          resolvedSessionId,
        ),
      );
    },
    [requestNavigate, resolvedSessionId, setPendingNewChatProfile],
  );

  const handleJumpToSourceNode = useCallback(
    (nodeId: string) => {
      const target = buildWorkspaceSearch({ view: "chat" }, resolvedSessionId);
      if (isSameWorkspaceSearch(search, target)) {
        setMobileRailOpen(false);
        pendingFlashNodeRef.current = null;
        if (flashNodeId === nodeId) {
          setFlashNodeId(null);
          window.requestAnimationFrame(() => {
            setFlashNodeId(nodeId);
          });
        } else {
          setFlashNodeId(nodeId);
        }
        return;
      }
      pendingFlashNodeRef.current = nodeId;
      requestNavigate(target);
    },
    [
      flashNodeId,
      pendingFlashNodeRef,
      requestNavigate,
      resolvedSessionId,
      search,
      setFlashNodeId,
      setMobileRailOpen,
    ],
  );

  return {
    handleNavigateStudio,
    handleOpenNewChat,
    handleJumpToSourceNode,
  } as const;
}
