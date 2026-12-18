import type { CharacterDto } from "@parallax/shared";
import { PanelLeftOpen } from "lucide-react";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { CharacterEditView } from "../characters/CharacterEditView.tsx";
import { CharacterGalleryView } from "../characters/CharacterGalleryView.tsx";
import { useCharacters } from "../characters/useCharacters.ts";
import { SessionImages } from "../media/SessionImages.tsx";
import { ChatStage } from "../chat/ChatStage.tsx";
import { EmptyChatStage } from "../chat/EmptyChatStage.tsx";
import { ContextParamsView } from "../context/ContextParamsView.tsx";
import { useBootstrapData } from "../hooks/useBootstrapData.ts";
import { useChatActions } from "../hooks/useChatActions.ts";
import { useSessionPolling } from "../hooks/useSessionPolling.ts";
import { useSessionPreferences } from "../hooks/useSessionPreferences.ts";
import {
  toolExecutionToStreamPatch,
  useSessionStreamMap,
} from "../hooks/useSessionStreamMap.ts";
import { WorkspaceEditView } from "../local-workspace/WorkspaceEditView.tsx";
import { LoreEntryEditView } from "../lorebooks/LoreEntryEditView.tsx";
import { LorebookDetailView } from "../lorebooks/LorebookDetailView.tsx";
import { LorebookLibraryView } from "../lorebooks/LorebookLibraryView.tsx";
import { useLorebookIndexStatus } from "../lorebooks/useLorebookIndexStatus.ts";
import { useLorebooks } from "../lorebooks/useLorebooks.ts";
import { McpServerEditView } from "../mcp/McpServerEditView.tsx";
import { MemoryEditView } from "../memory/MemoryEditView.tsx";
import { MemoryStage } from "../memory/MemoryStage.tsx";
import { useMemoryStage } from "../memory/useMemoryStage.ts";
import { PersonaEditView } from "../personas/PersonaEditView.tsx";
import { PersonaListView } from "../personas/PersonaListView.tsx";
import { usePersonas } from "../personas/usePersonas.ts";
import { PresetEditView } from "../presets/PresetEditView.tsx";
import { PresetListView } from "../presets/PresetListView.tsx";
import { usePresets } from "../presets/usePresets.ts";
import { ProviderEditView } from "../providers/ProviderEditView.tsx";
import { ProviderOverviewView } from "../providers/ProviderOverviewView.tsx";
import { useProviders } from "../providers/useProviders.ts";
import { SkillsView } from "../skills/SkillsView.tsx";
import { useSessionSkills } from "../skills/useSkills.ts";
import { ToolsView } from "../tools/ToolsView.tsx";
import {
  useResolveToolApproval,
  useSessionToolExecutions,
} from "../tools/useToolExecutions.ts";
import { flattenCatalogTools } from "../tools/toolPresentation.ts";
import { useToolCatalog } from "../tools/useTools.ts";
import {
  type ContextSubTab,
  type MemorySubTab,
  type PresetSubTab,
  type ProviderSubTab,
  type ToolsSubTab,
  buildWorkspaceSearch,
  parseProviderTab,
  parseToolsTab,
} from "../navigation.ts";
import { ActionTooltip, ActionTooltipProvider } from "../shared/ActionTooltip.tsx";
import { ConfirmDialog } from "../shared/ConfirmDialog.tsx";
import {
  isGeneralSession,
  resolveSessionProfile,
} from "../shared/assistantProfile.ts";
import {
  type SearchScope,
  toSearchScopeParam,
} from "../shared/ScopedSearchInput.tsx";
import { resolveSessionDisplayMeta } from "../shared/sessionLabel.ts";
import { CommandPalette } from "./CommandPalette.tsx";
import {
  type DirtyGuardHandler,
  useWorkspaceDirtyGuard,
  useWorkspaceShortcuts,
} from "./useWorkspaceDirtyGuard.ts";
import {
  buildDeletedSessionFallbackSearch,
  useSessionRouteSync,
  useWorkspaceNavActions,
  useWorkspaceNavigation,
} from "./useWorkspaceNavigation.ts";
import { useWorkspaceViewMemory } from "./useWorkspaceViewMemory.ts";
import { WorkspaceSidebar } from "./WorkspaceSidebar.tsx";
import { ChatWorkbenchPane } from "../workbench/ChatWorkbenchPane.tsx";
import { formatResultDisplayTitle } from "../workbench/resultPresentation.ts";
import { useWorkspaceWorkbenchCoordinator } from "../workbench/useWorkspaceWorkbenchCoordinator.ts";

export type { DirtyGuardHandler } from "./useWorkspaceDirtyGuard.ts";

export interface WorkspaceShellProps {
  /** Optional dirty guard injection for testability before R2–R4 edit forms mount. */
  readonly dirtyGuardOverride?: DirtyGuardHandler | null;
  /** Optional initial node flash target (e.g. jump-to-source tests). */
  readonly initialFlashNodeId?: string | null;
}

