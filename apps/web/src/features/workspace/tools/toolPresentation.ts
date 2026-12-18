import type {
  AssistantProfile,
  CatalogTool,
  McpServerDto,
  McpToolDefinition,
  McpUnsupportedReason,
  ToolCatalogResponse,
  ToolChoice,
  ToolEffect,
  ToolPolicyEntry,
  ToolPolicyReason,
  ToolPolicyResponse,
  ToolScope,
} from "@parallax/shared";
import {
  buildMcpDuplicateNameSet,
  formatMcpShortTag,
} from "../mcp/mcpPresentation.ts";

/**
 * Legacy & archive-specific live streaming status copy (kept separate from
 * the general catalog-backed tool display model).
 */
const ARCHIVE_LOOKUP_STREAMING_LABELS: Readonly<Record<string, string>> = {
  search_archive: "正在检索档案…",
  read_entry: "正在精读条目…",
  read_skill: "正在查阅技能说明…",
  generate_image: "正在生成图片…",
  auto_hybrid_lore: "正在关联世界书…",
  // Read-only compatibility mappings for legacy persisted traces
  search_lorebook: "正在翻阅世界书…",
  get_lorebook_entry: "正在翻阅世界书…",
  search_memory: "正在检索相关记忆…",
  read_past_turns: "正在回查早期对话…",
  investigate_entity: "正在核对人物与档案…",
};

/**
 * Legacy & archive-specific category labels for persisted `retrievedTrace` rows.
 */
const ARCHIVE_LOOKUP_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  search_archive: "检索档案",
  read_entry: "精读条目",
  read_skill: "技能说明",
  generate_image: "生成图片",
  auto_hybrid_lore: "自动联想",
  // Read-only compatibility mappings for legacy persisted traces
  search_lorebook: "世界书",
  get_lorebook_entry: "世界书",
  search_memory: "相关记忆",
  read_past_turns: "早期对话",
  investigate_entity: "综合查档",
};

export const TOOL_CATEGORY_LABELS: Readonly<
  Record<CatalogTool["category"], string>
> = {
  knowledge: "档案检索",
  action: "行动工具",
};

export const TOOL_SOURCE_LABELS: Readonly<
  Record<CatalogTool["source"], string>
> = {
  builtin: "内置",
  mcp: "MCP 外部",
};

const EMPTY_CATALOG_TOOLS: readonly CatalogTool[] = [];
const EMPTY_POLICY_OFFLINE_MCP_TOOLS: readonly PolicyOfflineMcpTool[] = [];
const REDUNDANT_MCP_TITLE_PREFIX = /^外部工具\s*·\s*/;

export type PolicyOfflineMcpTool = NonNullable<
  ToolPolicyResponse["offlineMcpTools"]
>[number];

/**
 * Strips the backend's repetitive `外部工具 · ` prefix from display titles when
 * service/source metadata is already shown nearby, keeping names clean & legible.
 */
export function formatCleanToolTitle(
  displayName: string,
  remoteName?: string | null,
): string {
  const cleaned = displayName.replace(REDUNDANT_MCP_TITLE_PREFIX, "").trim();
  if (cleaned.length > 0) {
    return cleaned;
  }
  return remoteName?.trim() || displayName;
}

/**
 * Combines built-in `tools` and optional dynamic `mcpTools` from `GET /api/tools`.
 * Treats missing `mcpTools` on legacy cached snapshots as empty.
 */
export function flattenCatalogTools(
  response: ToolCatalogResponse | undefined,
): readonly CatalogTool[] {
  if (!response) {
    return EMPTY_CATALOG_TOOLS;
  }
  const mcpTools = Array.isArray(response.mcpTools) ? response.mcpTools : [];
  if (mcpTools.length === 0) {
    return response.tools;
  }
  return [...response.tools, ...mcpTools];
}

export function getPolicyOfflineMcpTools(
  policy: ToolPolicyResponse | undefined,
): readonly PolicyOfflineMcpTool[] {
  if (!policy || !Array.isArray(policy.offlineMcpTools)) {
    return EMPTY_POLICY_OFFLINE_MCP_TOOLS;
  }
  return policy.offlineMcpTools;
}

