import { hasMcpCommandMeta, isMcpCommandName } from "@parallax/shared";
import { headerValues, validHeaders, McpHeadersEditor, type HeaderDraft } from "./McpHeadersEditor.tsx";
import type {
  CreateMcpServerInput,
  McpConnection,
  McpServerDto,
  UpdateMcpPreferencesInput,
  UpdateMcpServerInput,
} from "@parallax/shared";
import {
  Activity,
  AlertTriangle,
  Eye,
  EyeOff,
  Plug,
  Plus,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
  Trash2,
  Unplug,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import { DirtySaveBar } from "../shared/DirtySaveBar.tsx";
import { EditStageScaffold } from "../shared/EditStageScaffold.tsx";
import { MaskedSecretInput } from "../shared/MaskedSecretInput.tsx";
import {
  OaBadge,
  OaButton,
  OaInput,
  OaSwitch,
  SegmentedControl,
} from "../shared/Primitives.tsx";
import { useDirtySaveGuard } from "../shared/useDirtySaveGuard.ts";
import { useDraftRefresh } from "../shared/useDraftRefresh.ts";
import type { DirtyGuardHandler } from "../shell/WorkspaceShell.tsx";
import { McpQuickGrantPanel } from "./McpQuickGrantPanel.tsx";
import { McpTrustDialog } from "./McpTrustDialog.tsx";
import {
  consumePendingTrustConnect,
  setPendingTrustConnect,
} from "./mcpFlowHandoff.ts";
import {
  MCP_BEARER_TOKEN_REGEX,
  MCP_CONNECTION_RISK_NOTE,
  MCP_ENV_KEY_REGEX,
  MCP_HTTP_RISK_NOTE,
  MCP_INERT_REGISTRATION_NOTE,
  MCP_MAX_ARGS,
  MCP_MAX_AUTO_CONNECT,
  MCP_MAX_ENV_KEYS,
  MCP_MAX_NAME_LENGTH,
  MCP_MAX_PATH_LENGTH,
  MCP_MAX_SECRET_LENGTH,
  MCP_RESERVED_ENV_KEYS,
  MCP_SECRET_FLAG_REGEX,
  MCP_STDIO_RISK_NOTE,
  MCP_TRANSPORT_LABELS,
  type McpConnectionState,
  type McpTransport,
  buildMcpDuplicateNameSet,
  countAutoConnectServers,
  hasControlCharacters,
  isLocalAbsolutePathCandidate,
  isMcpAutoConnectEnabled,
  resolveMcpConnectionBadge,
  resolveMcpTrustBadge,
  tryCanonicalizeMcpUrl,
} from "./mcpPresentation.ts";
import {
  type McpConnectionFeedback,
  type McpConnectionOp,
  useMcpConnectionActions,
  useMcpServerConnection,
} from "./useMcpConnections.ts";
import {
  type McpServerMutationResult,
  useMcpServerMutations,
  useMcpServers,
} from "./useMcpServers.ts";

export interface McpServerEditViewProps {
  readonly serverId: string;
  readonly outboundProxyConfigured: boolean;
  readonly onBack: () => void;
  readonly onCreatedNavigate: (createdId: string) => void;
  readonly onRegisterDirtyGuard: (handler: DirtyGuardHandler | null) => void;
}

interface ArgRowDraft {
  readonly rowId: number;
  readonly value: string;
}

interface EnvRowDraft {
  readonly rowId: number;
  readonly key: string;
  readonly value: string;
  readonly revealed: boolean;
}

const SCRIPT_INTERPRETERS: readonly (readonly [RegExp, string])[] = [
  [/\.[cm]?[jt]s$/i, "node"],
  [/\.py$/i, "python"],
];

/** A script path typed as the program: suggest the interpreter that should launch it. */
export function suggestScriptInterpreter(command: string): string | null {
  const trimmed = command.trim();
  if (!/[\\/]/.test(trimmed)) return null;
  for (const [pattern, interpreter] of SCRIPT_INTERPRETERS) {
    if (pattern.test(trimmed)) return interpreter;
  }
  return null;
}

function quoteCommandPart(value: string): string {
  if (value.length === 0) return '""';
  return /[\s"]/.test(value) ? `"${value.replaceAll('"', '\\"')}"` : value;
}

/** The argv the launcher receives, shown as one line for a glance check (display only, never executed). */
export function formatCommandPreview(command: string, args: readonly string[]): string {
  return [command, ...args].map(quoteCommandPart).join(" ");
}

const TRANSPORT_OPTIONS = [
  {
    value: "stdio" as const,
    label: MCP_TRANSPORT_LABELS.stdio,
    testId: "mcp-transport-stdio",
  },
  {
    value: "http" as const,
    label: MCP_TRANSPORT_LABELS.http,
    testId: "mcp-transport-http",
  },
] as const;

interface McpServerEditFormBodyProps {
  readonly initialServer: McpServerDto | null;
  readonly isCreate: boolean;
  readonly outboundProxyConfigured: boolean;
  readonly isDuplicateName: boolean;
  readonly autoConnectLimitReached: boolean;
  readonly justSavedUntrusted: boolean;
  readonly trustBusy: boolean;
  readonly connection: McpConnection | null;
  readonly connectionFailed: boolean;
  readonly connectionOp: McpConnectionOp | undefined;
  readonly connectionFeedback: McpConnectionFeedback | undefined;
  readonly onTestConnection: () => void;
  readonly onConnect: () => void;
  readonly onRefreshTools: () => void;
  readonly onDisconnect: () => void;
  readonly onToggleAutoConnect: (nextAutoConnect: boolean) => void;
  readonly onClearJustSavedNotice: () => void;
  readonly onSavedUpdate: (
    updated: McpServerDto,
    options: { readonly preserveTrust: boolean; readonly connectAfter: boolean },
  ) => void;
  readonly onCreate: (
    input: CreateMcpServerInput,
    options?: { readonly silentToast?: boolean },
  ) => Promise<McpServerMutationResult>;
  readonly onUpdate: (
    id: string,
    input: UpdateMcpServerInput,
    options?: { readonly silentToast?: boolean },
  ) => Promise<McpServerMutationResult>;
  readonly onUpdatePreferences: (
    server: McpServerDto,
    patch: Omit<UpdateMcpPreferencesInput, "expectedVersion">,
    options?: { readonly silentToast?: boolean },
  ) => Promise<McpServerMutationResult>;
  readonly onOpenTrustDialog: (
    mode: "trust" | "revoke",
    options?: { readonly connectAfterTrust?: boolean },
  ) => void;
  readonly onTriggerReload: () => Promise<void>;
  readonly onCreatedNavigate: (createdId: string) => void;
  readonly onRegisterDirtyGuard: (handler: DirtyGuardHandler | null) => void;
  readonly externalConflictMessage: string | null;
  readonly onClearExternalConflict: () => void;
}

function McpServerEditFormBody({
  initialServer,
  isCreate,
  outboundProxyConfigured,
  isDuplicateName,
  autoConnectLimitReached,
  justSavedUntrusted,
  trustBusy,
  connection,
  connectionFailed,
  connectionOp,
  connectionFeedback,
  onTestConnection,
  onConnect,
  onRefreshTools,
  onDisconnect,
  onToggleAutoConnect,
  onClearJustSavedNotice,
  onSavedUpdate,
  onCreate,
  onUpdate,
  onUpdatePreferences,
  onOpenTrustDialog,
  onTriggerReload,
  onCreatedNavigate,
  onRegisterDirtyGuard,
  externalConflictMessage,
  onClearExternalConflict,
}: McpServerEditFormBodyProps) {
  const [baseline, setBaseline] = useState(initialServer);
  const baseTransport: McpTransport = baseline?.transport ?? "stdio";
  const baseName = baseline?.name ?? "";
  const baseCommand =
    baseline?.transport === "stdio" ? baseline.command : "";
  const baseCwd = baseline?.transport === "stdio" ? baseline.cwd ?? "" : "";
  const baseArgs = useMemo(
    () =>
      baseline?.transport === "stdio" ? [...baseline.args] : [],
    [baseline],
  );
  const baseEnvKeys = useMemo(
    () =>
      baseline?.transport === "stdio" ? [...baseline.envKeys] : [],
    [baseline],
  );
  const savedHeaders = baseline?.transport === "http" ? baseline.headerKeys ?? [] : [];
  const [headers, setHeaders] = useState<HeaderDraft>(null);
  const baseUrl = baseline?.transport === "http" ? baseline.url : "";
  const baseUseProxy =
    baseline?.transport === "http"
      ? baseline.useOutboundProxy
      : false;
  const baseHasBearerToken =
    baseline?.transport === "http" ? baseline.hasBearerToken : false;
  const baseBearerTokenMask =
    baseline?.transport === "http" ? baseline.bearerTokenMask : "";

  const nextRowIdRef = useRef(baseArgs.length + 1);
  const allocateRowId = () => {
    const id = nextRowIdRef.current;
    nextRowIdRef.current += 1;
    return id;
  };

  const [transport, setTransport] = useState<McpTransport>(baseTransport);
  const [name, setName] = useState(baseName);
  const [command, setCommand] = useState(baseCommand);
  const [cwd, setCwd] = useState(baseCwd);
  const [argRows, setArgRows] = useState<readonly ArgRowDraft[]>(() =>
    baseArgs.map((value, idx) => ({ rowId: idx + 1, value })),
  );
  const [envRows, setEnvRows] = useState<readonly EnvRowDraft[]>([]);
  const [clearSavedEnv, setClearSavedEnv] = useState(false);

  const [url, setUrl] = useState(baseUrl);
  const [useOutboundProxy, setUseOutboundProxy] = useState(baseUseProxy);
  const [bearerToken, setBearerToken] = useState("");
  const [clearBearerToken, setClearBearerToken] = useState(false);

  const [isSaving, setIsSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [localConflictMessage, setLocalConflictMessage] = useState<
    string | null
  >(null);

  const conflictMessage = externalConflictMessage ?? localConflictMessage;

  const currentArgs = useMemo(
    () => argRows.map((row) => row.value),
    [argRows],
  );
  const scriptInterpreter = useMemo(
    () => suggestScriptInterpreter(command),
    [command],
  );

  const argsChanged = useMemo(() => {
    if (currentArgs.length !== baseArgs.length) {
      return true;
    }
    return currentArgs.some((arg, idx) => arg !== baseArgs[idx]);
  }, [baseArgs, currentArgs]);

  const hasDraftEnvEntries = useMemo(
    () =>
      envRows.some((row) => row.key.trim().length > 0 || row.value.length > 0),
    [envRows],
  );

  const isSecurityConfigDirty = useMemo(() => {
    if (transport === "http" && headers !== null) return true;
    if (isCreate) {
      return (
        command.length > 0 ||
        cwd.length > 0 ||
        currentArgs.length > 0 ||
        hasDraftEnvEntries ||
        url.trim().length > 0 ||
        useOutboundProxy ||
        bearerToken.length > 0
      );
    }
    if (transport !== baseTransport) {
      return true;
    }
    if (transport === "stdio") {
      return (
        command !== baseCommand ||
        cwd !== baseCwd ||
        argsChanged ||
        hasDraftEnvEntries ||
        clearSavedEnv
      );
    }
    return (
      url.trim() !== baseUrl.trim() ||
      useOutboundProxy !== baseUseProxy ||
      bearerToken.length > 0 ||
      clearBearerToken
    );
  }, [
    argsChanged,
    headers,
    baseCommand,
    baseCwd,
    baseTransport,
    baseUrl,
    baseUseProxy,
    bearerToken.length,
    clearBearerToken,
    clearSavedEnv,
    command,
    currentArgs.length,
    cwd,
    hasDraftEnvEntries,
    isCreate,
    transport,
    url,
    useOutboundProxy,
  ]);

  const isNameDirty = isCreate
    ? name.trim().length > 0
    : name.trim() !== baseName.trim();
  const isPreferencesOnlyDirty =
    !isCreate && !isSecurityConfigDirty && isNameDirty;
  const isDirty = isSecurityConfigDirty || isNameDirty;

  const canonicalUrlResult = useMemo(
    () => (transport === "http" ? tryCanonicalizeMcpUrl(url) : null),
    [transport, url],
  );

  const isExistingHttpWithToken =
    !isCreate &&
    baseline?.transport === "http" &&
    baseHasBearerToken &&
    transport === "http";

  const httpEndpointOrProxyChanged = useMemo(() => {
    if (!isExistingHttpWithToken && !savedHeaders.length) {
      return false;
    }
    const urlChanged =
      canonicalUrlResult && canonicalUrlResult.ok
        ? canonicalUrlResult.href !== baseUrl
        : url.trim() !== baseUrl.trim();
    return urlChanged || useOutboundProxy !== baseUseProxy;
  }, [
    baseUrl,
    baseUseProxy,
    canonicalUrlResult,
    isExistingHttpWithToken,
    savedHeaders.length,
    url,
    useOutboundProxy,
  ]);

  const validation = useMemo(() => {
    const trimmedName = name.trim();
    if (trimmedName.length === 0) {
      return { error: "请填写服务名称", field: "name" as const };
    }
    if (
      trimmedName.length > MCP_MAX_NAME_LENGTH ||
      hasControlCharacters(trimmedName)
    ) {
      return {
        error: `服务名称需在 ${String(MCP_MAX_NAME_LENGTH)} 字以内且不能包含控制字符`,
        field: "name" as const,
      };
    }

    if (transport === "stdio") {
      if (command.length === 0) {
        return { error: "请填写启动程序或命令名", field: "command" as const };
      }
      if (hasMcpCommandMeta(command) || (!isMcpCommandName(command) && !isLocalAbsolutePathCandidate(command))) {
        return {
          error:
            "请填写命令名或本机绝对路径，不支持相对路径、网络共享路径或命令组合",
          field: "command" as const,
        };
      }
      if (cwd && !isLocalAbsolutePathCandidate(cwd)) {
        return {
          error: "工作目录必须为本机绝对路径（不支持相对路径或网络共享路径）",
          field: "cwd" as const,
        };
      }
      if (argRows.length > MCP_MAX_ARGS) {
        return {
          error: `公开启动参数最多支持 ${String(MCP_MAX_ARGS)} 项`,
          field: "args" as const,
        };
      }
      for (const row of argRows) {
        if (
          row.value.length > MCP_MAX_PATH_LENGTH ||
          hasControlCharacters(row.value)
        ) {
          return {
            error: "启动参数长度超限或包含无效控制字符",
            field: "args" as const,
          };
        }
        if (MCP_SECRET_FLAG_REGEX.test(row.value)) {
          return {
            error:
              "请勿在公开启动参数中填写密钥或令牌选项，请改填到下方环境变量",
            field: "args" as const,
          };
        }
      }

      const activeEnvRows = envRows.filter(
        (row) => row.key.trim().length > 0 || row.value.length > 0,
      );
      if (activeEnvRows.length > MCP_MAX_ENV_KEYS) {
        return {
          error: `环境变量最多支持 ${String(MCP_MAX_ENV_KEYS)} 项`,
          field: "env" as const,
        };
      }
      const seenUpperKeys = new Set<string>();
      const nonEmptyValues = new Set<string>();
      for (const row of activeEnvRows) {
        const key = row.key.trim();
        if (key.length === 0) {
          return {
            error: "环境变量名不能为空，请填写变量名或移除空行",
            field: "env" as const,
          };
        }
        if (
          !MCP_ENV_KEY_REGEX.test(key) ||
          MCP_RESERVED_ENV_KEYS.has(key.toLowerCase())
        ) {
          return {
            error: `环境变量名「${key}」格式无效，仅允许字母或下划线开头的字母数字下划线`,
            field: "env" as const,
          };
        }
        const upper = key.toUpperCase();
        if (seenUpperKeys.has(upper)) {
          return {
            error: `环境变量名「${key}」存在大小写不区分重复`,
            field: "env" as const,
          };
        }
        seenUpperKeys.add(upper);
        if (
          row.value.length > MCP_MAX_SECRET_LENGTH ||
          row.value.includes("\0")
        ) {
          return {
            error: `环境变量「${key}」的值长度超限或包含非法空字符`,
            field: "env" as const,
          };
        }
        if (row.value.length > 0) {
          nonEmptyValues.add(row.value);
        }
      }

      if (argRows.some((row) => nonEmptyValues.has(row.value))) {
        return {
          error:
            "公开启动参数与环境变量值重合；请勿把密钥或敏感值放入启动参数",
          field: "args" as const,
        };
      }

      return { error: null, field: null };
    }

    // transport === "http"
    if (!canonicalUrlResult || !canonicalUrlResult.ok) {
      return {
        error: canonicalUrlResult?.reason ?? "请输入有效的远程服务地址",
        field: "url" as const,
      };
    }
    if (canonicalUrlResult.isDirectLoopback && useOutboundProxy) {
      return {
        error: "直连本机回环地址时不能启用服务端出站代理，请先关闭代理开关",
        field: "proxy" as const,
      };
    }
    if (
      isExistingHttpWithToken && httpEndpointOrProxyChanged &&
      !clearBearerToken &&
      bearerToken.length === 0
    ) {
      return {
        error:
          "修改服务地址或代理设置后，请重新输入新访问令牌，或勾选「清除已有凭据」",
        field: "bearerToken" as const,
      };
    }
    if (httpEndpointOrProxyChanged && savedHeaders.length && headers === null) {
      return { error: "修改地址或代理后，请重新填写或清空已存请求头", field: "headers" as const };
    }
    if (!validHeaders(headers)) {
      return { error: "请检查请求头名称和值，不能重复、留空或覆盖系统请求头", field: "headers" as const };
    }
    if (!clearBearerToken && bearerToken.length > 0) {
      if (
        bearerToken.length > MCP_MAX_SECRET_LENGTH ||
        !MCP_BEARER_TOKEN_REGEX.test(bearerToken)
      ) {
        return {
          error: "访问令牌仅支持可见 ASCII 字符且不能包含空格或换行",
          field: "bearerToken" as const,
        };
      }
    }

    return { error: null, field: null };
  }, [
    argRows,
    bearerToken,
    canonicalUrlResult,
    clearBearerToken,
    command,
    cwd,
    envRows,
    httpEndpointOrProxyChanged,
    isExistingHttpWithToken,
    savedHeaders.length,
    headers,
    name,
    transport,
    useOutboundProxy,
  ]);

  const { expectedVersion, keepDraft, discard: handleDiscard } = useDraftRefresh(
    baseline,
    initialServer,
    isDirty || isSaving || Boolean(conflictMessage),
    (next, keepEdits) => {
      setBaseline(next);
      setTransport(next?.transport ?? "stdio");
      if (!keepEdits || name.trim() === baseName.trim()) setName(next?.name ?? "");
      const stdio = next?.transport === "stdio" ? next : null;
      setCommand(stdio?.command ?? "");
      setCwd(stdio?.cwd ?? "");
      const args = stdio?.args ?? [];
      nextRowIdRef.current = args.length + 1;
      setArgRows(args.map((value, idx) => ({ rowId: idx + 1, value })));
      setEnvRows([]);
      setClearSavedEnv(false);
      const http = next?.transport === "http" ? next : null;
      setUrl(http?.url ?? "");
      setUseOutboundProxy(http?.useOutboundProxy ?? false);
      setBearerToken("");
      setHeaders(null);
      setClearBearerToken(false);
      setFormError(null);
      setLocalConflictMessage(null);
      onClearExternalConflict();
    },
  );

  const isSavingRef = useRef(false);

  const buildConfigPayload = useCallback((): CreateMcpServerInput => {
    if (transport === "stdio") {
      const envMap: Record<string, string> = {};
      for (const row of envRows) {
        const key = row.key.trim();
        if (key.length > 0) {
          envMap[key] = row.value;
        }
      }
      return {
        transport: "stdio",
        name: name.trim(),
        command,
        ...(cwd ? { cwd } : {}),
        args: argRows.map((row) => row.value),
        env: envMap,
      };
    }

    let tokenField: { readonly bearerToken?: string | null } = {};
    if (clearBearerToken) {
      tokenField = { bearerToken: null };
    } else if (bearerToken.length > 0) {
      tokenField = { bearerToken };
    }

    return {
      transport: "http",
      name: name.trim(),
      url: url.trim(),
      useOutboundProxy,
      ...tokenField,
      ...(headers === null ? {} : { headers: headerValues(headers)! }),
    };
  }, [
    argRows,
    bearerToken,
    clearBearerToken,
    command,
    cwd,
    envRows,
    headers,
    name,
    transport,
    url,
    useOutboundProxy,
  ]);

  const handleSave = useCallback(
    async (options?: {
      readonly leaveAfter?: boolean;
      readonly connectAfter?: boolean;
    }): Promise<boolean> => {
      if (isSavingRef.current) {
        return false;
      }
      if (validation.error) {
        setFormError(validation.error);
        return false;
      }

      isSavingRef.current = true;
      setIsSaving(true);
      setFormError(null);
      setLocalConflictMessage(null);
      onClearExternalConflict();
      onClearJustSavedNotice();

      try {
        const config = buildConfigPayload();
        const connectAfter = options?.connectAfter === true;

        if (isCreate) {
          const res = await onCreate(config, { silentToast: connectAfter });
          if (!res.ok) {
            setFormError(res.message);
            return false;
          }
          onRegisterDirtyGuard(null);
          if (connectAfter) {
            setPendingTrustConnect(res.server.id);
          }
          if (options?.leaveAfter !== true) {
            onCreatedNavigate(res.server.id);
          }
          return true;
        }

        if (!baseline) {
          return false;
        }

        // Pure display rename uses PATCH so existing trust, active connection, and tool fingerprints stay intact.
        if (isPreferencesOnlyDirty) {
          const res = await onUpdatePreferences(
            baseline,
            { name: name.trim() },
            { silentToast: connectAfter },
          );
          if (!res.ok) {
            if (res.isConflict) {
              setLocalConflictMessage(res.message);
            } else {
              setFormError(res.message);
            }
            return false;
          }
          onSavedUpdate(res.server, {
            preserveTrust: true,
            connectAfter,
          });
          return true;
        }

        const updatePayload: UpdateMcpServerInput = {
          ...config,
          expectedVersion,
        };
        const res = await onUpdate(baseline.id, updatePayload, {
          silentToast: connectAfter,
        });
        if (!res.ok) {
          if (res.isConflict) {
            setLocalConflictMessage(res.message);
          } else {
            setFormError(res.message);
          }
          return false;
        }

        // Clear write-only secret drafts immediately after persisting and update state cleanly.
        onSavedUpdate(res.server, {
          preserveTrust: false,
          connectAfter,
        });
        return true;
      } finally {
        isSavingRef.current = false;
        setIsSaving(false);
      }
    },
    [
      baseline,
      buildConfigPayload,
      expectedVersion,
      isCreate,
      isPreferencesOnlyDirty,
      name,
      onClearExternalConflict,
      onClearJustSavedNotice,
      onCreate,
      onCreatedNavigate,
      onRegisterDirtyGuard,
      onSavedUpdate,
      onUpdate,
      onUpdatePreferences,
      validation.error,
    ],
  );

  useDirtySaveGuard({
    label: isCreate
      ? "新增 MCP 服务"
      : `MCP 服务「${baseName || "未命名"}」`,
    isDirty,
    isSavingRef,
    onSave: (opts) => handleSave({ leaveAfter: opts?.leaveAfter }),
    onDiscard: handleDiscard,
    onRegisterDirtyGuard,
  });

  const trustBadge = initialServer
    ? resolveMcpTrustBadge(initialServer)
    : null;
  const trustActionBlockedReason = isDirty
    ? "请先保存或放弃当前草稿，再变更信任状态"
    : undefined;
  const effectiveConnState: McpConnectionState =
    !initialServer || !initialServer.trusted
      ? "disconnected"
      : connectionOp === "disconnect"
        ? "closing"
        : connectionOp === "connect"
          ? "connecting"
          : connectionOp === "refresh"
            ? "refreshing"
            : (connection?.state ?? "disconnected");
  const discoveredTools =
    effectiveConnState === "connected" ? (connection?.tools ?? []) : [];
  const connBadge = resolveMcpConnectionBadge(
    effectiveConnState,
    discoveredTools.length,
    connectionOp === "test",
    !connectionOp && connectionFailed,
  );
  const connActionBlockedReason = !initialServer?.trusted
    ? "请先确认信任当前配置，再测试或连接服务"
    : isSecurityConfigDirty
      ? "请先保存或放弃未保存改动，再操作服务连接"
      : undefined;
  const isConnPrimaryBusy =
    isSaving || trustBusy || Boolean(connectionOp);
  const isDisconnecting = connectionOp === "disconnect";

  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-4 pb-28 sm:px-8">
        <form
          onSubmit={(e) => e.preventDefault()}
          className="oa-optical-col oa-col space-y-6"
        >
          {/* Hidden username anchor suppresses browser password-form accessibility warnings */}
          <input
            type="text"
            autoComplete="username"
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            value={name}
            readOnly
          />

          {/* Trust review & status strip for existing servers */}
          {!isCreate && initialServer && trustBadge ? (
            <section
              aria-label="服务信任状态"
              data-testid="mcp-edit-trust-banner"
              className={`rounded-[var(--oa-r-card)] border px-4 py-3.5 ${
                initialServer.trusted
                  ? "border-[var(--oa-line-soft)] bg-[var(--oa-field)]"
                  : "border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)]"
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <OaBadge tone={trustBadge.tone}>
                      <span data-testid="mcp-edit-trust-badge">
                        {trustBadge.label}
                      </span>
                    </OaBadge>
                    <span className="oa-tnum text-oa-micro text-[var(--oa-ink-3)]">
                      {`第 ${String(initialServer.version)} 版配置`}
                    </span>
                    {isDuplicateName ? (
                      <span className="text-oa-micro text-[var(--oa-ink-3)]">
                        存在同名服务（按独立记录区分）
                      </span>
                    ) : null}
                  </div>
                  <p className="text-oa-meta leading-relaxed text-[var(--oa-ink-2)]">
                    {justSavedUntrusted
                      ? "新配置已保存，原有信任与自动连接状态已清除。请核对下方配置参数并重新确认信任。"
                      : initialServer.trusted
                        ? isPreferencesOnlyDirty
                          ? "当前仅修改服务名称，保存后将保留现有信任状态与活跃连接。"
                          : isSecurityConfigDirty
                            ? "修改连接路径、地址或凭据后，保存将自动撤销信任并断开连接，需要重新确认。"
                            : "当前版本已通过人工核对并确认信任。仅修改名称或启动偏好不会撤销信任；变更连接参数或凭据后会重新要求信任。"
                        : initialServer.version > 1
                          ? "配置变更或撤销信任后，当前版本尚未重新确认信任。请核对参数后手动确认。"
                          : "新登记的服务默认处于未信任状态。请核对启动路径、地址和凭据说明后手动确认信任。"}
                  </p>
                  {trustActionBlockedReason ? (
                    <p className="text-oa-micro text-[var(--oa-ink-3)]">
                      {trustActionBlockedReason}
                    </p>
                  ) : null}
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {initialServer.trusted ? (
                    <OaButton
                      variant="secondary"
                      size="sm"
                      data-testid="mcp-edit-revoke-btn"
                      disabled={isDirty || isSaving || trustBusy}
                      title={trustActionBlockedReason}
                      onClick={() => onOpenTrustDialog("revoke")}
                    >
                      <ShieldOff className="size-3.5" aria-hidden="true" />
                      <span>撤销信任</span>
                    </OaButton>
                  ) : (
                    <>
                      <OaButton
                        variant="secondary"
                        size="sm"
                        data-testid="mcp-edit-trust-btn"
                        disabled={isDirty || isSaving || trustBusy}
                        title={trustActionBlockedReason}
                        onClick={() => onOpenTrustDialog("trust")}
                      >
                        <ShieldCheck className="size-3.5" aria-hidden="true" />
                        <span>
                          {initialServer.version > 1 ? "重新信任" : "确认信任"}
                        </span>
                      </OaButton>
                      <OaButton
                        variant="primary"
                        size="sm"
                        data-testid="mcp-edit-trust-and-connect-btn"
                        disabled={isDirty || isSaving || trustBusy}
                        title={trustActionBlockedReason}
                        onClick={() =>
                          onOpenTrustDialog("trust", {
                            connectAfterTrust: true,
                          })
                        }
                      >
                        <Plug className="size-3.5" aria-hidden="true" />
                        <span>
                          {initialServer.version > 1
                            ? "重新信任并连接"
                            : "信任并连接"}
                        </span>
                      </OaButton>
                    </>
                  )}
                </div>
              </div>
            </section>
          ) : (
            <p className="text-oa-meta leading-relaxed text-[var(--oa-ink-3)]">
              {MCP_INERT_REGISTRATION_NOTE}
            </p>
          )}

          {/* Connection test, discovery, refresh & disconnect controls for existing servers */}
          {!isCreate && initialServer ? (
            <section
              aria-label="连接与工具发现"
              data-testid="mcp-edit-connection-panel"
              className="rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] px-4 py-3.5 space-y-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-oa-ctl font-medium text-[var(--oa-ink-1)]">
                      连接与工具发现
                    </h2>
                    <OaBadge tone={connBadge.tone} className="font-normal">
                      <span data-testid="mcp-edit-conn-badge">
                        {connBadge.label}
                      </span>
                    </OaBadge>
                  </div>
                  <p className="text-oa-micro leading-relaxed text-[var(--oa-ink-3)]">
                    {MCP_CONNECTION_RISK_NOTE}
                  </p>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {effectiveConnState === "disconnected" ? (
                    <>
                      <ActionTooltip
                        disabled={
                          Boolean(connActionBlockedReason) || isConnPrimaryBusy
                        }
                        disabledReason={connActionBlockedReason}
                        data-testid="mcp-edit-test-btn"
                        onClick={onTestConnection}
                        className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--oa-line)] px-3 text-oa-meta text-[var(--oa-ink-2)] transition-[background-color,border-color,color,opacity] duration-[120ms] hover:border-[var(--oa-line-hover)] hover:bg-[var(--oa-fill-soft)] hover:text-[var(--oa-ink-1)] disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
                      >
                        <Activity className="size-3.5" aria-hidden="true" />
                        <span>
                          {connectionOp === "test" ? "测试中…" : "测试连接"}
                        </span>
                      </ActionTooltip>
                      <ActionTooltip
                        disabled={
                          Boolean(connActionBlockedReason) || isConnPrimaryBusy
                        }
                        disabledReason={connActionBlockedReason}
                        data-testid="mcp-edit-connect-btn"
                        onClick={onConnect}
                        className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--oa-btn-bg)] px-3 text-oa-meta font-medium text-[var(--oa-btn-fg)] transition-[background-color,opacity] duration-[120ms] hover:bg-[var(--oa-btn-bg-hover)] disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
                      >
                        <Plug className="size-3.5" aria-hidden="true" />
                        <span>连接并发现</span>
                      </ActionTooltip>
                    </>
                  ) : effectiveConnState === "connected" ? (
                    <>
                      <ActionTooltip
                        disabled={
                          Boolean(connActionBlockedReason) || isConnPrimaryBusy
                        }
                        disabledReason={connActionBlockedReason}
                        data-testid="mcp-edit-refresh-btn"
                        onClick={onRefreshTools}
                        className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--oa-line)] px-3 text-oa-meta text-[var(--oa-ink-2)] transition-[background-color,border-color,color,opacity] duration-[120ms] hover:border-[var(--oa-line-hover)] hover:bg-[var(--oa-fill-soft)] hover:text-[var(--oa-ink-1)] disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
                      >
                        <RefreshCw className="size-3.5" aria-hidden="true" />
                        <span>刷新工具</span>
                      </ActionTooltip>
                      <OaButton
                        variant="ghost"
                        size="sm"
                        data-testid="mcp-edit-disconnect-btn"
                        disabled={isSaving || trustBusy || isDisconnecting}
                        onClick={onDisconnect}
                      >
                        <Unplug className="size-3.5" aria-hidden="true" />
                        <span>断开连接</span>
                      </OaButton>
                    </>
                  ) : (
                    <OaButton
                      variant="ghost"
                      size="sm"
                      data-testid="mcp-edit-disconnect-btn"
                      disabled={isSaving || trustBusy || isDisconnecting}
                      onClick={onDisconnect}
                    >
                      <Unplug className="size-3.5" aria-hidden="true" />
                      <span>{isDisconnecting ? "断开中…" : "取消并断开"}</span>
                    </OaButton>
                  )}
                </div>
              </div>

              <div className="flex items-center justify-between gap-4 border-t border-[var(--oa-rule)] pt-3">
                <div className="min-w-0 flex-1">
                  <label
                    htmlFor="mcp-auto-connect-switch"
                    className="block text-oa-meta font-medium text-[var(--oa-ink-1)]"
                  >
                    应用启动时自动连接
                  </label>
                  <p className="mt-0.5 text-oa-micro leading-relaxed text-[var(--oa-ink-3)]">
                    {!initialServer.trusted
                      ? "确认信任后可开启；仅在应用启动时尝试恢复连接一次，失败或手动断开后不会重试。"
                      : autoConnectLimitReached &&
                          !isMcpAutoConnectEnabled(initialServer)
                        ? `已达到 ${String(MCP_MAX_AUTO_CONNECT)} 个自动连接上限，请先关闭其他服务的自动连接。`
                        : "仅影响下次服务启动，切换不会断开当前连接或撤销信任。"}
                  </p>
                </div>
                <OaSwitch
                  id="mcp-auto-connect-switch"
                  testId="mcp-edit-auto-connect"
                  checked={isMcpAutoConnectEnabled(initialServer)}
                  disabled={
                    !initialServer.trusted ||
                    isDirty ||
                    isSaving ||
                    trustBusy ||
                    (autoConnectLimitReached &&
                      !isMcpAutoConnectEnabled(initialServer))
                  }
                  onCheckedChange={onToggleAutoConnect}
                />
              </div>

              {connectionFeedback ? (
                <p
                  role={connectionFeedback.ok ? "status" : "alert"}
                  data-testid="mcp-edit-conn-feedback"
                  className={`text-oa-micro leading-relaxed ${
                    connectionFeedback.ok
                      ? "text-[var(--oa-ok)]"
                      : "text-[var(--oa-warn)]"
                  }`}
                >
                  {connectionFeedback.message}
                </p>
              ) : null}

              {effectiveConnState === "connected" && connection ? (
                <div data-testid="mcp-edit-discovered-tools">
                  <McpQuickGrantPanel
                    server={initialServer}
                    connection={connection}
                  />
                </div>
              ) : null}
            </section>
          ) : null}

          {formError ? (
            <div
              role="alert"
              data-testid="mcp-edit-form-error"
              className="flex items-start gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-danger-line)] bg-[var(--oa-danger-soft)] px-3.5 py-2.5 text-oa-meta text-[var(--oa-danger)]"
            >
              <AlertTriangle
                className="mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
              <span>{formError}</span>
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor="mcp-name-input"
                className="mb-1.5 block text-oa-meta text-[var(--oa-ink-3)]"
              >
                服务名称 *
              </label>
              <OaInput
                id="mcp-name-input"
                data-testid="mcp-edit-name"
                type="text"
                maxLength={MCP_MAX_NAME_LENGTH}
                value={name}
                placeholder="例如：本地文档检索服务"
                onChange={(e) => {
                  setName(e.target.value);
                  setFormError(null);
                }}
              />
            </div>

            <div>
              <span className="mb-1.5 block text-oa-meta text-[var(--oa-ink-3)]">
                连接方式
              </span>
              <SegmentedControl
                value={transport}
                options={TRANSPORT_OPTIONS}
                ariaLabel="MCP 服务连接方式"
                fullWidth
                onChange={(nextTransport) => {
                  setTransport(nextTransport);
                  setFormError(null);
                }}
              />
            </div>
          </div>

          {transport === "stdio" ? (
            <div className="space-y-5" data-testid="mcp-stdio-fields">
              <div>
                <label
                  htmlFor="mcp-command-input"
                  className="mb-1.5 block text-oa-meta text-[var(--oa-ink-3)]"
                >
                  启动程序或命令名 *
                </label>
                <OaInput
                  id="mcp-command-input"
                  data-testid="mcp-edit-command"
                  type="text"
                  maxLength={MCP_MAX_PATH_LENGTH}
                  spellCheck={false}
                  value={command}
                  placeholder="node、npx、uvx 或可执行文件绝对路径"
                  onChange={(e) => {
                    setCommand(e.target.value);
                    setFormError(null);
                  }}
                  className="font-mono"
                />
                {command.length > 0 && validation.field === "command" ? (
                  <p
                    role="alert"
                    className="mt-1.5 text-oa-micro text-[var(--oa-danger)]"
                  >
                    {validation.error}
                  </p>
                ) : scriptInterpreter ? (
                  <div
                    data-testid="mcp-script-command-hint"
                    className="mt-1.5 flex flex-wrap items-center gap-2 text-oa-micro text-[var(--oa-warn)]"
                  >
                    <span>
                      这看起来是脚本文件，通常应由 {scriptInterpreter} 启动，并把该路径作为参数第 1 项。
                    </span>
                    <OaButton
                      variant="secondary"
                      size="sm"
                      data-testid="mcp-script-command-fix"
                      disabled={argRows.length >= MCP_MAX_ARGS}
                      onClick={() => {
                        const scriptPath = command.trim();
                        setCommand(scriptInterpreter);
                        setArgRows((prev) => [
                          { rowId: allocateRowId(), value: scriptPath },
                          ...prev,
                        ]);
                        setFormError(null);
                      }}
                    >
                      改为 {scriptInterpreter} 启动
                    </OaButton>
                  </div>
                ) : (
                  <p className="mt-1.5 text-oa-micro text-[var(--oa-ink-3)]">
                    运行 .js / .py 脚本请填解释器（如 node），脚本路径放到参数第 1 项。
                  </p>
                )}
              </div>

              <div>
                <label
                  htmlFor="mcp-cwd-input"
                  className="mb-1.5 block text-oa-meta text-[var(--oa-ink-3)]"
                >
                  工作目录（可选）
                </label>
                <OaInput
                  id="mcp-cwd-input"
                  data-testid="mcp-edit-cwd"
                  type="text"
                  maxLength={MCP_MAX_PATH_LENGTH}
                  spellCheck={false}
                  value={cwd}
                  placeholder="例如：C:\Projects\workspace 或 /home/user/work"
                  onChange={(e) => {
                    setCwd(e.target.value);
                    setFormError(null);
                  }}
                  className="font-mono"
                />
                {cwd.length > 0 && validation.field === "cwd" ? (
                  <p
                    role="alert"
                    className="mt-1.5 text-oa-micro text-[var(--oa-danger)]"
                  >
                    {validation.error}
                  </p>
                ) : (
                  <p className="mt-1.5 text-oa-micro text-[var(--oa-ink-3)]">
                    留空使用系统临时目录。
                  </p>
                )}
              </div>

              {/* Public startup args */}
              <section aria-label="公开启动参数" className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-oa-meta font-medium text-[var(--oa-ink-2)]">
                      公开启动参数（{String(argRows.length)} /{" "}
                      {String(MCP_MAX_ARGS)}）
                    </h2>
                    <p className="mt-0.5 text-oa-micro text-[var(--oa-ink-3)]">
                      每项一个参数（标志与值分两项填）；明文参与信任审核，勿填密钥。
                    </p>
                  </div>
                  <OaButton
                    variant="secondary"
                    size="sm"
                    data-testid="mcp-add-arg-btn"
                    disabled={argRows.length >= MCP_MAX_ARGS}
                    onClick={() => {
                      setArgRows((prev) => [
                        ...prev,
                        { rowId: allocateRowId(), value: "" },
                      ]);
                      setFormError(null);
                    }}
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    <span>添加参数</span>
                  </OaButton>
                </div>

                {argRows.length > 0 ? (
                  <div className="space-y-2">
                    {argRows.map((row, idx) => (
                      <div key={row.rowId} className="flex items-center gap-2">
                        <span className="oa-tnum w-7 shrink-0 text-right font-mono text-oa-micro text-[var(--oa-ink-3)]">
                          #{String(idx + 1)}
                        </span>
                        <OaInput
                          data-testid={`mcp-arg-input-${String(idx)}`}
                          aria-label={`启动参数 ${String(idx + 1)}`}
                          type="text"
                          maxLength={MCP_MAX_PATH_LENGTH}
                          spellCheck={false}
                          value={row.value}
                          placeholder="例如：/path/server.js 或 --port"
                          onChange={(e) => {
                            const nextVal = e.target.value;
                            setArgRows((prev) =>
                              prev.map((item) =>
                                item.rowId === row.rowId
                                  ? { ...item, value: nextVal }
                                  : item,
                              ),
                            );
                            setFormError(null);
                          }}
                          className="font-mono"
                        />
                        <OaButton
                          variant="ghost"
                          size="icon"
                          data-testid={`mcp-arg-remove-${String(idx)}`}
                          aria-label={`移除启动参数 ${String(idx + 1)}`}
                          onClick={() => {
                            setArgRows((prev) =>
                              prev.filter((item) => item.rowId !== row.rowId),
                            );
                            setFormError(null);
                          }}
                        >
                          <X className="size-4" aria-hidden="true" />
                        </OaButton>
                      </div>
                    ))}
                  </div>
                ) : null}

                {validation.field === "args" ? (
                  <p
                    role="alert"
                    className="text-oa-micro text-[var(--oa-danger)]"
                  >
                    {validation.error}
                  </p>
                ) : null}

                {command.trim().length > 0 ? (
                  <p
                    data-testid="mcp-command-preview"
                    className="break-all font-mono text-oa-micro text-[var(--oa-ink-3)]"
                  >
                    将执行：{formatCommandPreview(command, currentArgs)}
                  </p>
                ) : null}
              </section>

              {/* Write-only environment variables */}
              <section aria-label="环境变量" className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-oa-meta font-medium text-[var(--oa-ink-2)]">
                      环境变量 · 仅写（{String(envRows.length)} /{" "}
                      {String(MCP_MAX_ENV_KEYS)}）
                    </h2>
                    <p className="mt-0.5 text-oa-micro text-[var(--oa-ink-3)]">
                      密钥与私密配置应填写在此处；保存后界面仅保留变量名，不会回显明文值。
                    </p>
                  </div>
                  <OaButton
                    variant="secondary"
                    size="sm"
                    data-testid="mcp-add-env-btn"
                    disabled={envRows.length >= MCP_MAX_ENV_KEYS}
                    onClick={() => {
                      setClearSavedEnv(false);
                      setEnvRows((prev) => [
                        ...prev,
                        {
                          rowId: allocateRowId(),
                          key: "",
                          value: "",
                          revealed: false,
                        },
                      ]);
                      setFormError(null);
                    }}
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    <span>添加变量</span>
                  </OaButton>
                </div>

                {!isCreate &&
                baseline?.transport === "stdio" &&
                baseEnvKeys.length > 0 ? (
                  <div
                    data-testid="mcp-existing-env-keys-notice"
                    className="rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] px-3.5 py-2.5 text-oa-micro leading-relaxed text-[var(--oa-ink-2)]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        已保存的环境变量名（值已隐藏）：{" "}
                        <span className="font-mono text-[var(--oa-ink-1)]">
                          {baseEnvKeys.join("、")}
                        </span>
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {envRows.length === 0 ? (
                          <OaButton
                            variant="secondary"
                            size="sm"
                            data-testid="mcp-prefill-env-keys-btn"
                            onClick={() => {
                              setClearSavedEnv(false);
                              setEnvRows(
                                baseEnvKeys.map((key) => ({
                                  rowId: allocateRowId(),
                                  key,
                                  value: "",
                                  revealed: false,
                                })),
                              );
                            }}
                          >
                            载入已有变量名
                          </OaButton>
                        ) : null}
                        <OaButton
                          variant="ghost"
                          size="sm"
                          data-testid="mcp-clear-saved-env-btn"
                          onClick={() => {
                            setEnvRows([]);
                            setClearSavedEnv((prev) => !prev);
                          }}
                        >
                          {clearSavedEnv ? "取消清空变量" : "清空全部环境变量"}
                        </OaButton>
                      </div>
                    </div>
                    <p className="mt-1.5 text-[var(--oa-ink-3)]">
                      {clearSavedEnv
                        ? "已标记在保存时清空全部已有环境变量。"
                        : "注意：保存本地程序修改时会整体替换环境变量集合；如需保留上述变量，请先重新填写其对应值后再保存。"}
                    </p>
                  </div>
                ) : null}

                {envRows.length > 0 ? (
                  <div className="space-y-2">
                    {envRows.map((row, idx) => (
                      <div
                        key={row.rowId}
                        className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto]"
                      >
                        <OaInput
                          data-testid={`mcp-env-key-${String(idx)}`}
                          aria-label={`环境变量名 ${String(idx + 1)}`}
                          type="text"
                          maxLength={96}
                          spellCheck={false}
                          value={row.key}
                          placeholder="变量名（如 API_KEY）"
                          onChange={(e) => {
                            const nextKey = e.target.value;
                            setClearSavedEnv(false);
                            setEnvRows((prev) =>
                              prev.map((item) =>
                                item.rowId === row.rowId
                                  ? { ...item, key: nextKey }
                                  : item,
                              ),
                            );
                            setFormError(null);
                          }}
                          className="font-mono"
                        />
                        <div className="flex items-center rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] transition-[border-color,background-color] duration-[140ms] hover:border-[var(--oa-line)] focus-within:border-[var(--oa-line-hover)] focus-within:bg-[var(--oa-field-focus)]">
                          <input
                            data-testid={`mcp-env-value-${String(idx)}`}
                            aria-label={`环境变量值 ${String(idx + 1)}`}
                            type={row.revealed ? "text" : "password"}
                            autoComplete="new-password"
                            spellCheck={false}
                            maxLength={MCP_MAX_SECRET_LENGTH}
                            value={row.value}
                            placeholder="变量值（仅写）"
                            onChange={(e) => {
                              const nextVal = e.target.value;
                              setClearSavedEnv(false);
                              setEnvRows((prev) =>
                                prev.map((item) =>
                                  item.rowId === row.rowId
                                    ? { ...item, value: nextVal }
                                    : item,
                                ),
                              );
                              setFormError(null);
                            }}
                            className="min-w-0 flex-1 bg-transparent px-3.5 py-2 font-mono text-oa-body text-[var(--oa-ink-1)] placeholder:font-sans placeholder:text-[var(--oa-ink-3)] focus:outline-none focus-visible:outline-none"
                          />
                          <button
                            type="button"
                            aria-label={
                              row.revealed ? "隐藏变量值" : "显示变量值"
                            }
                            onClick={() => {
                              setEnvRows((prev) =>
                                prev.map((item) =>
                                  item.rowId === row.rowId
                                    ? { ...item, revealed: !item.revealed }
                                    : item,
                                ),
                              );
                            }}
                            className="mr-1.5 inline-flex size-8 shrink-0 items-center justify-center rounded-[var(--oa-r-in)] text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                          >
                            {row.revealed ? (
                              <EyeOff className="size-4" aria-hidden="true" />
                            ) : (
                              <Eye className="size-4" aria-hidden="true" />
                            )}
                          </button>
                        </div>
                        <OaButton
                          variant="ghost"
                          size="icon"
                          data-testid={`mcp-env-remove-${String(idx)}`}
                          aria-label={`移除环境变量 ${String(idx + 1)}`}
                          onClick={() => {
                            setEnvRows((prev) =>
                              prev.filter((item) => item.rowId !== row.rowId),
                            );
                            setFormError(null);
                          }}
                        >
                          <X className="size-4" aria-hidden="true" />
                        </OaButton>
                      </div>
                    ))}
                  </div>
                ) : null}

                {validation.field === "env" ? (
                  <p
                    role="alert"
                    className="text-oa-micro text-[var(--oa-danger)]"
                  >
                    {validation.error}
                  </p>
                ) : null}
              </section>

              <p className="rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] px-3.5 py-2.5 text-oa-micro leading-relaxed text-[var(--oa-ink-3)]">
                {MCP_STDIO_RISK_NOTE}
              </p>
            </div>
          ) : (
            <div className="space-y-5" data-testid="mcp-http-fields">
              <div>
                <label
                  htmlFor="mcp-url-input"
                  className="mb-1.5 block text-oa-meta text-[var(--oa-ink-3)]"
                >
                  远程服务地址 *
                </label>
                <OaInput
                  id="mcp-url-input"
                  data-testid="mcp-edit-url"
                  type="url"
                  maxLength={MCP_MAX_PATH_LENGTH}
                  spellCheck={false}
                  value={url}
                  placeholder="https://mcp.example.com/rpc"
                  onChange={(e) => {
                    setUrl(e.target.value);
                    setFormError(null);
                  }}
                  className="font-mono"
                />
                {url.trim().length > 0 && validation.field === "url" ? (
                  <p
                    role="alert"
                    className="mt-1.5 text-oa-micro text-[var(--oa-danger)]"
                  >
                    {validation.error}
                  </p>
                ) : (
                  <p className="mt-1.5 text-oa-micro text-[var(--oa-ink-3)]">
                    仅支持 HTTPS，或关闭出站代理时的直连本机回环地址（http://127.0.0.1 / http://[::1]）；可带查询参数，不可带锚点或账号密码。凭据请填入访问令牌或自定义请求头。
                  </p>
                )}
              </div>

              <div className="flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <label
                    htmlFor="mcp-proxy-switch"
                    className="block text-oa-body text-[var(--oa-ink-1)]"
                  >
                    通过服务端出站代理访问
                  </label>
                  <p className="mt-0.5 text-oa-meta text-[var(--oa-ink-3)]">
                    {canonicalUrlResult?.ok &&
                    canonicalUrlResult.isDirectLoopback
                      ? "本机回环地址必须直连，不能启用服务端出站代理。"
                      : outboundProxyConfigured
                        ? "仅决定是否经由服务端环境变量配置的代理转发，不在前端暴露代理凭据。"
                        : "服务端暂未检测到出站代理配置；开启后将在配置就绪时生效。"}
                  </p>
                  {validation.field === "proxy" ? (
                    <p
                      role="alert"
                      className="mt-1 text-oa-micro text-[var(--oa-danger)]"
                    >
                      {validation.error}
                    </p>
                  ) : null}
                </div>
                <OaSwitch
                  id="mcp-proxy-switch"
                  testId="mcp-edit-proxy"
                  checked={useOutboundProxy}
                  onCheckedChange={(checked) => {
                    setUseOutboundProxy(checked);
                    setFormError(null);
                  }}
                />
              </div>

              <McpHeadersEditor saved={savedHeaders} rows={headers} allocate={allocateRowId}
                change={next => { setHeaders(next); setFormError(null); }}
                error={validation.field === "headers" ? validation.error : null} />
              <MaskedSecretInput
                id="mcp-bearer-token-input"
                testId="mcp-edit-bearer-token"
                clearTestId="mcp-clear-bearer-token-btn"
                label="访问令牌（可选 · 仅写）"
                value={bearerToken}
                onChange={(nextVal) => {
                  setBearerToken(nextVal);
                  setFormError(null);
                }}
                hasSavedSecret={isExistingHttpWithToken}
                savedMask={baseBearerTokenMask}
                savedSummaryText={
                  isExistingHttpWithToken
                    ? httpEndpointOrProxyChanged
                      ? `已保存：${baseBearerTokenMask || "••••"}（变更地址或代理后需替换或清除）`
                      : `已保存：${baseBearerTokenMask || "••••"}（留空保持不变）`
                    : undefined
                }
                allowClear
                cleared={clearBearerToken}
                onClearedChange={(nextCleared) => {
                  setClearBearerToken(nextCleared);
                  setFormError(null);
                }}
                clearLabel="清除已有令牌"
                cancelClearLabel="取消清除"
                clearedPlaceholder="保存后将清除已保存的访问令牌"
                placeholder={
                  isExistingHttpWithToken
                    ? "输入新访问令牌以替换…"
                    : "输入访问令牌（如服务无需鉴权可留空）"
                }
                showLabel="显示令牌"
                hideLabel="隐藏令牌"
                error={
                  validation.field === "bearerToken"
                    ? (validation.error ?? undefined)
                    : undefined
                }
                hint="仅支持可见 ASCII 字符且不能含空格；不会在列表、历史或审核界面回显明文。"
              />

              <p className="rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] px-3.5 py-2.5 text-oa-micro leading-relaxed text-[var(--oa-ink-3)]">
                {MCP_HTTP_RISK_NOTE}
              </p>
            </div>
          )}
        </form>
      </div>

      <DirtySaveBar
        isDirty={isDirty}
        isSaving={isSaving}
        canSave={isDirty && !validation.error && !isSaving}
        saveDisabledReason={validation.error ?? undefined}
        saveLabel={isCreate ? "登记服务" : "保存配置"}
        onDiscard={handleDiscard}
        onSave={() => {
          void handleSave({ leaveAfter: false });
        }}
        extraAction={
          !isPreferencesOnlyDirty ||
          !initialServer?.trusted ||
          effectiveConnState !== "connected"
            ? {
                label: "保存并连接",
                busyLabel: "保存中…",
                testId: "mcp-save-and-connect-btn",
                disabled: !isDirty || Boolean(validation.error) || isSaving,
                title: validation.error ?? undefined,
                onClick: () => {
                  void handleSave({ leaveAfter: false, connectAfter: true });
                },
              }
            : undefined
        }
        conflictMessage={conflictMessage}
        onReloadLatest={() => {
          void onTriggerReload();
        }}
        onKeepLocalDraft={isPreferencesOnlyDirty ? keepDraft : undefined}
      />
    </>
  );
}

export function McpServerEditView({
  serverId,
  outboundProxyConfigured,
  onBack,
  onCreatedNavigate,
  onRegisterDirtyGuard,
}: McpServerEditViewProps) {
  const isCreate = serverId === "new";
  const serversQuery = useMcpServers({ enabled: !isCreate });
  const mutations = useMcpServerMutations();
  const connActions = useMcpConnectionActions();

  const servers = serversQuery.data?.servers ?? [];
  const server = useMemo(
    () =>
      isCreate
        ? null
        : (servers.find((item) => item.id === serverId) ?? null),
    [isCreate, serverId, servers],
  );
  const connectionQuery = useMcpServerConnection(server, {
    enabled: !isCreate && Boolean(server?.trusted),
  });
  const liveConnection =
    server &&
    server.trusted &&
    connectionQuery.data &&
    connectionQuery.data.version === server.version
      ? connectionQuery.data
      : null;
  const duplicateNames = useMemo(
    () => buildMcpDuplicateNameSet(servers),
    [servers],
  );
  const autoConnectLimitReached = useMemo(
    () =>
      countAutoConnectServers(servers, server?.id) >= MCP_MAX_AUTO_CONNECT,
    [server?.id, servers],
  );

  const [reloadNonce, setReloadNonce] = useState(0);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [justSavedUntrusted, setJustSavedUntrusted] = useState(false);
  const [trustDialogState, setTrustDialogState] = useState<{
    readonly mode: "trust" | "revoke";
    readonly connectAfterTrust: boolean;
  } | null>(null);
  const [trustDialogError, setTrustDialogError] = useState<string | null>(null);
  const [externalConflict, setExternalConflict] = useState<string | null>(null);

  useEffect(() => {
    if (server && !server.trusted && consumePendingTrustConnect(server.id)) {
      setTrustDialogError(null);
      setTrustDialogState({ mode: "trust", connectAfterTrust: true });
    }
  }, [server]);

  const isMissing = !isCreate && !server && Boolean(serversQuery.data);
  const isLoading = !isCreate && !server && serversQuery.isPending;

  const handleTriggerReload = useCallback(async () => {
    setExternalConflict(null);
    await serversQuery.refetch();
    setReloadNonce((prev) => prev + 1);
  }, [serversQuery]);

  const formKey = `${server?.id ?? "new"}:${String(reloadNonce)}`;

  return (
    <EditStageScaffold
      testId="mcp-server-edit-view"
      backTestId="mcp-edit-back-btn"
      backLabel="MCP 服务"
      title={isCreate ? "新增 MCP 服务" : server?.name || "服务配置"}
      isMissing={isMissing}
      missingMessage="未找到该 MCP 服务，可能已被删除。"
      missingBackLabel="返回 MCP 服务列表"
      isLoading={isLoading}
      onBack={onBack}
      onRegisterDirtyGuard={onRegisterDirtyGuard}
      headerRight={
        !isCreate && server ? (
          <ActionTooltip
            tooltip="删除服务"
            aria-label="删除服务"
            data-testid="mcp-edit-delete-btn"
            onClick={() => setDeleteOpen(true)}
            className="inline-flex size-8 items-center justify-center rounded-[var(--oa-r-ctl)] text-[var(--oa-ink-3)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-danger-soft)] hover:text-[var(--oa-danger)]"
          >
            <Trash2 className="size-4" aria-hidden="true" />
          </ActionTooltip>
        ) : undefined
      }
      deleteDialog={{
        open: deleteOpen,
        onOpenChange: setDeleteOpen,
        title: `删除服务「${server?.name ?? "未命名"}」？`,
        description:
          "删除后将永久移除该服务的配置、信任状态及本地保存的凭据，且无法撤销。",
        testId: "mcp-delete-confirm-dialog",
        canConfirm: Boolean(server),
        onConfirm: async () => {
          if (!server) {
            return false;
          }
          const result = await mutations.deleteServer(server);
          if (result.ok || result.isNotFound) {
            return true;
          }
          if (result.isConflict) {
            setDeleteOpen(false);
            setExternalConflict(result.message);
          }
          return false;
        },
      }}
    >
      <McpServerEditFormBody
        key={formKey}
        initialServer={server}
        isCreate={isCreate}
        outboundProxyConfigured={outboundProxyConfigured}
        isDuplicateName={
          server
            ? duplicateNames.has(server.name.trim().toLowerCase())
            : false
        }
        autoConnectLimitReached={autoConnectLimitReached}
        justSavedUntrusted={justSavedUntrusted}
        trustBusy={server ? mutations.busyServerIds.has(server.id) : false}
        connection={liveConnection}
        connectionFailed={connectionQuery.isError}
        connectionOp={
          server ? connActions.inFlightOpById.get(server.id) : undefined
        }
        connectionFeedback={
          server ? connActions.feedbackById.get(server.id) : undefined
        }
        onTestConnection={() => {
          if (server) {
            void connActions.testConnection(server);
          }
        }}
        onConnect={() => {
          if (server) {
            void connActions.connect(server);
          }
        }}
        onRefreshTools={() => {
          if (server) {
            void connActions.refreshTools(server);
          }
        }}
        onDisconnect={() => {
          if (server) {
            void connActions.disconnect(server);
          }
        }}
        onToggleAutoConnect={(nextAutoConnect) => {
          if (!server) {
            return;
          }
          void mutations
            .updateServerPreferences(server, { autoConnect: nextAutoConnect })
            .then((res) => {
              if (res.ok) {
                setExternalConflict(null);
                setReloadNonce((prev) => prev + 1);
              } else if (res.isConflict) {
                setExternalConflict(res.message);
              }
            });
        }}
        onClearJustSavedNotice={() => setJustSavedUntrusted(false)}
        onSavedUpdate={(updated, options) => {
          setJustSavedUntrusted(!options.preserveTrust);
          setExternalConflict(null);
          setReloadNonce((prev) => prev + 1);
          if (options.connectAfter) {
            if (updated.trusted) {
              if (liveConnection?.state !== "connected") {
                void connActions.connect(updated);
              }
            } else {
              setTrustDialogError(null);
              setTrustDialogState({ mode: "trust", connectAfterTrust: true });
            }
          }
        }}
        onCreate={mutations.createServer}
        onUpdate={mutations.updateServer}
        onUpdatePreferences={mutations.updateServerPreferences}
        onOpenTrustDialog={(mode, options) => {
          setTrustDialogError(null);
          setTrustDialogState({
            mode,
            connectAfterTrust: Boolean(options?.connectAfterTrust),
          });
        }}
        onTriggerReload={handleTriggerReload}
        onCreatedNavigate={onCreatedNavigate}
        onRegisterDirtyGuard={onRegisterDirtyGuard}
        externalConflictMessage={externalConflict}
        onClearExternalConflict={() => setExternalConflict(null)}
      />

      <McpTrustDialog
        server={server}
        mode={trustDialogState?.mode ?? "trust"}
        open={Boolean(trustDialogState && server)}
        connectAfterTrust={trustDialogState?.connectAfterTrust ?? false}
        autoConnectLimitReached={autoConnectLimitReached}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setTrustDialogState(null);
            setTrustDialogError(null);
          }
        }}
        busy={server ? mutations.busyServerIds.has(server.id) : false}
        errorMessage={trustDialogError}
        isDuplicateName={
          server
            ? duplicateNames.has(server.name.trim().toLowerCase())
            : false
        }
        onConfirm={async (targetServer, nextTrusted, nextAutoConnect) => {
          const shouldConnectAfter =
            nextTrusted && (trustDialogState?.connectAfterTrust ?? false);
          setTrustDialogError(null);
          const result = await mutations.setServerTrust(
            targetServer,
            nextTrusted,
            {
              ...(nextTrusted && nextAutoConnect !== undefined
                ? { autoConnect: nextAutoConnect }
                : {}),
              silentToast: shouldConnectAfter,
            },
          );
          if (result.ok) {
            setTrustDialogState(null);
            setTrustDialogError(null);
            setJustSavedUntrusted(false);
            setReloadNonce((prev) => prev + 1);
            if (shouldConnectAfter) {
              void connActions.connect(result.server);
            }
            return;
          }
          if (result.isNotFound) {
            setTrustDialogState(null);
            setTrustDialogError(null);
            return;
          }
          if (result.isConflict) {
            setReloadNonce((prev) => prev + 1);
          }
          setTrustDialogError(result.message);
        }}
      />
    </EditStageScaffold>
  );
}
