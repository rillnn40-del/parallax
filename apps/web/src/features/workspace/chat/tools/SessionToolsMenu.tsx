import { Popover } from "@base-ui/react/popover";
import type {
  AssistantProfile,
  ToolChoice,
} from "@parallax/shared";
import {
  AlertTriangle,
  ArrowUpRight,
  Clock,
  FolderOpen,
  Layers,
  Plug,
  RefreshCw,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { SessionWorkspacesSection } from "../../local-workspace/SessionWorkspacesSection.tsx";
import { SessionProgramsSection } from "../../programs/SessionProgramsSection.tsx";
import { useSessionWorkspaces } from "../../local-workspace/useWorkspaces.ts";
import {
  useMcpConnectionActions,
  useMcpServerConnections,
} from "../../mcp/useMcpConnections.ts";
import { useMcpServers } from "../../mcp/useMcpServers.ts";
import { ActionTooltip } from "../../shared/ActionTooltip.tsx";
import { useAppToast } from "../../shared/AppToastProvider.tsx";
import { DelayedSkeleton, OaBadge, OaButton } from "../../shared/Primitives.tsx";
import type { ToolSourceFilter } from "../../shared/viewMemory.ts";
import { OfflineMcpToolsSection } from "../../tools/OfflineMcpToolsSection.tsx";
import {
  TOOL_SOURCE_LABELS,
  buildMcpServiceLabelMap,
  buildToolDisplayRow,
  flattenCatalogTools,
  getPolicyOfflineMcpTools,
} from "../../tools/toolPresentation.ts";
import {
  useSessionToolActions,
  useSessionToolPolicy,
  useToolCatalog,
} from "../../tools/useTools.ts";
import { SessionMcpQuickEnableDialog } from "./SessionMcpQuickEnableDialog.tsx";

const SESSION_SOURCE_FILTERS: ReadonlyArray<{
  readonly value: ToolSourceFilter;
  readonly label: string;
}> = [
  { value: "all", label: "全部" },
  { value: "builtin", label: TOOL_SOURCE_LABELS.builtin },
  { value: "mcp", label: TOOL_SOURCE_LABELS.mcp },
];

const SESSION_CHOICE_OPTIONS: ReadonlyArray<{
  readonly value: ToolChoice;
  readonly label: string;
}> = [
  { value: "inherit", label: "继承" },
  { value: "enabled", label: "开启" },
  { value: "disabled", label: "关闭" },
];

export interface SessionToolsMenuProps {
  readonly sessionId: string | null;
  readonly assistantProfile?: AssistantProfile;
  readonly isStreaming: boolean;
  readonly onOpenTools: () => void;
  readonly onOpenWorkspaces?: () => void;
  readonly onOpenPrograms?: () => void;
}

/**
 * Lightweight anchored composer popover showing current session tool inheritance,
 * narrowing controls, denial reasons, non-overwriting 412 refresh, in-place
 * reconnection for trusted offline MCP services, cross-scope quick enable, and
 * manual clock verification for `builtin.datetime`.
 */
export function SessionToolsMenu({
  sessionId,
  assistantProfile = "rp",
  isStreaming,
  onOpenTools,
  onOpenWorkspaces,
  onOpenPrograms,
}: SessionToolsMenuProps) {
  const toast = useAppToast();
  const isGeneral = assistantProfile === "general";
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [sourceFilter, setSourceFilter] = useState<ToolSourceFilter>("all");
  const [quickEnableTargetToolId, setQuickEnableTargetToolId] = useState<
    string | null
  >(null);

  // Never carry quick-enable dialogs across session switches.
  useEffect(() => {
    setQuickEnableTargetToolId(null);
  }, [sessionId]);

  const shouldLoad =
    (open ||
      Boolean(quickEnableTargetToolId)) &&
    Boolean(sessionId);
  const catalogQuery = useToolCatalog({ enabled: shouldLoad });
  const policyQuery = useSessionToolPolicy(sessionId, { enabled: shouldLoad });
  const sessionWorkspacesQuery = useSessionWorkspaces(sessionId, {
    enabled: Boolean(sessionId),
  });
  const actions = useSessionToolActions(sessionId);
  const connActions = useMcpConnectionActions();

  const catalog = useMemo(
    () => flattenCatalogTools(catalogQuery.data),
    [catalogQuery.data],
  );
  const policy = policyQuery.policy;
  const offlineMcpTools = useMemo(
    () => getPolicyOfflineMcpTools(policy),
    [policy],
  );
  const mcpServersQuery = useMcpServers({
    enabled: shouldLoad,
  });
  const mcpServers = mcpServersQuery.data?.servers ?? [];
  const mcpConnections = useMcpServerConnections(mcpServers, {
    enabled: shouldLoad && mcpServers.length > 0,
  });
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
  const onlineServiceIds = useMemo(() => {
    const set = new Set<string>();
    for (const def of catalog) {
      if (def.source === "mcp") {
        set.add(def.serviceId);
      }
    }
    for (const [id, conn] of mcpConnections.connectionById) {
      if (conn.state === "connected") {
        set.add(id);
      }
    }
    return set;
  }, [catalog, mcpConnections.connectionById]);
  const offlineToolServiceIds = useMemo(() => {
    const set = new Set<string>();
    for (const item of offlineMcpTools) {
      set.add(item.serviceId);
    }
    return set;
  }, [offlineMcpTools]);
  const trustedOfflineServersWithoutCachedTools = useMemo(
    () =>
      mcpServers.filter(
        (server) =>
          server.trusted &&
          !onlineServiceIds.has(server.id) &&
          !offlineToolServiceIds.has(server.id),
      ),
    [mcpServers, offlineToolServiceIds, onlineServiceIds],
  );
  const reconnectingServerIds = useMemo(() => {
    const set = new Set<string>();
    for (const [id, op] of connActions.inFlightOpById) {
      if (op === "connect") {
        set.add(id);
      }
    }
    return set;
  }, [connActions.inFlightOpById]);

  const reloadAll = useCallback(async () => {
    if (!sessionId) {
      return;
    }
    setRefreshing(true);
    try {
      await Promise.all([
        catalogQuery.refetch(),
        policyQuery.refetch(),
        mcpServersQuery.refetch(),
        sessionWorkspacesQuery.refetch(),
      ]);
      actions.clearConflict();
    } finally {
      setRefreshing(false);
    }
  }, [
    actions,
    catalogQuery,
    mcpServersQuery,
    policyQuery,
    sessionId,
    sessionWorkspacesQuery,
  ]);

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
      catalog
        .filter((def) => !isGeneral || def.category !== "knowledge")
        .map((def) =>
          buildToolDisplayRow(
            def,
            policyById.get(def.toolId) ?? null,
            "session",
            undefined,
            assistantProfile,
            mcpServiceLabels,
          ),
        ),
    [assistantProfile, catalog, isGeneral, mcpServiceLabels, policyById],
  );

  const sourceCounts = useMemo(() => {
    let builtin = 0;
    let mcp = 0;
    for (const row of rows) {
      if (row.definition.source === "mcp") {
        mcp += 1;
      } else {
        builtin += 1;
      }
    }
    return { all: rows.length, builtin, mcp };
  }, [rows]);

  const filteredRows = useMemo(
    () =>
      sourceFilter === "all"
        ? rows
        : rows.filter((row) => row.definition.source === sourceFilter),
    [rows, sourceFilter],
  );
  const filteredOfflineTools = useMemo(
    () => (sourceFilter === "builtin" ? [] : offlineMcpTools),
    [offlineMcpTools, sourceFilter],
  );
  const showReconnectableServers =
    sourceFilter !== "builtin" &&
    trustedOfflineServersWithoutCachedTools.length > 0;

  const liveQuickEnableRow = useMemo(
    () =>
      quickEnableTargetToolId
        ? (rows.find(
            (row) => row.definition.toolId === quickEnableTargetToolId,
          ) ?? null)
        : null,
    [quickEnableTargetToolId, rows],
  );

  const hasLocalSessionOverride =
    rows.some((row) => row.choice !== "inherit") ||
    sessionWorkspacesQuery.hasLocalOverride;
  const activeWorkspaces = sessionWorkspacesQuery.activeWorkspaces;
  const workspaceScopeLabel = useMemo(() => {
    if (activeWorkspaces.length === 0) return null;
    const first = activeWorkspaces[0]!.alias;
    if (activeWorkspaces.length === 1) {
      return first;
    }
    return `${first} 等 ${String(activeWorkspaces.length)} 项`;
  }, [activeWorkspaces]);

  const isInitialLoading =
    shouldLoad &&
    ((!catalogQuery.data && catalogQuery.isPending) ||
      (!policy && policyQuery.isPending));
  const isError =
    shouldLoad &&
    ((!catalogQuery.data && catalogQuery.isError) ||
      (!policy && policyQuery.isError));
  const errorMessage =
    catalogQuery.error instanceof Error
      ? catalogQuery.error.message
      : policyQuery.error instanceof Error
        ? policyQuery.error.message
        : undefined;

  return (
    <>
    <Popover.Root
      modal={false}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!sessionId && nextOpen) {
          return;
        }
        setOpen(nextOpen);
      }}
    >
      <Popover.Trigger
        type="button"
        disabled={!sessionId}
        data-testid="composer-tools-btn"
        aria-label="当前会话工具"
        className={`inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-oa-meta transition-[background-color,color] duration-[140ms] disabled:cursor-not-allowed disabled:opacity-40 ${
          open || hasLocalSessionOverride
            ? "bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
            : "text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
        }`}
      >
        {hasLocalSessionOverride ? (
          <span
            data-testid="composer-tools-override-dot"
            aria-hidden="true"
            className="size-1.5 rounded-full bg-[var(--oa-gold)]"
          />
        ) : (
          <Wrench className="size-3" aria-hidden="true" />
        )}
        <span>工具</span>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner
          side="top"
          align="start"
          sideOffset={8}
          className="z-[var(--oa-z-popover)] w-[min(24rem,calc(100vw-2rem))]"
        >
          <Popover.Popup
            data-testid="session-tools-popover"
            className="oa-menu-popup max-h-[min(70vh,28rem)] overflow-y-auto rounded-[var(--oa-r-panel)] border border-[var(--oa-line)] bg-[var(--oa-lift)] p-3.5 text-[var(--oa-ink-1)] shadow-[var(--oa-shadow-float)] focus:outline-none"
          >
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <Popover.Title className="text-oa-ctl font-medium text-[var(--oa-ink-1)]">
                本会话工具
              </Popover.Title>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  data-testid="session-tools-refresh-btn"
                  aria-label="刷新本会话工具状态"
                  disabled={refreshing}
                  onClick={() => {
                    void reloadAll();
                  }}
                  className="inline-flex h-7 items-center gap-1 rounded-[var(--oa-r-in)] px-2 text-oa-micro text-[var(--oa-ink-3)] transition-colors duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <RefreshCw
                    className={`size-3 ${refreshing ? "animate-spin" : ""}`}
                    aria-hidden="true"
                  />
                  <span>刷新</span>
                </button>
                <button
                  type="button"
                  data-testid="session-tools-open-global-btn"
                  onClick={() => {
                    setOpen(false);
                    onOpenTools();
                  }}
                  className="inline-flex h-7 items-center gap-1 rounded-[var(--oa-r-in)] px-2 text-oa-micro text-[var(--oa-ink-2)] transition-colors duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-gold)]"
                >
                  <span>全局管理</span>
                  <ArrowUpRight className="size-3" aria-hidden="true" />
                </button>
              </div>
            </div>

            <p className="mb-2.5 text-oa-micro leading-relaxed text-[var(--oa-ink-3)]">
              新对话继承全局开启的外部工具，分叉对话默认关闭行动工具。仅新发送消息时可调用。
              {isGeneral ? "日期时间也继承全局设置，档案检索仅适用于角色对话。" : null}
            </p>

            {policy?.omittedMcpTools ? (
              <p role="status" aria-label="工具数量提示" className="mb-2.5 text-oa-micro text-[var(--oa-warn)]">
                已开启的外部工具数量或说明长度超出单轮上限，有 {policy.omittedMcpTools} 项暂未提供给模型。可关闭不常用的工具。
              </p>
            ) : null}

            {rows.length > 0 ? (
              <div
                role="group"
                aria-label="按来源筛选本会话工具"
                className="mb-2.5 flex flex-wrap items-center gap-1"
              >
                {SESSION_SOURCE_FILTERS.map((opt) => {
                  const active = sourceFilter === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      aria-pressed={active}
                      data-testid={`session-tools-filter-src-${opt.value}`}
                      onClick={() => setSourceFilter(opt.value)}
                      className={`inline-flex h-6 items-center gap-1 rounded-full px-2 text-oa-micro transition-colors duration-[120ms] ${
                        active
                          ? "bg-[var(--oa-fill)] font-medium text-[var(--oa-ink-1)]"
                          : "text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill-soft)] hover:text-[var(--oa-ink-1)]"
                      }`}
                    >
                      <span>{opt.label}</span>
                      <span className="oa-tnum font-mono text-[var(--oa-ink-3)]">
                        {String(sourceCounts[opt.value])}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {actions.conflictMessage ? (
              <div
                role="alert"
                data-testid="session-tools-conflict-bar"
                className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-3 py-2 text-oa-micro text-[var(--oa-warn)]"
              >
                <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
                  <AlertTriangle
                    className="size-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span>{actions.conflictMessage}</span>
                </span>
                <OaButton
                  variant="secondary"
                  size="sm"
                  data-testid="session-tools-conflict-reload-btn"
                  onClick={() => {
                    void reloadAll();
                  }}
                >
                  刷新策略
                </OaButton>
              </div>
            ) : null}

            {isInitialLoading && rows.length === 0 ? (
              <div
                className="space-y-2.5 py-2"
                aria-label="正在加载本会话工具状态"
              >
                <DelayedSkeleton className="h-14 w-full" />
                <DelayedSkeleton className="h-14 w-full" />
              </div>
            ) : isError && rows.length === 0 ? (
              <div className="py-6 text-center">
                <p className="text-oa-meta text-[var(--oa-ink-2)]">
                  加载工具状态失败
                </p>
                {errorMessage ? (
                  <p className="mt-1 text-oa-micro text-[var(--oa-ink-3)]">
                    {errorMessage}
                  </p>
                ) : null}
                <div className="mt-3">
                  <OaButton
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      void reloadAll();
                    }}
                  >
                    重试
                  </OaButton>
                </div>
              </div>
            ) : filteredRows.length === 0 &&
              filteredOfflineTools.length === 0 &&
              !showReconnectableServers ? (
              <div className="py-6 text-center">
                <p className="text-oa-meta text-[var(--oa-ink-2)]">
                  当前来源下暂无可用工具
                </p>
                {sourceFilter !== "all" ? (
                  <div className="mt-2.5">
                    <OaButton
                      variant="secondary"
                      size="sm"
                      onClick={() => setSourceFilter("all")}
                    >
                      显示全部来源
                    </OaButton>
                  </div>
                ) : null}
              </div>
            ) : (
              <>
              {filteredRows.length > 0 ? (
              <ul
                aria-label="本会话工具清单"
                className="divide-y divide-[var(--oa-rule)]"
              >
                {filteredRows.map((row) => {
                  const { definition } = row;
                  const isBusy = actions.busyToolIds.has(definition.toolId);
                  const needsReconfirm = row.reason === "definition_changed";
                  const canQuickBackfill =
                    row.isMcp &&
                    !row.isUnsupportedSchema &&
                    row.reason === "global_disabled";
                  return (
                    <li
                      key={definition.toolId}
                      data-testid={`session-tool-row-${definition.toolId}`}
                      className="space-y-2 py-3 first:pt-1 last:pb-1"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`text-oa-ctl font-medium ${
                                row.isMcp ? "font-mono" : ""
                              } ${
                                row.effective
                                  ? "text-[var(--oa-ink-1)]"
                                  : "text-[var(--oa-ink-2)]"
                              }`}
                            >
                              {row.cleanDisplayName}
                            </span>
                            {row.serviceLabel ? (
                              <span className="text-oa-micro text-[var(--oa-ink-3)]">
                                · {row.serviceLabel}
                              </span>
                            ) : null}
                            <span className="text-oa-micro text-[var(--oa-ink-3)]">
                              · {row.effectLabels.join(" / ")}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-oa-micro">
                            <span
                              data-testid={`session-tool-status-${definition.toolId}`}
                              className={
                                row.statusTone === "warn"
                                  ? "text-[var(--oa-warn)]"
                                  : row.statusTone === "ok"
                                    ? "text-[var(--oa-ok)]"
                                    : "text-[var(--oa-ink-3)]"
                              }
                            >
                              {row.statusLabel}
                            </span>
                            {row.remoteName ? (
                              <span className="font-mono text-[var(--oa-ink-3)]">
                                {row.remoteName}
                              </span>
                            ) : null}
                            {row.isUnsupportedSchema ? (
                              <OaBadge
                                tone="warn"
                                className="px-2 py-0 text-oa-micro font-normal"
                              >
                                定义不兼容
                              </OaBadge>
                            ) : row.isMcp && row.effective && row.modelAvailable ? (
                              <OaBadge
                                tone="ok"
                                className="px-2 py-0 text-oa-micro font-normal"
                              >
                                可参与新回合
                              </OaBadge>
                            ) : row.isBuiltinManualOnly ? (
                              <OaBadge
                                tone="warn"
                                className="px-2 py-0 text-oa-micro font-normal"
                              >
                                暂不向模型开放
                              </OaBadge>
                            ) : null}
                          </div>
                        </div>

                        <div
                          role="group"
                          aria-label={`${definition.displayName} 会话选择`}
                          className="inline-flex shrink-0 items-center gap-0.5 rounded-[var(--oa-r-ctl)] bg-[var(--oa-fill-soft)] p-0.5"
                        >
                          {SESSION_CHOICE_OPTIONS.map((opt) => {
                            const selected = row.choice === opt.value;
                            const disableEnable =
                              (opt.value === "enabled" ||
                                (opt.value === "inherit" &&
                                  row.isUnsupportedSchema)) &&
                              !row.canEnableInScope;
                            const disabled =
                              isStreaming ||
                              isBusy ||
                              !policy ||
                              disableEnable;
                            const disabledReason = isStreaming
                              ? "回复生成中，请稍后再调整"
                              : disableEnable
                                ? row.enableDisabledReason
                                : isBusy
                                  ? "正在保存…"
                                  : undefined;
                            const isReconfirmAction =
                              needsReconfirm &&
                              (opt.value === "enabled" ||
                                (row.isMcp &&
                                  opt.value === "inherit" &&
                                  row.choice === "inherit"));
                            const label = isReconfirmAction
                              ? "重新确认"
                              : opt.label;
                            return (
                              <ActionTooltip
                                key={opt.value}
                                disabled={disabled}
                                disabledReason={disabledReason}
                                aria-pressed={selected}
                                data-testid={`session-tool-choice-${definition.toolId}-${opt.value}`}
                                onClick={() => {
                                  if (
                                    !policy ||
                                    (selected && !isReconfirmAction)
                                  ) {
                                    return;
                                  }
                                  void actions.updateToolChoice({
                                    toolId: definition.toolId,
                                    source: definition.source,
                                    choice: opt.value,
                                    fingerprint: definition.fingerprint,
                                    expectedVersion: policy.version,
                                  });
                                }}
                                className={`inline-flex h-6 items-center justify-center rounded-[var(--oa-r-in)] px-2 text-oa-micro whitespace-nowrap transition-[background-color,color,opacity] duration-[120ms] disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-transparent ${
                                  selected
                                    ? opt.value === "disabled"
                                      ? "bg-[var(--oa-fill)] font-medium text-[var(--oa-ink-1)]"
                                      : opt.value === "enabled"
                                        ? "bg-[var(--oa-gold-soft)] font-medium text-[var(--oa-gold)]"
                                        : "bg-[var(--oa-fill)] font-medium text-[var(--oa-ink-1)]"
                                    : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                                }`}
                              >
                                {label}
                              </ActionTooltip>
                            );
                          })}
                        </div>
                      </div>

                      {row.isUnsupportedSchema ? (
                        <p className="text-oa-micro text-[var(--oa-warn)]">
                          {definition.description}
                        </p>
                      ) : row.reason === "retrieval_arm" ? (
                        <p className="text-oa-micro text-[var(--oa-ink-3)]">
                          当前会话检索方式未包含此能力，可在顶栏切换设定检索方式后自动启用。
                        </p>
                      ) : row.reason === "definition_changed" ? (
                        <p className="text-oa-micro text-[var(--oa-warn)]">
                          工具定义已变更，请先刷新确认最新说明，再点击「重新确认」。
                        </p>
                      ) : null}

                      {canQuickBackfill ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--oa-r-ctl)] bg-[var(--oa-field)] px-2.5 py-2 text-oa-micro">
                          <span className="min-w-0 flex-1 text-[var(--oa-ink-3)]">
                            全局尚未开启，可在此补齐授权并启用
                          </span>
                          <OaButton
                            variant="secondary"
                            size="sm"
                            data-testid={`session-tool-quick-enable-${definition.toolId}`}
                            disabled={isStreaming || isBusy || !policy}
                            onClick={() => {
                              setOpen(false);
                              setQuickEnableTargetToolId(definition.toolId);
                            }}
                          >
                            <Layers className="size-3" aria-hidden="true" />
                            <span>补齐授权并启用</span>
                          </OaButton>
                        </div>
                      ) : null}

                      {row.supportsManualDateTimeTest ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--oa-r-ctl)] bg-[var(--oa-field)] px-2.5 py-2">
                          <div className="min-w-0 flex-1 text-oa-micro text-[var(--oa-ink-3)]">
                            {actions.dateTimeResult ? (
                              <span
                                data-testid="session-tool-datetime-result"
                                className="oa-tnum font-mono text-[var(--oa-ink-1)]"
                              >
                                UTC · {actions.dateTimeResult.iso}
                              </span>
                            ) : (
                              <span>
                                {row.effective
                                  ? row.isBuiltinManualOnly
                                    ? "仅支持本机手动测试，暂不向模型开放"
                                    : "已向新发送消息开放，按本会话审批模式执行；也可手动测试读取"
                                  : `读取测试已锁定（${row.reasonLabel ?? "未授权"}）`}
                              </span>
                            )}
                          </div>
                          <ActionTooltip
                            disabled={
                              !row.effective || actions.testingDateTime
                            }
                            disabledReason={
                              !row.effective
                                ? (row.reasonLabel ?? "当前未授权")
                                : undefined
                            }
                            data-testid="session-tool-datetime-test-btn"
                            onClick={() => {
                              void actions.runDateTimeTest();
                            }}
                            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-[var(--oa-line)] px-2.5 text-oa-micro text-[var(--oa-ink-2)] transition-[background-color,border-color,color,opacity] duration-[120ms] hover:border-[var(--oa-line-hover)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-transparent"
                          >
                            <Clock className="size-3" aria-hidden="true" />
                            <span>
                              {actions.testingDateTime
                                ? "读取中…"
                                : "测试读取时间"}
                            </span>
                          </ActionTooltip>
                        </div>
                      ) : null}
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
                busyToolIds={actions.busyToolIds}
                disabled={isStreaming || !policy}
                compact
                testIdPrefix="session-tools"
                onRevokeImmediate={(toolId) => {
                  if (!policy) {
                    return;
                  }
                  void actions
                    .updateToolChoice({
                      toolId,
                      source: "mcp",
                      choice: "disabled",
                      expectedVersion: policy.version,
                    })
                    .then((res) => {
                      if (res.ok) {
                        toast.info("已撤销该离线工具在本会话的授权");
                      }
                    });
                }}
                onReconnectServer={(server) => {
                  void connActions.connect(server);
                }}
              />

              {showReconnectableServers ? (
                <section
                  aria-label="未连接的已信任 MCP 服务"
                  data-testid="session-mcp-offline-servers"
                  className="mt-3 space-y-1.5 border-t border-[var(--oa-rule)] pt-3"
                >
                  <p className="text-oa-micro font-medium text-[var(--oa-ink-2)]">
                    未连接的已信任服务
                  </p>
                  <ul className="divide-y divide-[var(--oa-rule)]">
                    {trustedOfflineServersWithoutCachedTools.map((server) => {
                      const connecting = reconnectingServerIds.has(server.id);
                      return (
                        <li
                          key={server.id}
                          className="flex items-center justify-between gap-2 py-2"
                        >
                          <div className="min-w-0 flex-1">
                            <span className="block truncate text-oa-meta text-[var(--oa-ink-1)]">
                              {mcpServiceLabels.get(server.id) ?? server.name}
                            </span>
                            <span className="block text-oa-micro text-[var(--oa-ink-3)]">
                              已信任 · 服务离线
                            </span>
                          </div>
                          <OaButton
                            variant="secondary"
                            size="sm"
                            data-testid={`session-mcp-reconnect-${server.id}`}
                            disabled={isStreaming || connecting}
                            onClick={() => {
                              void connActions.connect(server);
                            }}
                          >
                            <Plug className="size-3" aria-hidden="true" />
                            <span>{connecting ? "连接中…" : "连接"}</span>
                          </OaButton>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ) : null}
              </>
            )}

            <SessionWorkspacesSection
              sessionId={sessionId}
              enabled={shouldLoad}
              isStreaming={isStreaming}
              onOpenWorkspaces={() => {
                setOpen(false);
                (onOpenWorkspaces ?? onOpenTools)();
              }}
            />

            <SessionProgramsSection
              sessionId={sessionId}
              enabled={shouldLoad}
              isStreaming={isStreaming}
              onOpenPrograms={() => {
                setOpen(false);
                (onOpenPrograms ?? onOpenTools)();
              }}
            />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>

      {workspaceScopeLabel ? (
        <ActionTooltip
          tooltip={`本会话只读工作区：${activeWorkspaces.map((w) => w.alias).join("、")}（仅新消息可按审批规则读取）`}
          aria-label={`当前授权工作区：${workspaceScopeLabel}`}
          data-testid="composer-workspace-scope-badge"
          onClick={() => {
            if (sessionId) {
              setOpen(true);
            }
          }}
          className="inline-flex h-8 max-w-[128px] items-center gap-1 rounded-full border border-[var(--oa-gold-line)]/60 bg-[var(--oa-gold-soft)] px-2 text-oa-micro text-[var(--oa-gold)] transition-[background-color,border-color,color] duration-[140ms] hover:border-[var(--oa-gold-line)] hover:text-[var(--oa-ink-1)]"
        >
          <FolderOpen className="size-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{workspaceScopeLabel}</span>
        </ActionTooltip>
      ) : null}

      <SessionMcpQuickEnableDialog
        open={Boolean(quickEnableTargetToolId && liveQuickEnableRow)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setQuickEnableTargetToolId(null);
          }
        }}
        sessionId={sessionId}
        sessionPolicy={policy}
        row={liveQuickEnableRow}
        onReloadSessionPolicies={reloadAll}
      />
    </>
  );
}