export function isMcpToolDefinition(
  def: CatalogTool,
): def is McpToolDefinition {
  return def.source === "mcp";
}

export function isUnsupportedMcpTool(def: CatalogTool): boolean {
  return def.source === "mcp" && def.status === "unsupported_schema";
}

/**
 * Resolves display labels for MCP service IDs, appending a short ID tag when
 * multiple registered services share the same name. Never merges by name.
 */
export function buildMcpServiceLabelMap(
  servers: readonly McpServerDto[] | undefined,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (!servers || servers.length === 0) {
    return map;
  }
  const duplicates = buildMcpDuplicateNameSet(servers);
  for (const server of servers) {
    const isDuplicate = duplicates.has(server.name.trim().toLowerCase());
    map.set(
      server.id,
      isDuplicate
        ? `${server.name} (#${formatMcpShortTag(server.id)})`
        : server.name,
    );
  }
  return map;
}

export const TOOL_EFFECT_LABELS: Readonly<Record<ToolEffect, string>> = {
  read: "只读",
  write: "写入",
  execute: "运行程序",
  external: "外部通信",
  billable: "可能计费",
  unknown: "影响未知",
};

export const TOOL_REASON_LABELS: Readonly<Record<ToolPolicyReason, string>> = {
  global_disabled: "全局已关闭",
  character_disabled: "当前角色未授权",
  session_disabled: "当前会话已关闭",
  retrieval_arm: "当前检索方式未启用",
  definition_changed: "工具定义已更新，需重新确认",
  manual_only: "当前仅支持手动测试，暂不向模型开放",
};

export const MCP_UNSUPPORTED_REASON_LABELS: Readonly<
  Record<McpUnsupportedReason, string>
> = {
  task_required: "该工具要求异步任务协议，暂不支持",
  definition_too_large: "定义体积超出 32 KB 上限，暂不支持",
  external_ref: "定义包含外部引用，暂不支持",
  cyclic_ref: "定义包含循环引用，暂不支持",
  unsafe_schema: "定义包含不受支持或不安全的结构，暂不支持",
};

export const MCP_UNSUPPORTED_STATUS_LABELS: Readonly<
  Record<McpUnsupportedReason, string>
> = {
  task_required: "需异步协议",
  definition_too_large: "定义超限",
  external_ref: "含外部引用",
  cyclic_ref: "含循环引用",
  unsafe_schema: "定义不兼容",
};

export function formatMcpUnsupportedReason(
  reason: McpUnsupportedReason | null | undefined,
): string {
  if (!reason) {
    return "暂不支持此工具的定义，无法启用";
  }
  return MCP_UNSUPPORTED_REASON_LABELS[reason];
}

export function formatMcpUnsupportedStatusLabel(
  reason: McpUnsupportedReason | null | undefined,
): string {
  if (!reason) {
    return "定义不兼容";
  }
  return MCP_UNSUPPORTED_STATUS_LABELS[reason];
}

export const MANUAL_TEST_DATETIME_TOOL_ID = "builtin.datetime";

/**
 * Maps internal archive lookup identifiers to calm, jargon-free Chinese live status copy.
 */
export function getLookupToolStreamingLabel(
  toolName: string,
  catalog?: readonly CatalogTool[],
): string {
  const archiveCopy = ARCHIVE_LOOKUP_STREAMING_LABELS[toolName];
  if (archiveCopy) {
    return archiveCopy;
  }
  const matched = findCatalogToolByIdentifier(toolName, catalog);
  if (matched) {
    return `正在使用「${matched.displayName}」…`;
  }
  return "正在查阅相关资料…";
}

/**
 * Maps internal archive lookup identifiers to concise Chinese category labels.
 */
export function getLookupToolCategoryLabel(
  toolName: string,
  catalog?: readonly CatalogTool[],
): string {
  const matched = findCatalogToolByIdentifier(toolName, catalog);
  if (matched) {
    return matched.displayName;
  }
  return ARCHIVE_LOOKUP_CATEGORY_LABELS[toolName] ?? "档案查阅";
}

