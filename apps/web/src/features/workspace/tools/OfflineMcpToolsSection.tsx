import type { McpServerDto, ToolChoice } from "@parallax/shared";
import { Plug, RotateCcw, ShieldOff } from "lucide-react";
import { formatMcpShortTag } from "../mcp/mcpPresentation.ts";
import { OaButton } from "../shared/Primitives.tsx";
import type { PolicyOfflineMcpTool } from "./toolPresentation.ts";

export interface OfflineMcpToolsSectionProps {
  readonly tools: readonly PolicyOfflineMcpTool[];
  readonly mcpServiceLabels: ReadonlyMap<string, string>;
  readonly serversById?: ReadonlyMap<string, McpServerDto>;
  readonly reconnectingServerIds?: ReadonlySet<string>;
  readonly draftChoices?: Readonly<Record<string, ToolChoice>>;
  readonly busyToolIds?: ReadonlySet<string>;
  readonly disabled?: boolean;
  readonly compact?: boolean;
  readonly testIdPrefix: string;
  /** Draft-mode scopes (`global` / `character`): stage revocation into DirtySaveBar. */
  readonly onStageRevoke?: (toolId: string, nextChoice: ToolChoice) => void;
  /** Immediate-mode scope (`session`): submit revocation immediately via PATCH. */
  readonly onRevokeImmediate?: (toolId: string) => void;
  /** Optional in-place reconnect action for trusted offline services. */
  readonly onReconnectServer?: (server: McpServerDto) => void;
}

/**
 * Displays previously discovered MCP tools belonging to currently disconnected
 * trusted services. Offline tools are never callable and cannot be enabled;
 * users can either revoke lingering authorization or reconnect the service.
 */
export function OfflineMcpToolsSection({
  tools,
  mcpServiceLabels,
  serversById,
  reconnectingServerIds,
  draftChoices,
  busyToolIds,
  disabled = false,
  compact = false,
  testIdPrefix,
  onStageRevoke,
  onRevokeImmediate,
  onReconnectServer,
}: OfflineMcpToolsSectionProps) {
  if (tools.length === 0) {
    return null;
  }

  return (
    <section
      aria-label="离线外部工具"
      data-testid={`${testIdPrefix}-offline-section`}
      className={compact ? "mt-3 border-t border-[var(--oa-rule)] pt-3" : "mt-6 border-t border-[var(--oa-rule)] pt-5"}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-oa-meta font-medium text-[var(--oa-ink-2)]">
            服务离线 · 暂不可用
          </h3>
          <span className="oa-tnum font-mono text-oa-micro text-[var(--oa-ink-3)]">
            {String(tools.length)}
          </span>
        </div>
        <span className="text-oa-micro text-[var(--oa-ink-3)]">
          重连服务后恢复核对，或直接撤销授权
        </span>
      </div>

      <ul className="divide-y divide-[var(--oa-rule)]">
        {tools.map((tool) => {
          const serviceLabel =
            mcpServiceLabels.get(tool.serviceId) ??
            `服务 #${formatMcpShortTag(tool.serviceId)}`;
          const server = serversById?.get(tool.serviceId);
          const isReconnecting =
            reconnectingServerIds?.has(tool.serviceId) ?? false;
          const draftChoice = draftChoices?.[tool.toolId];
          const effectiveChoice = draftChoice ?? tool.choice;
          const isStagedRevoke =
            draftChoice === "disabled" && tool.choice !== "disabled";
          const isBusy = disabled || (busyToolIds?.has(tool.toolId) ?? false);
          const canRevoke =
            tool.choice !== "disabled" &&
            (Boolean(onStageRevoke) || Boolean(onRevokeImmediate));

          return (
            <li
              key={tool.toolId}
              data-testid={`${testIdPrefix}-offline-row-${tool.toolId}`}
              className={`flex flex-col gap-2 ${compact ? "py-2.5" : "py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4"}`}
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate font-mono text-oa-ctl font-medium text-[var(--oa-ink-2)]">
                    {tool.remoteName}
                  </span>
                  <span className="shrink-0 rounded-[var(--oa-r-in)] bg-[var(--oa-warn-soft)] px-1.5 py-0.5 text-oa-micro text-[var(--oa-warn)]">
                    服务离线
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-oa-micro text-[var(--oa-ink-3)]">
                  <span>{serviceLabel}</span>
                  <span aria-hidden="true" className="text-[var(--oa-ink-4)]">
                    ·
                  </span>
                  <span data-testid={`${testIdPrefix}-offline-status-${tool.toolId}`}>
                    {isStagedRevoke
                      ? "待保存：撤销授权"
                      : effectiveChoice === "enabled"
                        ? "已保留授权（离线不可用）"
                        : effectiveChoice === "disabled"
                          ? "已撤销"
                          : onRevokeImmediate ? "本会话继承全局设置" : "全局默认关闭"}
                  </span>
                </div>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                {server?.trusted && onReconnectServer ? (
                  <OaButton
                    variant="secondary"
                    size="sm"
                    data-testid={`${testIdPrefix}-offline-reconnect-${tool.serviceId}`}
                    disabled={disabled || isReconnecting}
                    onClick={() => onReconnectServer(server)}
                  >
                    <Plug className="size-3" aria-hidden="true" />
                    <span>{isReconnecting ? "连接中…" : "重新连接"}</span>
                  </OaButton>
                ) : null}

                {onStageRevoke && isStagedRevoke ? (
                  <OaButton
                    variant="ghost"
                    size="sm"
                    data-testid={`${testIdPrefix}-offline-undo-${tool.toolId}`}
                    disabled={isBusy}
                    onClick={() => onStageRevoke(tool.toolId, tool.choice)}
                  >
                    <RotateCcw className="size-3" aria-hidden="true" />
                    <span>取消撤销</span>
                  </OaButton>
                ) : canRevoke ? (
                  <OaButton
                    variant="ghost"
                    size="sm"
                    data-testid={`${testIdPrefix}-offline-revoke-${tool.toolId}`}
                    disabled={isBusy}
                    onClick={() => {
                      if (onStageRevoke) {
                        onStageRevoke(tool.toolId, "disabled");
                      } else if (onRevokeImmediate) {
                        onRevokeImmediate(tool.toolId);
                      }
                    }}
                  >
                    <ShieldOff className="size-3" aria-hidden="true" />
                    <span>撤销授权</span>
                  </OaButton>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
