import {
  MAX_BINDING_MESSAGES,
  MAX_BINDING_PAIRS,
  type MessageNodeDto,
  type ResolveToolBindingsInput,
  type ToolResultBindings,
} from "@parallax/shared";

export type ToolResultBinding = ToolResultBindings["bindings"][number];
export type ToolBindingRequestMessage =
  ResolveToolBindingsInput["messages"][number];

/**
 * Matches both bare `[[ref:N]]` and anchored `[[ref:N|自然名称]]` inline markers.
 * Must stay aligned with `apps/server/src/features/tools/branch-references.ts`.
 */
export const INLINE_REF_MARKER_RE =
  /\[\[ref:([1-9]\d{0,15})(?:\|([^[\]\r\n]+))?\]\]/g;

export const MAX_INLINE_REF_ANCHOR_CHARS = 24;

/**
 * Sanitizes untrusted model-authored anchor text as plain text only:
 * removes control, format (e.g. BiDi override), and lone surrogate code units,
 * collapses whitespace, and truncates safely by Unicode code point.
 */
export function sanitizeRefAnchor(raw: string): string {
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) {
    return "";
  }
  const chars = Array.from(cleaned);
  if (chars.length <= MAX_INLINE_REF_ANCHOR_CHARS) {
    return cleaned;
  }
  return `${chars.slice(0, MAX_INLINE_REF_ANCHOR_CHARS - 1).join("").trimEnd()}…`;
}

/**
 * Returns true when `source[index]` is preceded by an odd number of backslashes.
 */
export function isEscapedAt(source: string, index: number): boolean {
  let before = index;
  while (before > 0 && source[before - 1] === "\\") {
    before -= 1;
  }
  return (index - before) % 2 === 1;
}

export interface ExtractedBindingPlan {
  readonly messages: readonly ToolBindingRequestMessage[];
  readonly fingerprint: string;
}

const EMPTY_MESSAGES: readonly ToolBindingRequestMessage[] = [];

/**
 * Extracts committed assistant messages containing `[[ref:` markers along the
 * active ancestry for batched `POST /tool-results/bindings` verification.
 * User messages and messages without markers are skipped (pure RP = 0 requests).
 */
export function extractBindingRequests(
  sessionId: string | null,
  ancestry: readonly MessageNodeDto[] | undefined,
  activeLeafId?: string | null,
): ExtractedBindingPlan {
  if (!sessionId || !ancestry || ancestry.length === 0) {
    return { messages: EMPTY_MESSAGES, fingerprint: "" };
  }

  const messages: ToolBindingRequestMessage[] = [];
  const parts: string[] = [activeLeafId ?? ""];

  for (const node of ancestry) {
    if (
      node.role !== "assistant" ||
      node.sessionId !== sessionId ||
      !node.content.includes("[[ref:")
    ) {
      continue;
    }
    const nums = new Set<number>();
    for (const match of node.content.matchAll(INLINE_REF_MARKER_RE)) {
      if (isEscapedAt(node.content, match.index)) {
        continue;
      }
      const n = Number(match[1]);
      if (!Number.isSafeInteger(n) || n < 1) {
        continue;
      }
      nums.add(n);
      if (nums.size >= MAX_BINDING_PAIRS) {
        break;
      }
    }
    if (nums.size === 0) {
      continue;
    }
    const refNumbers = Array.from(nums).sort((a, b) => a - b);
    messages.push({ nodeId: node.id, refNumbers });
    parts.push(
      `${node.id}@${String(node.version)}:${String(node.content.length)}:${refNumbers.join(",")}`,
    );
  }

  if (messages.length === 0) {
    return { messages: EMPTY_MESSAGES, fingerprint: "" };
  }

  return {
    messages,
    fingerprint: parts.join("|"),
  };
}

/**
 * Splits extracted message binding requests into valid server batches
 * (`<= MAX_BINDING_MESSAGES` messages and `<= MAX_BINDING_PAIRS` total pairs).
 */
export function chunkBindingRequests(
  messages: readonly ToolBindingRequestMessage[],
): readonly (readonly ToolBindingRequestMessage[])[] {
  if (messages.length === 0) {
    return [];
  }
  const batches: ToolBindingRequestMessage[][] = [];
  let current: ToolBindingRequestMessage[] = [];
  let currentPairs = 0;

  for (const item of messages) {
    const count = item.refNumbers.length;
    if (
      current.length > 0 &&
      (current.length >= MAX_BINDING_MESSAGES ||
        currentPairs + count > MAX_BINDING_PAIRS)
    ) {
      batches.push(current);
      current = [];
      currentPairs = 0;
    }
    current.push(item);
    currentPairs += count;
  }

  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

const EMPTY_BINDINGS_MAP: ReadonlyMap<string, readonly ToolResultBinding[]> =
  new Map();

/**
 * Builds a single-pass lookup map from `nodeId` to verified server bindings so
 * message rows read their bindings in O(1) without scanning the list per row.
 */
export function indexBindingsByNodeId(
  bindings: readonly ToolResultBinding[],
): ReadonlyMap<string, readonly ToolResultBinding[]> {
  if (bindings.length === 0) {
    return EMPTY_BINDINGS_MAP;
  }
  const map = new Map<string, ToolResultBinding[]>();
  for (const binding of bindings) {
    const existing = map.get(binding.nodeId);
    if (existing) {
      existing.push(binding);
    } else {
      map.set(binding.nodeId, [binding]);
    }
  }
  return map;
}
