import { WORKSPACE_LIMITS } from "@parallax/shared";

export interface UnifiedDiffResult {
  readonly diffText: string;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly truncated: boolean;
}

type DiffOp = { readonly kind: " " | "+" | "-"; readonly line: string };

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines.at(-1) === "") {
    lines.pop();
  }
  return lines;
}

/**
 * Computes line-level diff operations using bounded LCS DP.
 * Falls back cleanly to prefix/suffix trimming + hunk replacement when
 * inputs are very large so diff generation always stays O(1) memory-bounded.
 */
function computeLineOps(before: readonly string[], after: readonly string[]): DiffOp[] {
  let prefix = 0;
  const minLen = Math.min(before.length, after.length);
  while (prefix < minLen && before[prefix] === after[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ kind: " ", line: before[i]! });
  }

  const midBefore = before.slice(prefix, before.length - suffix);
  const midAfter = after.slice(prefix, after.length - suffix);

  const MAX_DP_CELLS = 250_000;
  if (midBefore.length * midAfter.length <= MAX_DP_CELLS) {
    const m = midBefore.length;
    const n = midAfter.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    for (let i = m - 1; i >= 0; i -= 1) {
      const rowOffset = i * (n + 1);
      const nextRowOffset = (i + 1) * (n + 1);
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midBefore[i] === midAfter[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
        } else {
          const down = dp[nextRowOffset + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midBefore[i] === midAfter[j]) {
        ops.push({ kind: " ", line: midBefore[i]! });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * (n + 1) + j]! >= dp[i * (n + 1) + j + 1]!) {
        ops.push({ kind: "-", line: midBefore[i]! });
        i += 1;
      } else {
        ops.push({ kind: "+", line: midAfter[j]! });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ kind: "-", line: midBefore[i]! });
      i += 1;
    }
    while (j < n) {
      ops.push({ kind: "+", line: midAfter[j]! });
      j += 1;
    }
  } else {
    for (const line of midBefore) ops.push({ kind: "-", line });
    for (const line of midAfter) ops.push({ kind: "+", line });
  }

  for (let i = before.length - suffix; i < before.length; i += 1) {
    ops.push({ kind: " ", line: before[i]! });
  }
  return ops;
}

function truncateUtf8(input: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(input, "utf8") <= maxBytes) {
    return { text: input, truncated: false };
  }
  const marker = "\n…（差异已按安全长度上限截断）";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(marker, "utf8"));
  let end = 0;
  let bytes = 0;
  for (const ch of input) {
    const b = Buffer.byteLength(ch, "utf8");
    if (bytes + b > budget) break;
    bytes += b;
    end += ch.length;
  }
  return { text: input.slice(0, end) + marker, truncated: true };
}

export function buildUnifiedDiff(
  beforeText: string | null,
  afterText: string,
  relativePath: string,
  options?: {
    readonly contextLines?: number;
    readonly maxLines?: number;
    readonly maxBytes?: number;
  },
): UnifiedDiffResult {
  const contextLines = options?.contextLines ?? 3;
  const maxLines = options?.maxLines ?? WORKSPACE_LIMITS.maxDiffLines;
  const maxBytes = options?.maxBytes ?? WORKSPACE_LIMITS.maxDiffBytes;

  const before = beforeText === null ? [] : splitLines(beforeText);
  const after = splitLines(afterText);
  const ops = computeLineOps(before, after);

  let addedLines = 0;
  let removedLines = 0;
  const changedIndices: number[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i]!;
    if (op.kind === "+") {
      addedLines += 1;
      changedIndices.push(i);
    } else if (op.kind === "-") {
      removedLines += 1;
      changedIndices.push(i);
    }
  }

  const header = [
    `--- ${beforeText === null ? "/dev/null" : `a/${relativePath}`}`,
    `+++ b/${relativePath}`,
  ];

  if (changedIndices.length === 0) {
    return {
      diffText: `${header.join("\n")}\n（内容无实质变更）`,
      addedLines: 0,
      removedLines: 0,
      truncated: false,
    };
  }

  // Group changed op indices into unified hunks with +/- contextLines.
  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const last = hunks.at(-1);
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  // Precompute 1-based line numbers before each op.
  const oldLineAt = new Int32Array(ops.length + 1);
  const newLineAt = new Int32Array(ops.length + 1);
  let oldCur = 1;
  let newCur = 1;
  for (let i = 0; i < ops.length; i += 1) {
    oldLineAt[i] = oldCur;
    newLineAt[i] = newCur;
    if (ops[i]!.kind !== "+") oldCur += 1;
    if (ops[i]!.kind !== "-") newCur += 1;
  }
  oldLineAt[ops.length] = oldCur;
  newLineAt[ops.length] = newCur;

  const outLines: string[] = [...header];
  let truncatedByLines = false;
  for (const hunk of hunks) {
    let oldCount = 0;
    let newCount = 0;
    for (let i = hunk.start; i <= hunk.end; i += 1) {
      if (ops[i]!.kind !== "+") oldCount += 1;
      if (ops[i]!.kind !== "-") newCount += 1;
    }
    const oldStart = oldCount === 0 ? Math.max(0, oldLineAt[hunk.start]! - 1) : oldLineAt[hunk.start]!;
    const newStart = newCount === 0 ? Math.max(0, newLineAt[hunk.start]! - 1) : newLineAt[hunk.start]!;
    outLines.push(`@@ -${String(oldStart)},${String(oldCount)} +${String(newStart)},${String(newCount)} @@`);
    for (let i = hunk.start; i <= hunk.end; i += 1) {
      if (outLines.length >= maxLines) {
        truncatedByLines = true;
        break;
      }
      const op = ops[i]!;
      outLines.push(`${op.kind}${op.line}`);
    }
    if (truncatedByLines) break;
  }

  if (truncatedByLines) {
    outLines.push("…（差异行数超过上限，已截断预览）");
  }

  const byteBounded = truncateUtf8(outLines.join("\n"), maxBytes);
  return {
    diffText: byteBounded.text,
    addedLines,
    removedLines,
    truncated: truncatedByLines || byteBounded.truncated,
  };
}
