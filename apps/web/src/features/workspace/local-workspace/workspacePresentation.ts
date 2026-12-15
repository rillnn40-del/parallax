import {
  WORKSPACE_LIMITS,
  type SessionWorkspaceEntry,
  type SessionWorkspaceReason,
} from "@parallax/shared";
import { ApiHttpError } from "../../../lib/api.ts";

export const WORKSPACE_MAX_COUNT = WORKSPACE_LIMITS.maxWorkspaces;

export const WORKSPACE_DATA_NOTICE =
  "工作区默认保持只读，仅在显式开启「允许受控文本修改」并经过审批或会话授权后才可新建、修改或替换文本文件（不支持删除文件）。仅在对话新发送消息触发工具时处理受控文本片段，不会扫描全盘，也不会读取或写入隐藏文件、私钥、凭据或本机数据库。";

export const WORKSPACE_BROWSER_PATH_NOTE =
  "由于浏览器无法直接获取本机目录的绝对路径，请输入完整目录路径并由本机服务端核验存在性与安全边界。";

export const SESSION_WORKSPACE_REASON_LABELS: Readonly<
  Record<SessionWorkspaceReason, string>
> = {
  global_disabled: "全局已停用",
  session_disabled: "本会话关闭",
  fork_default_off: "分叉默认关闭",
};

export interface SessionWorkspaceStatusView {
  readonly label: string;
  readonly tone: "ok" | "warn" | "neutral";
}

export function resolveSessionWorkspaceStatus(
  entry: SessionWorkspaceEntry,
): SessionWorkspaceStatusView {
  if (!entry.exists) {
    return {
      label: entry.effective ? "目录不可访问" : "已关闭 · 目录不可访问",
      tone: "warn",
    };
  }
  if (entry.effective) {
    return {
      label: entry.choice === "enabled" ? "本会话已开启" : "已授权 · 继承",
      tone: "ok",
    };
  }
  if (entry.reason === "fork_default_off") {
    return { label: SESSION_WORKSPACE_REASON_LABELS.fork_default_off, tone: "warn" };
  }
  if (entry.reason === "global_disabled") {
    return { label: SESSION_WORKSPACE_REASON_LABELS.global_disabled, tone: "neutral" };
  }
  return { label: SESSION_WORKSPACE_REASON_LABELS.session_disabled, tone: "neutral" };
}

export function formatFileBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "";
  }
  if (bytes < 1024) {
    return `${String(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface FormattedWorkspaceError {
  readonly code: string | null;
  readonly isConflict: boolean;
  readonly isNotFound: boolean;
  readonly message: string;
}

const RAW_CODE_RE = /^[A-Z0-9_]+$/;

export function formatWorkspaceError(
  err: unknown,
  fallback: string,
): FormattedWorkspaceError {
  if (err instanceof ApiHttpError) {
    switch (err.code) {
      case "WORKSPACE_VERSION_CONFLICT":
      case "WORKSPACE_POLICY_CONFLICT":
        return {
          code: err.code,
          isConflict: true,
          isNotFound: false,
          message: "工作区配置已在其他位置更新，请先刷新最新状态后再保存。",
        };
      case "WORKSPACE_NOT_FOUND":
        return {
          code: err.code,
          isConflict: false,
          isNotFound: true,
          message: "该工作区已不存在或已被移除。",
        };
      case "WORKSPACE_DUPLICATE_PATH":
        return {
          code: err.code,
          isConflict: false,
          isNotFound: false,
          message: "该本机目录已经登记过，请直接编辑已有工作区。",
        };
      case "WORKSPACE_LIMIT":
        return {
          code: err.code,
          isConflict: false,
          isNotFound: false,
          message: `最多可登记 ${String(WORKSPACE_MAX_COUNT)} 个本机工作区，请先移除不需要的目录。`,
        };
      case "WORKSPACE_PATH_INVALID":
        return {
          code: err.code,
          isConflict: false,
          isNotFound: false,
          message: "请输入有效的本机绝对目录路径（不支持网络共享路径或非法字符）。",
        };
      case "WORKSPACE_PATH_NOT_FOUND":
        return {
          code: err.code,
          isConflict: false,
          isNotFound: false,
          message: "本机上找不到该目录路径，请检查拼写后重新验证。",
        };
      case "WORKSPACE_NOT_DIRECTORY":
        return {
          code: err.code,
          isConflict: false,
          isNotFound: false,
          message: "只能登记文件夹目录，不能直接登记单个文件。",
        };
      case "WORKSPACE_PATH_DENIED":
        return {
          code: err.code,
          isConflict: false,
          isNotFound: false,
          message:
            err.message && !RAW_CODE_RE.test(err.message.trim())
              ? err.message
              : "为保护系统与密钥安全，不能登记磁盘根目录、用户主目录、系统目录、符号链接或应用数据目录。",
        };
      case "WORKSPACE_ROOT_UNAVAILABLE":
        return {
          code: err.code,
          isConflict: false,
          isNotFound: false,
          message: "该工作区目录当前无法访问，请检查磁盘目录是否被移动或删除。",
        };
      case "VALIDATION_FAILED":
        return {
          code: err.code,
          isConflict: false,
          isNotFound: false,
          message: "填写内容不符合要求，请检查路径、别名与数据说明确认项。",
        };
      default: {
        const isConflict = err.status === 412;
        const isNotFound = err.status === 404;
        const clean = err.message.trim();
        return {
          code: err.code || null,
          isConflict,
          isNotFound,
          message:
            clean.length > 0 && !RAW_CODE_RE.test(clean) ? clean : fallback,
        };
      }
    }
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return {
      code: null,
      isConflict: false,
      isNotFound: false,
      message: err.message,
    };
  }
  return {
    code: null,
    isConflict: false,
    isNotFound: false,
    message: fallback,
  };
}
