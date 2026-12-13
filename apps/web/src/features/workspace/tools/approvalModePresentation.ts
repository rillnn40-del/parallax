import type {
  ApprovalMode,
  AssistantProfile,
  CatalogTool,
  ToolPolicyResponse,
} from "@parallax/shared";

export interface ApprovalModeOptionMeta {
  readonly mode: ApprovalMode;
  readonly label: string;
  readonly rpDescription: string;
  readonly generalDescription: string;
}

/**
 * Single source of truth for session approval mode labels and asking conditions
 * (aligned with session approval mode contracts).
 */
export const APPROVAL_MODE_OPTIONS: readonly ApprovalModeOptionMeta[] = [
  {
    mode: "ask",
    label: "请求批准",
    rpDescription: "角色每次采取行动前都询问我。",
    generalDescription: "助手每次采取行动前都询问我。",
  },
  {
    mode: "smart",
    label: "自动批准",
    rpDescription: "安全的只读操作自动通过，其他操作先询问我。",
    generalDescription: "安全的只读操作自动通过，其他操作先询问我。",
  },
  {
    mode: "auto",
    label: "完全访问",
    rpDescription: "角色可在已授权范围内自动修改文件、启动程序或使用付费服务。",
    generalDescription:
      "助手可在已授权范围内自动修改文件、启动程序或使用付费服务。",
  },
] as const;

export const APPROVAL_MODE_LABELS: Readonly<Record<ApprovalMode, string>> = {
  ask: "请求批准",
  smart: "自动批准",
  auto: "完全访问",
};

export function getApprovalModeLabel(mode: ApprovalMode): string {
  return APPROVAL_MODE_LABELS[mode];
}

export function getApprovalModeDescription(
  mode: ApprovalMode,
  assistantProfile: AssistantProfile = "rp",
): string {
  const meta =
    APPROVAL_MODE_OPTIONS.find((item) => item.mode === mode) ??
    APPROVAL_MODE_OPTIONS[0]!;
  return assistantProfile === "general"
    ? meta.generalDescription
    : meta.rpDescription;
}

export interface AuthorizedActionScopeSummary {
  readonly authorizedCount: number;
  readonly modelReadyCount: number;
  readonly authorizedNames: readonly string[];
  readonly summaryText: string;
}

const INLINE_SCOPE_NAME_LIMIT = 3;

/**
 * Summarizes the server-authoritative action tools currently effective in this
 * session so the confirmation dialog before entering "完全访问" shows the real
 * authorized scope without implying that switching modes grants new permissions.
 */
export function buildAuthorizedActionScopeSummary(
  catalog: readonly CatalogTool[],
  policy: ToolPolicyResponse | undefined,
): AuthorizedActionScopeSummary {
  if (!policy) {
    return {
      authorizedCount: 0,
      modelReadyCount: 0,
      authorizedNames: [],
      summaryText: "尚未读取到本会话权限策略；切换模式不会自动开启任何工具。",
    };
  }

  const catalogById = new Map<string, CatalogTool>();
  for (const def of catalog) {
    catalogById.set(def.toolId, def);
  }

  const authorizedNames: string[] = [];
  let modelReadyCount = 0;
  let externalCount = 0;

  for (const entry of policy.tools) {
    const def = catalogById.get(entry.toolId);
    const isAction = def
      ? def.category === "action"
      : !entry.toolId.startsWith("knowledge.");
    if (!isAction || !entry.effective) {
      continue;
    }
    if (def?.source === "mcp" || entry.toolId.startsWith("mcp.")) {
      externalCount += 1;
    }
    const name = def?.displayName ?? "已授权行动工具";
    if (entry.modelAvailable) {
      modelReadyCount += 1;
      authorizedNames.push(name);
    } else if (def?.source === "mcp") {
      authorizedNames.push(`${name}（暂未开放调用）`);
    } else {
      authorizedNames.push(`${name}（当前仅支持手动测试）`);
    }
  }

  if (authorizedNames.length === 0) {
    return {
      authorizedCount: 0,
      modelReadyCount: 0,
      authorizedNames: [],
      summaryText:
        "当前会话尚未授权任何行动工具；切换模式不会自动开启或扩大工具权限。",
    };
  }

  if (authorizedNames.length <= INLINE_SCOPE_NAME_LIMIT) {
    return {
      authorizedCount: authorizedNames.length,
      modelReadyCount,
      authorizedNames,
      summaryText: `当前会话已启用 ${authorizedNames.join("、")}；切换模式不会开启未授权工具。`,
    };
  }

  const externalHint =
    externalCount > 0 ? `（含 ${String(externalCount)} 项外部工具）` : "";
  return {
    authorizedCount: authorizedNames.length,
    modelReadyCount,
    authorizedNames,
    summaryText: `当前会话已启用 ${String(authorizedNames.length)} 项行动工具${externalHint}；切换模式不会开启未授权工具。`,
  };
}
