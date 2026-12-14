import type { ReactNode } from "react";

export function splitHighlightedText(
  text: string,
  needle: string,
  counter: { count: number },
  activeIndex: number,
): ReactNode {
  if (!needle || text.length === 0) {
    return text;
  }
  // Match a literal on the original string: lowercasing can change UTF-16 offsets.
  const literal = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(new RegExp(literal, "giu"))) {
    const pos = match.index;
    if (pos > cursor) {
      parts.push(text.slice(cursor, pos));
    }
    const matchIndex = counter.count;
    counter.count += 1;
    const isActive = matchIndex === activeIndex;
    parts.push(
      <mark
        key={`m-${String(matchIndex)}`}
        data-doc-find-idx={matchIndex}
        data-active-match={isActive ? "true" : undefined}
        className={
          isActive
            ? "rounded-[2px] bg-[var(--oa-gold)] px-0.5 text-[var(--oa-canvas)]"
            : "rounded-[2px] bg-[var(--oa-gold-soft)] px-0.5 text-[var(--oa-gold)]"
        }
      >
        {match[0]}
      </mark>,
    );
    cursor = pos + match[0].length;
  }
  if (!cursor) return text;
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts;
}
