import type { LorebookEntryDto } from "@parallax/shared";
import { expandMacros } from "./macros.ts";
import { formatLoreSnippet, LORE_SEPARATOR_OVERHEAD_TOKENS } from "./tier2-allocator.ts";
import { estimateTokens } from "./token-budget.ts";

export function estimateLoreTokens(
  entry: Pick<LorebookEntryDto, "name" | "keys" | "id" | "content">,
  charName: string, userName: string, seedPrefix: string, calibrationFactor = 1,
) {
  const seed = `${seedPrefix}:lore:${entry.id}`;
  const title = entry.name.trim() || entry.keys[0]?.trim() || entry.id;
  const formatted = formatLoreSnippet(
    expandMacros(title, { charName, userName, seed: `${seed}:name` }),
    expandMacros(entry.content.trim(), { charName, userName, seed: `${seed}:body` }),
  );
  return formatted ? estimateTokens(formatted, calibrationFactor) + LORE_SEPARATOR_OVERHEAD_TOKENS : 0;
}
