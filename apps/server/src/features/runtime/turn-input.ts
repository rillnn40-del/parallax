import type { AgentContext, AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model, SystemMessage, UserMessage } from "@earendil-works/pi-ai";
import {
  type ArchivistDiag,
  type CharacterDto,
  type MessageNodeDto,
  type RetrievedTraceItem,
  type SessionDetailDto,
  type SseFrame,
  type UserPersonaDto,
  expandNameMacros,
} from "@parallax/shared";
import type { StaticRetrievalContext } from "./tool-retrieval.ts";
import { compilePrompt } from "../prompts/compiler.ts";
import type {
  LoreHistoryReuseOverride,
  LoreHistoryReusePlan,
} from "../prompts/lore-history-reuse.ts";
import { estimateTokens } from "../prompts/token-budget.ts";
import { CONTINUE_DIRECTIVE_MARKER, IMPERSONATE_DIRECTIVE_MARKER } from "./faux-stream.ts";
import { stripThinkTags } from "./think-splitter.ts";
import { expandHistoryWithNativeToolExchanges, type HistoricalToolResultMeta } from "./tool-history.ts";

const MESSAGE_OVERHEAD_TOKENS = 4;

export type TurnMode = "turn" | "swipe" | "continue" | "impersonate";

export interface CompiledTurnPrompt {
  readonly imageBudget?: number;
  /** In-process only. The declaration set must match the pre-await prompt snapshot. */
  readonly retrievalContext?: StaticRetrievalContext | null;
  readonly systemPrompt: string;
  readonly staticSystemPrefix?: string;
  readonly dynamicContext?: string;
  readonly postHistoryTail?: string;
  readonly history: ReadonlyArray<{
    readonly role: "user" | "assistant";
    readonly content: string;
    readonly sourceNodeIds?: readonly string[];
  }>;
  readonly historySourceNodeIds?: ReadonlyArray<readonly string[]>;
  readonly loreHistoryReuse?: LoreHistoryReuseOverride;
  readonly loreReusePlan?: LoreHistoryReusePlan;
  readonly outOfWindowNodeIds?: readonly string[];
  readonly injectedLoreIds?: readonly string[];
  readonly injectedMemoryIds?: readonly string[];
  readonly estimatedPromptTokens?: number;
  readonly rawEstimatedPromptTokens?: number;
  readonly retrievedTrace?: readonly RetrievedTraceItem[];
  readonly archivistDiag?: ArchivistDiag;
}

export type PromptCompilerFn = (args: {
  readonly session: SessionDetailDto["session"];
  readonly character: CharacterDto;
  readonly persona: UserPersonaDto | null;
  readonly ancestry: readonly MessageNodeDto[];
  readonly directorsNote?: string;
  readonly sceneBrief?: string;
  readonly staticSkillsBlock?: string;
  readonly explicitSkillsBlock?: string;
  readonly attachedDocumentsBlock?: string;
  readonly mode: TurnMode;
  readonly draftHint?: string;
  readonly targetModelId?: string;
  readonly modelContextWindow?: number;
  readonly emit?: (frame: SseFrame) => void;
  readonly signal?: AbortSignal;
}) => CompiledTurnPrompt | Promise<CompiledTurnPrompt>;

function coalesceHistory(
  entries: ReadonlyArray<{ readonly role: "user" | "assistant"; readonly content: string }>,
): Array<{ role: "user" | "assistant"; content: string }> {
  const coalesced: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const entry of entries) {
    const trimmed = entry.content.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const previous = coalesced.at(-1);
    if (previous && previous.role === entry.role) {
      previous.content = `${previous.content}\n\n${trimmed}`;
    } else {
      coalesced.push({ role: entry.role, content: trimmed });
    }
  }
  return coalesced;
}

function appendUserDirective(
  history: Array<{ role: "user" | "assistant"; content: string }>,
  directive: string,
): void {
  const previous = history.at(-1);
  if (previous && previous.role === "user") {
    previous.content = `${previous.content}\n\n${directive}`;
  } else {
    history.push({ role: "user", content: directive });
  }
}

export const defaultPromptCompiler: PromptCompilerFn = (args) => {
  if (args.session.assistantProfile && args.session.assistantProfile !== "rp") {
    return compilePrompt(args).compiled;
  }
  return compileLegacyPrompt(args);
};

