import type { McpServerDto } from "@parallax/shared";
import { Plus, Search, X } from "lucide-react";
import { useMemo, useState } from "react";
import { formatCalibratedRelativeTime } from "../../../lib/api.ts";
import { ConfirmDialog } from "../shared/ConfirmDialog.tsx";
import {
  type ActiveFilterChip,
  ActiveFilterStrip,
  FilterPopover,
  FilterPopoverGroup,
} from "../shared/FilterPopover.tsx";
import { CassiniArcs } from "../shared/Motifs.tsx";
import { DelayedSkeleton, OaButton } from "../shared/Primitives.tsx";
import { useImeDebouncedSearch } from "../shared/useImeGuard.ts";
import { McpQuickGrantPanel } from "./McpQuickGrantPanel.tsx";
import { McpServerActionsMenu } from "./McpServerActionsMenu.tsx";
import { McpTrustDialog } from "./McpTrustDialog.tsx";
import {
  MCP_MAX_AUTO_CONNECT,
  MCP_MAX_SERVERS,
  MCP_TRANSPORT_LABELS,
  type McpConnectionState,
  type McpTransportFilter,
  type McpTrustFilter,
  buildMcpDuplicateNameSet,
  countAutoConnectServers,
  formatMcpServerSummary,
  formatMcpShortTag,
  isMcpAutoConnectEnabled,
  resolveMcpConnectionBadge,
  resolveMcpTrustBadge,
} from "./mcpPresentation.ts";
import {
  useMcpConnectionActions,
  useMcpServerConnections,
} from "./useMcpConnections.ts";
import { useMcpServerMutations } from "./useMcpServers.ts";

export interface McpServerListPaneProps {
  readonly servers: readonly McpServerDto[];
  readonly isInitialLoading: boolean;
  readonly isError: boolean;
  readonly errorMessage?: string;
  readonly serverOffsetMs?: number;
  readonly onRetry: () => void;
  readonly onCreateServer: () => void;
  readonly onEditServer: (serverId: string) => void;
  readonly onOpenCatalogWithMcp?: () => void;
}

interface TrustDialogTarget {
  readonly serverId: string;
  readonly mode: "trust" | "revoke";
}

