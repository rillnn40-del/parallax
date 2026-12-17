import { hasMcpCredentialQuery, MCP_LIMITS, type McpConnection, type McpServerDto } from "@parallax/shared";
import { ApiHttpError, isConflictError } from "../../../lib/api.ts";
import type { OaBadgeTone } from "../shared/Primitives.tsx";

export const MCP_MAX_SERVERS = 64;
export const MCP_MAX_CONNECTIONS = MCP_LIMITS.connections;
export const MCP_MAX_AUTO_CONNECT = MCP_LIMITS.autoConnect;
export const MCP_DATA_NOTICE =
  "全局开启后，未单独关闭的对话默认继承，分叉对话除外。调用时，参数会发给该服务，文本结果会发给当前对话模型。";
export const MCP_MAX_QUICK_GRANT_CHANGES = 100;
export const MCP_MAX_NAME_LENGTH = 80;
export const MCP_MAX_PATH_LENGTH = 2048;
export const MCP_MAX_ARGS = 64;
export const MCP_MAX_ENV_KEYS = 32;
export const MCP_MAX_SECRET_LENGTH = 4096;

export const MCP_ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,95}$/;
export const MCP_RESERVED_ENV_KEYS = new Set([
  "__proto__",
  "prototype",
  "constructor",
]);
export const MCP_BEARER_TOKEN_REGEX = /^[\x21-\x7e]+$/;
export const MCP_SECRET_FLAG_REGEX =
  /^--?(?:api[-_]?key|(?:access[-_]?|auth[-_]?)?token|password|secret|authorization)(?:[=:\s]|$)/i;

export type McpTransport = McpServerDto["transport"];
export type McpTransportFilter = "all" | McpTransport;
export type McpTrustFilter = "all" | "trusted" | "untrusted";

export const MCP_TRANSPORT_LABELS: Readonly<Record<McpTransport, string>> = {
  stdio: "本地程序",
  http: "远程服务",
};

export const MCP_TRANSPORT_DETAIL_LABELS: Readonly<Record<McpTransport, string>> =
  {
    stdio: "本地程序（标准输入输出）",
    http: "远程服务（HTTPS / 本机回环）",
  };

export const MCP_INERT_REGISTRATION_NOTE =
  "登记与确认信任仅保存服务配置及审核状态，不会立即启动程序、发起网络请求或自动向模型开放工具。";

export const MCP_STDIO_RISK_NOTE =
  "本地程序后续启用时会以当前系统用户权限直接运行，没有目录或系统沙箱隔离；请仅信任来源明确的程序路径与工作目录。";

export const MCP_HTTP_RISK_NOTE =
  "远程服务后续启用时会向目标地址发送请求；访问令牌仅保存在本地数据库中，本界面不会回显明文。";

export const MCP_CONNECTION_RISK_NOTE =
  "测试连接与连接均会实际启动已信任的本地程序或访问远程地址；发现的工具默认关闭，不会自动开放给模型。仅当显式开启「启动时自动连接」时，应用重启后才会尝试恢复该连接一次。";

export type McpConnectionState = McpConnection["state"];

export interface McpConnectionBadgeInfo {
  readonly state: McpConnectionState;
  readonly label: string;
  readonly tone: OaBadgeTone;
}

export function resolveMcpConnectionBadge(
  state: McpConnectionState,
  toolCount: number,
  testing: boolean,
  failed: boolean,
): McpConnectionBadgeInfo {
  if (testing) return { state, label: "测试中…", tone: "gold" };
  if (failed) return { state, label: "状态获取失败", tone: "neutral" };
  switch (state) {
    case "connected":
      return {
        state,
        label: `已连接 · ${String(toolCount)} 项工具`,
        tone: "cyan",
      };
    case "connecting":
      return {
        state,
        label: "连接中…",
        tone: "gold",
      };
    case "refreshing":
      return {
        state,
        label: "刷新工具中…",
        tone: "gold",
      };
    case "closing":
      return {
        state,
        label: "正在断开…",
        tone: "neutral",
      };
    case "disconnected":
      return {
        state,
        label: "未连接",
        tone: "neutral",
      };
  }
}

export interface McpTrustBadgeInfo {
  readonly state: "trusted" | "retrust" | "untrusted";
  readonly label: string;
  readonly tone: OaBadgeTone;
}

export function resolveMcpTrustBadge(server: McpServerDto): McpTrustBadgeInfo {
  if (server.trusted) {
    return {
      state: "trusted",
      label: "已信任",
      tone: "ok",
    };
  }
  if (server.version > 1) {
    return {
      state: "retrust",
      label: "待重新信任",
      tone: "warn",
    };
  }
  return {
    state: "untrusted",
    label: "未信任",
    tone: "neutral",
  };
}

