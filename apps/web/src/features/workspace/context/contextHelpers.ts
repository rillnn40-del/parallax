import type {
  AssistantProfile,
  PromptInspectorPayload,
  PromptInspectorSection,
  RetrievedTraceRef,
  RetrievedTraceRefKind,
} from "@parallax/shared";

export const KNOWLEDGE_BUDGET_RATIO = 0.35;
export const MEMORY_FLOOR_RATIO = 0.3;
export const ON_DEMAND_LOOKUP_CAP_TOKENS = 1_200;
export const SESSION_LORE_PREF_CAP = 24;

export const LOOKUP_REF_KIND_LABELS: Readonly<
  Record<RetrievedTraceRefKind, string>
> = {
  lorebook: "世界书",
  memory: "相关记忆",
  past_turn: "早期对话",
};

const REASON_LABELS: Readonly<Record<string, string>> = {
  constant: "常驻设定",
  pinned: "本会话常驻",
  keyword: "关键词命中",
  secondary: "次级关键词",
  regex: "规则命中",
  sticky: "持续生效",
  vector: "语义召回",
  recursive: "级联触发",
  budget_exceeded: "超出配额",
  truncated_to_budget: "按配额截断",
  disabled: "已停用",
  preset_block_disabled: "预设分段已停用",
  yielded_to_history: "已让位于历史",
  partially_yielded_to_history: "部分让位于历史",
  windowed_to_budget: "已按窗口裁减",
  slid_out_of_window: "已滑出近期窗口",
};

export const TIER_LABELS: Readonly<
  Record<PromptInspectorSection["tier"], string>
> = {
  core: "核心设定",
  knowledge: "知识注入",
  history: "历史消息",
  tail: "后置指令",
};

export function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return value >= 1 ? 1 : value;
}

export function formatNumber(value: number): string {
  return value.toLocaleString("en-US");
}

export function formatSectionReason(reason: string | null): string | null {
  if (!reason) {
    return null;
  }
  const trimmed = reason.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return REASON_LABELS[trimmed] ?? "已调整";
}

export function isMemorySection(section: PromptInspectorSection): boolean {
  return section.id.startsWith("memory-") || section.id.startsWith("mem-");
}

export interface ContextBudgetBreakdown {
  readonly loreSections: readonly PromptInspectorSection[];
  readonly memorySections: readonly PromptInspectorSection[];
  readonly otherSections: readonly PromptInspectorSection[];
  readonly coreTokens: number;
  readonly tailTokens: number;
  readonly historyTokens: number;
  readonly loreTokens: number;
  readonly memoryTokens: number;
  readonly lookupTokens: number;
  readonly lookupRefs: readonly RetrievedTraceRef[];
  readonly lookupRatio: number;
  readonly knowledgeCap: number;
  readonly memoryFloor: number;
  readonly loreFloor: number;
  readonly memorySpilled: boolean;
  readonly loreSpilled: boolean;
  readonly usedRatio: number;
  readonly coreRatio: number;
  readonly corePlusMemRatio: number;
  readonly corePlusKnowledgeRatio: number;
  readonly knowledgeMemoryRatio: number;
  readonly knowledgeCombinedRatio: number;
  readonly usedPct: number;
}

