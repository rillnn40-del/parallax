import { type PresetTopology, type SystemBlock } from "./compiler-core-tail.ts";
import { pushDynamicKnowledgeParts } from "./compiler-knowledge.ts";
import { type LoreBlockRecord, type MemoryBlockRecord, injectAtDepthLoreBlocks } from "./tier2-allocator.ts";
import type { LorebookTriggerReason } from "../lorebooks/evaluator.ts";
import { EXAMPLE_HEADER, type CompiledHistoryMessage } from "./compiler-history.ts";

export interface DynamicLoreAssemblyItem {
  readonly entryId: string;
  readonly bookId?: string;
  readonly position: "before_char" | "after_char";
  readonly triggerReason: LorebookTriggerReason;
  readonly isPinned: boolean;
  readonly hasDynamicMacros: boolean;
  readonly triggerConfigDigest?: string;
  readonly content: string;
  readonly tokens: number;
  readonly cost: number;
}

export interface DynamicLoreAssembly {
  readonly worldKnowledgeIsFirstDynamic: boolean;
  readonly dynamicLoreItems: readonly DynamicLoreAssemblyItem[];
  readonly nonLoreDynamicParts: readonly string[];
  readonly effectiveBudget: number;
  readonly calibrationFactor: number;
  readonly tier2HardCap: number;
  readonly tier2UsedTokens: number;
}

export interface AssembledPromptParts {
  readonly staticSystemPrefix: string;
  readonly dynamicContext: string;
  readonly postHistoryTail: string;
  readonly compiledSystemPrompt: string;
  readonly compiledMessages: CompiledHistoryMessage[];
  readonly dynamicLoreAssembly?: DynamicLoreAssembly;
}

const BARE_CLOSING_XML_BLOCK_RE =
  /^(?:\[世界设定：[^\n]*\]\n)?[ \t]*<\/([A-Za-z][A-Za-z0-9_-]*)>\s*$/;
const TRAILING_OPEN_XML_LINE_RE =
  /(?:^|\n)[ \t]*<([A-Za-z][A-Za-z0-9_-]*)>[ \t]*$/;
const LORE_HEADER_ONLY_RE = /^\[世界设定：[^\n]*\]\s*$/;

/**
 * Collapses adjacent orphaned empty XML wrapper pairs split across constant lorebook
 * entries (e.g. SillyTavern `order=5` ending with `<roles>` followed immediately by
 * `order=29` `</roles>` once dynamic entries move into `dynamicContext`), preserving
 * any surrounding guide text, non-empty wrappers, and cross-turn `staticSystemPrefix`
 * byte-stability (`I-5`).
 */
function appendConstantLoreBlocks(
  target: string[],
  contents: readonly string[],
): void {
  const out: string[] = [];
  for (const content of contents) {
    const closeMatch = BARE_CLOSING_XML_BLOCK_RE.exec(content);
    if (closeMatch && out.length > 0) {
      const prev = out[out.length - 1]!;
      const openMatch = TRAILING_OPEN_XML_LINE_RE.exec(prev);
      if (
        openMatch &&
        openMatch[1]!.toLowerCase() === closeMatch[1]!.toLowerCase()
      ) {
        const stripped = prev
          .slice(0, prev.length - openMatch[0].length)
          .trimEnd();
        if (stripped.length === 0 || LORE_HEADER_ONLY_RE.test(stripped)) {
          out.pop();
        } else {
          out[out.length - 1] = stripped;
        }
        continue;
      }
    }
    out.push(content);
  }
  for (const item of out) {
    target.push(item);
  }
}

