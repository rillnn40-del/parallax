import type {
  ApplyMcpGrantsInput,
  McpConnection,
  McpServerDto,
  McpToolDefinition,
  ToolPolicyResponse,
} from "@parallax/shared";
import { AlertTriangle, ArrowUpRight, RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import { DelayedSkeleton, OaButton, OaSwitch } from "../shared/Primitives.tsx";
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

  const [draftChoices, setDraftChoices] = useState<
    ReadonlyMap<string, "enabled" | "disabled">
  >(() => new Map());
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

  const toolStates = useMemo(
    () =>
      readyTools.map((tool) => {
        const key = definitionKey(tool);
        const globalEntry = globalEntryById.get(tool.toolId);
        const isGloballyEnabled =
          globalEntry?.effective === true &&
          globalEntry.reason !== "definition_changed";
        const needsReconfirm = globalEntry?.reason === "definition_changed";
        const draftChoice = draftChoices.get(key);
        const checked = draftChoice
          ? draftChoice === "enabled"
          : isGloballyEnabled;
        const pendingChoice =
          draftChoice &&
          (needsReconfirm
            ? draftChoice === "enabled"
            : (draftChoice === "enabled") !== isGloballyEnabled)
            ? draftChoice
            : null;
        return {
          tool,
          key,
          isGloballyEnabled,
          needsReconfirm,
          checked,
          pendingChoice,
        };
      }),
    [readyTools, globalEntryById, draftChoices],
  );

  const pendingChanges = useMemo(
    () =>
      toolStates
        .filter((item) => item.pendingChoice !== null)
        .map((item) => ({
          tool: item.tool,
          choice: item.pendingChoice!,
        })),
    [toolStates],
  );

  const enabledCount = useMemo(
    () => toolStates.filter((item) => item.checked).length,
    [toolStates],
  );
  const allReadyChecked =
    toolStates.length > 0 && enabledCount === toolStates.length;

  const enablePendingCount = pendingChanges.filter(
    (item) => item.choice === "enabled",
  ).length;
  const disablePendingCount = pendingChanges.filter(
    (item) => item.choice === "disabled",
  ).length;

  const totalChangeCount = pendingChanges.length;
  const exceedsChangeLimit = totalChangeCount > MCP_MAX_QUICK_GRANT_CHANGES;

  const canSubmit =
    pendingChanges.length > 0 &&
    Boolean(globalPolicy) &&
    !exceedsChangeLimit &&
    !grants.isSubmitting;

  const setToolChecked = (
    item: (typeof toolStates)[number],
    nextChecked: boolean,
  ) => {
    setConflictMessage(null);
    setSuccessNote(null);
    setDraftChoices((prev) => {
      const next = new Map(prev);
      const matchesServer = !item.needsReconfirm && nextChecked === item.isGloballyEnabled;
      if (matchesServer || (item.needsReconfirm && !nextChecked)) {
        next.delete(item.key);
      } else {
        next.set(item.key, nextChecked ? "enabled" : "disabled");
      }
      return next;
    });
  };

  const handleToggleAllReady = () => {
    setConflictMessage(null);
    setSuccessNote(null);
    const targetChecked = !allReadyChecked;
    setDraftChoices(() => {
      const next = new Map<string, "enabled" | "disabled">();
      for (const item of toolStates) {
        const matchesServer =
          !item.needsReconfirm && targetChecked === item.isGloballyEnabled;
        if (!matchesServer && !(item.needsReconfirm && !targetChecked)) {
          next.set(item.key, targetChecked ? "enabled" : "disabled");
        }
      }
      return next;
    });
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

    const toolChanges = pendingChanges.map(({ tool, choice }) => ({
      toolId: tool.toolId,
      choice,
      fingerprint: tool.fingerprint,
    }));

    const payload: ApplyMcpGrantsInput = {
      serviceId: server.id,
      global: {
        expectedVersion: globalPolicy.version,
        changes: toolChanges,
      },
    };

    const summaryParts: string[] = [];
    if (enablePendingCount > 0) summaryParts.push(`开启 ${String(enablePendingCount)} 项`);
    if (disablePendingCount > 0) summaryParts.push(`关闭 ${String(disablePendingCount)} 项`);
    const summaryText = `已全局${summaryParts.join("、")}工具`;

    const outcome = await grants.submit(payload, {
      successMessage: summaryText,
    });

    if (outcome.ok) {
      setDraftChoices(new Map());
      setSuccessNote(`${summaryText}。`);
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

  const pendingSummary = [
    enablePendingCount > 0 ? `全局开启 ${String(enablePendingCount)} 项` : null,
    disablePendingCount > 0 ? `全局关闭 ${String(disablePendingCount)} 项` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div
      data-testid={`mcp-quick-grant-panel-${server.id}`}
      className={`${compact ? "mt-2.5 px-3.5 py-3" : "mt-3 px-4 py-3.5"} space-y-3 rounded-[var(--oa-r-card)] bg-[var(--oa-field)]`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-oa-meta">
          <span className="font-medium text-[var(--oa-ink-1)]">
            工具权限
          </span>
          <span className="oa-tnum text-oa-micro text-[var(--oa-ink-3)]">
            {readyTools.length > 0
              ? `已开启 ${String(enabledCount)} / ${String(readyTools.length)} 项`
              : serviceTools.length > 0
                ? `已发现 ${String(serviceTools.length)} 项`
                : connection.tools.length > 0
                  ? `正在同步 ${String(connection.tools.length)} 项工具定义…`
                  : "未返回工具"}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {readyTools.length > 1 ? (
            <OaButton
              type="button"
              variant="ghost"
              size="sm"
              data-testid={`mcp-quick-grant-select-all-${server.id}`}
              disabled={grants.isSubmitting || !globalPolicy}
              onClick={handleToggleAllReady}
              className="h-7 px-2.5 text-oa-micro"
            >
              {allReadyChecked ? "全部关闭" : "全部开启"}
            </OaButton>
          ) : null}
          {onOpenCatalog ? (
            <OaButton
              type="button"
              variant="ghost"
              size="sm"
              data-testid={`mcp-goto-catalog-${server.id}`}
              onClick={onOpenCatalog}
              className="h-7 px-2.5 text-oa-micro text-[var(--oa-ink-2)] hover:text-[var(--oa-gold)]"
            >
              <span>工具清单</span>
              <ArrowUpRight className="size-3" aria-hidden="true" />
            </OaButton>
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
            {toolStates.map((item) => {
              const { tool, checked, needsReconfirm, pendingChoice } = item;
              const title = formatCleanToolTitle(
                tool.displayName,
                tool.remoteName,
              );

              return (
                <li
                  key={tool.toolId}
                  className="flex items-center justify-between gap-4 py-2.5 first:pt-1 last:pb-1"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="truncate font-mono text-oa-meta font-medium text-[var(--oa-ink-1)]">
                        {title}
                      </span>
                      {needsReconfirm ? (
                        <span className="shrink-0 rounded-[var(--oa-r-in)] bg-[var(--oa-warn-soft)] px-1.5 py-0.5 text-oa-micro text-[var(--oa-warn)]">
                          待重确认
                        </span>
                      ) : pendingChoice === "enabled" ? (
                        <span className="shrink-0 rounded-[var(--oa-r-in)] bg-[var(--oa-gold-soft)] px-1.5 py-0.5 text-oa-micro text-[var(--oa-gold)]">
                          待开启
                        </span>
                      ) : pendingChoice === "disabled" ? (
                        <span className="shrink-0 rounded-[var(--oa-r-in)] bg-[var(--oa-fill)] px-1.5 py-0.5 text-oa-micro text-[var(--oa-ink-3)]">
                          待关闭
                        </span>
                      ) : null}
                    </div>
                    <p
                      className={`truncate text-oa-micro ${
                        needsReconfirm
                          ? "text-[var(--oa-warn)]"
                          : "text-[var(--oa-ink-3)]"
                      }`}
                    >
                      {needsReconfirm
                        ? "定义已更新，开启并应用以重新确认"
                        : tool.description || "暂无工具说明"}
                    </p>
                  </div>
                  <OaSwitch
                    checked={checked}
                    disabled={grants.isSubmitting || !globalPolicy}
                    testId={`mcp-quick-grant-tool-${tool.toolId}`}
                    ariaLabel={`切换 ${title} 全局权限`}
                    onCheckedChange={(nextChecked) =>
                      setToolChecked(item, nextChecked)
                    }
                  />
                </li>
              );
            })}

            {unsupportedTools.map((tool) => (
              <li
                key={tool.toolId}
                className="flex items-center justify-between gap-3 py-2.5 first:pt-1 last:pb-1"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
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
                </div>
              </li>
            ))}
          </ul>

          {pendingChanges.length > 0 ? (
            <div className="space-y-2.5 border-t border-[var(--oa-rule)] pt-3">
              {enablePendingCount > 0 ? (
                <p className="text-oa-micro text-[var(--oa-ink-3)]">
                  {MCP_DATA_NOTICE}
                </p>
              ) : null}
              {exceedsChangeLimit ? (
                <p role="alert" className="text-oa-micro text-[var(--oa-warn)]">
                  单次最多提交 {String(MCP_MAX_QUICK_GRANT_CHANGES)}{" "}
                  项工具变更（当前为 {String(totalChangeCount)} 项），请分批切换。
                </p>
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-oa-micro text-[var(--oa-ink-2)]">
                  将提交：{pendingSummary}
                </span>
                <div className="flex items-center gap-1.5">
                  <OaButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={grants.isSubmitting}
                    onClick={() => {
                      setDraftChoices(new Map());
                      setConflictMessage(null);
                    }}
                  >
                    撤销
                  </OaButton>
                  <OaButton
                    variant="primary"
                    size="sm"
                    data-testid={`mcp-quick-grant-apply-${server.id}`}
                    disabled={!canSubmit}
                    onClick={() => {
                      void handleApply();
                    }}
                  >
                    {grants.isSubmitting ? "应用中…" : "应用更改"}
                  </OaButton>
                </div>
              </div>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
