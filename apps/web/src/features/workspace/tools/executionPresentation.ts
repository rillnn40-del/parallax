import type { ToolExecution, ToolExecutionStatus } from "@parallax/shared";
import { ApiHttpError } from "../../../lib/api.ts";
import type { OaBadgeTone } from "../shared/Primitives.tsx";

export interface ExecutionStatusPresentation {
  readonly label: string;
  readonly badgeTone: OaBadgeTone;
}

/**
 * Single source of truth for execution lifecycle labels and tones.
 * Explicitly separates `approved` ("已批准 · 待启动") from `running` and `succeeded`,
 * and marks `unknown` as "结果待核实".
 */
export const EXECUTION_STATUS_META: Readonly<
  Record<ToolExecutionStatus, ExecutionStatusPresentation>
> = {
  requested: { label: "已提出请求", badgeTone: "neutral" },
  pending_approval: { label: "等待批准", badgeTone: "warn" },
  approved: { label: "已批准 · 待启动", badgeTone: "gold" },
  running: { label: "执行中", badgeTone: "cyan" },
  succeeded: { label: "已完成", badgeTone: "ok" },
  failed: { label: "执行失败", badgeTone: "danger" },
  cancelled: { label: "已取消", badgeTone: "neutral" },
  denied: { label: "已拒绝", badgeTone: "neutral" },
  unknown: { label: "结果待核实", badgeTone: "warn" },
};

export const EXECUTION_DECISION_METHOD_LABELS: Readonly<
  Record<ToolExecution["decisionMethod"], string>
> = {
  pending: "等待人工裁决",
  user: "人工裁决",
  smart: "自动批准（规则放行）",
  auto: "完全访问（规则放行）",
};

const EXECUTION_REASON_LABELS: Readonly<Record<string, string>> = {
  ask: "当前为「请求批准」模式，行动前需人工确认",
  confirm_effects: "该操作可能产生现实影响，需人工确认",
  branch_confirmation:
    "当前位于回退或切换后的旧分支，首次可能产生现实影响的行动须人工确认（切回剧情不会撤销外部改动）",
  local_read_only: "按你在本机设置的只读标记自动批准",
  trusted_read: "可信只读操作，按「自动批准」规则放行",
  within_grant: "在已授权范围内，按「完全访问」自动放行",
  user_denied: "你已拒绝本次操作",
  stopped: "对话已停止或连接中断，未启动执行",
  approval_expired: "等待审批已超时，未启动执行",
  approval_stale: "审批上下文已变更，请求已失效",
  authorization_changed: "工具授权、审批模式或分支已变更，未启动执行",
  restart: "服务已重启，原有未完成操作不会自动重放",
  result_unverified:
    "操作发出后发生中断、超时或无法核实结果，请先核对外部状态，系统不会自动重试",
  read_failed: "读取操作执行失败",
  mcp_tool_error: "外部工具自行返回失败，未阻断当前对话",
  mcp_unsupported_result:
    "工具已执行，暂不支持此类非文本或二进制结果，未转发给模型（请勿重复触发）",
  mcp_result_limit:
    "工具已执行，返回结果超出长度上限，未转发给模型（请勿重复触发）",
  mcp_result_hidden:
    "工具已执行，返回内容已脱敏隐藏，未转发给模型（请勿重复触发）",
  workspace_revoked: "该工作区已停用、取消授权或已被移除",
  workspace_path_denied: "请求路径超出授权目录边界或命中受保护敏感资源，已拒绝访问",
  workspace_path_invalid: "提供的相对路径格式无效",
  workspace_path_not_found: "指定目录或路径在工作区内不存在",
  workspace_file_not_found: "指定文件在工作区内不存在",
  workspace_file_too_large: "目标文件超出安全体积上限，未读取或写入",
  base_version_conflict: "目标文件在审批期间已被外部修改，已中止写入（未覆盖）",
  workspace_version_conflict: "目标文件版本与预期不一致，请重新读取后再试",
  workspace_write_not_allowed: "目标工作区未开启受控文本修改权限",
  workspace_match_not_found: "未在目标文件中找到待替换的原文片段",
  workspace_ambiguous_match: "待替换原文出现多处匹配，未执行模糊替换",
  workspace_secret_blocked: "内容涉及受保护凭据，已拒绝写入或预览",
  workspace_write_aborted: "写入操作在落盘前已取消",
  program_timed_out: "指定程序运行超过超时上限，已终止进程",
  program_nonzero_exit: "指定程序已退出，返回非零退出码",
  program_revoked: "指定程序的信任或授权已撤销，未启动",
  program_interrupted_unknown: "指定程序已启动但调用被中断，执行结果待核实（不会自动重放）",
  program_launch_failed: "无法启动指定的本机可执行程序",
  program_aborted: "指定程序在启动前已取消",
  workspace_binary_file: "目标文件为二进制或非 UTF-8 文本，不支持读取",
  workspace_not_directory: "目标路径不是目录",
  workspace_not_file: "目标路径不是普通文件",
  workspace_root_unavailable: "授权工作区根目录当前不可访问",
};

const SUPPRESSED_MCP_RESULT_REASONS = new Set([
  "mcp_unsupported_result",
  "mcp_result_limit",
  "mcp_result_hidden",
]);

