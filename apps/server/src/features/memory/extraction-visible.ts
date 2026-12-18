import { type MessageNodeDto, expandNameMacros } from "@parallax/shared";
import type { SqliteDb } from "../../db/database.ts";
import { getCharacterById, listPersonas } from "../characters/service.ts";
import type { SingleTurnResponseFormat } from "../runtime/pi-client.ts";
import { stripThinkTags } from "../runtime/think-splitter.ts";
import type { MemoryStewardFailureReason } from "./consolidation.ts";
import type { ResolvedSlotProvider } from "./embeddings.ts";

const MEMORY_TURN_SNIPPET_MAX_CHARS = 3_200;
const MEMORY_TURN_SNIPPET_HEAD_CHARS = 2_000;
const MEMORY_TURN_SNIPPET_TAIL_CHARS = 1_200;

const KNOWN_MEMORY_REASONS = new Set<string>([
  "ok",
  "json_repaired",
  "lenient_ops_adjusted",
  "invalid_target_memory_id",
  "truncated_length",
  "unbalanced_json",
  "empty_output",
  "missing_json_object",
  "invalid_json",
  "schema_mismatch",
  "timeout",
  "upstream_error",
  "aborted",
  "summary_too_short",
]);

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function truncateTurnSnippetSafe(raw: string): string {
  if (raw.length <= MEMORY_TURN_SNIPPET_MAX_CHARS) {
    return raw;
  }
  let headEnd = Math.min(raw.length, MEMORY_TURN_SNIPPET_HEAD_CHARS);
  if (
    headEnd > 0 &&
    headEnd < raw.length &&
    isHighSurrogate(raw.charCodeAt(headEnd - 1)) &&
    isLowSurrogate(raw.charCodeAt(headEnd))
  ) {
    headEnd -= 1;
  }
  let tailStart = Math.max(0, raw.length - MEMORY_TURN_SNIPPET_TAIL_CHARS);
  if (
    tailStart > 0 &&
    tailStart < raw.length &&
    isHighSurrogate(raw.charCodeAt(tailStart - 1)) &&
    isLowSurrogate(raw.charCodeAt(tailStart))
  ) {
    tailStart += 1;
  }
  return `${raw.slice(0, headEnd)}\n…[中段省略]…\n${raw.slice(tailStart)}`;
}

export function sanitizeMemoryFailureReason(
  raw: string,
): MemoryStewardFailureReason {
  const trimmed = raw.trim();
  switch (trimmed) {
    case "truncated_length":
    case "unbalanced_json":
    case "empty_output":
    case "missing_json_object":
    case "invalid_json":
    case "schema_mismatch":
    case "timeout":
    case "upstream_error":
    case "aborted":
      return trimmed;
    default:
      if (/^empty_output(?:_|$)/.test(trimmed)) {
        return "empty_output";
      }
      if (/timed?\s*out|timeout/i.test(trimmed)) {
        return "timeout";
      }
      return "upstream_error";
  }
}

function sanitizeMemoryLogReason(raw: string): string {
  const trimmed = raw.trim();
  if (KNOWN_MEMORY_REASONS.has(trimmed)) {
    return trimmed;
  }
  return sanitizeMemoryFailureReason(trimmed);
}

export interface MemoryLogMeta {
  readonly level?: "info" | "warning";
  readonly sessionId?: string;
  readonly nodeId?: string;
  readonly stopReason?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly latencyMs?: number;
  readonly repaired?: boolean;
  readonly downgradedFrom?: SingleTurnResponseFormat | null;
  readonly validationPath?: string | null;
  readonly action?: "update" | "supersede";
  readonly opsCount?: number;
  readonly createdCount?: number;
  readonly supersededCount?: number;
  readonly skippedOpsCount?: number;
  readonly skippedMalformedCount?: number;
  readonly invalidHoldersCount?: number;
  readonly normalizedCategoryCount?: number;
  readonly normalizedEpistemicCount?: number;
  readonly wrote?: boolean;
}

