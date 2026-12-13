import type { AssistantProfile, SessionSummaryDto } from "@parallax/shared";

/**
 * Synthetic group key for neutral general-assistant sessions in the sidebar
 * and collapse preferences so the server's hidden neutral `character_id` is
 * never treated as a character asset.
 */
export const GENERAL_GROUP_KEY = "__profile_general__";

export const GENERAL_ASSISTANT_DISPLAY_NAME = "通用助手";
export const GENERAL_USER_DISPLAY_NAME = "你";

export interface AssistantProfileMeta {
  readonly value: AssistantProfile;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly newChatHint: string;
}

export const ASSISTANT_PROFILE_OPTIONS: readonly AssistantProfileMeta[] = [
  {
    value: "rp",
    label: "沉浸式 RP",
    shortLabel: "沉浸式 RP",
    description: "沿用角色设定、世界书、长期记忆与叙事演绎",
    newChatHint: "选择一位角色与开场白直接进入阅读与演绎",
  },
  {
    value: "character_assistant",
    label: "角色助手",
    shortLabel: "角色助手",
    description: "保留角色人格、人设与可见知识，专注协作处理任务",
    newChatHint:
      "复用角色人格、人设与可见知识；不使用全局叙事预设、导演备注或强制叙事尾注",
  },
  {
    value: "general",
    label: "通用助手",
    shortLabel: "通用助手",
    description: "无需选卡与人设，直接进入干净的通用对话",
    newChatHint:
      "不加载角色卡、开场白、扮演人设或世界书；长期记忆默认关闭，可在对话参数中按会话开启",
  },
] as const;

export const ASSISTANT_PROFILE_META: Readonly<
  Record<AssistantProfile, AssistantProfileMeta>
> = {
  rp: ASSISTANT_PROFILE_OPTIONS[0]!,
  character_assistant: ASSISTANT_PROFILE_OPTIONS[1]!,
  general: ASSISTANT_PROFILE_OPTIONS[2]!,
};

/** Legacy snapshots and pre-0014 exports omit `assistantProfile` and resolve to `"rp"`. */
export function resolveSessionProfile(
  session: Pick<SessionSummaryDto, "assistantProfile"> | null | undefined,
): AssistantProfile {
  return session?.assistantProfile ?? "rp";
}

export function isGeneralSession(
  session: Pick<SessionSummaryDto, "assistantProfile"> | null | undefined,
): boolean {
  return resolveSessionProfile(session) === "general";
}

export function isCharacterAssistantSession(
  session: Pick<SessionSummaryDto, "assistantProfile"> | null | undefined,
): boolean {
  return resolveSessionProfile(session) === "character_assistant";
}

export function getSessionGroupKey(
  session: Pick<SessionSummaryDto, "characterId" | "assistantProfile">,
): string {
  return isGeneralSession(session) ? GENERAL_GROUP_KEY : session.characterId;
}

export function getAssistantProfileLabel(profile: AssistantProfile): string {
  return ASSISTANT_PROFILE_META[profile].label;
}
