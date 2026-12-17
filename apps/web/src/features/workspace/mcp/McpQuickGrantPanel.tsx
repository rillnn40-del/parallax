import type {
  ApplyMcpGrantsInput,
  McpConnection,
  McpServerDto,
  McpToolDefinition,
  ToolPolicyResponse,
} from "@parallax/shared";
import { AlertTriangle, ArrowUpRight, RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import { DelayedSkeleton, OaButton } from "../shared/Primitives.tsx";
import {
  formatCleanToolTitle,
  formatMcpUnsupportedReason,
  flattenCatalogTools,
  isMcpToolDefinition,
} from "../tools/toolPresentation.ts";
import { useApplyMcpGrants } from "../tools/useMcpGrants.ts";
import { useGlobalToolPolicy, useToolCatalog } from "../tools/useTools.ts";
import {
  MCP_MAX_QUICK_GRANT_CHANGES,
  MCP_DATA_NOTICE,
} from "./mcpPresentation.ts";

// The same remote name can acquire a different definition during a refetch.
const definitionKey = (tool: McpToolDefinition) => `${tool.toolId}:${tool.fingerprint}`;

export interface McpQuickGrantPanelProps {
  readonly server: McpServerDto;
  readonly connection: McpConnection;
  readonly onOpenCatalog?: () => void;
  readonly compact?: boolean;
}

export function McpQuickGrantPanel({
  server,
  connection,
  onOpenCatalog,
  compact = false,
}: McpQuickGrantPanelProps) {
  const catalogQuery = useToolCatalog();
  const globalPolicyQuery = useGlobalToolPolicy();
  const grants = useApplyMcpGrants();

  const [selectedDefinitions, setSelectedDefinitions] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [successNote, setSuccessNote] = useState<string | null>(null);

  const serviceTools = useMemo<readonly McpToolDefinition[]>(() => {
    const all = flattenCatalogTools(catalogQuery.data);
    return all.filter(
      (item): item is McpToolDefinition =>
        isMcpToolDefinition(item) && item.serviceId === server.id,
    );
  }, [catalogQuery.data, server.id]);

  const readyTools = useMemo(
    () => serviceTools.filter((item) => item.status === "ready"),
    [serviceTools],
  );
  const unsupportedTools = useMemo(
    () => serviceTools.filter((item) => item.status === "unsupported_schema"),
    [serviceTools],
  );

  const globalPolicy = globalPolicyQuery.data;
  const globalEntryById = useMemo(() => {
    const map = new Map<string, ToolPolicyResponse["tools"][number]>();
    for (const entry of globalPolicy?.tools ?? []) {
      map.set(entry.toolId, entry);
    }
    return map;
  }, [globalPolicy]);

  // Only keep tool selections that are still live & ready in the latest catalog.
  const activeSelectedTools = useMemo(
    () => readyTools.filter((tool) => selectedDefinitions.has(definitionKey(tool))),
    [readyTools, selectedDefinitions],
  );

  const totalChangeCount = activeSelectedTools.length;
  const exceedsChangeLimit = totalChangeCount > MCP_MAX_QUICK_GRANT_CHANGES;

  const canSubmit =
    activeSelectedTools.length > 0 &&
    Boolean(globalPolicy) &&
    !exceedsChangeLimit &&
    !grants.isSubmitting;

  const toggleTool = (key: string) => {
    setConflictMessage(null);
    setSuccessNote(null);
    setSelectedDefinitions((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const handleSelectAllReady = () => {
    setConflictMessage(null);
    setSuccessNote(null);
    if (activeSelectedTools.length === readyTools.length) {
      setSelectedDefinitions(new Set());
    } else {
      setSelectedDefinitions(new Set(readyTools.map(definitionKey)));
    }
  };

  const handleReloadPolicies = async () => {
    setConflictMessage(null);
    await Promise.all([
      catalogQuery.refetch(),
      globalPolicyQuery.refetch(),
    ]);
  };

  const handleApply = async () => {
    if (!canSubmit || !globalPolicy) {
      return;
    }
    setConflictMessage(null);
    setSuccessNote(null);

    const toolChanges = activeSelectedTools.map((tool) => ({
      toolId: tool.toolId,
      choice: "enabled" as const,
      fingerprint: tool.fingerprint,
    }));

    const payload: ApplyMcpGrantsInput = {
      serviceId: server.id,
      global: {
        expectedVersion: globalPolicy.version,
        changes: toolChanges,
      },
    };

    const outcome = await grants.submit(payload, {
      successMessage: `已全局开启 ${String(activeSelectedTools.length)} 项工具`,
    });

    if (outcome.ok) {
      setSelectedDefinitions(new Set());
      setSuccessNote(`已全局开启 ${String(activeSelectedTools.length)} 项工具。`);
      return;
    }
    if (outcome.isConflict) {
      setConflictMessage(
        outcome.message ?? "权限或工具定义已变化，已重新加载最新状态，请核对后重新提交。",
      );
    }
  };

  const isCatalogLoading =
    (!catalogQuery.data && catalogQuery.isPending) ||
    (!globalPolicy && globalPolicyQuery.isPending);

  return (
    <div
      data-testid={`mcp-quick-grant-panel-${server.id}`}
      className={`${compact ? "pt-3" : "pt-3.5"} space-y-3 border-t border-[var(--oa-rule)]`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-oa-meta">
          <span className="font-medium text-[var(--oa-ink-1)]">
            快速启用工具
          </span>
          <span className="oa-tnum text-oa-micro text-[var(--oa-ink-3)]">
            {serviceTools.length > 0
              ? `已发现 ${String(serviceTools.length)} 项`
              : connection.tools.length > 0
                ? `正在同步 ${String(connection.tools.length)} 项工具定义…`
                : "未返回工具"}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {readyTools.length > 1 ? (
            <button
              type="button"
              data-testid={`mcp-quick-grant-select-all-${server.id}`}
              onClick={handleSelectAllReady}
              className="text-oa-micro text-[var(--oa-ink-3)] transition-colors duration-[120ms] hover:text-[var(--oa-ink-1)]"
            >
              {activeSelectedTools.length === readyTools.length
                ? "取消全选"
                : "全选可用工具"}
            </button>
          ) : null}
          {onOpenCatalog ? (
            <button
              type="button"
              data-testid={`mcp-goto-catalog-${server.id}`}
              onClick={onOpenCatalog}
              className="inline-flex items-center gap-0.5 text-oa-micro text-[var(--oa-ink-2)] transition-colors duration-[120ms] hover:text-[var(--oa-gold)]"
            >
              <span>工具清单</span>
              <ArrowUpRight className="size-3" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>

      {conflictMessage ? (
        <div
          role="alert"
          data-testid={`mcp-quick-grant-conflict-${server.id}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-3 py-2 text-oa-micro text-[var(--oa-warn)]"
        >
          <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
            <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{conflictMessage}</span>
          </span>
          <OaButton
            variant="secondary"
            size="sm"
            onClick={() => {
              void handleReloadPolicies();
            }}
          >
            <RefreshCw className="size-3" aria-hidden="true" />
            <span>刷新核对</span>
          </OaButton>
        </div>
      ) : null}

      {successNote ? (
        <p
          role="status"
          data-testid={`mcp-quick-grant-success-${server.id}`}
          className="text-oa-micro leading-relaxed text-[var(--oa-ok)]"
        >
          {successNote}
        </p>
      ) : null}

      {isCatalogLoading ? (
        <div className="space-y-2 py-1" aria-label="正在加载工具目录">
          <DelayedSkeleton className="h-9 w-full" />
          <DelayedSkeleton className="h-9 w-full" />
        </div>
      ) : serviceTools.length === 0 ? (
        <p className="text-oa-micro text-[var(--oa-ink-3)]">
          {connection.tools.length > 0
            ? "工具目录正在同步，可稍候或点击刷新获取完整定义。"
            : "当前服务未返回可配置工具。"}
        </p>
      ) : (
        <>
          <ul
            aria-label={`${server.name} 已发现工具`}
            className="divide-y divide-[var(--oa-rule)]"
          >
            {readyTools.map((tool) => {
              const checked = selectedDefinitions.has(definitionKey(tool));
              const globalEntry = globalEntryById.get(tool.toolId);
              const isGloballyEnabled =
                globalEntry?.effective === true &&
                globalEntry.reason !== "definition_changed";
              const needsReconfirm =
                globalEntry?.reason === "definition_changed";
              const title = formatCleanToolTitle(
                tool.displayName,
                tool.remoteName,
              );

              return (
                <li
                  key={tool.toolId}
                  className="flex items-center justify-between gap-3 py-2"
                >
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                    <input
                      type="checkbox"
                      data-testid={`mcp-quick-grant-tool-${tool.toolId}`}
                      checked={checked}
                      disabled={grants.isSubmitting}
                      onChange={() => toggleTool(definitionKey(tool))}
                      className="size-4 shrink-0 accent-[var(--oa-gold)]"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-mono text-oa-meta text-[var(--oa-ink-1)]">
                        {title}
                      </span>
                      <span className="block truncate text-oa-micro text-[var(--oa-ink-3)]">
                        {needsReconfirm
                          ? "定义已更新，勾选并应用以重新确认"
                          : isGloballyEnabled
                            ? "全局已开启"
                            : "默认关闭"}
                      </span>
                    </span>
                  </label>
                  <span
                    className={`shrink-0 text-oa-micro ${
                      needsReconfirm
                        ? "text-[var(--oa-warn)]"
                        : isGloballyEnabled
                          ? "text-[var(--oa-ink-2)]"
                          : "text-[var(--oa-ink-4)]"
                    }`}
                  >
                    {needsReconfirm
                      ? "待重确认"
                      : isGloballyEnabled
                        ? "全局已开"
                        : "未开启"}
                  </span>
                </li>
              );
            })}

            {unsupportedTools.map((tool) => (
              <li
                key={tool.toolId}
                className="flex items-center justify-between gap-3 py-2"
              >
                <span className="min-w-0 flex-1 pl-6">
                  <span className="block truncate font-mono text-oa-meta text-[var(--oa-ink-2)]">
                    {formatCleanToolTitle(tool.displayName, tool.remoteName)}
                  </span>
                  <span className="block truncate text-oa-micro text-[var(--oa-warn)]">
                    {formatMcpUnsupportedReason(
                      tool.status === "unsupported_schema"
                        ? tool.unsupportedReason
                        : undefined,
                    )}
                  </span>
                </span>
              </li>
            ))}
          </ul>

          {readyTools.length > 0 ? (
            <p className="text-oa-micro text-[var(--oa-ink-3)]">{MCP_DATA_NOTICE}</p>
          ) : null}
          {exceedsChangeLimit ? (
            <p role="alert" className="text-oa-micro text-[var(--oa-warn)]">
              单次最多提交 {String(MCP_MAX_QUICK_GRANT_CHANGES)}{" "}
              项工具变更（当前为 {String(totalChangeCount)} 项），请分批勾选。
            </p>
          ) : null}

          {readyTools.length > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <span className="text-oa-micro text-[var(--oa-ink-3)]">
                {activeSelectedTools.length > 0
                  ? `将为全局开启 ${String(activeSelectedTools.length)} 项工具`
                  : "勾选工具后可一键应用授权"}
              </span>
              <OaButton
                variant="primary"
                size="sm"
                data-testid={`mcp-quick-grant-apply-${server.id}`}
                disabled={!canSubmit}
                onClick={() => {
                  void handleApply();
                }}
              >
                {grants.isSubmitting ? "应用中…" : "应用授权"}
              </OaButton>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