function appendCharacterCoreWithConstantLore(
  target: string[],
  coreBlocks: readonly SystemBlock[],
  loreBlocks: readonly LoreBlockRecord[],
  worldKnowledgeEnabled: boolean,
  constantLoreEmitted: boolean,
): boolean {
  if (worldKnowledgeEnabled && !constantLoreEmitted) {
    const beforeCharConstants: string[] = [];
    for (const block of loreBlocks) {
      if (
        block.included &&
        block.isConstant &&
        block.position === "before_char"
      ) {
        beforeCharConstants.push(block.content);
      }
    }
    appendConstantLoreBlocks(target, beforeCharConstants);
  }
  for (const block of coreBlocks) {
    if (
      block.presetIdentifier === "character_core" &&
      block.isStatic &&
      block.included
    ) {
      target.push(block.content);
    }
  }
  if (worldKnowledgeEnabled && !constantLoreEmitted) {
    const afterCharConstants: string[] = [];
    for (const block of loreBlocks) {
      if (
        block.included &&
        block.isConstant &&
        block.position === "after_char"
      ) {
        afterCharConstants.push(block.content);
      }
    }
    appendConstantLoreBlocks(target, afterCharConstants);
    return true;
  }
  return constantLoreEmitted;
}

function appendStandaloneConstantLore(
  target: string[],
  loreBlocks: readonly LoreBlockRecord[],
): void {
  const standaloneConstants: string[] = [];
  for (const block of loreBlocks) {
    if (
      block.included &&
      block.isConstant &&
      (block.position === "before_char" || block.position === "after_char")
    ) {
      standaloneConstants.push(block.content);
    }
  }
  appendConstantLoreBlocks(target, standaloneConstants);
}