export function isSuppressedMcpResultReason(
  reason: string | null | undefined,
): boolean {
  return Boolean(reason && SUPPRESSED_MCP_RESULT_REASONS.has(reason));
}

const SHORT_ID_TAG_RE = /\s*\([0-9a-f]{4,12}\)/gi;
const ARGS_COUNT_SEG_RE = /^\d+\s*项参数$/;
const SEND_TO_MODEL_SEG_RE = /^发送给\s+/;

/**
 * Produces a concise, human-readable subtitle for collapsed execution history rows
 * by stripping short hex tags, parameter counts, and raw model IDs. Full target
 * metadata remains intact inside the expanded detail panel and approval cards.
 */
export function formatCleanExecutionSubtitle(
  item: Pick<ToolExecution, "summary" | "targetSummary">,
): string {
  const summary = item.summary?.trim();
  if (summary && summary.length > 0) {
    return summary;
  }
  const target = item.targetSummary?.trim();
  if (!target) {
    return "无摘要";
  }
  const segments = target
    .split(/\s*·\s*/)
    .map((seg) => seg.replace(SHORT_ID_TAG_RE, "").trim())
    .filter(
      (seg) =>
        seg.length > 0 &&
        !ARGS_COUNT_SEG_RE.test(seg) &&
        !SEND_TO_MODEL_SEG_RE.test(seg),
    );
  return segments.length > 0 ? segments.join(" · ") : target.replace(SHORT_ID_TAG_RE, "").trim();
}

export function isMcpExecutionToolId(toolId: string | null | undefined): boolean {
  return Boolean(toolId && toolId.startsWith("mcp."));
}

const RAW_INTERNAL_CODE_RE = /^[a-z][a-z0-9_]*$/;

/**
 * Translates server execution reason tokens into natural Chinese and blocks
 * raw internal snake_case identifiers from leaking into user-facing surfaces.
 */
export function formatExecutionReason(
  reason: string | null | undefined,
): string | null {
  const trimmed = reason?.trim();
  if (!trimmed) {
    return null;
  }
  const mapped = EXECUTION_REASON_LABELS[trimmed];
  if (mapped) {
    return mapped;
  }
  if (RAW_INTERNAL_CODE_RE.test(trimmed)) {
    return "操作状态已更新";
  }
  return trimmed;
}

export function formatExecutionDecisionMethod(
  method: ToolExecution["decisionMethod"] | undefined,
): string | null {
  if (!method) {
    return null;
  }
  return EXECUTION_DECISION_METHOD_LABELS[method];
}

export function formatRemainingCountdown(
  expiresAtMs: number | null,
  clientNowMs: number,
  serverOffsetMs: number,
): string | null {
  if (expiresAtMs === null || !Number.isFinite(expiresAtMs)) {
    return null;
  }
  const calibratedNowMs = clientNowMs + serverOffsetMs;
  const remainingSec = Math.max(
    0,
    Math.ceil((expiresAtMs - calibratedNowMs) / 1000),
  );
  if (remainingSec === 0) {
    return "已到期";
  }
  if (remainingSec < 60) {
    return `剩余 ${String(remainingSec)} 秒`;
  }
  const minutes = Math.floor(remainingSec / 60);
  const seconds = remainingSec % 60;
  return seconds > 0
    ? `剩余 ${String(minutes)} 分 ${String(seconds)} 秒`
    : `剩余 ${String(minutes)} 分钟`;
}

export function formatExecutionClockTime(timestampMs: number | undefined): string {
  if (timestampMs === undefined || !Number.isFinite(timestampMs)) {
    return "—";
  }
  try {
    return new Date(timestampMs).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  } catch {
    return "—";
  }
}

export function formatToolApprovalResolveError(err: unknown): {
  readonly shouldRefreshLedger: boolean;
  readonly title: string;
  readonly message: string;
} {
  if (err instanceof ApiHttpError) {
    if (err.status === 404 || err.code === "TOOL_APPROVAL_NOT_FOUND") {
      return {
        shouldRefreshLedger: true,
        title: "审批请求已结束",
        message: "该审批请求已处理、已超时或不属于当前回合，已从服务端同步最新状态。",
      };
    }
    if (err.status === 409 || err.code === "TOOL_APPROVAL_STALE") {
      return {
        shouldRefreshLedger: true,
        title: "审批请求已失效",
        message: "授权、分支或参数上下文已变化，未启动执行，已同步最新记录。",
      };
    }
    if (err.status === 412 || err.code === "TOOL_APPROVAL_VERSION_CONFLICT") {
      return {
        shouldRefreshLedger: true,
        title: "审批状态已更新",
        message: "该操作已在别处更新，未重复提交，已重新读取最新状态。",
      };
    }
    if (err.status === 400 || err.code === "VALIDATION_FAILED") {
      return {
        shouldRefreshLedger: true,
        title: "无法提交审批裁决",
        message: "请求信息与当前审批记录不匹配，已重新同步最新状态。",
      };
    }
    if (err.message.trim().length > 0) {
      return {
        shouldRefreshLedger: false,
        title: "审批提交失败",
        message: err.message,
      };
    }
  }
  return {
    shouldRefreshLedger: false,
    title: "审批提交失败",
    message: err instanceof Error && err.message.trim().length > 0
      ? err.message
      : "网络异常，请刷新记录核实状态。",
  };
}
