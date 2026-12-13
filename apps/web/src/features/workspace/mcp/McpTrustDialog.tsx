import { AlertDialog } from "@base-ui/react/alert-dialog";
import type { McpServerDto } from "@parallax/shared";
import { AlertTriangle, ShieldAlert, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { OaBadge, OaButton } from "../shared/Primitives.tsx";
import {
  MCP_DATA_NOTICE,
  MCP_HTTP_RISK_NOTE,
  MCP_MAX_AUTO_CONNECT,
  MCP_STDIO_RISK_NOTE,
  MCP_TRANSPORT_DETAIL_LABELS,
  formatMcpShortTag,
  isMcpAutoConnectEnabled,
} from "./mcpPresentation.ts";

export interface McpTrustDialogProps {
  readonly server: McpServerDto | null;
  readonly mode: "trust" | "revoke";
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly busy: boolean;
  readonly errorMessage: string | null;
  readonly isDuplicateName?: boolean;
  readonly connectAfterTrust?: boolean;
  readonly autoConnectLimitReached?: boolean;
  readonly onConfirm: (
    server: McpServerDto,
    trusted: boolean,
    autoConnect?: boolean,
  ) => void | Promise<void>;
}

/**
 * Explicit review & trust confirmation dialog for MCP servers.
 * Always displays the current revision's public startup/endpoint parameters
 * and honest OS/network risk disclosures before confirming trust.
 */
export function McpTrustDialog({
  server,
  mode,
  open,
  onOpenChange,
  busy,
  errorMessage,
  isDuplicateName = false,
  connectAfterTrust = false,
  autoConnectLimitReached = false,
  onConfirm,
}: McpTrustDialogProps) {
  const [autoConnect, setAutoConnect] = useState(false);

  useEffect(() => {
    if (open && server) {
      setAutoConnect(
        autoConnectLimitReached ? false : isMcpAutoConnectEnabled(server),
      );
    }
  }, [autoConnectLimitReached, open, server]);

  if (!server) {
    return null;
  }

  const isTrustMode = mode === "trust";
  const isRetrust = isTrustMode && server.version > 1;
  const title = isTrustMode
    ? connectAfterTrust
      ? isRetrust
        ? "核对配置并重新信任后连接"
        : "核对配置、确认信任并连接"
      : isRetrust
        ? "核对配置并重新信任"
        : "核对配置并确认信任"
    : "撤销对此服务的信任？";

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && busy) {
          return;
        }
        onOpenChange(nextOpen);
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="oa-dialog-backdrop fixed inset-0 z-[var(--oa-z-dialog)] bg-[var(--oa-scrim)]" />
        <AlertDialog.Popup
          data-testid="mcp-trust-dialog"
          className="oa-dialog-popup fixed top-1/2 left-1/2 z-[var(--oa-z-dialog)] max-h-[85vh] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[var(--oa-r-panel)] border border-[var(--oa-line)] bg-[var(--oa-lift)] p-5 text-[var(--oa-ink-1)] shadow-[var(--oa-shadow-float)] focus:outline-none focus-visible:outline-none"
        >
          <div className="flex items-start gap-2.5">
            {isTrustMode ? (
              <ShieldCheck
                className="mt-0.5 size-5 shrink-0 text-[var(--oa-gold)]"
                aria-hidden="true"
              />
            ) : (
              <ShieldAlert
                className="mt-0.5 size-5 shrink-0 text-[var(--oa-warn)]"
                aria-hidden="true"
              />
            )}
            <div className="min-w-0 flex-1">
              <AlertDialog.Title className="text-oa-lead font-medium text-[var(--oa-ink-1)]">
                {title}
              </AlertDialog.Title>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-oa-meta text-[var(--oa-ink-3)]">
                <span className="font-medium text-[var(--oa-ink-2)]">
                  {server.name}
                </span>
                {isDuplicateName ? (
                  <span className="font-mono text-oa-micro text-[var(--oa-ink-3)]">
                    #{formatMcpShortTag(server.id)}
                  </span>
                ) : null}
                <OaBadge tone="neutral">
                  {`第 ${String(server.version)} 版配置`}
                </OaBadge>
              </div>
            </div>
          </div>

          {errorMessage ? (
            <div
              role="alert"
              data-testid="mcp-trust-dialog-error"
              className="mt-4 flex items-start gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-3 py-2.5 text-oa-meta leading-relaxed text-[var(--oa-warn)]"
            >
              <AlertTriangle
                className="mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
              <span>{errorMessage}</span>
            </div>
          ) : null}

          {isTrustMode ? (
            <>
              <AlertDialog.Description className="mt-3 text-oa-ctl leading-relaxed text-[var(--oa-ink-2)]">
                {connectAfterTrust
                  ? "请逐项核对下方最新保存的服务配置。确认后将信任当前版本并立即连接服务拉取工具；发现的工具默认保持关闭，不会自动向模型开放。"
                  : "请逐项核对下方最新保存的服务配置。确认后仅标记当前版本为已信任，不会立即启动程序、发起网络连接或自动向模型开放工具。"}
              </AlertDialog.Description>

              <dl className="mt-4 space-y-2.5 rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] p-3.5 text-oa-meta">
                <div>
                  <dt className="text-oa-micro text-[var(--oa-ink-3)]">
                    连接方式
                  </dt>
                  <dd className="mt-0.5 text-[var(--oa-ink-1)]">
                    {MCP_TRANSPORT_DETAIL_LABELS[server.transport]}
                  </dd>
                </div>

                {server.transport === "stdio" ? (
                  <>
                    <div>
                      <dt className="text-oa-micro text-[var(--oa-ink-3)]">
                        启动程序路径
                      </dt>
                      <dd className="mt-0.5 break-all font-mono text-[var(--oa-ink-1)]">
                        {server.command}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-oa-micro text-[var(--oa-ink-3)]">
                        工作目录
                      </dt>
                      <dd className="mt-0.5 break-all font-mono text-[var(--oa-ink-1)]">
                        {server.cwd ?? "系统临时目录"}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-oa-micro text-[var(--oa-ink-3)]">
                        公开启动参数
                      </dt>
                      <dd className="mt-0.5 font-mono text-[var(--oa-ink-1)]">
                        {server.args.length > 0 ? (
                          <ul className="space-y-1">
                            {server.args.map((arg, index) => (
                              <li
                                key={`${String(index)}-${arg}`}
                                className="break-all"
                              >
                                {arg}
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <span className="font-sans text-[var(--oa-ink-3)]">
                            无
                          </span>
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-oa-micro text-[var(--oa-ink-3)]">
                        环境变量名（仅写凭据不回显）
                      </dt>
                      <dd className="mt-0.5 font-mono text-[var(--oa-ink-1)]">
                        {server.envKeys.length > 0 ? (
                          server.envKeys.join("、")
                        ) : (
                          <span className="font-sans text-[var(--oa-ink-3)]">
                            无
                          </span>
                        )}
                      </dd>
                    </div>
                  </>
                ) : (
                  <>
                    <div>
                      <dt className="text-oa-micro text-[var(--oa-ink-3)]">
                        远程服务地址
                      </dt>
                      <dd className="mt-0.5 break-all font-mono text-[var(--oa-ink-1)]">
                        {server.url}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-oa-micro text-[var(--oa-ink-3)]">
                        网络访问路径
                      </dt>
                      <dd className="mt-0.5 text-[var(--oa-ink-1)]">
                        {server.useOutboundProxy
                          ? "经由服务端出站代理"
                          : "直连目标地址"}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-oa-micro text-[var(--oa-ink-3)]">
                        自定义请求头
                      </dt>
                      <dd className="break-all text-oa-meta">{server.headerKeys?.join("、") || "未配置"}</dd>
                    </div>
                    <div>
                      <dt className="text-oa-micro text-[var(--oa-ink-3)]">
                        访问令牌
                      </dt>
                      <dd className="mt-0.5 font-mono text-[var(--oa-ink-1)]">
                        {server.hasBearerToken
                          ? `已配置（${server.bearerTokenMask || "••••"}）`
                          : "未配置"}
                      </dd>
                    </div>
                  </>
                )}
              </dl>

              <label className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] px-3 py-2.5 text-oa-micro">
                <input
                  type="checkbox"
                  data-testid="mcp-trust-autoconnect-checkbox"
                  checked={autoConnect}
                  disabled={busy || (autoConnectLimitReached && !autoConnect)}
                  onChange={(e) => setAutoConnect(e.target.checked)}
                  className="mt-0.5 size-4 shrink-0 accent-[var(--oa-gold)] disabled:cursor-not-allowed disabled:opacity-40"
                />
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="block font-medium text-[var(--oa-ink-1)]">
                    应用启动时自动连接（可选）
                  </span>
                  <span className="block leading-relaxed text-[var(--oa-ink-3)]">
                    {autoConnectLimitReached
                      ? `已达到 ${String(MCP_MAX_AUTO_CONNECT)} 个自动连接上限，请先关闭其他服务的自动连接。`
                      : "下次启动本地服务时尝试恢复连接一次，失败或手动断开后不会循环重试。"}
                  </span>
                </span>
              </label>

              <p className="mt-3 rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-3 py-2.5 text-oa-micro leading-relaxed text-[var(--oa-ink-2)]">
                {server.transport === "stdio"
                  ? MCP_STDIO_RISK_NOTE
                  : MCP_HTTP_RISK_NOTE}{" "}
                {MCP_DATA_NOTICE}
                后续修改连接路径、地址或凭据后，系统会自动清除信任与自动连接状态；仅修改名称或启动偏好不会撤销信任。
              </p>
            </>
          ) : (
            <AlertDialog.Description className="mt-3 text-oa-ctl leading-relaxed text-[var(--oa-ink-2)]">
              撤销后，该服务将回到未信任状态，已保存的配置和凭据不会被删除。后续如需启用，必须重新核对配置并确认信任。
            </AlertDialog.Description>
          )}

          <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
            <AlertDialog.Close
              render={
                <OaButton variant="ghost" size="md" disabled={busy}>
                  取消
                </OaButton>
              }
            />
            <OaButton
              variant={isTrustMode ? "primary" : "danger"}
              size="md"
              data-testid="mcp-trust-confirm-btn"
              disabled={busy}
              onClick={() => {
                void onConfirm(
                  server,
                  isTrustMode,
                  isTrustMode && autoConnect ? true : undefined,
                );
              }}
            >
              {busy
                ? "处理中…"
                : isTrustMode
                  ? connectAfterTrust
                    ? isRetrust
                      ? "重新信任并连接"
                      : "确认信任并连接"
                    : isRetrust
                      ? "确认重新信任"
                      : "确认信任"
                  : "撤销信任"}
            </OaButton>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