export function findCatalogToolByIdentifier(
  identifier: string,
  catalog?: readonly CatalogTool[],
): CatalogTool | null {
  if (!catalog || catalog.length === 0) {
    return null;
  }
  const byId = catalog.find((item) => item.toolId === identifier);
  if (byId) {
    return byId;
  }
  return catalog.find((item) => item.alias === identifier) ?? null;
}

export interface UnifiedToolDisplayInfo {
  readonly displayName: string;
  readonly streamingLabel: string;
  readonly categoryLabel: string;
  readonly isLegacyLookup: boolean;
  readonly definition: CatalogTool | null;
}

/**
 * Unified tool display model combining authoritative catalog metadata (matched by
 * `toolId`, or by `alias` for historical archive traces) with legacy lookup fallback.
 */
export function resolveToolDisplay(
  identifier: string,
  catalog?: readonly CatalogTool[],
): UnifiedToolDisplayInfo {
  const definition = findCatalogToolByIdentifier(identifier, catalog);
  if (definition) {
    const archiveStream = ARCHIVE_LOOKUP_STREAMING_LABELS[definition.alias];
    return {
      displayName: definition.displayName,
      streamingLabel:
        archiveStream ?? `正在使用「${definition.displayName}」…`,
      categoryLabel: TOOL_CATEGORY_LABELS[definition.category],
      isLegacyLookup: false,
      definition,
    };
  }
  const legacyCategory = ARCHIVE_LOOKUP_CATEGORY_LABELS[identifier];
  const legacyStream = ARCHIVE_LOOKUP_STREAMING_LABELS[identifier];
  return {
    displayName: legacyCategory ?? "档案查阅",
    streamingLabel: legacyStream ?? "正在查阅相关资料…",
    categoryLabel: "档案检索",
    isLegacyLookup: Boolean(legacyCategory || legacyStream),
    definition: null,
  };
}

export function formatToolPolicyReason(
  reason: ToolPolicyReason | null | undefined,
): string | null {
  if (!reason) {
    return null;
  }
  return TOOL_REASON_LABELS[reason];
}

export function formatToolBudgetSummary(def: CatalogTool): string {
  return `单轮上限 ${String(def.budget.maxCalls)} 次 · 最多 ${String(def.budget.maxRounds)} 轮`;
}

export type ToolStatusTone = "ok" | "neutral" | "warn";

export interface ToolDisplayRow {
  readonly definition: CatalogTool;
  readonly cleanDisplayName: string;
  readonly choice: ToolChoice;
  readonly effective: boolean;
  readonly modelAvailable: boolean;
  readonly reason: ToolPolicyReason | null;
  readonly reasonLabel: string | null;
  readonly categoryLabel: string;
  readonly sourceLabel: string;
  readonly serviceLabel: string | null;
  readonly remoteName: string | null;
  readonly effectLabels: readonly string[];
  readonly budgetLabel: string;
  readonly statusLabel: string;
  readonly statusTone: ToolStatusTone;
  readonly isMcp: boolean;
  readonly isUnsupportedSchema: boolean;
  readonly isBuiltinManualOnly: boolean;
  readonly canEnableInScope: boolean;
  readonly enableDisabledReason: string | undefined;
  readonly supportsManualDateTimeTest: boolean;
}

/**
 * Projects a catalog definition and scoped policy entry into a unified,
 * jargon-free UI row model for global, character, and session views.
 */