const compileLegacyPrompt: PromptCompilerFn = ({
  session,
  character,
  persona,
  ancestry,
  directorsNote,
  sceneBrief,
  attachedDocumentsBlock,
  mode,
  draftHint,
}) => {
  const charName = character.name.trim() || "Assistant";
  const userName = persona?.name.trim() || "User";
  const expand = (text: string) => expandNameMacros(text, charName, userName);

  const systemParts: string[] = [];
  if (character.systemPrompt.trim()) {
    systemParts.push(expand(character.systemPrompt.trim()));
  } else {
    systemParts.push(
      `You are roleplaying as ${charName}. Stay strictly in character and write vivid, immersive narrative prose in the language used by ${userName}.`,
    );
  }

  if (character.description.trim()) {
    systemParts.push(`# Character: ${charName}\n${expand(character.description.trim())}`);
  }
  if (character.personality.trim()) {
    systemParts.push(`# Personality\n${expand(character.personality.trim())}`);
  }
  if (character.scenario.trim()) {
    systemParts.push(`# Scenario\n${expand(character.scenario.trim())}`);
  }
  if (persona && (persona.name.trim() || persona.description.trim())) {
    const personaBody = persona.description.trim()
      ? `${userName}: ${expand(persona.description.trim())}`
      : userName;
    systemParts.push(`# User Persona\n${personaBody}`);
  }
  if (character.mesExample.trim()) {
    systemParts.push(`# Example Dialogue\n${expand(character.mesExample.trim())}`);
  }

  // Fold any explicit system nodes from ancestry into the system prompt
  for (const node of ancestry) {
    if (node.role === "system") {
      const cleaned = stripThinkTags(node.content);
      if (cleaned.length > 0) {
        systemParts.push(expand(cleaned));
      }
    }
  }

  if (character.postHistoryInstructions.trim()) {
    systemParts.push(expand(character.postHistoryInstructions.trim()));
  }

  if (session.samplingParams.antiGodmodding !== false && mode !== "impersonate") {
    systemParts.push(
      `Do not speak, decide actions, or narrate internal thoughts for ${userName}; only control ${charName} and the surrounding environment.`,
    );
  }

  const effectiveSceneBrief = sceneBrief?.trim() ?? "";
  if (effectiveSceneBrief.length > 0) {
    systemParts.push(`<scene_brief>\n${expand(effectiveSceneBrief)}\n</scene_brief>`);
  }

  const effectiveDirectorsNote =
    directorsNote?.trim() || session.samplingParams.directorsNote?.trim() || "";
  if (effectiveDirectorsNote.length > 0) {
    systemParts.push(`# Director's Note\n${expand(effectiveDirectorsNote)}`);
  }
  const effectiveDocsBlock = attachedDocumentsBlock?.trim() ?? "";
  if (effectiveDocsBlock.length > 0) {
    systemParts.push(effectiveDocsBlock);
  }

  // Strip 100% of <think> blocks from prior assistant turns (never strip user messages)
  const rawHistory: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const node of ancestry) {
    if (node.role === "user" || node.role === "assistant") {
      const cleaned =
        node.role === "assistant"
          ? stripThinkTags(node.content)
          : node.content.trim() ||
            (node.documents?.length
              ? `【附加文档：${node.documents.map((doc) => doc.filename).join("、")}】`
              : "");
      if (cleaned.length > 0) {
        rawHistory.push({ role: node.role, content: expand(cleaned) });
      }
    }
  }

  const history = coalesceHistory(rawHistory);

  if (mode === "continue") {
    // Guarantee zero consecutive assistant -> assistant messages by appending
    // a synthetic user continuation directive as the final message.
    appendUserDirective(
      history,
      `${CONTINUE_DIRECTIVE_MARKER}\n请紧接上一条回复末尾自然续写，保持相同视角与节奏，不要重复已有句子。`,
    );
  } else if (mode === "impersonate") {
    const hintSuffix = draftHint?.trim()
      ? `\n补充方向：${draftHint.trim()}`
      : "";
    appendUserDirective(
      history,
      `${IMPERSONATE_DIRECTIVE_MARKER}\n请以「${userName}」的第一人称视角起草下一条回复草稿，自然承接当前剧情，不要替「${charName}」行动。${hintSuffix}`,
    );
  } else if (history.length === 0 || history.at(-1)?.role !== "user") {
    appendUserDirective(
      history,
      `请以「${charName}」的身份开启或继续当前场景。`,
    );
  }

  const systemPrompt = systemParts.join("\n\n");
  const rawEstimatedPromptTokens =
    estimateTokens(systemPrompt, 1.0) +
    history.reduce(
      (sum, item) =>
        sum + estimateTokens(item.content, 1.0) + MESSAGE_OVERHEAD_TOKENS,
      0,
    );

  return {
    systemPrompt,
    history,
    estimatedPromptTokens: rawEstimatedPromptTokens,
    rawEstimatedPromptTokens,
  };
};

function createEmptyUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/**
 * Converts a `CompiledTurnPrompt` into `pi-agent-core` `AgentContext` + trigger prompt.
 *
 * When split Prompt Cache fields (`staticSystemPrefix` / `dynamicContext` /
 * `postHistoryTail`) are provided, emits strictly ONE leading `SystemMessage`
 * carrying only `staticSystemPrefix` (byte-stable across turns and immune to
 * `pi-ai`'s `collapseSystemMessages` across OpenAI, Anthropic, and Google),
 * preserves prior history messages verbatim for prefix caching, and appends
 * `dynamicContext` (`<context_reference>`) and `postHistoryTail`
 * (`<post_history_directives>`) after the final user message text so the
 * cross-turn shared prefix extends through the previous turn's verbatim user
 * prose instead of diverging at offset 0.
 */
export function buildAgentInput(
  compiled: CompiledTurnPrompt,
  model: Model<Api>,
  tools: AgentTool<any>[] | undefined,
): { readonly context: AgentContext; readonly prompts: AgentMessage[] } {
  const now = Date.now();
  const initialMessages: AgentMessage[] = [];

  const usesCacheStableSplit =
    compiled.staticSystemPrefix !== undefined ||
    compiled.dynamicContext !== undefined ||
    compiled.postHistoryTail !== undefined;

  const leadingSystemText = usesCacheStableSplit
    ? (compiled.staticSystemPrefix ?? "").trim()
    : compiled.systemPrompt.trim();

  if (leadingSystemText.length > 0) {
    const systemMessage: SystemMessage = {
      role: "system",
      content: leadingSystemText,
      timestamp: now,
    };
    initialMessages.push(systemMessage);
  }

  const normalizedHistory = [...compiled.history];
  if (normalizedHistory.length === 0) {
    normalizedHistory.push({ role: "user", content: "继续当前对话。" });
  } else if (normalizedHistory.at(-1)?.role !== "user") {
    normalizedHistory.push({ role: "user", content: "请继续回应。" });
  }

  const lastEntry = normalizedHistory.pop()!;
  const loreReuse = compiled.loreHistoryReuse;
  for (let idx = 0; idx < normalizedHistory.length; idx += 1) {
    const entry = normalizedHistory[idx]!;
    if (entry.role === "user") {
      const userMsg: UserMessage = {
        role: "user",
        content: loreReuse?.historyOverrides.get(idx) ?? entry.content,
        timestamp: now,
      };
      initialMessages.push(userMsg);
    } else {
      const assistantMsg: AssistantMessage = {
        role: "assistant",
        content: [{ type: "text", text: entry.content }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: createEmptyUsage(),
        stopReason: "stop",
        timestamp: now,
      };
      initialMessages.push(assistantMsg);
    }
  }

  let triggerContent = lastEntry.content;
  if (loreReuse) {
    triggerContent = loreReuse.triggerContent;
  } else if (usesCacheStableSplit) {
    const dynamicText = (compiled.dynamicContext ?? "").trim();
    const tailText = (compiled.postHistoryTail ?? "").trim();
    const parts: string[] = [lastEntry.content];
    if (dynamicText.length > 0) {
      parts.push(`<context_reference>\n${dynamicText}\n</context_reference>`);
    }
    if (tailText.length > 0) {
      parts.push(
        `<post_history_directives>\n${tailText}\n</post_history_directives>`,
      );
    }
    triggerContent = parts.join("\n\n");
  }

  const triggerPrompt: UserMessage = {
    role: "user",
    content: triggerContent,
    timestamp: now,
  };

  return {
    context: {
      messages: initialMessages,
      tools,
    },
    prompts: [triggerPrompt],
  };
}

/** Restore native exchanges in prior history only; never replay the trigger prompt. */
export function buildAttemptInput(
  compiled: CompiledTurnPrompt,
  model: Model<Api>,
  tools: AgentTool<any>[] | undefined,
  ancestry: readonly MessageNodeDto[] | undefined,
) {
  const { context, prompts } = buildAgentInput(compiled, model, tools);
  if (!ancestry?.some((node) => (node.metadata.toolExchanges?.length ?? 0) > 0)) {
    return { context, prompts, toolResultMeta: new Map<string, HistoricalToolResultMeta>() };
  }
  const endsWithUser =
    compiled.history.length > 0 &&
    compiled.history.at(-1)?.role === "user";
  const priorHistory = (
    endsWithUser
      ? compiled.history.slice(0, -1)
      : compiled.history
  ).map((entry, idx) => ({
    role: entry.role,
    content: entry.content,
    sourceNodeIds:
      entry.sourceNodeIds ?? compiled.historySourceNodeIds?.[idx],
  }));
  const expanded = expandHistoryWithNativeToolExchanges({
    history: priorHistory,
    ancestry,
    currentModel: model,
    declaredNames: new Set((tools ?? []).map((tool) => tool.name)),
  });
  const leadingSystem = context.messages[0]?.role === "system" ? [context.messages[0]] : [];
  return {
    context: { ...context, messages: [...leadingSystem, ...expanded.messages] },
    prompts,
    toolResultMeta: expanded.toolResultMeta,
  };
}
