import { Menu } from "@base-ui/react/menu";
import type { McpServerDto } from "@parallax/shared";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  MoreHorizontal,
  Pencil,
  Plug,
  Power,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
  Trash2,
  Unplug,
} from "lucide-react";
import { OaButton } from "../shared/Primitives.tsx";
import {
  type McpConnectionState,
  isMcpAutoConnectEnabled,
} from "./mcpPresentation.ts";

export interface McpServerActionsMenuProps {
  readonly server: McpServerDto;
  readonly effectiveState: McpConnectionState;
  readonly discoveredToolCount: number;
  readonly toolsExpanded: boolean;
  readonly isPrimaryBusy: boolean;
  readonly isMutationBusy: boolean;
  readonly isTesting: boolean;
  readonly isDisconnecting: boolean;
  readonly autoConnectLimitReached: boolean;
  readonly onToggleTools: () => void;
  readonly onTestConnection: () => void;
  readonly onConnect: () => void;
  readonly onRefreshTools: () => void;
  readonly onDisconnect: () => void;
  readonly onToggleAutoConnect: (next: boolean) => void;
  readonly onTrust: () => void;
  readonly onRevokeTrust: () => void;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}

const MENU_ITEM_CLS =
  "flex w-full cursor-pointer items-center gap-2 rounded-[var(--oa-r-in)] px-2.5 py-1.5 text-left text-oa-meta text-[var(--oa-ink-2)] outline-none transition-colors duration-[120ms] data-[highlighted]:bg-[var(--oa-fill)] data-[highlighted]:text-[var(--oa-ink-1)] data-[disabled]:cursor-not-allowed data-[disabled]:opacity-40";

/**
 * Consolidates MCP server row controls into one state-appropriate primary button
 * plus a `···` Base UI Menu for secondary lifecycle & management actions.
 */