export function isMcpAutoConnectEnabled(
  server: Pick<McpServerDto, "autoConnect"> | null | undefined,
): boolean {
  return server?.autoConnect === true;
}

export function countAutoConnectServers(
  servers: readonly McpServerDto[],
  excludeServerId?: string,
): number {
  let count = 0;
  for (const server of servers) {
    if (excludeServerId && server.id === excludeServerId) {
      continue;
    }
    if (isMcpAutoConnectEnabled(server)) {
      count += 1;
    }
  }
  return count;
}

export function buildMcpDuplicateNameSet(
  servers: readonly McpServerDto[],
): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const server of servers) {
    const key = server.name.trim().toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const duplicates = new Set<string>();
  for (const [key, count] of counts) {
    if (count > 1) {
      duplicates.add(key);
    }
  }
  return duplicates;
}

export function formatMcpShortTag(id: string): string {
  const cleaned = id.replace(/^mcp_/, "");
  return cleaned.length > 6 ? cleaned.slice(-6) : cleaned;
}

export interface McpServerSummary {
  readonly transportLabel: string;
  readonly primaryTarget: string;
  readonly secondaryTarget: string;
  readonly credentialSummary: string;
  readonly argsSummary: string | null;
}

export function formatMcpServerSummary(server: McpServerDto): McpServerSummary {
  if (server.transport === "stdio") {
    return {
      transportLabel: MCP_TRANSPORT_LABELS.stdio,
      primaryTarget: server.command,
      secondaryTarget: `工作目录：${server.cwd}`,
      argsSummary:
        server.args.length > 0
          ? `${String(server.args.length)} 项公开参数`
          : "无启动参数",
      credentialSummary:
        server.envKeys.length > 0
          ? `${String(server.envKeys.length)} 项环境变量（仅写）`
          : "无环境变量",
    };
  }
  return {
    transportLabel: MCP_TRANSPORT_LABELS.http,
    primaryTarget: server.url,
    secondaryTarget: server.useOutboundProxy
      ? "经由服务端出站代理"
      : "直连服务地址",
    argsSummary: null,
    credentialSummary: server.hasBearerToken
      ? `访问令牌：${server.bearerTokenMask || "已配置"}`
      : "未配置访问令牌",
  };
}

const CONTROL_CHAR_REGEX = /\p{Cc}/u;

export function hasControlCharacters(value: string): boolean {
  return CONTROL_CHAR_REGEX.test(value);
}

/**
 * Checks whether a path is a local absolute path on Windows (`C:\...` / `C:/...`)
 * or POSIX (`/...`), rejecting relative paths and UNC paths (`\\server\share`).
 */
export function isLocalAbsolutePathCandidate(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > MCP_MAX_PATH_LENGTH ||
    hasControlCharacters(value)
  ) {
    return false;
  }
  return /^[a-zA-Z]:[\\/]/.test(value) || /^\/(?!\/)/.test(value);
}

export type CanonicalMcpUrlResult =
  | {
      readonly ok: true;
      readonly href: string;
      readonly isDirectLoopback: boolean;
      readonly protocol: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export function tryCanonicalizeMcpUrl(raw: string): CanonicalMcpUrlResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "请输入远程服务地址" };
  }
  if (trimmed.length > MCP_MAX_PATH_LENGTH || hasControlCharacters(trimmed)) {
    return { ok: false, reason: "服务地址长度超限或包含无效控制字符" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      reason: "请输入完整的服务地址（如 https://example.com/mcp）",
    };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return {
      ok: false,
      reason: "仅支持 HTTPS，或直连本机回环地址（http://127.0.0.1 / http://[::1]）",
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: "请勿在地址中内嵌用户名或密码，凭据请填写在访问令牌中",
    };
  }

  if (
    parsed.href.length > MCP_MAX_PATH_LENGTH ||
    hasMcpCredentialQuery(parsed) ||
    parsed.href.includes("#")
  ) {
    return {
      ok: false,
      reason: "请勿在服务地址中填写凭据或锚点（#）",
    };
  }

  if (parsed.hostname.endsWith(".")) {
    return {
      ok: false,
      reason: "服务地址主机名不能以点号结尾",
    };
  }

  const isLoopbackHost =
    parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  const isLiteralLoopback =
    /^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?=[:/?]|$)/i.test(trimmed);

  if (parsed.protocol !== "https:") {
    if (!isLoopbackHost || !isLiteralLoopback) {
      return {
        ok: false,
        reason:
          "明文 HTTP 仅允许直接填写本机回环地址（127.0.0.1 或 [::1]），请改用 HTTPS",
      };
    }
  } else if (isLoopbackHost && !isLiteralLoopback) {
    return {
      ok: false,
      reason: "回环地址请直接填写标准格式 127.0.0.1 或 [::1]",
    };
  }

  return {
    ok: true,
    href: parsed.href,
    isDirectLoopback: isLoopbackHost,
    protocol: parsed.protocol,
  };
}

