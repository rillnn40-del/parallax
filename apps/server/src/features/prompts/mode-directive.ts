import type { AssistantProfile } from "@parallax/shared";
import {
  CONTINUE_DIRECTIVE_MARKER,
  IMPERSONATE_DIRECTIVE_MARKER,
} from "../runtime/faux-stream.ts";
import { MESSAGE_OVERHEAD_TOKENS, type MacroExpander } from "./compiler-core-tail.ts";
import { estimateTokens } from "./token-budget.ts";

export function assistantInstructions(profile: AssistantProfile, charName: string): string | undefined {
  if (profile === "rp") return undefined;
  const identity = profile === "general"
    ? "You are a general-purpose assistant. Answer the user's request directly in their language."
    : `You are ${charName}, a helpful assistant. Keep your personality and knowledge boundaries while explaining tasks clearly.`;
  return `${identity} Explain limitations and failures honestly. Report only verified results; never invent real-world actions or outcomes.`;
}

export function buildModeDirective(args: {
  readonly profile: AssistantProfile;
  readonly mode: "turn" | "swipe" | "continue" | "impersonate";
  readonly draftHint?: string;
  readonly charName: string;
  readonly userName: string;
  readonly expand: MacroExpander;
  readonly calibrationFactor: number;
}): { readonly modeDirective: string | null; readonly modeDirectiveCost: number } {
  let modeDirective: string | null = null;
  if (args.mode === "continue") {
    modeDirective = args.profile !== "rp"
      ? `${CONTINUE_DIRECTIVE_MARKER}\n请继续上一次回答，不重复已给出的内容。`
      : `${CONTINUE_DIRECTIVE_MARKER}\n请紧接上一条回复末尾自然续写，保持相同视角与节奏，不要重复已有句子。`;
  } else if (args.mode === "impersonate") {
    const hintSuffix = args.draftHint?.trim()
      ? `\n补充方向：${args.expand(args.draftHint.trim(), "draft-hint")}`
      : "";
    modeDirective = args.profile !== "rp"
      ? `${IMPERSONATE_DIRECTIVE_MARKER}\n请为用户起草下一条消息，只输出草稿。${hintSuffix}`
      : `${IMPERSONATE_DIRECTIVE_MARKER}\n请以「${args.userName}」的第一人称视角起草下一条回复草稿，自然承接当前剧情，不要替「${args.charName}」行动。${hintSuffix}`;
  }
  const modeDirectiveCost = modeDirective
    ? estimateTokens(modeDirective, args.calibrationFactor) +
      MESSAGE_OVERHEAD_TOKENS
    : 0;
  return { modeDirective, modeDirectiveCost };
}