export function McpServerActionsMenu({
  server,
  effectiveState,
  discoveredToolCount,
  toolsExpanded,
  isPrimaryBusy,
  isMutationBusy,
  isTesting,
  isDisconnecting,
  autoConnectLimitReached,
  onToggleTools,
  onTestConnection,
  onConnect,
  onRefreshTools,
  onDisconnect,
  onToggleAutoConnect,
  onTrust,
  onRevokeTrust,
  onEdit,
  onDelete,
}: McpServerActionsMenuProps) {
  const autoConnect = isMcpAutoConnectEnabled(server);
  const autoConnectDisabled =
    isPrimaryBusy || (!autoConnect && autoConnectLimitReached);

  return (
    <div className="flex shrink-0 items-center gap-1.5 sm:pt-0.5">
      {!server.trusted ? (
        <OaButton
          variant="secondary"
          size="sm"
          data-testid={`mcp-trust-btn-${server.id}`}
          disabled={isPrimaryBusy}
          onClick={onTrust}
        >
          <ShieldCheck className="size-3.5" aria-hidden="true" />
          <span>{server.version > 1 ? "重新信任" : "确认信任"}</span>
        </OaButton>
      ) : effectiveState === "disconnected" ? (
        <OaButton
          variant="secondary"
          size="sm"
          data-testid={`mcp-connect-btn-${server.id}`}
          disabled={isPrimaryBusy}
          onClick={onConnect}
        >
          <Plug className="size-3.5" aria-hidden="true" />
          <span>连接</span>
        </OaButton>
      ) : effectiveState === "connected" ? (
        <OaButton
          variant="secondary"
          size="sm"
          data-testid={`mcp-toggle-tools-btn-${server.id}`}
          aria-expanded={toolsExpanded}
          onClick={onToggleTools}
        >
          {toolsExpanded ? (
            <ChevronDown className="size-3.5" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3.5" aria-hidden="true" />
          )}
          <span>
            工具与授权
            {discoveredToolCount > 0 ? ` (${String(discoveredToolCount)})` : ""}
          </span>
        </OaButton>
      ) : (
        <OaButton
          variant="ghost"
          size="sm"
          data-testid={`mcp-disconnect-btn-${server.id}`}
          disabled={isMutationBusy || isDisconnecting}
          onClick={onDisconnect}
        >
          <Unplug className="size-3.5" aria-hidden="true" />
          <span>{isDisconnecting ? "断开中…" : "取消并断开"}</span>
        </OaButton>
      )}

      <Menu.Root>
        <Menu.Trigger
          type="button"
          data-testid={`mcp-actions-menu-btn-${server.id}`}
          aria-label={`更多操作：${server.name}`}
          className="inline-flex size-8 items-center justify-center rounded-[var(--oa-r-ctl)] text-[var(--oa-ink-3)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
        >
          <MoreHorizontal className="size-4" aria-hidden="true" />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner
            side="bottom"
            align="end"
            sideOffset={6}
            className="z-[var(--oa-z-popover)]"
          >
            <Menu.Popup
              data-testid={`mcp-actions-menu-${server.id}`}
              className="oa-menu-popup min-w-[11rem] rounded-[var(--oa-r-panel)] border border-[var(--oa-line)] bg-[var(--oa-lift)] p-1 shadow-[var(--oa-shadow-float)] focus:outline-none"
            >
              {server.trusted && effectiveState === "disconnected" ? (
                <Menu.Item
                  data-testid={`mcp-test-btn-${server.id}`}
                  disabled={isPrimaryBusy}
                  onClick={onTestConnection}
                  className={MENU_ITEM_CLS}
                >
                  <Activity className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>{isTesting ? "测试中…" : "测试连接"}</span>
                </Menu.Item>
              ) : null}

              {server.trusted && effectiveState === "connected" ? (
                <>
                  <Menu.Item
                    data-testid={`mcp-refresh-tools-btn-${server.id}`}
                    disabled={isPrimaryBusy}
                    onClick={onRefreshTools}
                    className={MENU_ITEM_CLS}
                  >
                    <RefreshCw
                      className="size-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span>刷新工具</span>
                  </Menu.Item>
                  <Menu.Item
                    data-testid={`mcp-disconnect-btn-${server.id}`}
                    disabled={isMutationBusy || isDisconnecting}
                    onClick={onDisconnect}
                    className={MENU_ITEM_CLS}
                  >
                    <Unplug className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>断开连接</span>
                  </Menu.Item>
                </>
              ) : null}

              {server.trusted ? (
                <Menu.Item
                  data-testid={`mcp-autoconnect-btn-${server.id}`}
                  disabled={autoConnectDisabled}
                  onClick={() => onToggleAutoConnect(!autoConnect)}
                  className={MENU_ITEM_CLS}
                >
                  <Power className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {autoConnect ? "关闭启动自动连接" : "开启启动自动连接"}
                  </span>
                </Menu.Item>
              ) : null}

              <Menu.Item
                data-testid={`mcp-edit-btn-${server.id}`}
                disabled={isPrimaryBusy}
                onClick={onEdit}
                className={MENU_ITEM_CLS}
              >
                <Pencil className="size-3.5 shrink-0" aria-hidden="true" />
                <span>编辑配置</span>
              </Menu.Item>

              {server.trusted ? (
                <Menu.Item
                  data-testid={`mcp-revoke-btn-${server.id}`}
                  disabled={isPrimaryBusy}
                  onClick={onRevokeTrust}
                  className={MENU_ITEM_CLS}
                >
                  <ShieldOff className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>撤销信任</span>
                </Menu.Item>
              ) : null}

              <Menu.Separator className="my-1 h-px bg-[var(--oa-rule)]" />

              <Menu.Item
                data-testid={`mcp-delete-btn-${server.id}`}
                disabled={isPrimaryBusy}
                onClick={onDelete}
                className="flex w-full cursor-pointer items-center gap-2 rounded-[var(--oa-r-in)] px-2.5 py-1.5 text-left text-oa-meta text-[var(--oa-danger)] outline-none transition-colors duration-[120ms] data-[highlighted]:bg-[var(--oa-danger-soft)] data-[disabled]:cursor-not-allowed data-[disabled]:opacity-40"
              >
                <Trash2 className="size-3.5 shrink-0" aria-hidden="true" />
                <span>删除服务</span>
              </Menu.Item>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    </div>
  );
}