export function assemblePromptParts(args: {
  readonly topology: PresetTopology;
  readonly coreBlocks: readonly SystemBlock[];
  readonly tailBlocks: readonly SystemBlock[];
  readonly loreBlocks: readonly LoreBlockRecord[];
  readonly atDepthLoreBlocks: readonly LoreBlockRecord[];
  readonly memorySections: readonly MemoryBlockRecord[];
  readonly baseMessages: readonly CompiledHistoryMessage[];
  readonly includedExampleBlocks: readonly string[];
  readonly summaryBlockText: string;
  readonly objectiveDossierText?: string;
  readonly calibrationFactor: number;
}): AssembledPromptParts {
  const { topology, coreBlocks, tailBlocks, loreBlocks, memorySections } = args;
  const atDepthResult = injectAtDepthLoreBlocks(
    args.baseMessages,
    args.atDepthLoreBlocks,
    args.calibrationFactor,
  );

  const staticParts: string[] = [];
  const dynamicParts: string[] = [];
  let constantLoreEmitted = false;
  let worldDynamicEmitted = false;
  let worldKnowledgeIsFirstDynamic = false;
  const dynamicLoreItems: DynamicLoreAssemblyItem[] = [];
  let dynamicLorePrefixCount = 0;

  for (const identifier of topology.effectivePreIdentifiers) {
    if (identifier === "main_system") {
      const sysBase = coreBlocks.find((b) => b.id === "system-base");
      if (sysBase?.included) {
        staticParts.push(sysBase.content);
      }
      continue;
    }

    if (identifier === "character_core") {
      constantLoreEmitted = appendCharacterCoreWithConstantLore(
        staticParts,
        coreBlocks,
        loreBlocks,
        topology.worldKnowledgeEnabled,
        constantLoreEmitted,
      );
      continue;
    }

    if (identifier === "world_knowledge") {
      if (
        topology.worldKnowledgeEnabled &&
        !topology.charCoreEnabled &&
        !constantLoreEmitted
      ) {
        appendStandaloneConstantLore(staticParts, loreBlocks);
        constantLoreEmitted = true;
      }
      if (topology.worldKnowledgeEnabled && !topology.worldIsPostHistory) {
        if (dynamicParts.length === 0) {
          worldKnowledgeIsFirstDynamic = true;
          for (const pos of ["before_char", "after_char"] as const) {
            for (const block of loreBlocks) {
              if (block.included && !block.isConstant && block.position === pos) {
                dynamicLoreItems.push({
                  entryId: block.rawId,
                  ...(block.bookId !== undefined ? { bookId: block.bookId } : {}),
                  position: pos,
                  triggerReason: block.triggerReason,
                  isPinned: block.isPinned === true || block.triggerReason === "pinned",
                  hasDynamicMacros: block.hasDynamicMacros === true,
                  ...(block.triggerConfigDigest !== undefined
                    ? { triggerConfigDigest: block.triggerConfigDigest }
                    : {}),
                  content: block.content,
                  tokens: block.tokens,
                  cost: block.cost,
                });
              }
            }
          }
          dynamicLorePrefixCount = dynamicLoreItems.length;
        }
        pushDynamicKnowledgeParts(
          dynamicParts,
          loreBlocks,
          memorySections,
          atDepthResult.fallbackDynamic,
          topology.sessionMemory,
        );
        const worldExtra = coreBlocks.find(
          (b) => b.id === "preset-block-world_knowledge",
        );
        if (worldExtra?.included) {
          dynamicParts.push(worldExtra.content);
        }
        worldDynamicEmitted = true;
      }
      continue;
    }

    // Custom pre-history system block
    const customCore = coreBlocks.find(
      (b) => b.presetIdentifier === identifier,
    );
    if (customCore?.included) {
      if (customCore.isStatic) {
        staticParts.push(customCore.content);
      } else {
        dynamicParts.push(customCore.content);
      }
    }
  }

  for (const block of coreBlocks) {
    if (
      block.presetIdentifier === undefined &&
      block.isStatic &&
      block.included
    ) {
      staticParts.push(block.content);
    }
  }

  if (args.objectiveDossierText && args.objectiveDossierText.length > 0) {
    dynamicParts.push(args.objectiveDossierText);
  }

  if (args.includedExampleBlocks.length > 0) {
    dynamicParts.push(
      `${EXAMPLE_HEADER}\n${args.includedExampleBlocks.join("\n\n")}`,
    );
  }

  if (args.summaryBlockText.length > 0) {
    dynamicParts.push(args.summaryBlockText);
  }

  for (const block of coreBlocks) {
    if (
      block.presetIdentifier === undefined &&
      !block.isStatic &&
      block.included
    ) {
      dynamicParts.push(block.content);
    }
  }

  const tailParts: string[] = [...atDepthResult.fallbackTail];
  for (const identifier of topology.effectivePostIdentifiers) {
    if (identifier === "character_core") {
      constantLoreEmitted = appendCharacterCoreWithConstantLore(
        tailParts,
        coreBlocks,
        loreBlocks,
        topology.worldKnowledgeEnabled,
        constantLoreEmitted,
      );
      continue;
    }

    if (identifier === "world_knowledge") {
      if (
        topology.worldKnowledgeEnabled &&
        !topology.charCoreEnabled &&
        !constantLoreEmitted
      ) {
        appendStandaloneConstantLore(tailParts, loreBlocks);
        constantLoreEmitted = true;
      }
      if (topology.worldKnowledgeEnabled && !worldDynamicEmitted) {
        pushDynamicKnowledgeParts(
          tailParts,
          loreBlocks,
          memorySections,
          atDepthResult.fallbackDynamic,
          topology.sessionMemory,
        );
        const worldExtra = tailBlocks.find(
          (b) => b.id === "preset-block-world_knowledge",
        );
        if (worldExtra?.included) {
          tailParts.push(worldExtra.content);
        }
        worldDynamicEmitted = true;
      }
      continue;
    }

    for (const block of tailBlocks) {
      if (block.presetIdentifier === identifier && block.included) {
        tailParts.push(block.content);
      }
    }
  }

  const staticSystemPrefix = staticParts.join("\n\n");
  const dynamicContext = dynamicParts.join("\n\n");
  const postHistoryTail = tailParts.join("\n\n");
  const compiledSystemPrompt = [
    staticSystemPrefix,
    dynamicContext,
    postHistoryTail,
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");

  return {
    staticSystemPrefix,
    dynamicContext,
    postHistoryTail,
    compiledSystemPrompt,
    compiledMessages: atDepthResult.messages,
    dynamicLoreAssembly: {
      worldKnowledgeIsFirstDynamic,
      dynamicLoreItems,
      nonLoreDynamicParts: worldKnowledgeIsFirstDynamic
        ? dynamicParts.slice(dynamicLorePrefixCount)
        : dynamicParts,
      effectiveBudget: 0,
      calibrationFactor: args.calibrationFactor,
      tier2HardCap: 0,
      tier2UsedTokens: 0,
    },
  };
}
