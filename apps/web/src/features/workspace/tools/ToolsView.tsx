import { useQueryClient } from "@tanstack/react-query";
import { Plus, RefreshCw, RotateCcw, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { queryKeys } from "../../../lib/queryKeys.ts";
import type { StreamExecutionRecord } from "../hooks/streamExecutionState.ts";
import { WorkspaceListPane } from "../local-workspace/WorkspaceListPane.tsx";
import { ProgramsTabPane } from "../programs/ProgramsTabPane.tsx";
import { usePrograms } from "../programs/usePrograms.ts";
import { useWorkspaces } from "../local-workspace/useWorkspaces.ts";
import { WORKSPACE_MAX_COUNT } from "../local-workspace/workspacePresentation.ts";
import { McpServerListPane } from "../mcp/McpServerListPane.tsx";
import { MCP_DATA_NOTICE, MCP_MAX_SERVERS } from "../mcp/mcpPresentation.ts";
import { useMcpConnectionActions } from "../mcp/useMcpConnections.ts";
import { useMcpServers } from "../mcp/useMcpServers.ts";
import type { ToolsSubTab } from "../navigation.ts";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import { DirtySaveBar } from "../shared/DirtySaveBar.tsx";
import {
  type ActiveFilterChip,
  ActiveFilterStrip,
  FilterPopover,
  FilterPopoverGroup,
} from "../shared/FilterPopover.tsx";
import { CassiniArcs } from "../shared/Motifs.tsx";
import {
  DelayedSkeleton,
  OaButton,
  OaSwitch,
  SegmentedControl,
  StageHeader,
} from "../shared/Primitives.tsx";
import { useDirtySaveGuard } from "../shared/useDirtySaveGuard.ts";
import { useImeDebouncedSearch } from "../shared/useImeGuard.ts";
import { useRestoreScroll } from "../shared/useRestoreScroll.ts";
import { useHasTabSwitched } from "../shared/useTabReveal.ts";
import type {
  ToolCategoryFilter,
  ToolSourceFilter,
  ToolStatusFilter,
} from "../shared/viewMemory.ts";
import type { DirtyGuardHandler } from "../shell/WorkspaceShell.tsx";
import { OfflineMcpToolsSection } from "./OfflineMcpToolsSection.tsx";
import { ToolExecutionsView } from "./ToolExecutionsView.tsx";
import {
  TOOL_CATEGORY_LABELS,
  TOOL_SOURCE_LABELS,
  buildMcpServiceLabelMap,
  buildToolDisplayRow,
  flattenCatalogTools,
  getPolicyOfflineMcpTools,
} from "./toolPresentation.ts";
import {
  useGlobalToolPolicy,
  useScopedToolPolicyDraft,
  useToolCatalog,
} from "./useTools.ts";

const TOOLS_TAB_OPTIONS = [
  { value: "catalog" as const, label: "工具清单", testId: "tools-tab-catalog" },
  {
    value: "workspaces" as const,
    label: "工作区",
    testId: "tools-tab-workspaces",
  },
  {
    value: "programs" as const,
    label: "指定程序",
    testId: "tools-tab-programs",
  },
  { value: "servers" as const, label: "MCP 服务", testId: "tools-tab-servers" },
  {
    value: "executions" as const,
    label: "执行记录",
    testId: "tools-tab-executions",
  },
] as const;

export interface ToolsViewProps {
  readonly activeTab?: ToolsSubTab;
  readonly onTabChange?: (next: ToolsSubTab) => void;
  readonly onRequestProgramLeave: () => void;
  readonly activeSessionId?: string | null;
  readonly activeSessionTitle?: string | null;
  readonly focusedExecutionId?: string | null;
  readonly serverOffsetMs?: number;
  readonly busyExecutionIds?: ReadonlySet<string>;
  readonly onApproveExecution?: (
    record: StreamExecutionRecord,
  ) => void | Promise<void>;
  readonly onDenyExecution?: (
    record: StreamExecutionRecord,
  ) => void | Promise<void>;
  readonly onCreateWorkspace?: () => void;
  readonly onEditWorkspace?: (workspaceId: string) => void;
  readonly onCreateMcpServer?: () => void;
  readonly onEditMcpServer?: (serverId: string) => void;
  readonly initialQuery: string;
  readonly onQueryChange: (query: string) => void;
  readonly initialCategoryFilter: ToolCategoryFilter;
  readonly onCategoryFilterChange: (filter: ToolCategoryFilter) => void;
  readonly initialSourceFilter: ToolSourceFilter;
  readonly onSourceFilterChange: (filter: ToolSourceFilter) => void;
  readonly initialStatusFilter: ToolStatusFilter;
  readonly onStatusFilterChange: (filter: ToolStatusFilter) => void;
  readonly initialScrollTop: number;
  readonly onScrollTopChange: (scrollTop: number) => void;
  readonly onRegisterDirtyGuard: (handler: DirtyGuardHandler | null) => void;
}

export function ToolsView({
  activeTab = "catalog",
  onTabChange,
  onRequestProgramLeave,
  activeSessionId = null,
  activeSessionTitle = null,
  focusedExecutionId = null,
  serverOffsetMs = 0,
  busyExecutionIds,
  onApproveExecution,
  onDenyExecution,
  onCreateWorkspace,
  onEditWorkspace,
  onCreateMcpServer,
  onEditMcpServer,
  initialQuery,
  onQueryChange,
  initialCategoryFilter,
  onCategoryFilterChange,
  initialSourceFilter,
  onSourceFilterChange,
  initialStatusFilter,
  onStatusFilterChange,
  initialScrollTop,
  onScrollTopChange,
  onRegisterDirtyGuard,
}: ToolsViewProps) {
  const queryClient = useQueryClient();
  const hasTabSwitched = useHasTabSwitched(activeTab);
  const catalogQuery = useToolCatalog();
  const policyQuery = useGlobalToolPolicy();

  const catalog = useMemo(
    () => flattenCatalogTools(catalogQuery.data),
    [catalogQuery.data],
  );
  const policy = policyQuery.data;
  const offlineMcpTools = useMemo(
    () => getPolicyOfflineMcpTools(policy),
    [policy],
  );
  const hasMcpCatalogTools = useMemo(
    () =>
      catalog.some((item) => item.source === "mcp") ||
      offlineMcpTools.length > 0,
    [catalog, offlineMcpTools.length],
  );
  const mcpServersQuery = useMcpServers({
    enabled: activeTab === "servers" || hasMcpCatalogTools,
  });
  const workspacesQuery = useWorkspaces({
    enabled: activeTab === "workspaces",
  });
  const programsQuery = usePrograms({
    enabled: activeTab === "programs",
  });
  const connActions = useMcpConnectionActions();

  const workspaces = workspacesQuery.workspaces;
  const workspacesAtLimit = workspaces.length >= WORKSPACE_MAX_COUNT;
  const mcpServers = mcpServersQuery.data?.servers ?? [];
  const mcpAtLimit = mcpServers.length >= MCP_MAX_SERVERS;
  const mcpServiceLabels = useMemo(
    () => buildMcpServiceLabelMap(mcpServers),
    [mcpServers],
  );
  const mcpServersById = useMemo(() => {
    const map = new Map<string, (typeof mcpServers)[number]>();
    for (const server of mcpServers) {
      map.set(server.id, server);
    }
    return map;
  }, [mcpServers]);
  const reconnectingServerIds = useMemo(() => {
    const set = new Set<string>();
    for (const [id, op] of connActions.inFlightOpById) {
      if (op === "connect") {
        set.add(id);
      }
    }
    return set;
  }, [connActions.inFlightOpById]);

  const [categoryFilter, setCategoryFilter] = useState<ToolCategoryFilter>(
    initialCategoryFilter,
  );
  const [sourceFilter, setSourceFilter] =
    useState<ToolSourceFilter>(initialSourceFilter);
  const [statusFilter, setStatusFilter] =
    useState<ToolStatusFilter>(initialStatusFilter);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshingWorkspaces, setRefreshingWorkspaces] = useState(false);
  const [refreshingServers, setRefreshingServers] = useState(false);
  const [refreshingExecutions, setRefreshingExecutions] = useState(false);

  const search = useImeDebouncedSearch(initialQuery, 140);

  useEffect(() => {
    onQueryChange(search.debouncedValue);
  }, [onQueryChange, search.debouncedValue]);

  useEffect(() => {
    onCategoryFilterChange(categoryFilter);
  }, [categoryFilter, onCategoryFilterChange]);

  useEffect(() => {
    onSourceFilterChange(sourceFilter);
  }, [onSourceFilterChange, sourceFilter]);

  useEffect(() => {
    onStatusFilterChange(statusFilter);
  }, [onStatusFilterChange, statusFilter]);

  const reloadAll = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([catalogQuery.refetch(), policyQuery.refetch()]);
    } finally {
      setRefreshing(false);
    }
  }, [catalogQuery, policyQuery]);

  const reloadWorkspaces = useCallback(async () => {
    setRefreshingWorkspaces(true);
    try {
      await workspacesQuery.refetch();
    } finally {
      setRefreshingWorkspaces(false);
    }
  }, [workspacesQuery]);

  const reloadServers = useCallback(async () => {
    setRefreshingServers(true);
    try {
      await Promise.all([
        mcpServersQuery.refetch(),
        queryClient.invalidateQueries({
          queryKey: queryKeys.mcpConnectionsRoot(),
        }),
      ]);
    } finally {
      setRefreshingServers(false);
    }
  }, [mcpServersQuery, queryClient]);

  const reloadExecutions = useCallback(async () => {
    if (!activeSessionId) {
      return;
    }
    setRefreshingExecutions(true);
    try {
      await queryClient.refetchQueries({
        queryKey: queryKeys.sessionToolExecutions(activeSessionId),
      });
    } finally {
      setRefreshingExecutions(false);
    }
  }, [activeSessionId, queryClient]);

  const draft = useScopedToolPolicyDraft({
    scope: "global",
    ownerId: null,
    catalog,
    policy,
    onReload: reloadAll,
  });

  useDirtySaveGuard({
    enabled: activeTab !== "programs",
    label: "全局工具权限",
    isDirty: draft.isDirty,
    isSavingRef: draft.isSavingRef,
    onSave: async () => {
      const outcome = await draft.save();
      return outcome.ok;
    },
    onDiscard: draft.discard,
    onRegisterDirtyGuard,
  });

  const isInitialLoading =
    (!catalogQuery.data && catalogQuery.isPending) ||
    (!policyQuery.data && policyQuery.isPending);
  const isError =
    (!catalogQuery.data && catalogQuery.isError) ||
    (!policyQuery.data && policyQuery.isError);
  const errorMessage =
    catalogQuery.error instanceof Error
      ? catalogQuery.error.message
      : policyQuery.error instanceof Error
        ? policyQuery.error.message
        : undefined;

  const { scrollRef, handleScroll } = useRestoreScroll({
    scrollKey: "tools",
    initialScrollTop,
    isReady: !isInitialLoading || catalog.length > 0,
    onScrollTopChange,
  });

  const policyById = useMemo(() => {
    const map = new Map<
      string,
      NonNullable<typeof policy>["tools"][number]
    >();
    for (const item of policy?.tools ?? []) {
      map.set(item.toolId, item);
    }
    return map;
  }, [policy]);

  const rows = useMemo(
    () =>
      catalog.map((def) =>
        buildToolDisplayRow(
          def,
          policyById.get(def.toolId) ?? null,
          "global",
          draft.draftChoices[def.toolId],
          "rp",
          mcpServiceLabels,
        ),
      ),
    [catalog, draft.draftChoices, mcpServiceLabels, policyById],
  );

  const counts = useMemo(() => {
    let knowledge = 0;
    let action = offlineMcpTools.length;
    let builtin = 0;
    let mcp = offlineMcpTools.length;
    let enabled = 0;
    let disabled = offlineMcpTools.length;
    for (const row of rows) {
      if (row.definition.category === "knowledge") {
        knowledge += 1;
      } else {
        action += 1;
      }
      if (row.definition.source === "builtin") {
        builtin += 1;
      } else {
        mcp += 1;
      }
      if (row.effective) {
        enabled += 1;
      } else {
        disabled += 1;
      }
    }
    return {
      total: rows.length + offlineMcpTools.length,
      knowledge,
      action,
      builtin,
      mcp,
      enabled,
      disabled,
    };
  }, [offlineMcpTools.length, rows]);

  const trimmedQuery = search.debouncedValue.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();

  const filteredRows = useMemo(() => {
    return rows.filter((row) => {
      if (
        categoryFilter !== "all" &&
        row.definition.category !== categoryFilter
      ) {
        return false;
      }
      if (sourceFilter !== "all" && row.definition.source !== sourceFilter) {
        return false;
      }
      if (statusFilter === "enabled" && !row.effective) {
        return false;
      }
      if (statusFilter === "disabled" && row.effective) {
        return false;
      }
      if (normalizedQuery.length > 0) {
        const haystack = [
          row.definition.displayName,
          row.definition.description,
          row.categoryLabel,
          row.sourceLabel,
          row.serviceLabel ?? "",
          row.remoteName ?? "",
          ...row.effectLabels,
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(normalizedQuery)) {
          return false;
        }
      }
      return true;
    });
  }, [categoryFilter, normalizedQuery, rows, sourceFilter, statusFilter]);

  const filteredOfflineTools = useMemo(() => {
    return offlineMcpTools.filter((tool) => {
      if (categoryFilter === "knowledge") {
        return false;
      }
      if (sourceFilter === "builtin") {
        return false;
      }
      if (statusFilter === "enabled") {
        return false;
      }
      if (normalizedQuery.length > 0) {
        const serviceLabel = mcpServiceLabels.get(tool.serviceId) ?? "";
        const haystack = [
          tool.remoteName,
          serviceLabel,
          TOOL_SOURCE_LABELS.mcp,
          "服务离线",
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(normalizedQuery)) {
          return false;
        }
      }
      return true;
    });
  }, [
    categoryFilter,
    mcpServiceLabels,
    normalizedQuery,
    offlineMcpTools,
    sourceFilter,
    statusFilter,
  ]);

  const activeFilterChips = useMemo<readonly ActiveFilterChip[]>(() => {
    const chips: ActiveFilterChip[] = [];
    if (categoryFilter !== "all") {
      chips.push({
        key: "category",
        label: `分类：${TOOL_CATEGORY_LABELS[categoryFilter]}`,
        testId: "tools-chip-category",
        onRemove: () => setCategoryFilter("all"),
      });
    }
    if (sourceFilter !== "all") {
      chips.push({
        key: "source",
        label: `来源：${TOOL_SOURCE_LABELS[sourceFilter]}`,
        testId: "tools-chip-source",
        onRemove: () => setSourceFilter("all"),
      });
    }
    if (statusFilter !== "all") {
      chips.push({
        key: "status",
        label: `状态：${statusFilter === "enabled" ? "已开启" : "已关闭"}`,
        testId: "tools-chip-status",
        onRemove: () => setStatusFilter("all"),
      });
    }
    return chips;
  }, [categoryFilter, sourceFilter, statusFilter]);

  const resetFilters = () => {
    setCategoryFilter("all");
    setSourceFilter("all");
    setStatusFilter("all");
  };

  return (
    <div
      data-testid="tools-view"
      className="oa-stage-enter flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <StageHeader
        left={
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="truncate text-oa-title leading-[1.3] font-semibold tracking-[-0.01em] text-[var(--oa-ink-1)]">
              工具
            </h1>
            {activeTab === "catalog" ? (
              <span className="oa-tnum shrink-0 font-mono text-oa-ctl text-[var(--oa-ink-3)]">
                {String(counts.total)}
              </span>
            ) : activeTab === "workspaces" && workspacesQuery.data ? (
              <span
                data-testid="workspace-count"
                className="oa-tnum shrink-0 font-mono text-oa-ctl text-[var(--oa-ink-3)]"
              >
                {`${String(workspaces.length)} / ${String(WORKSPACE_MAX_COUNT)}`}
              </span>
            ) : activeTab === "servers" && mcpServersQuery.data ? (
              <span
                data-testid="mcp-server-count"
                className="oa-tnum shrink-0 font-mono text-oa-ctl text-[var(--oa-ink-3)]"
              >
                {`${String(mcpServers.length)} / ${String(MCP_MAX_SERVERS)}`}
              </span>
            ) : null}
          </div>
        }
        center={
          onTabChange ? (
            <SegmentedControl
              value={activeTab}
              options={TOOLS_TAB_OPTIONS}
              onChange={onTabChange}
              ariaLabel="工具页面视图切换"
              compact
            />
          ) : undefined
        }
        right={
          activeTab === "workspaces" ? (
            <div className="flex items-center gap-2">
              <OaButton
                variant="secondary"
                size="sm"
                aria-label="刷新工作区列表"
                data-testid="workspace-refresh-btn"
                disabled={refreshingWorkspaces}
                onClick={() => {
                  void reloadWorkspaces();
                }}
              >
                <RefreshCw
                  className={`size-3.5 ${refreshingWorkspaces ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
                <span className="hidden sm:inline">刷新</span>
              </OaButton>
              {onCreateWorkspace ? (
                <OaButton
                  variant="primary"
                  size="sm"
                  data-testid="workspace-create-btn"
                  disabled={workspacesAtLimit}
                  title={
                    workspacesAtLimit
                      ? `已达到 ${String(WORKSPACE_MAX_COUNT)} 个工作区上限`
                      : undefined
                  }
                  onClick={onCreateWorkspace}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  <span>登记工作区</span>
                </OaButton>
              ) : null}
            </div>
          ) : activeTab === "servers" ? (
            <div className="flex items-center gap-2">
              <OaButton
                variant="secondary"
                size="sm"
                aria-label="刷新 MCP 服务列表"
                data-testid="mcp-refresh-btn"
                disabled={refreshingServers}
                onClick={() => {
                  void reloadServers();
                }}
              >
                <RefreshCw
                  className={`size-3.5 ${refreshingServers ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
                <span className="hidden sm:inline">刷新</span>
              </OaButton>
              {onCreateMcpServer ? (
                <OaButton
                  variant="primary"
                  size="sm"
                  data-testid="mcp-create-btn"
                  disabled={mcpAtLimit}
                  title={
                    mcpAtLimit
                      ? `已达到 ${String(MCP_MAX_SERVERS)} 个服务登记上限`
                      : undefined
                  }
                  onClick={onCreateMcpServer}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  <span>添加服务</span>
                </OaButton>
              ) : null}
            </div>
          ) : activeTab === "executions" ? (
            <OaButton
              variant="secondary"
              size="sm"
              data-testid="executions-refresh-btn"
              disabled={!activeSessionId || refreshingExecutions}
              onClick={() => {
                void reloadExecutions();
              }}
            >
              <RefreshCw
                className={`size-3.5 ${refreshingExecutions ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              <span>刷新</span>
            </OaButton>
          ) : (
            <OaButton
              variant="secondary"
              size="sm"
              data-testid="tools-refresh-btn"
              disabled={refreshing}
              onClick={() => {
                void reloadAll();
              }}
            >
              <RefreshCw
                className={`size-3.5 ${refreshing ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              <span>刷新</span>
            </OaButton>
          )
        }
      />

      <div
        ref={scrollRef}
        data-testid="tools-scroll"
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto px-5 pt-2 pb-28 sm:px-8"
      >
        <div className="oa-optical-col oa-col">
          {/* Keep catalog pane mounted across tab switches (GR-06) so dirty switches never reset */}
          <div
            className={
              activeTab === "catalog"
                ? hasTabSwitched
                  ? "oa-stage-enter"
                  : ""
                : "hidden"
            }
          >
          {/* Layer 1: compact search + anchored FilterPopover */}
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <div className="flex min-w-[200px] flex-1 items-center gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] py-1.5 pr-2 pl-3.5 transition-[border-color,background-color] duration-[140ms] focus-within:border-[var(--oa-line-hover)] focus-within:bg-[var(--oa-field-focus)]">
              <Search
                className="size-4 shrink-0 text-[var(--oa-ink-3)]"
                aria-hidden="true"
              />
              <input
                type="text"
                data-testid="tools-search-input"
                value={search.inputValue}
                aria-label="搜索工具"
                placeholder="搜索工具名称或说明…"
                onChange={(e) => search.setInputValue(e.target.value)}
                {...search.ime.compositionProps}
                onKeyDown={(e) => {
                  if (search.ime.isConfirmBlocked(e)) {
                    if (e.key === "Escape" || e.key === "Enter") {
                      e.stopPropagation();
                    }
                    return;
                  }
                  if (e.key === "Escape" && search.inputValue.length > 0) {
                    e.preventDefault();
                    e.stopPropagation();
                    search.setImmediate("");
                  }
                }}
                className="min-w-0 flex-1 bg-transparent py-0.5 text-oa-body text-[var(--oa-ink-1)] placeholder:text-[var(--oa-ink-3)] focus:outline-none focus-visible:outline-none"
              />
              {search.inputValue.length > 0 ? (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => search.setImmediate("")}
                  className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}
            </div>

            <FilterPopover
              activeCount={activeFilterChips.length}
              onReset={resetFilters}
              ariaLabel="筛选工具"
              triggerTestId="tools-filter-btn"
              popupTestId="tools-filter-popover"
              resetTestId="tools-filter-reset"
            >
              <FilterPopoverGroup
                label="分类"
                value={categoryFilter}
                defaultValue="all"
                onChange={setCategoryFilter}
                options={[
                  {
                    value: "all",
                    label: "全部",
                    count: counts.total,
                    testId: "tools-filter-cat-all",
                  },
                  {
                    value: "knowledge",
                    label: "档案检索",
                    count: counts.knowledge,
                    testId: "tools-filter-cat-knowledge",
                  },
                  {
                    value: "action",
                    label: "行动工具",
                    count: counts.action,
                    testId: "tools-filter-cat-action",
                  },
                ]}
              />
              <FilterPopoverGroup
                label="来源"
                value={sourceFilter}
                defaultValue="all"
                onChange={setSourceFilter}
                options={[
                  {
                    value: "all",
                    label: "全部",
                    count: counts.total,
                    testId: "tools-filter-src-all",
                  },
                  {
                    value: "builtin",
                    label: "内置",
                    count: counts.builtin,
                    testId: "tools-filter-src-builtin",
                  },
                  {
                    value: "mcp",
                    label: TOOL_SOURCE_LABELS.mcp,
                    count: counts.mcp,
                    testId: "tools-filter-src-mcp",
                  },
                ]}
              />
              <FilterPopoverGroup
                label="状态"
                value={statusFilter}
                defaultValue="all"
                onChange={setStatusFilter}
                options={[
                  {
                    value: "all",
                    label: "全部",
                    count: counts.total,
                    testId: "tools-filter-status-all",
                  },
                  {
                    value: "enabled",
                    label: "已开启",
                    count: counts.enabled,
                    testId: "tools-filter-status-enabled",
                  },
                  {
                    value: "disabled",
                    label: "已关闭",
                    count: counts.disabled,
                    testId: "tools-filter-status-disabled",
                  },
                ]}
              />
            </FilterPopover>
          </div>

          {activeFilterChips.length > 0 ? (
            <div className="mb-3">
              <ActiveFilterStrip
                chips={activeFilterChips}
                summary={`显示 ${String(filteredRows.length + filteredOfflineTools.length)} / ${String(counts.total)} 项`}
                onClear={resetFilters}
                clearTestId="tools-filter-clear"
              />
            </div>
          ) : null}

          {isInitialLoading &&
          rows.length === 0 &&
          offlineMcpTools.length === 0 ? (
            <div className="space-y-3 py-4" aria-label="正在加载工具清单">
              <DelayedSkeleton className="h-20 w-full" />
              <DelayedSkeleton className="h-20 w-full" />
              <DelayedSkeleton className="h-20 w-full" />
            </div>
          ) : isError && rows.length === 0 && offlineMcpTools.length === 0 ? (
            <div className="py-16 text-center">
              <p className="text-oa-ctl text-[var(--oa-ink-1)]">
                加载工具清单失败
              </p>
              {errorMessage ? (
                <p className="mt-1 text-oa-meta text-[var(--oa-ink-3)]">
                  {errorMessage}
                </p>
              ) : null}
              <div className="mt-4">
                <OaButton
                  variant="secondary"
                  size="sm"
                  onClick={() => void reloadAll()}
                >
                  重试
                </OaButton>
              </div>
            </div>
          ) : rows.length === 0 && offlineMcpTools.length === 0 ? (
            <div className="relative flex flex-col items-center justify-center py-20 text-center">
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                <CassiniArcs />
              </div>
              <div className="relative z-[var(--oa-z-base)] max-w-sm">
                <p className="text-oa-lead font-medium text-[var(--oa-ink-1)]">
                  暂无可用工具
                </p>
                <p className="mt-2 text-oa-meta leading-relaxed text-[var(--oa-ink-3)]">
                  当前服务端未注册可配置工具。
                </p>
              </div>
            </div>
          ) : filteredRows.length === 0 && filteredOfflineTools.length === 0 ? (
            <div className="py-16 text-center">
              <p className="text-oa-ctl text-[var(--oa-ink-2)]">
                {trimmedQuery
                  ? `没有匹配「${trimmedQuery}」的工具`
                  : "没有符合当前筛选条件的工具"}
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                {trimmedQuery.length > 0 ? (
                  <OaButton
                    variant="secondary"
                    size="sm"
                    onClick={() => search.setImmediate("")}
                  >
                    清空搜索
                  </OaButton>
                ) : null}
                {activeFilterChips.length > 0 ? (
                  <OaButton
                    variant="secondary"
                    size="sm"
                    onClick={resetFilters}
                  >
                    重置筛选
                  </OaButton>
                ) : null}
              </div>
            </div>
          ) : (
            <>
              {filteredRows.some(row => row.isMcp && !row.isUnsupportedSchema) ? (
                <p className="py-2 text-oa-micro text-[var(--oa-ink-3)]">{MCP_DATA_NOTICE} 仅将你已核实的工具标记为只读。「自动批准」将跳过常规确认，标记不会限制服务实际行为。</p>
              ) : null}
              {filteredRows.length > 0 ? (
                <ul
                  aria-label="工具清单"
                  className="divide-y divide-[var(--oa-rule)]"
                >
                  {filteredRows.map((row) => {
                    const { definition } = row;
                    const needsReconfirm = row.reason === "definition_changed";
                    const isOverridden = row.choice !== "inherit";
                    const metaSegments = [
                      row.categoryLabel,
                      row.sourceLabel,
                      ...(row.serviceLabel ? [row.serviceLabel] : []),
                      ...row.effectLabels,
                      row.budgetLabel,
                    ];
                    return (
                      <li
                        key={definition.toolId}
                        data-testid={`tool-row-${definition.toolId}`}
                        className="flex flex-col gap-3 py-4 sm:flex-row sm:items-start sm:justify-between sm:gap-4"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <span
                              className={`text-oa-body font-medium ${
                                row.isMcp ? "font-mono" : ""
                              } ${
                                row.effective
                                  ? "text-[var(--oa-ink-1)]"
                                  : "text-[var(--oa-ink-2)]"
                              }`}
                            >
                              {row.cleanDisplayName}
                            </span>
                            <span
                              data-testid={`tool-status-${definition.toolId}`}
                              className={`shrink-0 rounded-[var(--oa-r-in)] px-1.5 py-0.5 text-oa-micro ${
                                row.statusTone === "warn"
                                  ? "bg-[var(--oa-warn-soft)] text-[var(--oa-warn)]"
                                  : row.effective && row.choice === "enabled"
                                    ? "bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
                                    : "bg-[var(--oa-fill-soft)] text-[var(--oa-ink-3)]"
                              }`}
                            >
                              {row.statusLabel}
                            </span>
                            {row.isBuiltinManualOnly ? (
                              <span className="shrink-0 rounded-[var(--oa-r-in)] bg-[var(--oa-warn-soft)] px-1.5 py-0.5 text-oa-micro text-[var(--oa-warn)]">
                                暂不向模型开放
                              </span>
                            ) : null}
                          </div>

                          <p
                            className={`text-oa-meta leading-relaxed ${
                              row.isUnsupportedSchema
                                ? "text-[var(--oa-warn)]"
                                : "text-[var(--oa-ink-3)]"
                            }`}
                          >
                            {row.isUnsupportedSchema
                              ? (row.reasonLabel ?? definition.description)
                              : definition.description}
                          </p>

                          <div className="oa-tnum flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-oa-micro text-[var(--oa-ink-3)]">
                            {metaSegments.map((seg, idx) => (
                              <span
                                key={`${definition.toolId}-meta-${String(idx)}`}
                                className="inline-flex items-center gap-1.5"
                              >
                                {idx > 0 ? (
                                  <span
                                    aria-hidden="true"
                                    className="text-[var(--oa-ink-4)]"
                                  >
                                    ·
                                  </span>
                                ) : null}
                                <span>{seg}</span>
                              </span>
                            ))}
                            {!row.isUnsupportedSchema &&
                            row.reasonLabel &&
                            row.reason !== "global_disabled" &&
                            row.reason !== "manual_only" ? (
                              <span className="inline-flex items-center gap-1.5 text-[var(--oa-warn)]">
                                <span
                                  aria-hidden="true"
                                  className="text-[var(--oa-ink-4)]"
                                >
                                  ·
                                </span>
                                <span>{row.reasonLabel}</span>
                              </span>
                            ) : null}
                          </div>
                        </div>

                        <div className="flex shrink-0 flex-wrap items-center gap-2.5 sm:pt-0.5">
                          {row.isMcp && row.effective && !needsReconfirm &&
                            !definition.effects.some(e => ["write", "execute", "billable"].includes(e)) ? (
                            <span className="inline-flex items-center gap-2 text-oa-micro text-[var(--oa-ink-2)]">
                              本机标记只读
                              <OaSwitch testId={`tool-read-only-${definition.toolId}`}
                                ariaLabel={`标记「${row.cleanDisplayName}」为只读，自动批准时免确认`}
                                checked={draft.readOnlyMarks[definition.fingerprint] ?? !!policyById.get(definition.toolId)?.readOnly}
                                disabled={draft.isSaving || !policy}
                                onCheckedChange={checked => draft.setReadOnlyMarks(prev => ({ ...prev, [definition.fingerprint]: checked }))} />
                            </span>
                          ) : null}
                          {isOverridden && !row.isUnsupportedSchema ? (
                            <button
                              type="button"
                              data-testid={`tool-reset-${definition.toolId}`}
                              disabled={draft.isSaving}
                              onClick={() =>
                                draft.setToolChoice(
                                  definition.toolId,
                                  "inherit",
                                )
                              }
                              className="inline-flex h-7 items-center gap-1 rounded-full px-2 text-oa-micro text-[var(--oa-ink-3)] transition-colors duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:cursor-not-allowed disabled:opacity-40"
                            >
                              <RotateCcw
                                className="size-3"
                                aria-hidden="true"
                              />
                              <span>恢复默认</span>
                            </button>
                          ) : null}

                          {row.isUnsupportedSchema ? (
                            <ActionTooltip
                              disabled
                              disabledReason={row.enableDisabledReason}
                              data-testid={`tool-unsupported-${definition.toolId}`}
                              className="inline-flex h-8 items-center rounded-full border border-[var(--oa-line-soft)] px-3 text-oa-micro text-[var(--oa-ink-3)] aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                            >
                              无法启用
                            </ActionTooltip>
                          ) : needsReconfirm ? (
                            <OaButton
                              variant="secondary"
                              size="sm"
                              data-testid={`tool-reconfirm-${definition.toolId}`}
                              disabled={draft.isSaving}
                              onClick={() =>
                                draft.setToolChoice(
                                  definition.toolId,
                                  "enabled",
                                  {
                                    reconfirm: true,
                                  },
                                )
                              }
                            >
                              重新确认并开启
                            </OaButton>
                          ) : (
                            <OaSwitch
                              testId={`tool-switch-${definition.toolId}`}
                              checked={row.effective}
                              disabled={draft.isSaving || !policy}
                              ariaLabel={`切换「${row.cleanDisplayName}」全局开关`}
                              onCheckedChange={(checked) => {
                                draft.setToolChoice(
                                  definition.toolId,
                                  checked ? "enabled" : "disabled",
                                );
                              }}
                            />
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              <OfflineMcpToolsSection
                tools={filteredOfflineTools}
                mcpServiceLabels={mcpServiceLabels}
                serversById={mcpServersById}
                reconnectingServerIds={reconnectingServerIds}
                draftChoices={draft.draftChoices}
                disabled={draft.isSaving || !policy}
                testIdPrefix="global-tools"
                onStageRevoke={(toolId, nextChoice) => {
                  draft.setToolChoice(toolId, nextChoice);
                }}
                onReconnectServer={(server) => {
                  void connActions.connect(server);
                }}
              />
            </>
          )}
          </div>

          {activeTab === "workspaces" ? (
            <div className={hasTabSwitched ? "oa-stage-enter" : ""}>
              <WorkspaceListPane
                workspaces={workspaces}
                isInitialLoading={
                  !workspacesQuery.data && workspacesQuery.isPending
                }
                isError={!workspacesQuery.data && workspacesQuery.isError}
                errorMessage={
                  workspacesQuery.error instanceof Error
                    ? workspacesQuery.error.message
                    : undefined
                }
                serverOffsetMs={serverOffsetMs}
                onRetry={() => {
                  void reloadWorkspaces();
                }}
                onCreateWorkspace={() => {
                  onCreateWorkspace?.();
                }}
                onEditWorkspace={(workspaceId) => {
                  onEditWorkspace?.(workspaceId);
                }}
              />
            </div>
          ) : null}

          {activeTab === "programs" ? (
            <div className={hasTabSwitched ? "oa-stage-enter" : ""}>
              <ProgramsTabPane
                onRequestLeave={onRequestProgramLeave}
                programs={programsQuery.programs}
                isInitialLoading={!programsQuery.data && programsQuery.isPending}
                isError={!programsQuery.data && programsQuery.isError}
                errorMessage={
                  programsQuery.error instanceof Error
                    ? programsQuery.error.message
                    : undefined
                }
                onRetry={() => {
                  void programsQuery.refetch();
                }}
                onRegisterDirtyGuard={onRegisterDirtyGuard}
              />
            </div>
          ) : null}

          {activeTab === "servers" ? (
            <div className={hasTabSwitched ? "oa-stage-enter" : ""}>
              <McpServerListPane
                servers={mcpServers}
                isInitialLoading={
                  !mcpServersQuery.data && mcpServersQuery.isPending
                }
                isError={!mcpServersQuery.data && mcpServersQuery.isError}
                errorMessage={
                  mcpServersQuery.error instanceof Error
                    ? mcpServersQuery.error.message
                    : undefined
                }
                serverOffsetMs={serverOffsetMs}
                onRetry={() => {
                  void reloadServers();
                }}
                onCreateServer={() => {
                  onCreateMcpServer?.();
                }}
                onEditServer={(serverId) => {
                  onEditMcpServer?.(serverId);
                }}
                onOpenCatalogWithMcp={() => {
                  setSourceFilter("mcp");
                  onTabChange?.("catalog");
                }}
              />
            </div>
          ) : null}

          {activeTab === "executions" ? (
            <div className={hasTabSwitched ? "oa-stage-enter" : ""}>
              <ToolExecutionsView
                sessionId={activeSessionId}
                sessionTitle={activeSessionTitle}
                focusedExecutionId={focusedExecutionId}
                serverOffsetMs={serverOffsetMs}
                busyExecutionIds={busyExecutionIds}
                onApproveExecution={onApproveExecution}
                onDenyExecution={onDenyExecution}
              />
            </div>
          ) : null}
        </div>
      </div>

      <DirtySaveBar
        isDirty={draft.isDirty}
        isSaving={draft.isSaving}
        canSave={!draft.isSaving && Boolean(policy)}
        saveLabel="保存权限"
        onDiscard={draft.discard}
        onSave={() => {
          void draft.save();
        }}
        conflictMessage={draft.conflictMessage}
        onReloadLatest={() => {
          void draft.reloadLatest();
        }}
      />
    </div>
  );
}
