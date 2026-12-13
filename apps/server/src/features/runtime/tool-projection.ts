import type { ArchivistToolResultWithStructured } from "./archivist-tools.ts";

export function formatFullReadEntryText(
  result: ArchivistToolResultWithStructured,
  codeByEntryId?: ReadonlyMap<string, string>,
): string {
  const structured = result.structuredContent;
  if (!structured || structured.kind !== "read_entry") {
    return result.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n");
  }
  if (structured.entryKind === "lorebook") {
    if (!structured.found || !structured.entry) {
      return `未找到可读取的世界书条目：${structured.id}`;
    }
    const entry = structured.entry;
    const displayId = codeByEntryId?.get(entry.id) ?? entry.id;
    const totalChars = entry.totalChars ?? Array.from(entry.content).length;
    const sliceStart = entry.sliceStart ?? 0;
    const sliceEnd = entry.sliceEnd ?? totalChars;
    const header = `# ${entry.title} (${displayId})`;
    if (sliceStart === 0 && !entry.truncated) {
      return `${header}\n${entry.content}`;
    }
    const suffix =
      entry.content.length === 0
        ? `[正文提示：偏移 ${String(sliceStart)} 已超出条目末尾（共 ${String(totalChars)} 字）]`
        : `[正文片段：第 ${String(sliceStart + 1)}–${String(sliceEnd)} 字 / 共 ${String(totalChars)} 字${entry.nextCharOffset !== null && entry.nextCharOffset !== undefined ? `；如需续读后文，请调用 read_entry(kind="lorebook", id="${displayId}", charOffset=${String(entry.nextCharOffset)})` : "（已至末尾）"}]`;
    return entry.content.length === 0
      ? `${header}\n${suffix}`
      : `${header}\n${entry.content}\n\n${suffix}`;
  }
  return structured.turns
    .map((turn) => {
      const roleLabel = turn.role === "user" ? "玩家" : "角色";
      return `[第 ${String(turn.turnIndex)} 条 · ${roleLabel} · ${turn.nodeId}]\n${turn.content}`;
    })
    .join("\n\n");
}

export function formatEnrichedSearchText(
  loreLines: readonly string[],
  baseResults: ReadonlyArray<ArchivistToolResultWithStructured | null>,
): string {
  const sections: string[] = [];
  if (loreLines.length > 0) {
    sections.push(...loreLines);
  }
  for (const baseResult of baseResults) {
    if (!baseResult || baseResult.structuredContent?.kind !== "search_archive") {
      continue;
    }
    const { memoryHits, pastTurnHits } = baseResult.structuredContent;
    for (const mem of memoryHits) {
      sections.push(
        `- [memory:${mem.epistemicType}] ${mem.id} — ${mem.content}`,
      );
    }
    for (const turn of pastTurnHits) {
      const who = turn.role === "user" ? "玩家" : "角色";
      sections.push(
        `- [past_turn] ${turn.nodeId} | 第${String(turn.turnIndex)}条·${who} — ${turn.snippet120}`,
      );
    }
  }
  return sections.length > 0
    ? sections.join("\n")
    : "未找到与该查询匹配的相关条目。";
}