export function WorkspaceShell({
  dirtyGuardOverride = null,
  initialFlashNodeId = null,
}: WorkspaceShellProps = {}) {
  const nav = useWorkspaceNavigation({ initialFlashNodeId });
  const { search, commitNavigate } = nav;

  const guard = useWorkspaceDirtyGuard({
    search,
    dirtyGuardOverride,
    commitNavigate,
    setMobileRailOpen: nav.setMobileRailOpen,
    pendingFlashNodeRef: nav.pendingFlashNodeRef,
  });
  const {
    registerDirtyGuard,
    requestNavigate,
    requestStartChatWithCharacter,
  } = guard;

  const stream = useSessionStreamMap();
  const resolveApproval = useResolveToolApproval({
    onReconcileExecution: (sid, execution) => {
      stream.reconcileSessionExecution(sid, toolExecutionToStreamPatch(execution));
    },
  });
  const cachedToolCatalogQuery = useToolCatalog({ enabled: false });
  const cachedToolCatalog = useMemo(
    () =>
      cachedToolCatalogQuery.data
        ? flattenCatalogTools(cachedToolCatalogQuery.data)
        : undefined,
    [cachedToolCatalogQuery.data],
  );

  const data = useBootstrapData({
    activeSessionId: search.session ?? null,
    loadCatalogCounts: nav.needsCatalogCounts,
  });

  const sessions = data.bootstrap?.sessions ?? [];
  const characters = data.bootstrap?.characters ?? [];
  const personas = data.bootstrap?.personas ?? [];
  const providers = data.bootstrap?.providers ?? [];
  const slots = data.bootstrap?.slots ?? [];

  const resolvedSessionId = useSessionRouteSync({
    search,
    bootstrap: data.bootstrap,
    isBootstrapFetching: data.bootstrapQuery.isFetching,
    commitNavigate,
  });

  const viewRestoration = useWorkspaceViewMemory({
    search,
    latestSearchRef: nav.latestSearchRef,
    resolvedSessionId,
    commitNavigate,
  });
  const { viewMemory } = viewRestoration;

  const actions = useChatActions({
    stream,
    onSessionSelected: (sessionId, characterId) => {
      if (characterId) {
        nav.expandCharacterGroup(characterId);
      }
      nav.setRailTab("chats");
      commitNavigate(buildWorkspaceSearch({ view: "chat", session: sessionId }));
    },
    onSessionDeleted: (deletedId) => {
      viewRestoration.clearSessionScrollTop(deletedId);
      workbenchClearSessionRef.current(deletedId);
      nav.removePinnedSession(deletedId);
      if (resolvedSessionId === deletedId) {
        commitNavigate(
          buildDeletedSessionFallbackSearch(search, sessions, deletedId),
          true,
        );
      }
    },
  });
  const workbenchClearSessionRef = useRef<(sessionId: string) => void>(() => {});
  const sessionPrefs = useSessionPreferences();

  useSessionPolling({
    sessionId: resolvedSessionId,
    pendingExtractionCount: data.pendingExtractionCount,
    sleepPending: data.sleepPending,
    paused: stream.isSessionStreaming(resolvedSessionId),
    onPollMemories: () => data.sessionMemoriesQuery.refetch(),
    onPollSession: () => data.sessionDetailQuery.refetch(),
  });

  useWorkspaceShortcuts({
    search,
    dirtyGuardRef: guard.dirtyGuardRef,
    commandPaletteOpen: nav.commandPaletteOpen,
    setCommandPaletteOpen: nav.setCommandPaletteOpen,
    mobileRailOpen: nav.mobileRailOpen,
    setMobileRailOpen: nav.setMobileRailOpen,
    toggleRailCollapsed: nav.toggleRailCollapsed,
    pendingDeleteSession: guard.pendingDeleteSession,
    pendingLeaveTarget: guard.pendingLeaveTarget,
    setPendingLeaveTarget: guard.setPendingLeaveTarget,
    leaveBusy: guard.leaveBusy,
    activeSessionDetail: data.activeSessionDetail,
    isSessionStreaming: stream.isSessionStreaming,
    selectBranch: actions.selectBranch,
  });

  const { handleNavigateStudio, handleOpenNewChat, handleJumpToSourceNode } =
    useWorkspaceNavActions({
      search,
      resolvedSessionId,
      flashNodeId: nav.flashNodeId,
      setFlashNodeId: nav.setFlashNodeId,
      setMobileRailOpen: nav.setMobileRailOpen,
      setPendingNewChatProfile: nav.setPendingNewChatProfile,
      pendingFlashNodeRef: nav.pendingFlashNodeRef,
      requestNavigate,
    });

  const streamingSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, entry] of stream.streamMap.entries()) {
      if (entry.status === "streaming") {
        ids.add(id);
      }
    }
    return ids;
  }, [stream.streamMap]);

  const activeSessionExecutions = useSessionToolExecutions(resolvedSessionId, {
    enabled: Boolean(resolvedSessionId),
    limit: 20,
  });

  const workbenchCoord = useWorkspaceWorkbenchCoordinator({
    resolvedSessionId,
    activeSessionDetail: data.activeSessionDetail,
    activeView: search.view,
    railCollapsed: nav.railCollapsed,
    expandRail: nav.expandRail,
    onJumpToSourceNode: handleJumpToSourceNode,
    fallbackExecutions: activeSessionExecutions.items,
  });
  const {
    workbench,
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
  } = workbenchCoord;
  workbenchClearSessionRef.current = workbenchCoord.clearSession;

  const pendingApprovalSessionIds = useMemo(() => {
    const ids = new Set<string>(stream.pendingApprovalSessionIds);
    if (resolvedSessionId && activeSessionExecutions.hasPendingApproval) {
      ids.add(resolvedSessionId);
    }
    return ids;
  }, [
    activeSessionExecutions.hasPendingApproval,
    resolvedSessionId,
    stream.pendingApprovalSessionIds,
  ]);

  const hasConnectedProvider = useMemo(() => {
    const chatSlot = slots.find((s) => s.slot === "chat");
    if (chatSlot?.providerId) {
      return providers.some((p) => p.id === chatSlot.providerId);
    }
    return providers.length > 0;
  }, [providers, slots]);

  const isColdStart =
    data.bootstrap !== undefined &&
    !hasConnectedProvider &&
    sessions.length === 0;

  const activeSessionSummary = useMemo(
    () => sessions.find((s) => s.id === resolvedSessionId) ?? null,
    [resolvedSessionId, sessions],
  );

  const currentSessionRecord =
    data.activeSessionDetail?.session ?? activeSessionSummary;
  const currentSessionProfile = resolveSessionProfile(currentSessionRecord);
  const activeSession =
    data.displaySessionDetail?.session ?? activeSessionSummary;
  const activeSessionProfile = resolveSessionProfile(activeSession);
  const activeSessionSkillsQuery = useSessionSkills(resolvedSessionId, {
    enabled:
      Boolean(resolvedSessionId) &&
      search.view === "chat" &&
      Boolean(currentSessionRecord) &&
      currentSessionProfile !== "rp",
  });
  const activeSessionEnabledSkills = useMemo(
    () =>
      currentSessionProfile !== "rp" &&
      activeSessionSkillsQuery.data?.sessionId === resolvedSessionId
        ? activeSessionSkillsQuery.data.skills.filter((s) => s.effectiveEnabled)
        : [],
    [
      activeSessionSkillsQuery.data,
      currentSessionProfile,
      resolvedSessionId,
    ],
  );
  const isGeneralActiveSession = activeSessionProfile === "general";

  const activeCharacter = useMemo(() => {
    if (isGeneralActiveSession) {
      return null;
    }
    const charId = activeSession?.characterId;
    return charId ? (characters.find((c) => c.id === charId) ?? null) : null;
  }, [activeSession?.characterId, characters, isGeneralActiveSession]);

  const activeSessionArchiveLabel = useMemo(() => {
    if (!activeSession) {
      return null;
    }
    return resolveSessionDisplayMeta(
      activeSession,
      sessions,
      activeCharacter?.name,
    ).archiveLabel;
  }, [activeCharacter?.name, activeSession, sessions]);

  const activePersona = useMemo(() => {
    if (isGeneralActiveSession) {
      return null;
    }
    const pid = activeSession?.personaId;
    if (pid) {
      return personas.find((p) => p.id === pid) ?? null;
    }
    return personas.find((p) => p.isDefault) ?? personas[0] ?? null;
  }, [activeSession?.personaId, isGeneralActiveSession, personas]);

  const memoryMutations = useMemoryStage({
    sessionId: resolvedSessionId,
    loadGraph: false,
  });
  const characterMutations = useCharacters();
  const personaMutations = usePersonas();
  const notifyLoreIndexActivityRef = useRef<
    | ((
        lorebookId?: string,
        kind?: "import" | "manual-enrich" | "background",
      ) => void)
    | null
  >(null);
  const clearLoreIndexBookRef = useRef<((lorebookId: string) => void) | null>(
    null,
  );
  const lorebookMutations = useLorebooks({
    onIndexActivity: (lorebookId, kind) => {
      notifyLoreIndexActivityRef.current?.(lorebookId, kind);
    },
    onLorebookDeleted: (lorebookId) => {
      clearLoreIndexBookRef.current?.(lorebookId);
    },
  });
  const lorebookIndexStatus = useLorebookIndexStatus({
    serverOffsetMs: data.serverOffsetMs,
    suppressedManualBookIds: lorebookMutations.reindexingBookIds,
  });
  notifyLoreIndexActivityRef.current = lorebookIndexStatus.notifyActivity;
  clearLoreIndexBookRef.current = lorebookIndexStatus.clearBook;
  const { refresh: refreshLorebookIndexStatus } = lorebookIndexStatus;

  useEffect(() => {
    if (search.view === "lorebooks" || search.view === "lorebook-detail") {
      void refreshLorebookIndexStatus();
    }
  }, [refreshLorebookIndexStatus, search.view]);

  const handleImportCharacterFile = useCallback(
    async (file: File) => {
      const result = await characterMutations.importCharacterFile(file);
      if (result.ok && result.character.embeddedBookEntryCount > 0) {
        notifyLoreIndexActivityRef.current?.(undefined, "import");
      }
      return result;
    },
    [characterMutations],
  );
  const presetMutations = usePresets();
  const providerMutations = useProviders();

  const lorebooksList = data.lorebooks ?? [];
  const presetsList = data.presets ?? [];

  const [characterEditReturnSessionId, setCharacterEditReturnSessionId] =
    useState<string | null>(null);
  const prevWorkspaceViewRef = useRef(search.view);
  useEffect(() => {
    if (
      prevWorkspaceViewRef.current === "character-edit" &&
      search.view !== "character-edit"
    ) {
      setCharacterEditReturnSessionId(null);
    }
    prevWorkspaceViewRef.current = search.view;
  }, [search.view]);

  const editingCharacter = useMemo(() => {
    if (search.view !== "character-edit" || !search.id) {
      return null;
    }
    return characters.find((c) => c.id === search.id) ?? null;
  }, [characters, search.id, search.view]);

  const editingCharacterLorebooks = useMemo(() => {
    if (!editingCharacter) {
      return [];
    }
    return lorebooksList.filter((lb) => lb.characterId === editingCharacter.id);
  }, [editingCharacter, lorebooksList]);

  const editingCharacterSessionCount = useMemo(() => {
    if (!editingCharacter) {
      return 0;
    }
    return sessions.filter((s) => s.characterId === editingCharacter.id).length;
  }, [editingCharacter, sessions]);

  const editingPersona = useMemo(() => {
    if (search.view !== "persona-edit" || !search.id) {
      return null;
    }
    return personas.find((p) => p.id === search.id) ?? null;
  }, [personas, search.id, search.view]);

  const activeLorebook = useMemo(() => {
    if (
      (search.view !== "lorebook-detail" && search.view !== "lore-entry-edit") ||
      !search.id
    ) {
      return null;
    }
    return lorebooksList.find((lb) => lb.id === search.id) ?? null;
  }, [lorebooksList, search.id, search.view]);

  const activeLoreEntry = useMemo(() => {
    if (search.view !== "lore-entry-edit" || !activeLorebook || !search.subId) {
      return null;
    }
    return (
      activeLorebook.entries.find((item) => item.id === search.subId) ?? null
    );
  }, [activeLorebook, search.subId, search.view]);

  const editingPreset = useMemo(() => {
    if (search.view !== "preset-edit" || !search.id) {
      return null;
    }
    return presetsList.find((item) => item.id === search.id) ?? null;
  }, [presetsList, search.id, search.view]);

  const editingProvider = useMemo(() => {
    if (search.view !== "provider-edit" || !search.id) {
      return null;
    }
    return providers.find((item) => item.id === search.id) ?? null;
  }, [providers, search.id, search.view]);

  const presetSubTab: PresetSubTab =
    search.tab === "preview" ? "preview" : "blocks";

  const [pendingResetGeneral, setPendingResetGeneral] = useState(false);
  const [resetGeneralBusy, setResetGeneralBusy] = useState(false);

  const generalSessions = useMemo(
    () =>
      [...sessions]
        .filter(isGeneralSession)
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs),
    [sessions],
  );

  const handleEnterGeneralChat = useCallback(() => {
    nav.setMobileRailOpen(false);
    const latest = generalSessions[0];
    if (latest) {
      requestNavigate(
        buildWorkspaceSearch({ view: "chat", session: latest.id }),
      );
      return;
    }
    if (guard.dirtyGuardRef.current?.isDirty()) {
      handleOpenNewChat(undefined, "general");
      return;
    }
    void actions.createSession({ assistantProfile: "general" });
  }, [
    actions,
    generalSessions,
    guard.dirtyGuardRef,
    handleOpenNewChat,
    nav,
    requestNavigate,
  ]);

  const handleRequestResetGeneralChat = useCallback(() => {
    if (
      resetGeneralBusy ||
      generalSessions.some((s) => streamingSessionIds.has(s.id))
    ) {
      return;
    }
    if (generalSessions.length === 0) {
      void actions.createSession({ assistantProfile: "general" });
      return;
    }
    if (
      generalSessions.length === 1 &&
      generalSessions[0]!.messageCount === 0
    ) {
      const only = generalSessions[0]!;
      if (search.view !== "chat" || resolvedSessionId !== only.id) {
        requestNavigate(
          buildWorkspaceSearch({ view: "chat", session: only.id }),
        );
      }
      return;
    }
    setPendingResetGeneral(true);
  }, [
    actions,
    generalSessions,
    requestNavigate,
    resetGeneralBusy,
    resolvedSessionId,
    search.view,
    streamingSessionIds,
  ]);

  const handleConfirmResetGeneralChat = useCallback(async (): Promise<void> => {
    if (resetGeneralBusy) {
      return;
    }
    setResetGeneralBusy(true);
    try {
      const created = await actions.createSession({
        assistantProfile: "general",
      });
      if (created !== null) {
        setPendingResetGeneral(false);
      }
    } finally {
      setResetGeneralBusy(false);
    }
  }, [actions, resetGeneralBusy]);

  const handleStartChatWithCharacter = useCallback(
    async (character: CharacterDto) => {
      await requestStartChatWithCharacter(
        character,
        resolvedSessionId,
        actions.createSession,
      );
    },
    [actions.createSession, requestStartChatWithCharacter, resolvedSessionId],
  );

  const lastTurnRetrievedTrace = useMemo(() => {
    const ancestry = data.activeSessionDetail?.ancestry;
    if (!ancestry || ancestry.length === 0) {
      return undefined;
    }
    for (let i = ancestry.length - 1; i >= 0; i -= 1) {
      const node = ancestry[i];
      if (
        node &&
        node.role === "assistant" &&
        node.metadata.retrievedTrace &&
        node.metadata.retrievedTrace.length > 0
      ) {
        return node.metadata.retrievedTrace;
      }
    }
    return undefined;
  }, [data.activeSessionDetail?.ancestry]);

  const memorySubTab: MemorySubTab =
    search.tab === "ledger" ? "ledger" : "cosmos";

  const editingMemory = useMemo(() => {
    if (search.view !== "memory-edit" || !search.id) {
      return null;
    }
    return data.sessionMemories.find((m) => m.id === search.id) ?? null;
  }, [data.sessionMemories, search.id, search.view]);

  const memoryCount =
    resolvedSessionId &&
    data.sessionMemoriesQuery.data &&
    !data.sessionMemoriesQuery.isPlaceholderData
      ? data.sessionMemoriesQuery.data.memories.filter((m) => !m.isSuperseded)
          .length
      : null;

  const activeProviderTab = parseProviderTab(search.tab) ?? "slots";
  const activeToolsTab = parseToolsTab(search.tab) ?? "catalog";

  const expandRailButton = (
    <ActionTooltip
      tooltip="展开侧栏 (Ctrl+B)"
      side="right"
      aria-label="展开侧栏"
      data-testid="expand-rail-btn"
      onClick={handleExpandRailClick}
      className={`oa-expand-rail-anchor inline-flex size-8 shrink-0 items-center justify-center rounded-[var(--oa-r-ctl)] text-[var(--oa-ink-3)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] ${
        effectiveRailCollapsed ? "inline-flex" : "min-[901px]:hidden"
      }`}
    >
      <PanelLeftOpen className="size-4" aria-hidden="true" />
    </ActionTooltip>
  );

  return (
    <ActionTooltipProvider>
      <div
        data-testid="workspace-shell"
        data-rail-collapsed={effectiveRailCollapsed ? "true" : "false"}
        data-rail-mobile-open={nav.mobileRailOpen ? "true" : "false"}
        data-workbench-open={workbenchVisible ? "true" : "false"}
        style={
          {
            "--oa-right-w": effectiveRightWidthCss,
          } as CSSProperties
        }
        className="oa-shell"
      >
        {/* Mobile scrim */}
        {nav.mobileRailOpen ? (
          <div
            aria-hidden="true"
            onClick={() => nav.setMobileRailOpen(false)}
            className="fixed inset-0 z-[var(--oa-z-scrim)] bg-[var(--oa-scrim)] min-[901px]:hidden"
          />
        ) : null}

        <WorkspaceSidebar
          railTab={nav.railTab}
          onRailTabChange={nav.setRailTab}
          activeView={search.view}
          activeSessionId={resolvedSessionId}
          sessions={sessions}
          characters={characters}
          personaCount={personas.length}
          memoryCount={memoryCount}
          lorebookCount={data.lorebooks ? data.lorebooks.length : null}
          lorebookIndexingSummary={lorebookIndexStatus.sidebarSummary}
          presetCount={data.presets ? data.presets.length : null}
          hasConnectedProvider={hasConnectedProvider}
          pinnedSessionIds={nav.pinnedSessionIds}
          collapsedCharIds={nav.collapsedCharIds}
          streamingSessionIds={streamingSessionIds}
          pendingApprovalSessionIds={pendingApprovalSessionIds}
          serverOffsetMs={data.serverOffsetMs}
          onSelectSession={(sessionId) => {
            requestNavigate(
              buildWorkspaceSearch({ view: "chat", session: sessionId }),
            );
          }}
          onOpenNewChat={handleOpenNewChat}
          onEnterGeneralChat={handleEnterGeneralChat}
          onRequestResetGeneralChat={handleRequestResetGeneralChat}
          generalResetBusy={resetGeneralBusy}
          onNavigateStudio={handleNavigateStudio}
          onReturnToChat={() => {
            requestNavigate(
              buildWorkspaceSearch({ view: "chat" }, resolvedSessionId),
            );
          }}
          onTogglePin={nav.handleTogglePin}
          onToggleCharCollapsed={nav.handleToggleCharCollapsed}
          onRenameSession={actions.renameSession}
          onExportSession={(id, fmt, title) => {
            void actions.exportSession(id, fmt, title);
          }}
          onRequestDeleteSession={guard.setPendingDeleteSession}
          onOpenCommandPalette={() => nav.setCommandPaletteOpen(true)}
          onCollapseRail={nav.collapseRail}
        />

        {isDesktopWorkbenchMaximized ? expandRailButton : null}

        <main
          ref={workbenchCoord.mainRef}
          aria-label="主舞台"
          className={`relative min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--oa-canvas)] ${
            isDesktopWorkbenchMaximized ? "hidden" : "flex"
          }`}
        >
          {isDesktopWorkbenchMaximized ? null : expandRailButton}
          {search.view === "new-chat" ? (
            <EmptyChatStage
              key={`${search.id ?? "default"}:${nav.pendingNewChatProfile ?? "auto"}`}
              mode="new-chat"
              characters={characters}
              personas={personas}
              hasConnectedProvider={hasConnectedProvider}
              preselectedCharacterId={search.id}
              initialProfile={nav.pendingNewChatProfile}
              hasExistingGeneralSession={generalSessions.length > 0}
              onCreateSession={async (args) => {
                nav.setPendingNewChatProfile(null);
                await actions.createSession(args);
              }}
              onOpenProviders={() =>
                requestNavigate(
                  buildWorkspaceSearch({ view: "providers" }, resolvedSessionId),
                )
              }
              onOpenCharacters={() =>
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "characters" },
                    resolvedSessionId,
                  ),
                )
              }
              onCancelNewChat={
                resolvedSessionId
                  ? () => {
                      nav.setPendingNewChatProfile(null);
                      requestNavigate(
                        buildWorkspaceSearch(
                          { view: "chat" },
                          resolvedSessionId,
                        ),
                      );
                    }
                  : undefined
              }
            />
          ) : search.view === "chat" ? (
            data.bootstrapQuery.isError && !data.bootstrap ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
                <p className="text-oa-body font-medium text-[var(--oa-ink-1)]">
                  无法连接到本地服务
                </p>
                <p className="text-oa-meta text-[var(--oa-ink-3)]">
                  {data.bootstrapQuery.error instanceof Error
                    ? data.bootstrapQuery.error.message
                    : "请检查服务状态后重试"}
                </p>
                <button
                  type="button"
                  onClick={() => void data.bootstrapQuery.refetch()}
                  className="mt-2 rounded-full border border-[var(--oa-line)] px-4 py-1.5 text-oa-meta text-[var(--oa-ink-1)] hover:border-[var(--oa-line-hover)] hover:bg-[var(--oa-fill-soft)]"
                >
                  重试
                </button>
              </div>
            ) : isColdStart ||
              (data.bootstrap !== undefined && !resolvedSessionId) ? (
              <EmptyChatStage
                mode={isColdStart ? "cold-start" : "new-chat"}
                characters={characters}
                personas={personas}
                hasConnectedProvider={hasConnectedProvider}
                onCreateSession={async (args) => {
                  await actions.createSession(args);
                }}
                onOpenProviders={() =>
                  requestNavigate(
                    buildWorkspaceSearch(
                      { view: "providers" },
                      resolvedSessionId,
                    ),
                  )
                }
                onOpenCharacters={() =>
                  requestNavigate(
                    buildWorkspaceSearch(
                      { view: "characters" },
                      resolvedSessionId,
                    ),
                  )
                }
              />
            ) : (
              <SessionImages detail={data.activeSessionDetail}>
              <ChatStage
                sessionId={resolvedSessionId}
                sessionProfile={currentSessionProfile}
                sessionDetail={data.displaySessionDetail}
                chatSupportsImages={data.bootstrap?.chatSupportsImages}
                isSwitchingSession={data.isSwitchingSession}
                sessionArchiveLabel={activeSessionArchiveLabel}
                isInitialLoading={
                  (data.bootstrapQuery.isPending && !data.bootstrap) ||
                  (Boolean(resolvedSessionId) &&
                    !data.displaySessionDetail &&
                    data.sessionDetailQuery.isPending)
                }
                isError={
                  Boolean(resolvedSessionId) &&
                  !data.displaySessionDetail &&
                  data.sessionDetailQuery.isError
                }
                errorMessage={
                  data.sessionDetailQuery.error instanceof Error
                    ? data.sessionDetailQuery.error.message
                    : undefined
                }
                onRetryLoad={() => void data.sessionDetailQuery.refetch()}
                character={activeCharacter}
                persona={activePersona}
                hasConnectedProvider={hasConnectedProvider}
                memories={data.sessionMemories}
                pendingExtractionCount={data.pendingExtractionCount}
                serverOffsetMs={data.serverOffsetMs}
                streamEntry={
                  resolvedSessionId
                    ? (stream.streamMap.get(resolvedSessionId) ?? null)
                    : null
                }
                isAssistStreaming={
                  resolvedSessionId
                    ? stream.assistActiveIds.has(resolvedSessionId)
                    : false
                }
                showMarginNotes={nav.showMarginNotes}
                onToggleMarginNotes={nav.handleToggleMarginNotes}
                flashNodeId={nav.flashNodeId}
                onOpenContext={() => {
                  requestNavigate(
                    buildWorkspaceSearch(
                      { view: "context", tab: "params" },
                      resolvedSessionId,
                    ),
                  );
                }}
                onOpenPersonaPicker={() => {
                  requestNavigate(
                    buildWorkspaceSearch(
                      { view: "personas", pick: "1" },
                      resolvedSessionId,
                    ),
                  );
                }}
                onOpenCharacterSettings={
                  activeCharacter
                    ? () => {
                        setCharacterEditReturnSessionId(resolvedSessionId);
                        requestNavigate(
                          buildWorkspaceSearch(
                            { view: "character-edit", id: activeCharacter.id },
                            resolvedSessionId,
                          ),
                        );
                      }
                    : undefined
                }
                onOpenTools={() => {
                  requestNavigate(
                    buildWorkspaceSearch(
                      { view: "tools", tab: "catalog" },
                      resolvedSessionId,
                    ),
                  );
                }}
                activeSessionSkills={activeSessionEnabledSkills}
                onOpenSkills={() => {
                  requestNavigate(
                    buildWorkspaceSearch(
                      { view: "skills" },
                      resolvedSessionId,
                    ),
                  );
                }}
                onOpenWorkspaces={() => {
                  requestNavigate(
                    buildWorkspaceSearch(
                      { view: "tools", tab: "workspaces" },
                      resolvedSessionId,
                    ),
                  );
                }}
                onOpenPrograms={() => {
                  requestNavigate(
                    buildWorkspaceSearch(
                      { view: "tools", tab: "programs" },
                      resolvedSessionId,
                    ),
                  );
                }}
                onOpenExecutions={(executionId) => {
                  requestNavigate(
                    buildWorkspaceSearch(
                      {
                        view: "tools",
                        tab: "executions",
                        ...(executionId ? { id: executionId } : {}),
                      },
                      resolvedSessionId,
                    ),
                  );
                }}
                workbenchOpen={workbenchVisible}
                workbenchHasNewIndicator={workbenchHasNewIndicator}
                workbenchHasAttention={workbenchAttentionCount > 0}
                onToggleWorkbench={handleToggleWorkbench}
                onOpenWorkbenchRecords={() =>
                  workbench.openRecordsTab({ filter: "all" })
                }
                sessionToolResults={workbenchCoord.chatReferences}
                sessionToolBindings={workbenchCoord.chatBindingsByNodeId}
                onOpenToolResult={(summary) =>
                  workbench.openResultTab({
                    executionId: summary.executionId,
                    title: formatResultDisplayTitle(summary),
                    resultKind: summary.kind,
                    sourceNodeId: summary.sourceNodeId,
                  })
                }
                busyExecutionIds={resolveApproval.busyExecutionIds}
                onApproveExecution={(record) => {
                  void resolveApproval.resolve(record, "approve");
                }}
                onDenyExecution={(record) => {
                  void resolveApproval.resolve(record, "deny");
                }}
                toolCatalog={cachedToolCatalog}
                onChangeReasoningEffort={(effort) => {
                  if (!resolvedSessionId) {
                    return;
                  }
                  void sessionPrefs.setReasoningEffort(
                    resolvedSessionId,
                    effort,
                    data.activeSessionDetail?.session.version,
                  );
                }}
                isUpdatingReasoningEffort={
                  resolvedSessionId
                    ? sessionPrefs.updatingReasoningSessionIds.has(
                        resolvedSessionId,
                      )
                    : false
                }
                onChangeToolRetrievalArm={(arm) => {
                  if (!resolvedSessionId) {
                    return;
                  }
                  void sessionPrefs.setToolRetrievalArm(
                    resolvedSessionId,
                    arm,
                    data.activeSessionDetail?.session.version,
                  );
                }}
                isUpdatingToolRetrievalArm={
                  resolvedSessionId
                    ? sessionPrefs.updatingRetrievalArmSessionIds.has(
                        resolvedSessionId,
                      )
                    : false
                }
                onSendTurn={(content, directorsNote, skillIds, attachmentIds, documentIds) => {
                  if (!resolvedSessionId) {
                    return Promise.resolve({ ok: false as const });
                  }
                  return actions.sendTurn({
                    sessionId: resolvedSessionId,
                    content,
                    directorsNote,
                    skillIds,
                    attachmentIds,
                    documentIds,
                  });
                }}
                onStopTurn={() => {
                  if (resolvedSessionId) {
                    actions.stopTurn(resolvedSessionId);
                  }
                }}
                onStartAssist={(draftHint, onText) => {
                  if (!resolvedSessionId) {
                    return Promise.resolve({ ok: false, text: "" });
                  }
                  return actions.startAssist(
                    resolvedSessionId,
                    draftHint,
                    onText,
                  );
                }}
                onStopAssist={() => {
                  if (resolvedSessionId) {
                    stream.stopAssistStream(resolvedSessionId);
                  }
                }}
                onSwipeNode={(targetNodeId, directorsNote) => {
                  if (!resolvedSessionId) {
                    return;
                  }
                  void actions.swipeNode({
                    sessionId: resolvedSessionId,
                    targetNodeId,
                    directorsNote,
                  });
                }}
                onContinueNode={(targetNodeId, directorsNote) => {
                  if (!resolvedSessionId) {
                    return;
                  }
                  void actions.continueTurn({
                    sessionId: resolvedSessionId,
                    targetNodeId,
                    directorsNote,
                  });
                }}
                onEditNode={(nodeId, content, version) => {
                  if (!resolvedSessionId) {
                    return Promise.resolve(false);
                  }
                  return actions.editMessage(
                    resolvedSessionId,
                    nodeId,
                    content,
                    version,
                  );
                }}
                onToggleStar={(nodeId, starred) => {
                  if (!resolvedSessionId) {
                    return;
                  }
                  void actions.toggleStar(resolvedSessionId, nodeId, starred);
                }}
                onSelectBranch={(nodeId) => {
                  if (!resolvedSessionId) {
                    return;
                  }
                  void actions.selectBranch(resolvedSessionId, nodeId);
                }}
                onSwitchGreeting={(greetingIndex) => {
                  if (!resolvedSessionId) {
                    return;
                  }
                  void actions.switchGreeting(resolvedSessionId, greetingIndex);
                }}
                onForkFromNode={(nodeId) => {
                  if (!resolvedSessionId) {
                    return;
                  }
                  void actions.forkFromNode(resolvedSessionId, nodeId);
                }}
                onLoopForkFromNode={(nodeId) => {
                  if (!resolvedSessionId) {
                    return Promise.resolve(false);
                  }
                  return actions.loopForkFromNode(resolvedSessionId, nodeId);
                }}
                onDeleteSubtree={(nodeId) => {
                  if (!resolvedSessionId) {
                    return Promise.resolve(false);
                  }
                  return actions.deleteSubtree(resolvedSessionId, nodeId);
                }}
                onDismissAborted={() => {
                  if (resolvedSessionId) {
                    stream.clearAbortedEntry(resolvedSessionId);
                  }
                }}
                pinnedLoreEntryIds={
                  data.activeSessionDetail?.session.samplingParams
                    .pinnedLoreEntryIds ??
                  activeSessionSummary?.samplingParams.pinnedLoreEntryIds
                }
                mutedLoreEntryIds={
                  data.activeSessionDetail?.session.samplingParams
                    .mutedLoreEntryIds ??
                  activeSessionSummary?.samplingParams.mutedLoreEntryIds
                }
                busyLoreEntryIds={sessionPrefs.busyLoreEntryIds}
                onToggleLorePin={(entryId, title) => {
                  if (!resolvedSessionId) {
                    return;
                  }
                  void sessionPrefs.toggleSessionLorePreference(
                    resolvedSessionId,
                    entryId,
                    "pin",
                    title,
                  );
                }}
                onToggleLoreMute={(entryId, title) => {
                  if (!resolvedSessionId) {
                    return;
                  }
                  void sessionPrefs.toggleSessionLorePreference(
                    resolvedSessionId,
                    entryId,
                    "mute",
                    title,
                  );
                }}
                onJumpToSourceNode={handleJumpToSourceNode}
                onEditMemory={(memoryId) => {
                  requestNavigate(
                    buildWorkspaceSearch(
                      { view: "memory-edit", id: memoryId },
                      resolvedSessionId,
                    ),
                  );
                }}
                initialScrollTop={
                  resolvedSessionId
                    ? viewMemory.chatScrollTopBySession.get(resolvedSessionId)
                    : undefined
                }
                onScrollTopChange={viewRestoration.handleChatScrollTopChange}
              />
              </SessionImages>
            )
          ) : search.view === "memory" ? (
            <MemoryStage
              sessionId={resolvedSessionId}
              assistantProfile={activeSessionProfile}
              memoryExtractionEnabled={
                activeSession?.samplingParams.memoryExtractionEnabled
              }
              activeTab={memorySubTab}
              onTabChange={(nextTab) => {
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "memory", tab: nextTab },
                    resolvedSessionId,
                  ),
                );
              }}
              memories={data.sessionMemories}
              isMemoriesInitialLoading={
                Boolean(resolvedSessionId) &&
                !data.sessionMemoriesQuery.data &&
                data.sessionMemoriesQuery.isPending
              }
              isMemoriesError={
                Boolean(resolvedSessionId) &&
                !data.sessionMemoriesQuery.data &&
                data.sessionMemoriesQuery.isError
              }
              memoriesErrorMessage={
                data.sessionMemoriesQuery.error instanceof Error
                  ? data.sessionMemoriesQuery.error.message
                  : undefined
              }
              pendingExtractionCount={data.pendingExtractionCount}
              serverOffsetMs={data.serverOffsetMs}
              initialPhaseFilter={viewMemory.memory.phaseFilter}
              onPhaseFilterChange={viewRestoration.handleLedgerPhaseFilterChange}
              initialShowSuperseded={viewMemory.memory.showSuperseded}
              onShowSupersededChange={
                viewRestoration.handleLedgerShowSupersededChange
              }
              initialLedgerQuery={viewMemory.memory.query}
              onLedgerQueryChange={viewRestoration.handleLedgerQueryChange}
              initialLedgerScrollTop={viewMemory.memory.ledgerScrollTop}
              onLedgerScrollTopChange={
                viewRestoration.handleLedgerScrollTopChange
              }
              onRetryMemories={() => void data.sessionMemoriesQuery.refetch()}
              onCreateMemory={() => {
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "memory-edit" },
                    resolvedSessionId,
                  ),
                );
              }}
              onEditMemory={(memoryId) => {
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "memory-edit", id: memoryId },
                    resolvedSessionId,
                  ),
                );
              }}
              onJumpToSourceNode={handleJumpToSourceNode}
              onOpenContext={() => {
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "context", tab: "params" },
                    resolvedSessionId,
                  ),
                );
              }}
              onBackToChat={() => {
                requestNavigate(
                  buildWorkspaceSearch({ view: "chat" }, resolvedSessionId),
                );
              }}
            />
          ) : search.view === "memory-edit" ? (
            <MemoryEditView
              memory={editingMemory}
              assistantProfile={activeSessionProfile}
              isCreate={!search.id}
              isMissing={
                Boolean(search.id) &&
                !editingMemory &&
                Boolean(data.sessionMemoriesQuery.data) &&
                !data.sessionMemoriesQuery.isPlaceholderData
              }
              onBack={() => {
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "memory", tab: "ledger" },
                    resolvedSessionId,
                  ),
                );
              }}
              onCreate={memoryMutations.createMemory}
              onUpdate={memoryMutations.updateMemory}
              onDelete={memoryMutations.deleteMemory}
              onReloadLatest={() => data.sessionMemoriesQuery.refetch()}
              onJumpToSourceNode={handleJumpToSourceNode}
              onRegisterDirtyGuard={registerDirtyGuard}
            />
          ) : search.view === "characters" ? (
            <CharacterGalleryView
              characters={characters}
              sessions={sessions}
              isInitialLoading={
                !data.bootstrap && data.bootstrapQuery.isPending
              }
              isError={!data.bootstrap && data.bootstrapQuery.isError}
              errorMessage={
                data.bootstrapQuery.error instanceof Error
                  ? data.bootstrapQuery.error.message
                  : undefined
              }
              isImporting={characterMutations.isImporting}
              initialQuery={viewMemory.characters.query}
              onQueryChange={viewRestoration.handleCharactersQueryChange}
              initialSearchScope={viewMemory.characters.searchScope}
              onSearchScopeChange={
                viewRestoration.handleCharactersSearchScopeChange
              }
              initialStatusFilter={viewMemory.characters.statusFilter}
              onStatusFilterChange={
                viewRestoration.handleCharactersStatusFilterChange
              }
              initialScrollTop={viewMemory.characters.scrollTop}
              onScrollTopChange={viewRestoration.handleCharactersScrollTopChange}
              onRetry={() => void data.bootstrapQuery.refetch()}
              onOpenCharacter={(characterId) => {
                setCharacterEditReturnSessionId(null);
                viewMemory.clearCharacterEdit(characterId);
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "character-edit", id: characterId },
                    resolvedSessionId,
                  ),
                );
              }}
              onCreateCharacter={() => {
                setCharacterEditReturnSessionId(null);
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "character-edit" },
                    resolvedSessionId,
                  ),
                );
              }}
              onImportFile={handleImportCharacterFile}
            />
          ) : search.view === "character-edit" ? (
            <CharacterEditView
              key={search.id ?? "new"}
              character={editingCharacter}
              isCreate={!search.id}
              isMissing={
                Boolean(search.id) &&
                !editingCharacter &&
                Boolean(data.bootstrap)
              }
              boundLorebooks={editingCharacterLorebooks}
              sessionCount={editingCharacterSessionCount}
              initialTab={viewRestoration.characterEditState?.activeTab}
              onTabChange={viewRestoration.characterEditHandlers?.onTabChange}
              initialScrollTop={viewRestoration.characterEditState?.scrollTop}
              onScrollTopChange={
                viewRestoration.characterEditHandlers?.onScrollTopChange
              }
              backLabel={
                characterEditReturnSessionId &&
                characterEditReturnSessionId === resolvedSessionId
                  ? "返回对话"
                  : "角色卡"
              }
              onBack={() => {
                const returnToChat =
                  Boolean(characterEditReturnSessionId) &&
                  characterEditReturnSessionId === resolvedSessionId;
                requestNavigate(
                  buildWorkspaceSearch(
                    returnToChat ? { view: "chat" } : { view: "characters" },
                    resolvedSessionId,
                  ),
                );
              }}
              onCreate={characterMutations.createCharacter}
              onUpdate={characterMutations.updateCharacter}
              onDelete={characterMutations.deleteCharacter}
              onExport={characterMutations.exportCharacter}
              onStartChat={handleStartChatWithCharacter}
              onOpenLorebook={(lorebookId) => {
                viewMemory.clearLorebookDetail(lorebookId);
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "lorebook-detail", id: lorebookId },
                    resolvedSessionId,
                  ),
                );
              }}
              onCreateLorebookForChar={(charId) => {
                nav.setPendingLorebookCharId(charId);
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "lorebook-detail" },
                    resolvedSessionId,
                  ),
                );
              }}
              onOpenTools={() => {
                requestNavigate(
                  buildWorkspaceSearch({ view: "tools" }, resolvedSessionId),
                );
              }}
              onCreatedNavigate={(createdId) => {
                registerDirtyGuard(null);
                commitNavigate(
                  buildWorkspaceSearch(
                    { view: "character-edit", id: createdId },
                    resolvedSessionId,
                  ),
                  true,
                );
              }}
              onReloadLatest={() => data.bootstrapQuery.refetch()}
              onRegisterDirtyGuard={registerDirtyGuard}
            />
          ) : search.view === "personas" ? (
            <PersonaListView
              personas={personas}
              isPickMode={search.pick === "1"}
              activeSessionId={resolvedSessionId}
              activeSessionProfile={activeSession ? activeSessionProfile : null}
              activeSessionTitle={
                data.displaySessionDetail?.session.title ??
                activeSessionSummary?.title ??
                null
              }
              activeSessionPersonaId={
                data.displaySessionDetail?.session.personaId ??
                activeSessionSummary?.personaId ??
                null
              }
              isInitialLoading={
                !data.bootstrap && data.bootstrapQuery.isPending
              }
              isError={!data.bootstrap && data.bootstrapQuery.isError}
              errorMessage={
                data.bootstrapQuery.error instanceof Error
                  ? data.bootstrapQuery.error.message
                  : undefined
              }
              initialQuery={viewMemory.personas.query}
              onQueryChange={viewRestoration.handlePersonasQueryChange}
              initialSearchScope={viewMemory.personas.searchScope}
              onSearchScopeChange={
                viewRestoration.handlePersonasSearchScopeChange
              }
              initialScrollTop={viewMemory.personas.scrollTop}
              onScrollTopChange={viewRestoration.handlePersonasScrollTopChange}
              onRetry={() => void data.bootstrapQuery.refetch()}
              onBackToChat={() => {
                requestNavigate(
                  buildWorkspaceSearch({ view: "chat" }, resolvedSessionId),
                );
              }}
              onCreatePersona={() => {
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "persona-edit", pick: search.pick },
                    resolvedSessionId,
                  ),
                );
              }}
              onEditPersona={(personaId) => {
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "persona-edit", id: personaId, pick: search.pick },
                    resolvedSessionId,
                  ),
                );
              }}
              onPickPersona={async (personaId, personaName) => {
                if (!resolvedSessionId) {
                  return;
                }
                const ok = await personaMutations.bindPersonaToSession(
                  resolvedSessionId,
                  personaId,
                  personaName,
                  data.activeSessionDetail?.session.version ??
                    activeSessionSummary?.version,
                );
                if (ok) {
                  commitNavigate(
                    buildWorkspaceSearch({ view: "chat" }, resolvedSessionId),
                  );
                }
              }}
            />
          ) : search.view === "persona-edit" ? (
            <PersonaEditView
              persona={editingPersona}
              isCreate={!search.id}
              pickMode={search.pick === "1"}
              isMissing={
                Boolean(search.id) &&
                !editingPersona &&
                Boolean(data.bootstrap)
              }
              activeSessionId={resolvedSessionId}
              activeSessionProfile={activeSession ? activeSessionProfile : null}
              activeSessionTitle={
                data.displaySessionDetail?.session.title ??
                activeSessionSummary?.title ??
                null
              }
              isBoundToActiveSession={Boolean(
                resolvedSessionId &&
                  editingPersona &&
                  (data.displaySessionDetail?.session.personaId ??
                    activeSessionSummary?.personaId) === editingPersona.id,
              )}
              onBack={() => {
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "personas", pick: search.pick },
                    resolvedSessionId,
                  ),
                );
              }}
              onReturnToChat={() => {
                commitNavigate(
                  buildWorkspaceSearch({ view: "chat" }, resolvedSessionId),
                );
              }}
              onCreate={personaMutations.createPersona}
              onUpdate={personaMutations.updatePersona}
              onDelete={personaMutations.deletePersona}
              onBindToActiveSession={async (personaId, personaName) => {
                if (!resolvedSessionId) {
                  return false;
                }
                return personaMutations.bindPersonaToSession(
                  resolvedSessionId,
                  personaId,
                  personaName,
                  data.activeSessionDetail?.session.version ??
                    activeSessionSummary?.version,
                );
              }}
              onReloadLatest={() => data.bootstrapQuery.refetch()}
              onRegisterDirtyGuard={registerDirtyGuard}
            />
          ) : search.view === "lorebooks" ? (
            <LorebookLibraryView
              lorebooks={lorebooksList}
              characters={characters}
              isInitialLoading={
                !data.lorebooksQuery.data && data.lorebooksQuery.isPending
              }
              isError={!data.lorebooksQuery.data && data.lorebooksQuery.isError}
              errorMessage={
                data.lorebooksQuery.error instanceof Error
                  ? data.lorebooksQuery.error.message
                  : undefined
              }
              isImporting={lorebookMutations.isImporting}
              initialQuery={viewMemory.lorebooks.query}
              onQueryChange={viewRestoration.handleLorebooksQueryChange}
              initialSearchScope={viewMemory.lorebooks.searchScope}
              onSearchScopeChange={
                viewRestoration.handleLorebooksSearchScopeChange
              }
              initialScopeFilter={viewMemory.lorebooks.scopeFilter}
              onScopeFilterChange={
                viewRestoration.handleLorebooksScopeFilterChange
              }
              initialEnabledFilter={viewMemory.lorebooks.enabledFilter}
              onEnabledFilterChange={
                viewRestoration.handleLorebooksEnabledFilterChange
              }
              indexingJobsByBookId={lorebookIndexStatus.visibleJobsByBookId}
              initialScrollTop={viewMemory.lorebooks.scrollTop}
              onScrollTopChange={viewRestoration.handleLorebooksScrollTopChange}
              onRetry={() => void data.lorebooksQuery.refetch()}
              onOpenLorebook={(lorebookId, searchQuery, searchScope) => {
                const effectiveScope: SearchScope = searchQuery
                  ? (searchScope ?? "all")
                  : "all";
                viewMemory.clearLorebookDetail(lorebookId);
                viewMemory.patchLorebookDetail(lorebookId, {
                  searchScope: effectiveScope,
                });
                requestNavigate(
                  buildWorkspaceSearch(
                    {
                      view: "lorebook-detail",
                      id: lorebookId,
                      q: searchQuery,
                      scope: toSearchScopeParam(effectiveScope),
                    },
                    resolvedSessionId,
                  ),
                );
              }}
              onCreateLorebook={() => {
                nav.setPendingLorebookCharId(null);
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "lorebook-detail" },
                    resolvedSessionId,
                  ),
                );
              }}
              onToggleEnabled={lorebookMutations.toggleLorebookEnabledOptimistic}
              onImportFile={(file) => lorebookMutations.importLorebookFile(file)}
              onExportLorebook={lorebookMutations.exportLorebook}
            />
          ) : search.view === "lorebook-detail" ? (
            <LorebookDetailView
              key={search.id ?? "new"}
              lorebook={activeLorebook}
              isCreate={!search.id}
              isMissing={
                Boolean(search.id) &&
                !activeLorebook &&
                Boolean(data.lorebooksQuery.data)
              }
              defaultCharacterId={nav.pendingLorebookCharId}
              characters={characters}
              initialQuery={search.q ?? ""}
              onQueryChange={viewRestoration.handleLorebookDetailQueryChange}
              initialSearchScope={
                search.scope ??
                viewRestoration.lorebookDetailState?.searchScope ??
                "all"
              }
              onSearchScopeChange={
                viewRestoration.handleLorebookDetailSearchScopeChange
              }
              initialStatusFilter={
                viewRestoration.lorebookDetailState?.statusFilter
              }
              onStatusFilterChange={
                viewRestoration.lorebookDetailHandlers?.onStatusFilterChange
              }
              initialEnabledFilter={
                viewRestoration.lorebookDetailState?.enabledFilter
              }
              onEnabledFilterChange={
                viewRestoration.lorebookDetailHandlers?.onEnabledFilterChange
              }
              indexingJob={
                activeLorebook
                  ? (lorebookIndexStatus.visibleJobsByBookId.get(
                      activeLorebook.id,
                    ) ?? null)
                  : null
              }
              initialCompactOverride={
                viewRestoration.lorebookDetailState?.compactOverride
              }
              onCompactOverrideChange={
                viewRestoration.lorebookDetailHandlers?.onCompactOverrideChange
              }
              initialVisibleCount={
                viewRestoration.lorebookDetailState?.visibleCount
              }
              onVisibleCountChange={
                viewRestoration.lorebookDetailHandlers?.onVisibleCountChange
              }
              initialScrollTop={viewRestoration.lorebookDetailState?.scrollTop}
              onScrollTopChange={
                viewRestoration.lorebookDetailHandlers?.onScrollTopChange
              }
              onBack={() => {
                nav.setPendingLorebookCharId(null);
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "lorebooks" },
                    resolvedSessionId,
                  ),
                );
              }}
              onCreateLorebook={lorebookMutations.createLorebook}
              onUpdateLorebook={lorebookMutations.updateLorebook}
              onDeleteLorebook={lorebookMutations.deleteLorebook}
              onExportLorebook={lorebookMutations.exportLorebook}
              onReindexLorebook={lorebookMutations.reindexLorebook}
              isReindexing={
                activeLorebook !== null &&
                (lorebookMutations.reindexingBookIds.has(activeLorebook.id) ||
                  lorebookIndexStatus.enrichingBookIds.has(activeLorebook.id))
              }
              onToggleEntryEnabled={
                lorebookMutations.toggleEntryEnabledOptimistic
              }
              onCreateEntry={(lorebookId, activeQuery, activeScope) => {
                requestNavigate(
                  buildWorkspaceSearch(
                    {
                      view: "lore-entry-edit",
                      id: lorebookId,
                      q: activeQuery || undefined,
                      scope: activeScope
                        ? toSearchScopeParam(activeScope)
                        : undefined,
                    },
                    resolvedSessionId,
                  ),
                );
              }}
              onOpenEntry={(lorebookId, entryId, activeQuery, activeScope) => {
                requestNavigate(
                  buildWorkspaceSearch(
                    {
                      view: "lore-entry-edit",
                      id: lorebookId,
                      subId: entryId,
                      q: activeQuery || undefined,
                      scope: activeScope
                        ? toSearchScopeParam(activeScope)
                        : undefined,
                    },
                    resolvedSessionId,
                  ),
                );
              }}
              onCreatedNavigate={(createdId) => {
                nav.setPendingLorebookCharId(null);
                registerDirtyGuard(null);
                commitNavigate(
                  buildWorkspaceSearch(
                    { view: "lorebook-detail", id: createdId },
                    resolvedSessionId,
                  ),
                  true,
                );
              }}
              onReloadLatest={() => data.lorebooksQuery.refetch()}
              onRegisterDirtyGuard={registerDirtyGuard}
            />
          ) : search.view === "lore-entry-edit" ? (
            <LoreEntryEditView
              lorebook={activeLorebook}
              entry={activeLoreEntry}
              isCreate={!search.subId}
              isMissing={
                Boolean(data.lorebooksQuery.data) &&
                (!activeLorebook || (Boolean(search.subId) && !activeLoreEntry))
              }
              activeQuery={search.q ?? ""}
              activeSearchScope={search.scope ?? "all"}
              onBack={() => {
                requestNavigate(
                  search.id
                    ? buildWorkspaceSearch(
                        {
                          view: "lorebook-detail",
                          id: search.id,
                          q: search.q,
                          scope: search.scope,
                        },
                        resolvedSessionId,
                      )
                    : buildWorkspaceSearch(
                        { view: "lorebooks" },
                        resolvedSessionId,
                      ),
                );
              }}
              onNavigateEntry={(entryId) => {
                if (!search.id) {
                  return;
                }
                requestNavigate(
                  buildWorkspaceSearch(
                    {
                      view: "lore-entry-edit",
                      id: search.id,
                      subId: entryId,
                      q: search.q,
                      scope: search.scope,
                    },
                    resolvedSessionId,
                  ),
                );
              }}
              onCreateEntry={lorebookMutations.createEntry}
              onUpdateEntry={lorebookMutations.updateEntry}
              onDeleteEntry={lorebookMutations.deleteEntry}
              onRegisterDirtyGuard={registerDirtyGuard}
            />
          ) : search.view === "presets" ? (
            <PresetListView
              presets={presetsList}
              isInitialLoading={
                !data.presetsQuery.data && data.presetsQuery.isPending
              }
              isError={!data.presetsQuery.data && data.presetsQuery.isError}
              errorMessage={
                data.presetsQuery.error instanceof Error
                  ? data.presetsQuery.error.message
                  : undefined
              }
              initialQuery={viewMemory.presets.query}
              onQueryChange={viewRestoration.handlePresetsQueryChange}
              initialSearchScope={viewMemory.presets.searchScope}
              onSearchScopeChange={
                viewRestoration.handlePresetsSearchScopeChange
              }
              initialScrollTop={viewMemory.presets.scrollTop}
              onScrollTopChange={viewRestoration.handlePresetsScrollTopChange}
              onRetry={() => void data.presetsQuery.refetch()}
              onCreatePreset={() => {
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "preset-edit" },
                    resolvedSessionId,
                  ),
                );
              }}
              onOpenPreset={(presetId) => {
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "preset-edit", id: presetId },
                    resolvedSessionId,
                  ),
                );
              }}
              onActivatePreset={presetMutations.activatePresetOptimistic}
              onDuplicatePreset={presetMutations.duplicatePreset}
              onDeletePreset={presetMutations.removePreset}
            />
          ) : search.view === "preset-edit" ? (
            <PresetEditView
              preset={editingPreset}
              isCreate={!search.id}
              isMissing={
                Boolean(search.id) &&
                !editingPreset &&
                Boolean(data.presetsQuery.data)
              }
              totalPresetCount={presetsList.length}
              activeTab={presetSubTab}
              onTabChange={(nextTab) => {
                commitNavigate(
                  buildWorkspaceSearch(
                    { view: "preset-edit", id: search.id, tab: nextTab },
                    resolvedSessionId,
                  ),
                  true,
                );
              }}
              onBack={() => {
                requestNavigate(
                  buildWorkspaceSearch({ view: "presets" }, resolvedSessionId),
                );
              }}
              onCreatePreset={presetMutations.createPreset}
              onUpdateMeta={presetMutations.updateMeta}
              onSaveBlocks={presetMutations.saveBlocks}
              onDeletePreset={presetMutations.removePreset}
              onCreatedNavigate={(createdId) => {
                registerDirtyGuard(null);
                commitNavigate(
                  buildWorkspaceSearch(
                    { view: "preset-edit", id: createdId },
                    resolvedSessionId,
                  ),
                  true,
                );
              }}
              onReloadLatest={() => data.presetsQuery.refetch()}
              onRegisterDirtyGuard={registerDirtyGuard}
            />
          ) : search.view === "tools" &&
            activeToolsTab === "workspaces" &&
            search.id ? (
            <WorkspaceEditView
              key={search.id}
              workspaceId={search.id}
              onBack={() => {
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "tools", tab: "workspaces" },
                    resolvedSessionId,
                  ),
                );
              }}
              onCreatedNavigate={(createdId) => {
                registerDirtyGuard(null);
                commitNavigate(
                  buildWorkspaceSearch(
                    { view: "tools", tab: "workspaces", id: createdId },
                    resolvedSessionId,
                  ),
                  true,
                );
              }}
              onRegisterDirtyGuard={registerDirtyGuard}
            />
          ) : search.view === "tools" &&
            activeToolsTab === "servers" &&
            search.id ? (
            <McpServerEditView
              key={search.id}
              serverId={search.id}
              outboundProxyConfigured={
                data.bootstrap?.outboundProxyConfigured ?? false
              }
              onBack={() => {
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "tools", tab: "servers" },
                    resolvedSessionId,
                  ),
                );
              }}
              onCreatedNavigate={(createdId) => {
                registerDirtyGuard(null);
                commitNavigate(
                  buildWorkspaceSearch(
                    { view: "tools", tab: "servers", id: createdId },
                    resolvedSessionId,
                  ),
                  true,
                );
              }}
              onRegisterDirtyGuard={registerDirtyGuard}
            />
          ) : search.view === "skills" ? (
            <SkillsView />
          ) : search.view === "tools" ? (
            <ToolsView
              activeTab={activeToolsTab}
              onRequestProgramLeave={() => guard.setPendingLeaveTarget(search)}
              onTabChange={(nextTab: ToolsSubTab) => {
                const next = buildWorkspaceSearch(
                  {
                    view: "tools",
                    tab: nextTab,
                    ...(nextTab === "executions" && search.id ? { id: search.id } : {}),
                  },
                  resolvedSessionId,
                );
                // Other tabs keep the catalog draft mounted under the same guard.
                if (activeToolsTab === "programs" || nextTab === "programs") {
                  requestNavigate(next, { replace: true });
                } else {
                  commitNavigate(next, true);
                }
              }}
              activeSessionId={resolvedSessionId}
              activeSessionTitle={activeSession?.title ?? null}
              focusedExecutionId={
                activeToolsTab === "executions" ? (search.id ?? null) : null
              }
              serverOffsetMs={data.serverOffsetMs}
              busyExecutionIds={resolveApproval.busyExecutionIds}
              onApproveExecution={(record) => {
                void resolveApproval.resolve(record, "approve");
              }}
              onDenyExecution={(record) => {
                void resolveApproval.resolve(record, "deny");
              }}
              onCreateWorkspace={() => {
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "tools", tab: "workspaces", id: "new" },
                    resolvedSessionId,
                  ),
                );
              }}
              onEditWorkspace={(workspaceId) => {
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "tools", tab: "workspaces", id: workspaceId },
                    resolvedSessionId,
                  ),
                );
              }}
              onCreateMcpServer={() => {
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "tools", tab: "servers", id: "new" },
                    resolvedSessionId,
                  ),
                );
              }}
              onEditMcpServer={(serverId) => {
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "tools", tab: "servers", id: serverId },
                    resolvedSessionId,
                  ),
                );
              }}
              initialQuery={viewMemory.tools.query}
              onQueryChange={viewRestoration.handleToolsQueryChange}
              initialCategoryFilter={viewMemory.tools.categoryFilter}
              onCategoryFilterChange={
                viewRestoration.handleToolsCategoryFilterChange
              }
              initialSourceFilter={viewMemory.tools.sourceFilter}
              onSourceFilterChange={
                viewRestoration.handleToolsSourceFilterChange
              }
              initialStatusFilter={viewMemory.tools.statusFilter}
              onStatusFilterChange={
                viewRestoration.handleToolsStatusFilterChange
              }
              initialScrollTop={viewMemory.tools.scrollTop}
              onScrollTopChange={viewRestoration.handleToolsScrollTopChange}
              onRegisterDirtyGuard={registerDirtyGuard}
            />
          ) : search.view === "providers" ? (
            <ProviderOverviewView
              activeTab={activeProviderTab}
              onTabChange={(nextTab: ProviderSubTab) => {
                viewMemory.providers.lastTab = nextTab;
                commitNavigate(
                  buildWorkspaceSearch(
                    { view: "providers", tab: nextTab },
                    resolvedSessionId,
                  ),
                  true,
                );
              }}
              providers={providers}
              slots={slots}
              effectiveArchivistSlot={data.bootstrap?.effectiveArchivistSlot}
              outboundProxyConfigured={
                data.bootstrap?.outboundProxyConfigured ?? false
              }
              probeResults={providerMutations.probeResults}
              probedModels={providerMutations.probedModels}
              probingKey={providerMutations.probingKey}
              isInitialLoading={
                !data.bootstrap && data.bootstrapQuery.isPending
              }
              isError={!data.bootstrap && data.bootstrapQuery.isError}
              errorMessage={
                data.bootstrapQuery.error instanceof Error
                  ? data.bootstrapQuery.error.message
                  : undefined
              }
              initialEndpointQuery={viewMemory.providers.endpointQuery}
              onEndpointQueryChange={
                viewRestoration.handleProvidersEndpointQueryChange
              }
              initialProtocolFilter={viewMemory.providers.protocolFilter}
              onProtocolFilterChange={
                viewRestoration.handleProvidersProtocolFilterChange
              }
              initialScrollTop={
                viewMemory.providers.scrollTopByTab[activeProviderTab]
              }
              onScrollTopChange={viewRestoration.handleProvidersScrollTopChange}
              onRetry={() => void data.bootstrapQuery.refetch()}
              onCreateProvider={() => {
                viewMemory.providers.lastTab = activeProviderTab;
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "provider-edit" },
                    resolvedSessionId,
                  ),
                );
              }}
              onOpenProvider={(providerId) => {
                viewMemory.providers.lastTab = activeProviderTab;
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "provider-edit", id: providerId },
                    resolvedSessionId,
                  ),
                );
              }}
              onBindSlot={providerMutations.bindSlot}
              onProbeProvider={providerMutations.probeEndpoint}
            />
          ) : search.view === "provider-edit" ? (
            <ProviderEditView
              provider={editingProvider}
              isCreate={!search.id}
              isMissing={
                Boolean(search.id) &&
                !editingProvider &&
                Boolean(data.bootstrap)
              }
              outboundProxyConfigured={
                data.bootstrap?.outboundProxyConfigured ?? false
              }
              cachedModels={
                editingProvider
                  ? (providerMutations.probedModels[editingProvider.id] ?? [])
                  : []
              }
              lastProbeResult={
                editingProvider
                  ? (providerMutations.probeResults[editingProvider.id] ?? null)
                  : null
              }
              isProbing={
                providerMutations.probingKey ===
                (editingProvider?.id ?? "draft")
              }
              onBack={() => {
                requestNavigate(
                  buildWorkspaceSearch(
                    { view: "providers", tab: viewMemory.providers.lastTab },
                    resolvedSessionId,
                  ),
                );
              }}
              onCreate={providerMutations.createProvider}
              onUpdate={providerMutations.updateProvider}
              onDelete={providerMutations.deleteProvider}
              onProbe={providerMutations.probeEndpoint}
              onReloadLatest={() => data.bootstrapQuery.refetch()}
              onRegisterDirtyGuard={registerDirtyGuard}
            />
          ) : (
            <ContextParamsView
              activeTab={
                search.tab === "budget" || search.tab === "preview"
                  ? search.tab
                  : "params"
              }
              onTabChange={(nextTab: ContextSubTab) => {
                commitNavigate(
                  buildWorkspaceSearch(
                    { view: "context", tab: nextTab },
                    resolvedSessionId,
                  ),
                  true,
                );
              }}
              sessionId={resolvedSessionId}
              session={
                data.activeSessionDetail?.session ?? activeSessionSummary
              }
              ancestry={data.activeSessionDetail?.ancestry}
              lorebooks={lorebooksList}
              busyLoreEntryIds={sessionPrefs.busyLoreEntryIds}
              lastTurnRetrievedTrace={lastTurnRetrievedTrace}
              isStreaming={
                resolvedSessionId
                  ? streamingSessionIds.has(resolvedSessionId)
                  : false
              }
              onBackToChat={() => {
                requestNavigate(
                  buildWorkspaceSearch({ view: "chat" }, resolvedSessionId),
                );
              }}
              onReloadLatest={() =>
                Promise.all([
                  data.bootstrapQuery.refetch(),
                  data.sessionDetailQuery.refetch(),
                ])
              }
              onRegisterDirtyGuard={registerDirtyGuard}
              onRemovePinnedLore={(entryId) => {
                if (!resolvedSessionId) {
                  return Promise.resolve(null);
                }
                return sessionPrefs.toggleSessionLorePreference(
                  resolvedSessionId,
                  entryId,
                  "pin",
                );
              }}
              onRemoveMutedLore={(entryId) => {
                if (!resolvedSessionId) {
                  return Promise.resolve(null);
                }
                return sessionPrefs.toggleSessionLorePreference(
                  resolvedSessionId,
                  entryId,
                  "mute",
                );
              }}
            />
          )}
        </main>

        {workbenchVisible && resolvedSessionId ? (
          <ChatWorkbenchPane
            sessionId={resolvedSessionId}
            sessionState={workbench.sessionState}
            width={workbench.width}
            sizeTier={workbench.sizeTier}
            isMaximized={workbench.isMaximized}
            isNarrowViewport={isNarrowViewport}
            railCollapsed={effectiveRailCollapsed}
            overview={workbenchCoord.overview}
            attentionCount={workbenchAttentionCount}
            serverOffsetMs={data.serverOffsetMs}
            busyApprovalExecutionIds={resolveApproval.busyExecutionIds}
            onApproveExecution={(record) => {
              void resolveApproval.resolve(record, "approve");
            }}
            onDenyExecution={(record) => {
              void resolveApproval.resolve(record, "deny");
            }}
            onActivateTab={workbench.activateTab}
            onCloseTab={workbench.closeTab}
            onOpenStartTab={() => workbench.openStartTab()}
            onOpenRecordsTab={(filter) =>
              workbench.openRecordsTab({ filter })
            }
            onOpenResultTab={(payload) => workbench.openResultTab(payload)}
            onRecordsFilterChange={workbench.setRecordsFilter}
            onScrollTopChange={workbench.saveTabScrollTop}
            onWidthChange={workbench.setWidth}
            onToggleSplit={handleToggleSplit}
            onToggleMaximize={handleToggleMaximize}
            onCloseWorkbench={requestCloseWorkbench}
            onJumpToSourceNode={handleJumpToSourceNodeFromWorkbench}
            onOpenFullExecutions={(executionId) => {
              requestNavigate(
                buildWorkspaceSearch(
                  {
                    view: "tools",
                    tab: "executions",
                    ...(executionId ? { id: executionId } : {}),
                  },
                  resolvedSessionId,
                ),
              );
            }}
          />
        ) : closingWorkbench &&
          resolvedSessionId &&
          closingWorkbench.sessionId === resolvedSessionId &&
          search.view === "chat" ? (
          <ChatWorkbenchPane
            sessionId={resolvedSessionId}
            sessionState={workbench.sessionState}
            width={workbench.width}
            sizeTier={closingWorkbench.sizeTier}
            isMaximized={false}
            isNarrowViewport={false}
            railCollapsed={effectiveRailCollapsed}
            isClosing
            closingWidthCss={closingWorkbench.widthCss}
            onExitAnimationEnd={clearClosingWorkbench}
            overview={workbenchCoord.overview}
            attentionCount={workbenchAttentionCount}
            serverOffsetMs={data.serverOffsetMs}
            onActivateTab={workbench.activateTab}
            onCloseTab={workbench.closeTab}
            onOpenStartTab={() => workbench.openStartTab()}
            onOpenRecordsTab={(filter) =>
              workbench.openRecordsTab({ filter })
            }
            onOpenResultTab={(payload) => workbench.openResultTab(payload)}
            onRecordsFilterChange={workbench.setRecordsFilter}
            onScrollTopChange={workbench.saveTabScrollTop}
            onWidthChange={workbench.setWidth}
            onToggleSplit={handleToggleSplit}
            onToggleMaximize={handleToggleMaximize}
            onCloseWorkbench={requestCloseWorkbench}
            onJumpToSourceNode={handleJumpToSourceNodeFromWorkbench}
          />
        ) : null}

        <CommandPalette
          open={nav.commandPaletteOpen}
          onOpenChange={nav.setCommandPaletteOpen}
          activeSessionId={resolvedSessionId}
          sessions={sessions}
          characters={characters}
          personas={personas}
          lorebooks={data.lorebooks}
          presets={data.presets}
          onSelectTarget={(target) => requestNavigate(target)}
        />

        {/* Reset General Assistant single-session confirmation */}
        <ConfirmDialog
          open={pendingResetGeneral}
          onOpenChange={(open) => {
            if (!resetGeneralBusy) {
              setPendingResetGeneral(open);
            }
          }}
          title="开启新的通用对话？"
          description="将新建一个干净的通用对话，并清除旧的通用对话记录（不会影响任何角色对话）。"
          confirmLabel="开启新对话"
          cancelLabel="取消"
          tone="danger"
          busy={resetGeneralBusy}
          testId="reset-general-session-dialog"
          onConfirm={handleConfirmResetGeneralChat}
        />

        {/* Delete session confirmation */}
        <ConfirmDialog
          open={guard.pendingDeleteSession !== null}
          onOpenChange={guard.handleDeleteDialogOpenChange}
          title="删除此对话？"
          description={
            guard.pendingDeleteSession
              ? isGeneralSession(guard.pendingDeleteSession)
                ? `将永久删除「${guard.pendingDeleteSession.title}」及其全部 ${String(guard.pendingDeleteSession.messageCount)} 条消息与会话记忆，此操作无法撤销。`
                : `将永久删除「${guard.pendingDeleteSession.title}」及其全部 ${String(guard.pendingDeleteSession.messageCount)} 条消息与分支记忆（全局角色设定不受影响）。`
              : ""
          }
          confirmLabel="确认删除"
          cancelLabel="取消"
          tone="danger"
          busy={guard.deleteBusy}
          testId="delete-session-dialog"
          onConfirm={() => guard.handleConfirmDeleteSession(actions.deleteSession)}
        />

        {/* Dirty form three-way leave guard */}
        <ConfirmDialog
          open={guard.pendingLeaveTarget !== null}
          onOpenChange={guard.handleLeaveDialogOpenChange}
          title="有未保存的改动"
          description={
            guard.dirtyGuardRef.current?.label
              ? `「${guard.dirtyGuardRef.current.label}」尚有未保存的修改，离开前要如何处理？`
              : "当前页面尚有未保存的修改，离开前要如何处理？"
          }
          cancelLabel="继续编辑"
          secondaryLabel="放弃改动"
          confirmLabel="保存并离开"
          busy={guard.leaveBusy}
          testId="dirty-leave-dialog"
          onSecondary={() => guard.handleLeaveDiscard(actions.createSession)}
          onConfirm={() =>
            guard.handleLeaveSaveAndContinue(actions.createSession)
          }
        />
      </div>
    </ActionTooltipProvider>
  );
}
