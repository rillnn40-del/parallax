import { type MutableRefObject, useCallback, useMemo, useRef } from "react";
import type {
  LoreEnabledFilter,
  LoreEntryStatusFilter,
  LorebookScopeFilter,
} from "../lorebooks/useLorebooks.ts";
import type { MemoryPhaseFilter } from "../memory/useMemoryStage.ts";
import {
  type ProviderSubTab,
  type WorkspaceSearch,
  buildWorkspaceSearch,
} from "../navigation.ts";
import {
  type SearchScope,
  toSearchScopeParam,
} from "../shared/ScopedSearchInput.tsx";
import {
  type CharacterEditMemory,
  type CharacterStatusFilter,
  type ProviderProtocolFilter,
  type ToolCategoryFilter,
  type ToolSourceFilter,
  type ToolStatusFilter,
  type WorkspaceViewMemory,
  createWorkspaceViewMemory,
} from "../shared/viewMemory.ts";

export interface UseWorkspaceViewMemoryOptions {
  readonly search: WorkspaceSearch;
  readonly latestSearchRef: MutableRefObject<WorkspaceSearch>;
  readonly resolvedSessionId: string | null;
  readonly commitNavigate: (next: WorkspaceSearch, replace?: boolean) => void;
}

/**
 * Maintains shell-scoped view restoration snapshots (scroll offsets, search queries,
 * scopes, filter chips, pagination, and lorebook-detail `?q=&scope=` URL sync)
 * across drill-down and browser back/forward navigation.
 */