export function computeContextBudgetBreakdown(
  inspector: PromptInspectorPayload,
): ContextBudgetBreakdown {
  const loreSections: PromptInspectorSection[] = [];
  const memorySections: PromptInspectorSection[] = [];
  const otherSections: PromptInspectorSection[] = [];

  let coreTokens = 0;
  let tailTokens = 0;
  let historyTokens = 0;
  let loreTokens = 0;
  let memoryTokens = 0;
  let lookupSectionTokens = 0;

  for (const sec of inspector.sections) {
    if (sec.id === "reference-dossier") {
      if (sec.included) {
        lookupSectionTokens += sec.tokens;
      }
      continue;
    }
    if (sec.tier === "knowledge") {
      if (isMemorySection(sec)) {
        memorySections.push(sec);
        if (sec.included) {
          memoryTokens += sec.tokens;
        }
      } else {
        loreSections.push(sec);
        if (sec.included) {
          loreTokens += sec.tokens;
        }
      }
    } else {
      otherSections.push(sec);
      if (sec.included) {
        if (sec.tier === "core") {
          coreTokens += sec.tokens;
        } else if (sec.tier === "tail") {
          tailTokens += sec.tokens;
        } else {
          historyTokens += sec.tokens;
        }
      }
    }
  }

  const lookupTokens = inspector.dossierTokens ?? lookupSectionTokens;
  const lookupRefs = inspector.dossierRefs ?? [];
  const lookupRatio = clamp01(lookupTokens / ON_DEMAND_LOOKUP_CAP_TOKENS);

  const budget = Math.max(1, inspector.budgetTokens);
  const knowledgeCap = Math.max(
    1,
    Math.floor(budget * KNOWLEDGE_BUDGET_RATIO),
  );
  const memoryFloor = Math.floor(knowledgeCap * MEMORY_FLOOR_RATIO);
  const loreFloor = Math.max(0, knowledgeCap - memoryFloor);

  const usedRatio = clamp01(inspector.usedTokens / budget);
  const coreRatio = clamp01((coreTokens + tailTokens) / budget);
  const corePlusMemRatio = clamp01(
    (coreTokens + tailTokens + memoryTokens) / budget,
  );
  const corePlusKnowledgeRatio = clamp01(
    (coreTokens + tailTokens + memoryTokens + loreTokens) / budget,
  );

  const knowledgeMemoryRatio = clamp01(memoryTokens / knowledgeCap);
  const knowledgeCombinedRatio = clamp01(
    (memoryTokens + loreTokens) / knowledgeCap,
  );

  return {
    loreSections,
    memorySections,
    otherSections,
    coreTokens,
    tailTokens,
    historyTokens,
    loreTokens,
    memoryTokens,
    lookupTokens,
    lookupRefs,
    lookupRatio,
    knowledgeCap,
    memoryFloor,
    loreFloor,
    memorySpilled: memoryTokens > memoryFloor,
    loreSpilled: loreTokens > loreFloor,
    usedRatio,
    coreRatio,
    corePlusMemRatio,
    corePlusKnowledgeRatio,
    knowledgeMemoryRatio,
    knowledgeCombinedRatio,
    usedPct: Math.round(usedRatio * 100),
  };
}

export interface PreviewSegment {
  readonly id: "static" | "dynamic" | "tail" | "full";
  readonly title: string;
  readonly subtitle: string;
  readonly content: string;
  readonly defaultOpen?: boolean;
}

export function buildPreviewSegments(
  inspector: PromptInspectorPayload,
  profile: AssistantProfile = "rp",
): PreviewSegment[] {
  const hasSplit =
    inspector.staticSystemPrefix !== undefined ||
    inspector.dynamicContext !== undefined ||
    inspector.postHistoryTail !== undefined;

  if (!hasSplit) {
    return [
      {
        id: "full",
        title: "编译后系统提示词",
        subtitle: "完整只读文本",
        content: inspector.compiledSystemPrompt,
        defaultOpen: true,
      },
    ];
  }

  if (profile === "general") {
    const segments: PreviewSegment[] = [
      {
        id: "static",
        title: "静态前缀",
        subtitle: "通用助手基础指令",
        content: inspector.staticSystemPrefix ?? "",
        defaultOpen: true,
      },
      {
        id: "dynamic",
        title: "动态上下文",
        subtitle: "本轮召回的本会话记忆",
        content: inspector.dynamicContext ?? "",
        defaultOpen: false,
      },
    ];
    if ((inspector.postHistoryTail ?? "").trim().length > 0) {
      segments.push({
        id: "tail",
        title: "后置尾部",
        subtitle: "本轮附加指令",
        content: inspector.postHistoryTail ?? "",
        defaultOpen: false,
      });
    }
    return segments;
  }

  if (profile === "character_assistant") {
    return [
      {
        id: "static",
        title: "静态前缀",
        subtitle: "助手主指令、角色设定、扮演人设与常驻世界书",
        content: inspector.staticSystemPrefix ?? "",
        defaultOpen: false,
      },
      {
        id: "dynamic",
        title: "动态上下文",
        subtitle: "本轮召回记忆、动态世界书与前情摘要",
        content: inspector.dynamicContext ?? "",
        defaultOpen: true,
      },
      {
        id: "tail",
        title: "后置尾部",
        subtitle: "历史后置指令（角色助手不注入防抢戏与导演提示）",
        content: inspector.postHistoryTail ?? "",
        defaultOpen: false,
      },
    ];
  }

  return [
    {
      id: "static",
      title: "静态前缀",
      subtitle: "核心主指令、角色设定、扮演人设与常驻世界书",
      content: inspector.staticSystemPrefix ?? "",
      defaultOpen: false,
    },
    {
      id: "dynamic",
      title: "动态上下文",
      subtitle: "本轮召回记忆、动态世界书与前情摘要",
      content: inspector.dynamicContext ?? "",
      defaultOpen: true,
    },
    {
      id: "tail",
      title: "后置尾部",
      subtitle: "历史后置指令、防抢戏边界与单轮导演提示",
      content: inspector.postHistoryTail ?? "",
      defaultOpen: false,
    },
  ];
}