export interface FormattedMcpError {
  readonly isConflict: boolean;
  readonly isConnectionConflict: boolean;
  readonly isNotFound: boolean;
  readonly isLimit: boolean;
  readonly code: string | null;
  readonly message: string;
}

export function formatMcpError(
  err: unknown,
  fallback: string,
): FormattedMcpError {
  if (err instanceof ApiHttpError) {
    const diagnostic = err.message.split("\n本地程序：")[1]?.slice(0, 2048);
    const tail = diagnostic ? `。本地程序：${diagnostic}` : "";
    if (err.code === "MCP_VERSION_CONFLICT" || isConflictError(err)) {
      return {
        isConflict: true,
        isConnectionConflict: false,
        isNotFound: false,
        isLimit: false,
        code: "MCP_VERSION_CONFLICT",
        message: "该服务配置已在别处变更，请先刷新并重新核对后再操作",
      };
    }
    if (err.status === 404 || err.code === "MCP_SERVER_NOT_FOUND") {
      return {
        isConflict: false,
        isConnectionConflict: false,
        isNotFound: true,
        isLimit: false,
        code: "MCP_SERVER_NOT_FOUND",
        message: "该服务已不存在或已被删除，已更新服务列表",
      };
    }
    if (err.code === "MCP_CONNECTION_CONFLICT") {
      return {
        isConflict: false,
        isConnectionConflict: true,
        isNotFound: false,
        isLimit: false,
        code: err.code,
        message: "该服务的连接状态已变化或操作已取消，已同步最新连接状态",
      };
    }
    if (err.code === "MCP_CATALOG_CONFLICT") {
      return {
        isConflict: false,
        isConnectionConflict: true,
        isNotFound: false,
        isLimit: false,
        code: err.code,
        message: "服务的工具发现快照已变更，请重新连接后再核对工具清单",
      };
    }
    if (err.code === "MCP_AUTO_CONNECT_LIMIT") {
      return {
        isConflict: false,
        isConnectionConflict: false,
        isNotFound: false,
        isLimit: true,
        code: "MCP_AUTO_CONNECT_LIMIT",
        message: `最多允许 ${String(MCP_MAX_AUTO_CONNECT)} 个已信任服务开启启动时自动连接，请先关闭其他服务的自动连接`,
      };
    }
    if (err.status === 429 || err.code === "MCP_CONNECTION_LIMIT") {
      return {
        isConflict: false,
        isConnectionConflict: false,
        isNotFound: false,
        isLimit: true,
        code: "MCP_CONNECTION_LIMIT",
        message: `同时最多保持 ${String(MCP_MAX_CONNECTIONS)} 个已连接服务，请先断开其他服务后再试`,
      };
    }
    if (err.status === 409 || err.code === "MCP_SERVER_LIMIT") {
      return {
        isConflict: false,
        isConnectionConflict: false,
        isNotFound: false,
        isLimit: true,
        code: "MCP_SERVER_LIMIT",
        message: `最多可登记 ${String(MCP_MAX_SERVERS)} 个 MCP 服务，请先删除不需要的服务`,
      };
    }
    if (err.status === 403 || err.code === "MCP_NOT_TRUSTED") {
      return {
        isConflict: false,
        isConnectionConflict: false,
        isNotFound: false,
        isLimit: false,
        code: "MCP_NOT_TRUSTED",
        message: "请先核对当前配置并确认信任此服务，再执行测试或连接",
      };
    }
    if (err.status === 504 || err.code === "MCP_TIMEOUT") {
      return {
        isConflict: false,
        isConnectionConflict: false,
        isNotFound: false,
        isLimit: false,
        code: "MCP_TIMEOUT",
        message: `服务在 ${MCP_LIMITS.discoveryMs / 1000} 秒内未完成响应，本次操作已超时中止${tail}`,
      };
    }
    if (err.status === 503) {
      return {
        isConflict: false,
        isConnectionConflict: false,
        isNotFound: false,
        isLimit: false,
        code: err.code,
        message:
          err.code === "SERVER_DRAINING"
            ? "本地服务正在停止，暂时无法发起新连接"
            : "服务端出站代理暂不可用，请检查代理配置后再试",
      };
    }
    switch (err.code) {
      case "MCP_PROGRAM_UNAVAILABLE":
        return {
          isConflict: false,
          isConnectionConflict: false,
          isNotFound: false,
          isLimit: false,
          code: err.code,
          message: "找不到指定的程序或工作目录，请检查本机路径是否存在且可访问",
        };
      case "MCP_PROGRAM_NOT_EXECUTABLE":
        return {
          isConflict: false,
          isConnectionConflict: false,
          isNotFound: false,
          isLimit: false,
          code: err.code,
          message:
            "程序没有执行权限（EACCES）。如果填的是 .js / .py 脚本，请把启动程序改为 node 或 python，脚本路径放到参数第 1 项",
        };
      case "MCP_PROGRAM_NOT_FOUND":
        return {
          isConflict: false,
          isConnectionConflict: false,
          isNotFound: false,
          isLimit: false,
          code: err.code,
          message: "找不到该命令（ENOENT），请确认已安装并在 PATH 中，或改填程序的绝对路径",
        };
      case "MCP_TOOLS_UNAVAILABLE":
        return {
          isConflict: false,
          isConnectionConflict: false,
          isNotFound: false,
          isLimit: false,
          code: err.code,
          message: "该服务未声明工具能力，无法拉取可用工具",
        };
      case "MCP_TOOL_LIMIT":
        return {
          isConflict: false,
          isConnectionConflict: false,
          isNotFound: false,
          isLimit: false,
          code: err.code,
          message: "服务返回的工具数量或定义体积超出安全限制（最多 128 项 / 512 KiB）",
        };
      case "MCP_TOOL_INVALID":
        return {
          isConflict: false,
          isConnectionConflict: false,
          isNotFound: false,
          isLimit: false,
          code: err.code,
          message: "服务返回的工具名称无效、重复或包含敏感凭据片段，已拒绝载入",
        };
      case "MCP_CONNECTION_FAILED":
        return {
          isConflict: false,
          isConnectionConflict: false,
          isNotFound: false,
          isLimit: false,
          code: err.code,
          message: "连接服务或拉取工具列表失败，请检查服务运行状态、路径和网络设置" + tail,
        };
      case "MCP_PATH_INVALID":
        return {
          isConflict: false,
          isConnectionConflict: false,
          isNotFound: false,
          isLimit: false,
          code: err.code,
          message:
            "请填写命令名或本机绝对路径，工作目录可留空",
        };
      case "MCP_PUBLIC_ARGUMENT":
        return {
          isConflict: false,
          isConnectionConflict: false,
          isNotFound: false,
          isLimit: false,
          code: err.code,
          message:
            "请勿在公开启动参数中填写密钥、令牌或与环境变量相同的值；凭据请改填到下方环境变量",
        };
      case "MCP_TARGET_INVALID":
        return {
          isConflict: false,
          isConnectionConflict: false,
          isNotFound: false,
          isLimit: false,
          code: err.code,
          message:
            "远程服务仅支持 HTTPS，或关闭出站代理时的直连本机回环地址（127.0.0.1 / [::1]），不能包含凭据或锚点",
        };
      case "MCP_HEADERS_REQUIRED":
        return {
          isConflict: false,
          isConnectionConflict: false,
          isNotFound: false,
          isLimit: false,
          code: err.code,
          message: "修改服务地址或代理设置后，请重新填写或清除已有请求头",
        };
      case "MCP_TOKEN_REQUIRED":
        return {
          isConflict: false,
          isConnectionConflict: false,
          isNotFound: false,
          isLimit: false,
          code: err.code,
          message:
            "修改远程服务地址或代理设置后，请重新输入新的访问令牌，或明确勾选清除已有令牌",
        };
      case "MCP_CONFIG_INVALID":
        return {
          isConflict: false,
          isConnectionConflict: false,
          isNotFound: false,
          isLimit: false,
          code: err.code,
          message: "已保存的服务配置无法解析，请重新检查并保存配置后再确认信任",
        };
      default:
        if (err.status === 400) {
          return {
            isConflict: false,
            isConnectionConflict: false,
            isNotFound: false,
            isLimit: false,
            code: err.code,
            message: "服务配置格式无效，请检查必填字段、变量名和凭据字符",
          };
        }
        return {
          isConflict: false,
          isConnectionConflict: false,
          isNotFound: false,
          isLimit: false,
          code: err.code,
          message: fallback,
        };
    }
  }
  return {
    isConflict: false,
    isConnectionConflict: false,
    isNotFound: false,
    isLimit: false,
    code: null,
    message: fallback,
  };
}