export function useWorkspaceViewMemory({
  search,
  latestSearchRef,
  resolvedSessionId,
  commitNavigate,
}: UseWorkspaceViewMemoryOptions) {
  const viewMemoryRef = useRef<WorkspaceViewMemory | null>(null);
  if (viewMemoryRef.current === null) {
    viewMemoryRef.current = createWorkspaceViewMemory();
  }
  const viewMemory = viewMemoryRef.current;

  const handleLedgerQueryChange = useCallback(
    (q: string) => {
      viewMemory.memory.query = q;
    },
    [viewMemory],
  );

  const handleLedgerPhaseFilterChange = useCallback(
    (phaseFilter: MemoryPhaseFilter) => {
      viewMemory.memory.phaseFilter = phaseFilter;
    },
    [viewMemory],
  );

  const handleLedgerShowSupersededChange = useCallback(
    (showSuperseded: boolean) => {
      viewMemory.memory.showSuperseded = showSuperseded;
    },
    [viewMemory],
  );

  const handleLedgerScrollTopChange = useCallback(
    (scrollTop: number) => {
      viewMemory.memory.ledgerScrollTop = scrollTop;
    },
    [viewMemory],
  );

  const handleCharactersQueryChange = useCallback(
    (q: string) => {
      viewMemory.characters.query = q;
    },
    [viewMemory],
  );

  const handleCharactersSearchScopeChange = useCallback(
    (scope: SearchScope) => {
      viewMemory.characters.searchScope = scope;
    },
    [viewMemory],
  );

  const handleCharactersStatusFilterChange = useCallback(
    (statusFilter: CharacterStatusFilter) => {
      viewMemory.characters.statusFilter = statusFilter;
    },
    [viewMemory],
  );

  const handleCharactersScrollTopChange = useCallback(
    (scrollTop: number) => {
      viewMemory.characters.scrollTop = scrollTop;
    },
    [viewMemory],
  );

  const handlePersonasQueryChange = useCallback(
    (q: string) => {
      viewMemory.personas.query = q;
    },
    [viewMemory],
  );

  const handlePersonasSearchScopeChange = useCallback(
    (scope: SearchScope) => {
      viewMemory.personas.searchScope = scope;
    },
    [viewMemory],
  );

  const handlePersonasScrollTopChange = useCallback(
    (scrollTop: number) => {
      viewMemory.personas.scrollTop = scrollTop;
    },
    [viewMemory],
  );

  const handleLorebooksQueryChange = useCallback(
    (q: string) => {
      viewMemory.lorebooks.query = q;
    },
    [viewMemory],
  );

  const handleLorebooksSearchScopeChange = useCallback(
    (scope: SearchScope) => {
      viewMemory.lorebooks.searchScope = scope;
    },
    [viewMemory],
  );

  const handleLorebooksScopeFilterChange = useCallback(
    (scopeFilter: LorebookScopeFilter) => {
      viewMemory.lorebooks.scopeFilter = scopeFilter;
    },
    [viewMemory],
  );

  const handleLorebooksEnabledFilterChange = useCallback(
    (enabledFilter: LoreEnabledFilter) => {
      viewMemory.lorebooks.enabledFilter = enabledFilter;
    },
    [viewMemory],
  );

  const handleLorebooksScrollTopChange = useCallback(
    (scrollTop: number) => {
      viewMemory.lorebooks.scrollTop = scrollTop;
    },
    [viewMemory],
  );

  const handlePresetsQueryChange = useCallback(
    (q: string) => {
      viewMemory.presets.query = q;
    },
    [viewMemory],
  );

  const handlePresetsSearchScopeChange = useCallback(
    (scope: SearchScope) => {
      viewMemory.presets.searchScope = scope;
    },
    [viewMemory],
  );

  const handlePresetsScrollTopChange = useCallback(
    (scrollTop: number) => {
      viewMemory.presets.scrollTop = scrollTop;
    },
    [viewMemory],
  );

  const handleToolsQueryChange = useCallback(
    (query: string) => {
      viewMemory.tools.query = query;
    },
    [viewMemory],
  );

  const handleToolsCategoryFilterChange = useCallback(
    (categoryFilter: ToolCategoryFilter) => {
      viewMemory.tools.categoryFilter = categoryFilter;
    },
    [viewMemory],
  );

  const handleToolsSourceFilterChange = useCallback(
    (sourceFilter: ToolSourceFilter) => {
      viewMemory.tools.sourceFilter = sourceFilter;
    },
    [viewMemory],
  );

  const handleToolsStatusFilterChange = useCallback(
    (statusFilter: ToolStatusFilter) => {
      viewMemory.tools.statusFilter = statusFilter;
    },
    [viewMemory],
  );

  const handleToolsScrollTopChange = useCallback(
    (scrollTop: number) => {
      viewMemory.tools.scrollTop = scrollTop;
    },
    [viewMemory],
  );

  const handleProvidersEndpointQueryChange = useCallback(
    (query: string) => {
      viewMemory.providers.endpointQuery = query;
    },
    [viewMemory],
  );

  const handleProvidersProtocolFilterChange = useCallback(
    (protocolFilter: ProviderProtocolFilter) => {
      viewMemory.providers.protocolFilter = protocolFilter;
    },
    [viewMemory],
  );

  const handleProvidersScrollTopChange = useCallback(
    (scrollTop: number, tab: ProviderSubTab) => {
      viewMemory.providers.scrollTopByTab[tab] = scrollTop;
    },
    [viewMemory],
  );

  const syncLorebookDetailSearch = useCallback(
    (patch: { readonly q?: string; readonly scope?: SearchScope }) => {
      const current = latestSearchRef.current;
      if (current.view !== "lorebook-detail" || !current.id) {
        return;
      }
      const nextQ =
        patch.q !== undefined
          ? patch.q.trim().length > 0
            ? patch.q
            : undefined
          : current.q;
      const nextScope =
        patch.scope !== undefined
          ? toSearchScopeParam(patch.scope)
          : current.scope;
      if (patch.scope !== undefined) {
        viewMemory.patchLorebookDetail(current.id, {
          searchScope: patch.scope,
        });
      }
      if ((current.q ?? undefined) === nextQ && current.scope === nextScope) {
        return;
      }
      const nextSearch = buildWorkspaceSearch(
        {
          view: "lorebook-detail",
          id: current.id,
          q: nextQ,
          scope: nextScope,
        },
        resolvedSessionId,
      );
      latestSearchRef.current = nextSearch;
      commitNavigate(nextSearch, true);
    },
    [commitNavigate, latestSearchRef, resolvedSessionId, viewMemory],
  );

  const handleLorebookDetailQueryChange = useCallback(
    (q: string) => {
      syncLorebookDetailSearch({ q });
    },
    [syncLorebookDetailSearch],
  );

  const handleLorebookDetailSearchScopeChange = useCallback(
    (scope: SearchScope) => {
      syncLorebookDetailSearch({ scope });
    },
    [syncLorebookDetailSearch],
  );

  const detailLorebookId =
    search.view === "lorebook-detail" ? (search.id ?? null) : null;
  const lorebookDetailState = detailLorebookId
    ? viewMemory.getLorebookDetail(detailLorebookId)
    : null;

  const lorebookDetailHandlers = useMemo(() => {
    if (!detailLorebookId) {
      return null;
    }
    return {
      onStatusFilterChange: (statusFilter: LoreEntryStatusFilter) => {
        viewMemory.patchLorebookDetail(detailLorebookId, { statusFilter });
      },
      onEnabledFilterChange: (enabledFilter: LoreEnabledFilter) => {
        viewMemory.patchLorebookDetail(detailLorebookId, { enabledFilter });
      },
      onCompactOverrideChange: (compactOverride: boolean | null) => {
        viewMemory.patchLorebookDetail(detailLorebookId, { compactOverride });
      },
      onVisibleCountChange: (visibleCount: number) => {
        viewMemory.patchLorebookDetail(detailLorebookId, { visibleCount });
      },
      onScrollTopChange: (scrollTop: number) => {
        viewMemory.patchLorebookDetail(detailLorebookId, { scrollTop });
      },
    };
  }, [detailLorebookId, viewMemory]);

  const editCharacterId =
    search.view === "character-edit" ? (search.id ?? null) : null;
  const characterEditState = editCharacterId
    ? viewMemory.getCharacterEdit(editCharacterId)
    : null;

  const characterEditHandlers = useMemo(() => {
    if (!editCharacterId) {
      return null;
    }
    return {
      onTabChange: (activeTab: CharacterEditMemory["activeTab"]) => {
        viewMemory.patchCharacterEdit(editCharacterId, { activeTab });
      },
      onScrollTopChange: (scrollTop: number) => {
        viewMemory.patchCharacterEdit(editCharacterId, { scrollTop });
      },
    };
  }, [editCharacterId, viewMemory]);

  const handleChatScrollTopChange = useCallback(
    (scrollTop: number) => {
      if (resolvedSessionId) {
        viewMemory.chatScrollTopBySession.set(resolvedSessionId, scrollTop);
      }
    },
    [resolvedSessionId, viewMemory],
  );

  const clearSessionScrollTop = useCallback(
    (sessionId: string) => {
      viewMemory.chatScrollTopBySession.delete(sessionId);
    },
    [viewMemory],
  );

  return {
    viewMemory,
    handleLedgerQueryChange,
    handleLedgerPhaseFilterChange,
    handleLedgerShowSupersededChange,
    handleLedgerScrollTopChange,
    handleCharactersQueryChange,
    handleCharactersSearchScopeChange,
    handleCharactersStatusFilterChange,
    handleCharactersScrollTopChange,
    handlePersonasQueryChange,
    handlePersonasSearchScopeChange,
    handlePersonasScrollTopChange,
    handleLorebooksQueryChange,
    handleLorebooksSearchScopeChange,
    handleLorebooksScopeFilterChange,
    handleLorebooksEnabledFilterChange,
    handleLorebooksScrollTopChange,
    handlePresetsQueryChange,
    handlePresetsSearchScopeChange,
    handlePresetsScrollTopChange,
    handleToolsQueryChange,
    handleToolsCategoryFilterChange,
    handleToolsSourceFilterChange,
    handleToolsStatusFilterChange,
    handleToolsScrollTopChange,
    handleProvidersEndpointQueryChange,
    handleProvidersProtocolFilterChange,
    handleProvidersScrollTopChange,
    handleLorebookDetailQueryChange,
    handleLorebookDetailSearchScopeChange,
    lorebookDetailState,
    lorebookDetailHandlers,
    characterEditState,
    characterEditHandlers,
    handleChatScrollTopChange,
    clearSessionScrollTop,
  } as const;
}