export function McpServerListPane({
  servers,
  isInitialLoading,
  isError,
  errorMessage,
  serverOffsetMs = 0,
  onRetry,
  onCreateServer,
  onEditServer,
  onOpenCatalogWithMcp,
}: McpServerListPaneProps) {
  const mutations = useMcpServerMutations();
  const connections = useMcpServerConnections(servers);
  const connActions = useMcpConnectionActions();
  const search = useImeDebouncedSearch("", 140);
  const [transportFilter, setTransportFilter] =
    useState<McpTransportFilter>("all");
  const [trustFilter, setTrustFilter] = useState<McpTrustFilter>("all");
  const [trustDialog, setTrustDialog] = useState<TrustDialogTarget | null>(
    null,
  );
  const [trustDialogError, setTrustDialogError] = useState<string | null>(null);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [expandedServerIds, setExpandedServerIds] = useState<
    ReadonlySet<string>
  >(() => new Set());

  const duplicateNames = useMemo(
    () => buildMcpDuplicateNameSet(servers),
    [servers],
  );

  const counts = useMemo(() => {
    let stdio = 0;
    let http = 0;
    let trusted = 0;
    let untrusted = 0;
    for (const server of servers) {
      if (server.transport === "stdio") {
        stdio += 1;
      } else {
        http += 1;
      }
      if (server.trusted) {
        trusted += 1;
      } else {
        untrusted += 1;
      }
    }
    return {
      total: servers.length,
      stdio,
      http,
      trusted,
      untrusted,
    };
  }, [servers]);

  const trimmedQuery = search.debouncedValue.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();

  const filteredServers = useMemo(() => {
    return servers.filter((server) => {
      if (transportFilter !== "all" && server.transport !== transportFilter) {
        return false;
      }
      if (trustFilter === "trusted" && !server.trusted) {
        return false;
      }
      if (trustFilter === "untrusted" && server.trusted) {
        return false;
      }
      if (normalizedQuery.length > 0) {
        const haystack =
          server.transport === "stdio"
            ? [
                server.name,
                server.command,
                server.cwd,
                ...server.args,
                ...server.envKeys,
                MCP_TRANSPORT_LABELS.stdio,
              ]
                .join(" ")
                .toLowerCase()
            : [server.name, server.url, MCP_TRANSPORT_LABELS.http]
                .join(" ")
                .toLowerCase();
        if (!haystack.includes(normalizedQuery)) {
          return false;
        }
      }
      return true;
    });
  }, [normalizedQuery, servers, transportFilter, trustFilter]);

  const activeFilterChips = useMemo<readonly ActiveFilterChip[]>(() => {
    const chips: ActiveFilterChip[] = [];
    if (transportFilter !== "all") {
      chips.push({
        key: "transport",
        label: `方式：${MCP_TRANSPORT_LABELS[transportFilter]}`,
        testId: "mcp-chip-transport",
        onRemove: () => setTransportFilter("all"),
      });
    }
    if (trustFilter !== "all") {
      chips.push({
        key: "trust",
        label: `状态：${trustFilter === "trusted" ? "已信任" : "未信任"}`,
        testId: "mcp-chip-trust",
        onRemove: () => setTrustFilter("all"),
      });
    }
    return chips;
  }, [transportFilter, trustFilter]);

  const resetFilters = () => {
    setTransportFilter("all");
    setTrustFilter("all");
  };

  const toggleServerTools = (serverId: string) => {
    setExpandedServerIds((prev) => {
      const next = new Set(prev);
      if (next.has(serverId)) {
        next.delete(serverId);
      } else {
        next.add(serverId);
      }
      return next;
    });
  };

  const expandServerTools = (serverId: string) => {
    setExpandedServerIds((prev) => {
      if (prev.has(serverId)) {
        return prev;
      }
      const next = new Set(prev);
      next.add(serverId);
      return next;
    });
  };

  const liveTrustServer = useMemo(
    () =>
      trustDialog
        ? (servers.find((item) => item.id === trustDialog.serverId) ?? null)
        : null,
    [servers, trustDialog],
  );

  const liveDeleteServer = useMemo(
    () =>
      deleteTargetId
        ? (servers.find((item) => item.id === deleteTargetId) ?? null)
        : null,
    [deleteTargetId, servers],
  );

  const isAtLimit = servers.length >= MCP_MAX_SERVERS;
  const nowMs = Date.now();

  return (
    <div data-testid="mcp-server-list-pane">
      {/* Compact search + FilterPopover */}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="flex min-w-[200px] flex-1 items-center gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] py-1.5 pr-2 pl-3.5 transition-[border-color,background-color] duration-[140ms] focus-within:border-[var(--oa-line-hover)] focus-within:bg-[var(--oa-field-focus)]">
          <Search
            className="size-4 shrink-0 text-[var(--oa-ink-3)]"
            aria-hidden="true"
          />
          <input
            type="text"
            data-testid="mcp-search-input"
            value={search.inputValue}
            aria-label="搜索 MCP 服务"
            placeholder="搜索服务名称、程序路径或地址…"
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
          ariaLabel="筛选 MCP 服务"
          triggerTestId="mcp-filter-btn"
          popupTestId="mcp-filter-popover"
          resetTestId="mcp-filter-reset"
        >
          <FilterPopoverGroup
            label="连接方式"
            value={transportFilter}
            defaultValue="all"
            onChange={setTransportFilter}
            options={[
              {
                value: "all",
                label: "全部",
                count: counts.total,
                testId: "mcp-filter-transport-all",
              },
              {
                value: "stdio",
                label: MCP_TRANSPORT_LABELS.stdio,
                count: counts.stdio,
                testId: "mcp-filter-transport-stdio",
              },
              {
                value: "http",
                label: MCP_TRANSPORT_LABELS.http,
                count: counts.http,
                testId: "mcp-filter-transport-http",
              },
            ]}
          />
          <FilterPopoverGroup
            label="信任状态"
            value={trustFilter}
            defaultValue="all"
            onChange={setTrustFilter}
            options={[
              {
                value: "all",
                label: "全部",
                count: counts.total,
                testId: "mcp-filter-trust-all",
              },
              {
                value: "trusted",
                label: "已信任",
                count: counts.trusted,
                testId: "mcp-filter-trust-trusted",
              },
              {
                value: "untrusted",
                label: "未信任",
                count: counts.untrusted,
                testId: "mcp-filter-trust-untrusted",
              },
            ]}
          />
        </FilterPopover>
      </div>

      {activeFilterChips.length > 0 ? (
        <div className="mb-3">
          <ActiveFilterStrip
            chips={activeFilterChips}
            summary={`显示 ${String(filteredServers.length)} / ${String(servers.length)} 项`}
            onClear={resetFilters}
            clearTestId="mcp-filter-clear"
          />
        </div>
      ) : null}

      {isAtLimit ? (
        <p className="mb-4 text-oa-meta text-[var(--oa-warn)]">
          已达到 {String(MCP_MAX_SERVERS)} 项服务上限，删除不需要的服务后可继续添加。
        </p>
      ) : null}

      {isInitialLoading && servers.length === 0 ? (
        <div className="space-y-3 py-4" aria-label="正在加载 MCP 服务列表">
          <DelayedSkeleton className="h-24 w-full" />
          <DelayedSkeleton className="h-24 w-full" />
        </div>
      ) : isError && servers.length === 0 ? (
        <div className="py-16 text-center">
          <p className="text-oa-ctl text-[var(--oa-ink-1)]">
            加载 MCP 服务列表失败
          </p>
          {errorMessage ? (
            <p className="mt-1 text-oa-meta text-[var(--oa-ink-3)]">
              {errorMessage}
            </p>
          ) : null}
          <div className="mt-4">
            <OaButton variant="secondary" size="sm" onClick={onRetry}>
              重试
            </OaButton>
          </div>
        </div>
      ) : servers.length === 0 ? (
        <div className="relative flex flex-col items-center justify-center py-20 text-center">
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <CassiniArcs />
          </div>
          <div className="relative z-[var(--oa-z-base)] max-w-sm">
            <p className="text-oa-lead font-medium text-[var(--oa-ink-1)]">
              尚未登记 MCP 服务
            </p>
            <p className="mt-2 text-oa-meta leading-relaxed text-[var(--oa-ink-3)]">
              登记本地程序或远程服务，核对参数并连接后即可原地勾选启用工具。
            </p>
            <div className="mt-5">
              <OaButton
                variant="primary"
                size="md"
                data-testid="mcp-empty-create-btn"
                onClick={onCreateServer}
              >
                <Plus className="size-4" aria-hidden="true" />
                <span>添加服务</span>
              </OaButton>
            </div>
          </div>
        </div>
      ) : filteredServers.length === 0 ? (
        <div className="py-16 text-center">
          <p className="text-oa-ctl text-[var(--oa-ink-2)]">
            {trimmedQuery
              ? `没有匹配「${trimmedQuery}」的服务`
              : "没有符合当前筛选条件的服务"}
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
              <OaButton variant="secondary" size="sm" onClick={resetFilters}>
                重置筛选
              </OaButton>
            ) : null}
          </div>
        </div>
      ) : (
        <ul
          aria-label="MCP 服务列表"
          className="divide-y divide-[var(--oa-rule)]"
        >
          {filteredServers.map((server) => {
            const trustBadge = resolveMcpTrustBadge(server);
            const summary = formatMcpServerSummary(server);
            const isDuplicate = duplicateNames.has(
              server.name.trim().toLowerCase(),
            );
            const isMutationBusy = mutations.busyServerIds.has(server.id);
            const inFlightOp = connActions.inFlightOpById.get(server.id);
            const connection = server.trusted
              ? connections.connectionById.get(server.id)
              : undefined;
            const effectiveState: McpConnectionState = !server.trusted
              ? "disconnected"
              : inFlightOp === "disconnect"
                ? "closing"
                : inFlightOp === "connect"
                  ? "connecting"
                  : inFlightOp === "refresh"
                    ? "refreshing"
                    : (connection?.state ?? "disconnected");
            const discoveredTools =
              effectiveState === "connected" ? (connection?.tools ?? []) : [];
            const connBadge = server.trusted
              ? resolveMcpConnectionBadge(
                  effectiveState,
                  discoveredTools.length,
                  inFlightOp === "test",
                  !inFlightOp && connections.failedConnectionIds.has(server.id),
                )
              : null;
            const feedback = connActions.feedbackById.get(server.id);
            const isPrimaryBusy = isMutationBusy || Boolean(inFlightOp);
            const isTesting = inFlightOp === "test";
            const isDisconnecting = inFlightOp === "disconnect";
            const toolsExpanded =
              effectiveState === "connected" &&
              expandedServerIds.has(server.id);
            const autoConnectLimitReached =
              countAutoConnectServers(servers, server.id) >=
              MCP_MAX_AUTO_CONNECT;

            const metaItems: string[] = [
              summary.transportLabel,
              summary.secondaryTarget,
              ...(summary.argsSummary ? [summary.argsSummary] : []),
              summary.credentialSummary,
              ...(server.transport === "stdio" && server.envKeys.length > 0
                ? [
                    `变量：${server.envKeys.slice(0, 4).join("、")}${
                      server.envKeys.length > 4
                        ? ` 等 ${String(server.envKeys.length)} 项`
                        : ""
                    }`,
                  ]
                : []),
              ...(isMcpAutoConnectEnabled(server) ? ["启动自动连接"] : []),
              `更新于 ${formatCalibratedRelativeTime(
                server.updatedAtMs,
                nowMs,
                serverOffsetMs,
              )}`,
            ];

            return (
              <li
                key={server.id}
                data-testid={`mcp-server-row-${server.id}`}
                className="py-4"
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-oa-body font-medium text-[var(--oa-ink-1)]">
                        {server.name}
                      </span>
                      {isDuplicate ? (
                        <span
                          data-testid={`mcp-dup-tag-${server.id}`}
                          className="font-mono text-oa-micro text-[var(--oa-ink-3)]"
                        >
                          #{formatMcpShortTag(server.id)}
                        </span>
                      ) : null}
                      <span
                        data-testid={`mcp-trust-badge-${server.id}`}
                        className={`shrink-0 rounded-[var(--oa-r-in)] px-1.5 py-0.5 text-oa-micro ${
                          trustBadge.state === "retrust"
                            ? "bg-[var(--oa-warn-soft)] text-[var(--oa-warn)]"
                            : server.trusted
                              ? "bg-[var(--oa-fill-soft)] text-[var(--oa-ink-2)]"
                              : "bg-[var(--oa-fill-soft)] text-[var(--oa-ink-3)]"
                        }`}
                      >
                        {trustBadge.label}
                      </span>
                      {connBadge ? (
                        <span
                          data-testid={`mcp-conn-badge-${server.id}`}
                          className={`shrink-0 rounded-[var(--oa-r-in)] px-1.5 py-0.5 text-oa-micro ${
                            effectiveState === "connected"
                              ? "bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
                              : effectiveState === "connecting" ||
                                  effectiveState === "refreshing"
                                ? "bg-[var(--oa-cyan-soft)] text-[var(--oa-cyan)]"
                                : "bg-[var(--oa-fill-soft)] text-[var(--oa-ink-3)]"
                          }`}
                        >
                          {connBadge.label}
                        </span>
                      ) : null}
                    </div>

                    <p className="break-all font-mono text-oa-meta text-[var(--oa-ink-2)]">
                      {summary.primaryTarget}
                    </p>

                    <div className="oa-tnum flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-oa-micro text-[var(--oa-ink-3)]">
                      {metaItems.map((item, idx) => (
                        <span
                          key={`${server.id}-meta-${String(idx)}`}
                          className="inline-flex items-center gap-1.5 break-all"
                        >
                          {idx > 0 ? (
                            <span
                              aria-hidden="true"
                              className="text-[var(--oa-ink-4)]"
                            >
                              ·
                            </span>
                          ) : null}
                          <span>{item}</span>
                        </span>
                      ))}
                    </div>

                    {feedback ? (
                      <p
                        role={feedback.ok ? "status" : "alert"}
                        data-testid={`mcp-conn-feedback-${server.id}`}
                        className={`text-oa-micro leading-relaxed ${
                          feedback.ok
                            ? "text-[var(--oa-ok)]"
                            : "text-[var(--oa-warn)]"
                        }`}
                      >
                        {feedback.message}
                      </p>
                    ) : null}
                  </div>

                  <McpServerActionsMenu
                    server={server}
                    effectiveState={effectiveState}
                    discoveredToolCount={discoveredTools.length}
                    toolsExpanded={toolsExpanded}
                    isPrimaryBusy={isPrimaryBusy}
                    isMutationBusy={isMutationBusy}
                    isTesting={isTesting}
                    isDisconnecting={isDisconnecting}
                    autoConnectLimitReached={autoConnectLimitReached}
                    onToggleTools={() => toggleServerTools(server.id)}
                    onTestConnection={() => {
                      void connActions.testConnection(server);
                    }}
                    onConnect={() => {
                      void connActions.connect(server).then((res) => {
                        if (res.ok) {
                          expandServerTools(server.id);
                        }
                      });
                    }}
                    onRefreshTools={() => {
                      void connActions.refreshTools(server);
                    }}
                    onDisconnect={() => {
                      void connActions.disconnect(server);
                    }}
                    onToggleAutoConnect={(next) => {
                      void mutations.updateServerPreferences(server, {
                        autoConnect: next,
                      });
                    }}
                    onTrust={() => {
                      setTrustDialogError(null);
                      setTrustDialog({ serverId: server.id, mode: "trust" });
                    }}
                    onRevokeTrust={() => {
                      setTrustDialogError(null);
                      setTrustDialog({ serverId: server.id, mode: "revoke" });
                    }}
                    onEdit={() => onEditServer(server.id)}
                    onDelete={() => setDeleteTargetId(server.id)}
                  />
                </div>

                {toolsExpanded && connection ? (
                  <div
                    data-testid={`mcp-discovered-tools-${server.id}`}
                    className="mt-3"
                  >
                    <McpQuickGrantPanel
                      server={server}
                      connection={connection}
                      onOpenCatalog={onOpenCatalogWithMcp}
                      compact
                    />
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      <McpTrustDialog
        server={liveTrustServer}
        mode={trustDialog?.mode ?? "trust"}
        open={Boolean(trustDialog && liveTrustServer)}
        autoConnectLimitReached={
          liveTrustServer
            ? countAutoConnectServers(servers, liveTrustServer.id) >=
              MCP_MAX_AUTO_CONNECT
            : false
        }
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setTrustDialog(null);
            setTrustDialogError(null);
          }
        }}
        busy={
          liveTrustServer
            ? mutations.busyServerIds.has(liveTrustServer.id)
            : false
        }
        errorMessage={trustDialogError}
        isDuplicateName={
          liveTrustServer
            ? duplicateNames.has(liveTrustServer.name.trim().toLowerCase())
            : false
        }
        onConfirm={async (server, nextTrusted, nextAutoConnect) => {
          setTrustDialogError(null);
          const result = await mutations.setServerTrust(
            server,
            nextTrusted,
            nextTrusted && nextAutoConnect !== undefined
              ? { autoConnect: nextAutoConnect }
              : undefined,
          );
          if (result.ok) {
            setTrustDialog(null);
            setTrustDialogError(null);
            return;
          }
          if (result.isNotFound) {
            setTrustDialog(null);
            setTrustDialogError(null);
            return;
          }
          setTrustDialogError(result.message);
        }}
      />

      <ConfirmDialog
        open={Boolean(liveDeleteServer)}
        onOpenChange={(open) => {
          if (!open && !deleteBusy) {
            setDeleteTargetId(null);
          }
        }}
        title={
          liveDeleteServer
            ? `删除服务「${liveDeleteServer.name}」？`
            : "删除 MCP 服务？"
        }
        description="删除后将永久移除该服务的配置、信任状态及本地保存的凭据，且无法撤销。"
        confirmLabel="确认删除"
        cancelLabel="取消"
        tone="danger"
        busy={deleteBusy}
        testId="mcp-delete-confirm-dialog"
        onConfirm={async () => {
          if (!liveDeleteServer || deleteBusy) {
            return;
          }
          setDeleteBusy(true);
          try {
            const result = await mutations.deleteServer(liveDeleteServer);
            if (result.ok || result.isNotFound || result.isConflict) {
              setDeleteTargetId(null);
            }
          } finally {
            setDeleteBusy(false);
          }
        }}
      />
    </div>
  );
}
