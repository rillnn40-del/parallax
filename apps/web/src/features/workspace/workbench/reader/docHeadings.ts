export interface DocHeadingItem {
  readonly id: string;
  readonly level: 1 | 2 | 3 | 4;
  readonly text: string;
}

const FENCE_RE = /^\s*(?:```|~~~)/;
const ATX_HEADING_RE = /^\s*(#{1,4})\s+(.+?)\s*#*\s*$/;

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~]/g, "")
    .trim();
}

/**
 * Deterministically extracts h1–h4 Markdown headings outside fenced code blocks,
 * using the same sequential `doc-h-{index}` ID scheme as `rehypeAssignHeadingIds`.
 */
export function extractMarkdownHeadings(
  markdown: string,
): readonly DocHeadingItem[] {
  const lines = markdown.split(/\r?\n/);
  const headings: DocHeadingItem[] = [];
  let inFence = false;

  for (const line of lines) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    const match = ATX_HEADING_RE.exec(line);
    if (!match) {
      continue;
    }
    const hashes = match[1];
    const rawText = match[2];
    if (!hashes || !rawText) {
      continue;
    }
    const cleanText = stripInlineMarkdown(rawText);
    if (cleanText.length === 0) {
      continue;
    }
    headings.push({
      id: `doc-h-${String(headings.length)}`,
      level: hashes.length as 1 | 2 | 3 | 4,
      text: cleanText,
    });
  }

  return headings;
}

export function formatPrettyJsonText(raw: string): {
  readonly formatted: string;
  readonly valid: boolean;
} {
  try {
    const parsed: unknown = JSON.parse(raw);
    return {
      formatted: JSON.stringify(parsed, null, 2),
      valid: true,
    };
  } catch {
    return {
      formatted: raw,
      valid: false,
    };
  }
}

export function wrapJsonAsMarkdownFence(jsonText: string): string {
  // Choose a fence longer than any consecutive backticks inside the text.
  const backtickRuns = jsonText.match(/`+/g);
  const longest = backtickRuns
    ? Math.max(...backtickRuns.map((run) => run.length))
    : 0;
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}json\n${jsonText}\n${fence}`;
}