export function buildToolDisplayRow(
  definition: CatalogTool,
  policy: ToolPolicyEntry | null,
  scope: ToolScope,
  draftChoice?: ToolChoice,
  assistantProfile: AssistantProfile = "rp",
  mcpServiceLabels?: ReadonlyMap<string, string>,
): ToolDisplayRow {
  const isMcp = isMcpToolDefinition(definition);
  const isUnsupportedSchema = isUnsupportedMcpTool(definition);
  const isGeneralSessionScope =
    scope === "session" && assistantProfile === "general";
  const serverChoice: ToolChoice = policy?.choice ?? "inherit";
  const choice: ToolChoice = draftChoice ?? serverChoice;
  const serverReason: ToolPolicyReason | null = policy?.reason ?? null;
  const isDraftChanged = draftChoice !== undefined && draftChoice !== serverChoice;

  const isGlobalBlocked =
    scope !== "global" && serverReason === "global_disabled";
  const isCharacterBlocked =
    scope === "session" &&
    !isGeneralSessionScope &&
    serverReason === "character_disabled";
  const isRetrievalArmBlocked =
    scope === "session" && serverReason === "retrieval_arm";

  let effective: boolean;
  let reason: ToolPolicyReason | null;

  if (isUnsupportedSchema) {
    effective = false;
    reason = policy?.reason ?? null;
  } else if (!isDraftChanged && policy !== null) {
    effective = policy.effective;
    reason = policy.reason;
  } else if (choice === "disabled") {
    effective = false;
    reason =
      scope === "global"
        ? "global_disabled"
        : scope === "character"
          ? isGlobalBlocked
            ? "global_disabled"
            : "character_disabled"
          : isGlobalBlocked
            ? "global_disabled"
            : isCharacterBlocked
              ? "character_disabled"
              : "session_disabled";
  } else if (choice === "enabled") {
    if (isGlobalBlocked) {
      effective = false;
      reason = "global_disabled";
    } else if (isCharacterBlocked) {
      effective = false;
      reason = "character_disabled";
    } else if (isRetrievalArmBlocked) {
      effective = false;
      reason = "retrieval_arm";
    } else {
      effective = true;
      reason =
        definition.source === "builtin" && !definition.modelAvailable
          ? "manual_only"
          : null;
    }
  } else {
    // choice === "inherit"
    if (scope === "global") {
      effective = definition.category === "knowledge";
      reason = effective
        ? definition.source === "builtin" && !definition.modelAvailable
          ? "manual_only"
          : null
        : "global_disabled";
    } else if (scope === "character") {
      if (isGlobalBlocked) {
        effective = false;
        reason = "global_disabled";
      } else if (definition.category === "knowledge") {
        effective = true;
        reason = null;
      } else {
        effective = false;
        reason = "character_disabled";
      }
    } else if (isMcp || (isGeneralSessionScope && definition.toolId === MANUAL_TEST_DATETIME_TOOL_ID)) {
      effective = !isGlobalBlocked;
      reason = isGlobalBlocked ? "global_disabled" : null;
    } else if (isGeneralSessionScope) {
      if (isGlobalBlocked) {
        effective = false;
        reason = "global_disabled";
      } else if (definition.category === "knowledge") {
        effective = false;
        reason = "retrieval_arm";
      } else {
        effective = false;
        reason = "session_disabled";
      }
    } else {
      // session inherit (RP / character_assistant)
      if (isGlobalBlocked) {
        effective = false;
        reason = "global_disabled";
      } else if (isCharacterBlocked) {
        effective = false;
        reason = "character_disabled";
      } else if (isRetrievalArmBlocked) {
        effective = false;
        reason = "retrieval_arm";
      } else {
        effective = true;
        reason =
          definition.source === "builtin" && !definition.modelAvailable
            ? "manual_only"
            : null;
      }
    }
  }

  const modelAvailable =
    !isDraftChanged && policy !== null
      ? policy.modelAvailable
      : effective && definition.modelAvailable;
  const isBuiltinManualOnly =
    definition.source === "builtin" &&
    definition.category === "action" &&
    !definition.modelAvailable;
  const unsupportedReason =
    isMcp && definition.status === "unsupported_schema"
      ? definition.unsupportedReason
      : undefined;
  const unsupportedReasonLabel = isUnsupportedSchema
    ? formatMcpUnsupportedReason(unsupportedReason)
    : null;
  const reasonLabel =
    isUnsupportedSchema
      ? unsupportedReasonLabel
      : isGeneralSessionScope &&
          reason === "session_disabled" &&
          choice === "inherit"
        ? "需在本会话显式开启"
        : formatToolPolicyReason(reason);

  let statusLabel: string;
  let statusTone: ToolStatusTone;
  if (isUnsupportedSchema) {
    statusLabel = formatMcpUnsupportedStatusLabel(unsupportedReason);
    statusTone = "warn";
  } else if (reason === "definition_changed") {
    statusLabel = "需重新确认";
    statusTone = "warn";
  } else if (effective) {
    if (isBuiltinManualOnly) {
      statusLabel = "已授权 · 仅手动测试";
      statusTone = "neutral";
    } else if (scope === "session" && isMcp) {
      statusLabel = choice === "inherit" ? "全局开启 · 本会话继承" : "本会话已开启";
      statusTone = "ok";
    } else if (choice === "inherit" && scope !== "global") {
      statusLabel = "继承可用";
      statusTone = "ok";
    } else if (choice === "inherit" && scope === "global") {
      statusLabel = "默认开启";
      statusTone = "ok";
    } else {
      statusLabel = "已开启";
      statusTone = "ok";
    }
  } else if (reason === "retrieval_arm") {
    statusLabel = isGeneralSessionScope ? "通用助手不适用" : "当前检索方式未启用";
    statusTone = "neutral";
  } else if (reason === "global_disabled") {
    statusLabel =
      scope === "global"
        ? choice === "inherit"
          ? "默认关闭"
          : "已关闭"
        : "全局已关闭";
    statusTone = "neutral";
  } else if (reason === "character_disabled") {
    statusLabel =
      scope === "character"
        ? choice === "inherit"
          ? "默认关闭"
          : "已关闭"
        : "当前角色未授权";
    statusTone = "neutral";
  } else if (scope === "session" && isMcp && choice === "disabled") {
    statusLabel = "本会话关闭";
    statusTone = "neutral";
  } else if (isGeneralSessionScope && choice === "inherit") {
    statusLabel = "本会话未授权";
    statusTone = "neutral";
  } else {
    statusLabel = "已关闭";
    statusTone = "neutral";
  }

  let canEnableInScope = true;
  let enableDisabledReason: string | undefined;
  if (isUnsupportedSchema) {
    canEnableInScope = false;
    enableDisabledReason = unsupportedReasonLabel ?? "暂不支持此工具的定义，无法启用";
  } else if (isGlobalBlocked) {
    canEnableInScope = false;
    enableDisabledReason = "全局已关闭，请先在工坊「工具」中开启";
  } else if (isCharacterBlocked) {
    canEnableInScope = false;
    enableDisabledReason = "当前角色未授权，请先在角色设置中允许该工具";
  } else if (isRetrievalArmBlocked) {
    canEnableInScope = false;
    enableDisabledReason = "当前检索方式未启用该工具，请先切换设定检索方式";
  }

  const serviceLabel = isMcp
    ? (mcpServiceLabels?.get(definition.serviceId) ??
      `服务 #${formatMcpShortTag(definition.serviceId)}`)
    : null;

  return {
    definition,
    cleanDisplayName: isMcp
      ? formatCleanToolTitle(definition.displayName, definition.remoteName)
      : definition.displayName,
    choice,
    effective,
    modelAvailable,
    reason,
    reasonLabel,
    categoryLabel: TOOL_CATEGORY_LABELS[definition.category],
    sourceLabel: TOOL_SOURCE_LABELS[definition.source],
    serviceLabel,
    remoteName: isMcp ? definition.remoteName : null,
    effectLabels: definition.effects.map((e) => TOOL_EFFECT_LABELS[e]),
    budgetLabel: formatToolBudgetSummary(definition),
    statusLabel,
    statusTone,
    isMcp,
    isUnsupportedSchema,
    isBuiltinManualOnly,
    canEnableInScope,
    enableDisabledReason,
    supportsManualDateTimeTest:
      scope === "session" &&
      definition.source === "builtin" &&
      definition.toolId === MANUAL_TEST_DATETIME_TOOL_ID,
  };
}