export function logMemoryDiagnostic(
  operation: "extract" | "episode_summary",
  resolved: ResolvedSlotProvider | null,
  reason: string,
  meta: MemoryLogMeta = {},
): void {
  const modelId = resolved
    ? resolved.modelId.trim() || resolved.provider.defaultModel.trim()
    : undefined;
  const record = JSON.stringify({
    component: "memory-extraction",
    operation,
    ...(meta.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
    ...(meta.nodeId !== undefined ? { nodeId: meta.nodeId } : {}),
    ...(resolved ? { providerId: resolved.provider.id } : {}),
    sourceSlot: "memory",
    ...(resolved ? { providerKind: resolved.provider.kind } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    reason: sanitizeMemoryLogReason(reason),
    ...(meta.stopReason !== undefined ? { stopReason: meta.stopReason } : {}),
    ...(meta.inputTokens !== undefined ? { inputTokens: meta.inputTokens } : {}),
    ...(meta.outputTokens !== undefined
      ? { outputTokens: meta.outputTokens }
      : {}),
    ...(meta.latencyMs !== undefined ? { latencyMs: meta.latencyMs } : {}),
    ...(meta.repaired !== undefined ? { repaired: meta.repaired } : {}),
    ...(meta.downgradedFrom !== undefined
      ? { downgradedFrom: meta.downgradedFrom }
      : {}),
    ...(meta.validationPath !== undefined
      ? { validationPath: meta.validationPath }
      : {}),
    ...(meta.action !== undefined ? { action: meta.action } : {}),
    ...(meta.opsCount !== undefined ? { opsCount: meta.opsCount } : {}),
    ...(meta.createdCount !== undefined
      ? { createdCount: meta.createdCount }
      : {}),
    ...(meta.supersededCount !== undefined
      ? { supersededCount: meta.supersededCount }
      : {}),
    ...(meta.skippedOpsCount !== undefined
      ? { skippedOpsCount: meta.skippedOpsCount }
      : {}),
    ...(meta.skippedMalformedCount !== undefined
      ? { skippedMalformedCount: meta.skippedMalformedCount }
      : {}),
    ...(meta.invalidHoldersCount !== undefined
      ? { invalidHoldersCount: meta.invalidHoldersCount }
      : {}),
    ...(meta.normalizedCategoryCount !== undefined
      ? { normalizedCategoryCount: meta.normalizedCategoryCount }
      : {}),
    ...(meta.normalizedEpistemicCount !== undefined
      ? { normalizedEpistemicCount: meta.normalizedEpistemicCount }
      : {}),
    ...(meta.wrote !== undefined ? { wrote: meta.wrote } : {}),
  });
  const level = meta.level ?? "warning";
  process.stderr.write(`[parallax-server] ${level}: ${record}\n`);
}

export function resolveSessionMacroNames(
  db: SqliteDb,
  characterId: string,
  personaId: string | null,
): { readonly charName: string; readonly userName: string } {
  const charName = getCharacterById(db, characterId)?.name.trim() || "Assistant";
  const persona = personaId
    ? (listPersonas(db).find((item) => item.id === personaId) ?? null)
    : null;
  const userName = persona?.name.trim() || "User";
  return { charName, userName };
}

export function withExpandedNodeMacros(
  node: MessageNodeDto,
  charName: string,
  userName: string,
): MessageNodeDto {
  const expanded = expandNameMacros(node.content, charName, userName);
  return expanded === node.content ? node : { ...node, content: expanded };
}

export function sanitizeInlineSpeakerLabel(
  raw: string,
  fallback: string,
): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  return clean.length > 0 ? clean : fallback;
}

/**
 * Projects a message node into its visible narrative text (stripping assistant
 * `<think>` BEFORE expanding name macros; never includes document bodies).
 */
export function formatExpandedVisibleNodeContent(
  node: MessageNodeDto,
  charName: string,
  userName: string,
): string {
  const visible =
    node.role === "assistant"
      ? stripThinkTags(node.content).trim()
      : node.content.trim();
  return expandNameMacros(visible, charName, userName).trim();
}

export function buildDeterministicEpisodeSummary(
  chunk: readonly MessageNodeDto[],
  userName = "玩家",
  charName = "角色",
): string {
  const safeUser = sanitizeInlineSpeakerLabel(userName, "玩家");
  const safeChar = sanitizeInlineSpeakerLabel(charName, "角色");
  const highlights: string[] = [];
  for (const node of chunk) {
    const clean = formatExpandedVisibleNodeContent(node, charName, userName)
      .replace(/\s+/g, " ")
      .trim();
    if (clean.length === 0) {
      continue;
    }
    const snippet = clean.length > 48 ? `${clean.slice(0, 48)}…` : clean;
    const roleLabel = node.role === "user" ? safeUser : safeChar;
    highlights.push(`${roleLabel}：${snippet}`);
    if (highlights.length >= 4) {
      break;
    }
  }
  const joined = highlights.join("；");
  return joined.length > 0
    ? joined.slice(0, 360)
    : "本阶段剧情已推进并完成节点归档。";
}

export function buildEpisodeSummarySystemPrompt(
  safeCharLabel: string,
  safeUserLabel: string,
): string {
  const charJson = JSON.stringify(safeCharLabel);
  const userJson = JSON.stringify(safeUserLabel);
  return [
    `Summarize this roleplay segment as a cohesive narrative checkpoint strictly from ${charJson}'s epistemic perspective (~200–350 Chinese characters if the transcript is Chinese, or ~140–240 English words if English) in the transcript's primary language.`,
    `Include ONLY events ${charJson} directly witnessed, heard, participated in, or privately did/thought.`,
    `Cover: (1) stated time/location and who is present or departing, (2) key plot beats, decisions, and causal sequence known to ${charJson}, (3) concrete items, clues, numbers, promises, or unresolved hooks known to ${charJson} (if ${charJson} lied or kept a secret from ${userJson}, briefly distinguish ${charJson}'s private truth from the spoken cover story), and (4) meaningful emotional or relationship shifts (briefly noting any key spoken revelation).`,
    `Epistemic privacy rule: STRICTLY OMIT any solo actions, inner thoughts, concealed items, document/receipt/code numbers, names, or off-screen scenes of ${userJson} (or other absent parties) that occurred while ${charJson} was absent, asleep, looking away, or otherwise unable to perceive them—do NOT hint that ${userJson} hid something or kept a secret.`,
    `Always preserve the exact player name ${userJson} and named characters (including ${charJson}) instead of replacing them with anonymous labels like "对方" or "熟人".`,
    `Stay strictly grounded in locations and facts stated in the transcript—do not invent or swap locations, fabricate facts, or add meta commentary. Output plain text only.`,
  ].join(" ");
}
