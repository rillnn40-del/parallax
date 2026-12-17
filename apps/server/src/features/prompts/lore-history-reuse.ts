import { createHash } from "node:crypto";
import {
  type CharacterDto,
  type LorebookDto,
  type LorebookEntryDto,
  type MessageNodeDto,
  type SessionSummaryDto,
  type UserPersonaDto,
  expandNameMacros,
} from "@parallax/shared";
import type { AgentContext, AgentMessage } from "@earendil-works/pi-agent-core";
import type { SqliteDb } from "../../db/database.ts";
import { listLorebooks } from "../lorebooks/service.ts";
import { stripThinkTags } from "../runtime/think-splitter.ts";
import type { TurnMode } from "../runtime/turn-input.ts";
import { MESSAGE_OVERHEAD_TOKENS } from "./compiler-core-tail.ts";
import type { DynamicLoreAssembly, DynamicLoreAssemblyItem } from "./compiler-assembly.ts";
import { formatLoreSnippet } from "./tier2-allocator.ts";
import { estimateTokens } from "./token-budget.ts";

export const LORE_HISTORY_REUSE_RENDER_VERSION = 1;
const MAX_TRACKED_SESSIONS = 64;
const MAX_RECORDS_PER_SESSION = 256;
const DYNAMIC_LORE_MACRO_RE = /\{\{(?:random|pick)(?:::|:)[^{}]*\}\}/i;

export type LoreReuseTagMode = "lore_reference" | "context_reference";
export type LoreReusePlacementPolicy =
  | "unconditional"
  | "volume_threshold"
  | "wait_reappear";

export interface LoreHistoryReuseOptions {
  readonly enabled: boolean;
  readonly tagMode?: LoreReuseTagMode;
  readonly placementPolicy?: LoreReusePlacementPolicy;
  readonly budgetProtection?: boolean;
  /**
   * Isolated experiment control ONLY: explicitly whitelisted cross-scene objective
   * rule entry IDs allowed to remain in surplus budget until their anchor slides out.
   * Never enabled by default and never inferred from entry titles.
   */
  readonly naturalEvictionEntryIds?: ReadonlySet<string>;
}

export interface LorePlacementEntryRecord {
  readonly entryId: string;
  readonly bookId: string;
  readonly orderIndex: number;
  readonly renderedDigest: string;
  readonly triggerConfigDigest: string;
}

/**
 * Immutable anchor pointing to a specific completed historical `(userNodeId, assistantNodeId)`
 * turn where `entry` was actually present on the wire in the immediately preceding turn.
 * Storing per-parent-assistant active anchor lists prevents retired/exited entries from
 * ever being retroactively re-injected into older turns (which would bust the KV prefix
 * across all intermediate turns) while remaining 100% branch-safe across sibling switches.
 */
export interface ActiveLoreAnchorRecord {
  readonly sessionId: string;
  readonly userNodeId: string;
  readonly assistantNodeId: string;
  readonly userContentDigest: string;
  readonly assistantContentDigest: string;
  readonly characterId: string;
  readonly charName: string;
  readonly userName: string;
  readonly renderVersion: number;
  readonly entry: LorePlacementEntryRecord;
}

export interface LoreHistoryReuseOverride {
  readonly historyOverrides: ReadonlyMap<number, string>;
  readonly triggerContent: string;
}

export interface StagedLorePlacement {
  readonly entryId: string;
  readonly bookId: string;
  readonly orderIndex: number;
  readonly renderedDigest: string;
  readonly triggerConfigDigest: string;
}

export interface WireMessageSnapshot {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface LoreHistoryReusePlan {
  readonly usedReuse: boolean;
  readonly reason: string;
  readonly canCommit: boolean;
  readonly tagMode: LoreReuseTagMode;
  readonly placementPolicy: LoreReusePlacementPolicy;
  readonly reusedCount: number;
  readonly reusedEntryIds: readonly string[];
  readonly carriedForwardAnchors: readonly ActiveLoreAnchorRecord[];
  readonly stagedNewPlacements: readonly StagedLorePlacement[];
  readonly currentOnlyEntryIds: readonly string[];
  readonly naturalEvictionKeptCount: number;
  readonly naturalEvictionEntryIds: readonly string[];
  readonly totalDynamicLoreCount: number;
  readonly eligiblePrefixCount: number;
  readonly recentQaPairTokens: number | null;
  readonly effectiveBudget: number;
  readonly baselineWireTokens: number;
  readonly oldOnlyWireTokens: number;
  readonly finalWireTokens: number;
  readonly budgetBaselineAlreadyOver: boolean;
  readonly pausedNewPlacement: boolean;
  readonly forcedWithdrawal: boolean;
  readonly userNodeId: string | null;
  readonly userContentDigest: string | null;
  readonly deliveredEligibleDigests: ReadonlyMap<string, string>;
  readonly override?: LoreHistoryReuseOverride;
}

interface SessionReuseState {
  readonly activeAnchorsByAssistantId: Map<string, readonly ActiveLoreAnchorRecord[]>;
  readonly deliveredByAssistantId: Map<string, ReadonlyMap<string, string>>;
}

export interface LoreHistoryReuseStore {
  getActiveAnchors(
    sessionId: string,
    parentAssistantNodeId: string | null,
  ): readonly ActiveLoreAnchorRecord[];
  getLastTurnDelivered(
    sessionId: string,
    assistantNodeId: string,
  ): ReadonlyMap<string, string> | null;
  commitTurn(
    sessionId: string,
    assistantNodeId: string,
    activeAnchors: readonly ActiveLoreAnchorRecord[],
    deliveredDigests: ReadonlyMap<string, string>,
  ): void;
  getCommittedTurnCount(sessionId: string): number;
  deleteSession(sessionId: string): void;
  clear(): void;
  size(): number;
}

export function createLoreHistoryReuseStore(
  options: { readonly maxSessions?: number; readonly maxRecordsPerSession?: number } = {},
): LoreHistoryReuseStore {
  const maxSessions = Math.max(1, Math.floor(options.maxSessions ?? MAX_TRACKED_SESSIONS));
  const maxRecords = Math.max(1, Math.floor(options.maxRecordsPerSession ?? MAX_RECORDS_PER_SESSION));
  const bySession = new Map<string, SessionReuseState>();

  const touchSession = (sessionId: string): SessionReuseState => {
    let state = bySession.get(sessionId);
    if (!state) {
      state = {
        activeAnchorsByAssistantId: new Map(),
        deliveredByAssistantId: new Map(),
      };
    } else {
      bySession.delete(sessionId);
    }
    bySession.set(sessionId, state);
    while (bySession.size > maxSessions) {
      const oldest = bySession.keys().next().value;
      if (oldest === undefined) break;
      bySession.delete(oldest);
    }
    return state;
  };

  const trimMap = <K, V>(map: Map<K, V>, limit: number): void => {
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  return {
    getActiveAnchors(sessionId, parentAssistantNodeId) {
      if (!parentAssistantNodeId) return [];
      return bySession.get(sessionId)?.activeAnchorsByAssistantId.get(parentAssistantNodeId) ?? [];
    },
    getLastTurnDelivered(sessionId, assistantNodeId) {
      return bySession.get(sessionId)?.deliveredByAssistantId.get(assistantNodeId) ?? null;
    },
    commitTurn(sessionId, assistantNodeId, activeAnchors, deliveredDigests) {
      const state = touchSession(sessionId);
      state.deliveredByAssistantId.delete(assistantNodeId);
      state.deliveredByAssistantId.set(assistantNodeId, new Map(deliveredDigests));
      trimMap(state.deliveredByAssistantId, maxRecords);

      state.activeAnchorsByAssistantId.delete(assistantNodeId);
      state.activeAnchorsByAssistantId.set(assistantNodeId, [...activeAnchors]);
      trimMap(state.activeAnchorsByAssistantId, maxRecords);
    },
    getCommittedTurnCount(sessionId) {
      return bySession.get(sessionId)?.activeAnchorsByAssistantId.size ?? 0;
    },
    deleteSession(sessionId) {
      bySession.delete(sessionId);
    },
    clear() {
      bySession.clear();
    },
    size() {
      return bySession.size;
    },
  };
}

export function hasDynamicLoreMacros(text: string): boolean {
  return DYNAMIC_LORE_MACRO_RE.test(text);
}

export function computeTextDigest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function computeLoreTriggerConfigDigest(
  book: LorebookDto,
  entry: LorebookEntryDto,
): string {
  const payload = JSON.stringify({
    v: LORE_HISTORY_REUSE_RENDER_VERSION,
    book: {
      id: book.id,
      enabled: book.enabled,
      characterId: book.characterId,
      scanDepth: book.scanDepth,
      recursiveScanning: book.recursiveScanning,
      tokenBudget: book.tokenBudget,
      staticPrefixMode: book.staticPrefixMode,
    },
    entry: {
      id: entry.id,
      lorebookId: entry.lorebookId,
      enabled: entry.enabled,
      constant: entry.constant,
      position: entry.position,
      depth: entry.depth,
      insertionOrder: entry.insertionOrder,
      keys: entry.keys,
      secondaryKeys: entry.secondaryKeys,
      selective: entry.selective,
      selectiveLogic: entry.selectiveLogic,
      useRegex: entry.useRegex,
      caseSensitive: entry.caseSensitive,
      matchWholeWords: entry.matchWholeWords,
      preventRecursion: entry.preventRecursion,
      excludeRecursion: entry.excludeRecursion,
      sticky: entry.sticky,
      ignoredPhrases: entry.ignoredPhrases ?? [],
    },
  });
  return computeTextDigest(payload);
}

function readAgentMessageText(msg: AgentMessage): string {
  if (typeof msg.content === "string") {
    return msg.content;
  }
  if (!Array.isArray(msg.content)) {
    return "";
  }
  const parts: string[] = [];
  for (const part of msg.content) {
    if (
      part &&
      typeof part === "object" &&
      "type" in part &&
      (part as { type?: unknown }).type === "text" &&
      "text" in part &&
      typeof (part as { text?: unknown }).text === "string"
    ) {
      parts.push((part as { text: string }).text);
    }
  }
  return parts.join("");
}

export function extractWireMessagesFromAgentInput(input: {
  readonly context: AgentContext;
  readonly prompts: readonly AgentMessage[];
}): WireMessageSnapshot[] {
  const out: WireMessageSnapshot[] = [];
  for (const msg of [...input.context.messages, ...input.prompts]) {
    if (msg.role === "system" || msg.role === "user" || msg.role === "assistant") {
      out.push({
        role: msg.role,
        content: readAgentMessageText(msg),
      });
    }
  }
  return out;
}

export function estimateWireMessagesTokens(
  messages: ReadonlyArray<{ readonly role: string; readonly content: string }>,
  calibrationFactor: number,
): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateTokens(msg.content, calibrationFactor) + MESSAGE_OVERHEAD_TOKENS;
  }
  return total;
}

function renderLiveStableLoreContent(
  entry: LorebookEntryDto,
  charName: string,
  userName: string,
): string | null {
  if (hasDynamicLoreMacros(entry.name) || hasDynamicLoreMacros(entry.content)) {
    return null;
  }
  const rawName = entry.name || entry.keys[0] || entry.id;
  const expandedBody = expandNameMacros(entry.content.trim(), charName, userName);
  if (expandedBody.length === 0) {
    return null;
  }
  const expandedTitle = rawName.trim()
    ? expandNameMacros(rawName.trim(), charName, userName)
    : "";
  return formatLoreSnippet(expandedTitle, expandedBody);
}

function buildBaselineWireMessages(compiled: {
  readonly staticSystemPrefix: string;
  readonly dynamicContext: string;
  readonly postHistoryTail: string;
  readonly history: ReadonlyArray<{ readonly role: "user" | "assistant"; readonly content: string }>;
}): WireMessageSnapshot[] {
  const out: WireMessageSnapshot[] = [];
  const leading = compiled.staticSystemPrefix.trim();
  if (leading.length > 0) {
    out.push({ role: "system", content: leading });
  }
  const normalized = [...compiled.history];
  if (normalized.length === 0) {
    normalized.push({ role: "user", content: "继续当前对话。" });
  } else if (normalized.at(-1)?.role !== "user") {
    normalized.push({ role: "user", content: "请继续回应。" });
  }
  const last = normalized.pop()!;
  for (const msg of normalized) {
    out.push({ role: msg.role, content: msg.content });
  }
  const parts: string[] = [last.content];
  const dynamicText = compiled.dynamicContext.trim();
  const tailText = compiled.postHistoryTail.trim();
  if (dynamicText.length > 0) {
    parts.push(`<context_reference>\n${dynamicText}\n</context_reference>`);
  }
  if (tailText.length > 0) {
    parts.push(`<post_history_directives>\n${tailText}\n</post_history_directives>`);
  }
  out.push({ role: "user", content: parts.join("\n\n") });
  return out;
}

function formatHistoryMessageWithLore(
  prose: string,
  loreContents: readonly string[],
  tagMode: LoreReuseTagMode,
): string {
  if (loreContents.length === 0) {
    return prose;
  }
  const tag = tagMode === "lore_reference" ? "lore_reference" : "context_reference";
  return `${prose}\n\n<${tag}>\n${loreContents.join("\n\n")}\n</${tag}>`;
}

function formatTriggerMessageWithLore(args: {
  readonly prose: string;
  readonly placedNowContents: readonly string[];
  readonly remainingLoreContents: readonly string[];
  readonly nonLoreDynamicParts: readonly string[];
  readonly postHistoryTail: string;
  readonly tagMode: LoreReuseTagMode;
}): string {
  const parts: string[] = [args.prose];
  if (args.tagMode === "lore_reference") {
    if (args.placedNowContents.length > 0) {
      parts.push(`<lore_reference>\n${args.placedNowContents.join("\n\n")}\n</lore_reference>`);
    }
    const ctxParts = [...args.remainingLoreContents, ...args.nonLoreDynamicParts];
    if (ctxParts.length > 0) {
      parts.push(`<context_reference>\n${ctxParts.join("\n\n")}\n</context_reference>`);
    }
  } else {
    const ctxParts = [
      ...args.placedNowContents,
      ...args.remainingLoreContents,
      ...args.nonLoreDynamicParts,
    ];
    if (ctxParts.length > 0) {
      parts.push(`<context_reference>\n${ctxParts.join("\n\n")}\n</context_reference>`);
    }
  }
  const tail = args.postHistoryTail.trim();
  if (tail.length > 0) {
    parts.push(`<post_history_directives>\n${tail}\n</post_history_directives>`);
  }
  return parts.join("\n\n");
}

function makePassthroughPlan(args: {
  readonly reason: string;
  readonly canCommit: boolean;
  readonly tagMode: LoreReuseTagMode;
  readonly placementPolicy: LoreReusePlacementPolicy;
  readonly totalDynamicLoreCount: number;
  readonly eligiblePrefixCount: number;
  readonly recentQaPairTokens: number | null;
  readonly effectiveBudget: number;
  readonly baselineWireTokens: number;
  readonly budgetBaselineAlreadyOver?: boolean;
  readonly forcedWithdrawal?: boolean;
  readonly currentOnlyEntryIds: readonly string[];
  readonly userNodeId: string | null;
  readonly userContentDigest: string | null;
  readonly deliveredEligibleDigests: ReadonlyMap<string, string>;
}): LoreHistoryReusePlan {
  return {
    usedReuse: false,
    reason: args.reason,
    canCommit: args.canCommit,
    tagMode: args.tagMode,
    placementPolicy: args.placementPolicy,
    reusedCount: 0,
    reusedEntryIds: [],
    carriedForwardAnchors: [],
    stagedNewPlacements: [],
    currentOnlyEntryIds: args.currentOnlyEntryIds,
    naturalEvictionKeptCount: 0,
    naturalEvictionEntryIds: [],
    totalDynamicLoreCount: args.totalDynamicLoreCount,
    eligiblePrefixCount: args.eligiblePrefixCount,
    recentQaPairTokens: args.recentQaPairTokens,
    effectiveBudget: args.effectiveBudget,
    baselineWireTokens: args.baselineWireTokens,
    oldOnlyWireTokens: args.baselineWireTokens,
    finalWireTokens: args.baselineWireTokens,
    budgetBaselineAlreadyOver: args.budgetBaselineAlreadyOver ?? false,
    pausedNewPlacement: false,
    forcedWithdrawal: args.forcedWithdrawal ?? false,
    userNodeId: args.userNodeId,
    userContentDigest: args.userContentDigest,
    deliveredEligibleDigests: args.deliveredEligibleDigests,
  };
}

interface VerifiedHistoryTurnSlot {
  readonly userMsgIdx: number;
  readonly assistantMsgIdx: number;
  readonly userNodeId: string;
  readonly assistantNodeId: string;
  readonly userContent: string;
  readonly assistantContent: string;
  readonly userContentDigest: string;
  readonly assistantContentDigest: string;
}

interface NaturalEvictionCandidate {
  readonly historyMsgIdx: number;
  readonly entryId: string;
  readonly bookId: string;
  readonly content: string;
  readonly cost: number;
  readonly anchor: ActiveLoreAnchorRecord;
}

export function planLoreHistoryReuse(args: {
  readonly books: readonly LorebookDto[];
  readonly session: SessionSummaryDto;
  readonly character: CharacterDto;
  readonly persona: UserPersonaDto | null;
  readonly ancestry: readonly MessageNodeDto[];
  readonly mode: TurnMode;
  readonly hasActiveTools: boolean;
  readonly compiled: {
    readonly staticSystemPrefix: string;
    readonly dynamicContext: string;
    readonly postHistoryTail: string;
    readonly history: ReadonlyArray<{ readonly role: "user" | "assistant"; readonly content: string }>;
    readonly historySourceNodeIds?: ReadonlyArray<readonly string[]>;
    readonly dynamicLoreAssembly?: DynamicLoreAssembly;
  };
  readonly store: LoreHistoryReuseStore;
  readonly options: LoreHistoryReuseOptions;
}): LoreHistoryReusePlan {
  const tagMode: LoreReuseTagMode = args.options.tagMode ?? "lore_reference";
  const placementPolicy: LoreReusePlacementPolicy =
    args.options.placementPolicy ?? "volume_threshold";
  const budgetProtection = args.options.budgetProtection !== false;
  const assembly = args.compiled.dynamicLoreAssembly;
  const cal = assembly?.calibrationFactor ?? 1.0;
  const effectiveBudget = assembly?.effectiveBudget ?? 0;
  const baselineWireMessages = buildBaselineWireMessages(args.compiled);
  const baselineWireTokens = estimateWireMessagesTokens(baselineWireMessages, cal);
  const dynamicItems = assembly?.dynamicLoreItems ?? [];
  const allCurrentIds = dynamicItems.map((i) => i.entryId);
  const emptyDelivered = new Map<string, string>();

  const passthrough = (
    reason: string,
    extra: Partial<Parameters<typeof makePassthroughPlan>[0]> = {},
  ) =>
    makePassthroughPlan({
      reason,
      canCommit: false,
      tagMode,
      placementPolicy,
      totalDynamicLoreCount: dynamicItems.length,
      eligiblePrefixCount: 0,
      recentQaPairTokens: null,
      effectiveBudget,
      baselineWireTokens,
      currentOnlyEntryIds: allCurrentIds,
      userNodeId: null,
      userContentDigest: null,
      deliveredEligibleDigests: emptyDelivered,
      ...extra,
    });

  if (!args.options.enabled) {
    return passthrough("disabled");
  }
  if ((args.session.assistantProfile ?? "rp") !== "rp") {
    return passthrough("non_rp");
  }
  if (args.mode !== "turn") {
    return passthrough("unsupported_mode");
  }
  if (args.hasActiveTools) {
    return passthrough("tools_active");
  }
  if (args.ancestry.some((n) => (n.metadata.toolExchanges?.length ?? 0) > 0)) {
    return passthrough("tool_history_present");
  }
  if (!assembly || !assembly.worldKnowledgeIsFirstDynamic) {
    return passthrough("preset_not_eligible");
  }

  // Verify exact dynamicContext reconstruction invariant (fail-closed)
  const expectedDynamic = [
    ...dynamicItems.map((i) => i.content),
    ...assembly.nonLoreDynamicParts,
  ]
    .filter((p) => p.length > 0)
    .join("\n\n");
  if (expectedDynamic !== args.compiled.dynamicContext.trim()) {
    return passthrough("dynamic_context_mismatch");
  }

  const history = args.compiled.history;
  const sourceNodeIds = args.compiled.historySourceNodeIds;
  if (
    history.length === 0 ||
    !sourceNodeIds ||
    sourceNodeIds.length !== history.length ||
    history.at(-1)?.role !== "user"
  ) {
    return passthrough("history_shape_not_eligible");
  }

  const charName = args.character.name.trim() || "Assistant";
  const userName = args.persona?.name.trim() || "User";
  const triggerIdx = history.length - 1;
  const triggerMsg = history[triggerIdx]!;
  const triggerNodeIds = sourceNodeIds[triggerIdx];
  const latestAncestryNode = args.ancestry.at(-1);
  if (
    !triggerNodeIds ||
    triggerNodeIds.length !== 1 ||
    !latestAncestryNode ||
    latestAncestryNode.role !== "user" ||
    triggerNodeIds[0] !== latestAncestryNode.id
  ) {
    return passthrough("trigger_node_mismatch");
  }

  const expectedTriggerProse = expandNameMacros(
    latestAncestryNode.content.trim(),
    charName,
    userName,
  );
  if (triggerMsg.content !== expectedTriggerProse) {
    return passthrough("trigger_prose_mutated");
  }
  const triggerUserNodeId = latestAncestryNode.id;
  const triggerUserContentDigest = computeTextDigest(triggerMsg.content);

  // Build live DB entry lookup for this character
  const liveByKey = new Map<string, { readonly book: LorebookDto; readonly entry: LorebookEntryDto }>();
  for (const book of args.books) {
    if (!book.enabled) continue;
    if (book.characterId !== null && book.characterId !== args.character.id) continue;
    for (const entry of book.entries) {
      if (!entry.enabled) continue;
      liveByKey.set(`${book.id}:${entry.id}`, { book, entry });
    }
  }

  const pinnedSet = new Set(args.session.samplingParams.pinnedLoreEntryIds ?? []);
  const mutedSet = new Set(args.session.samplingParams.mutedLoreEntryIds ?? []);

  // Determine contiguous eligible prefix of dynamicItems
  let eligiblePrefixEnd = 0;
  const seenDynamicEntryIds = new Set<string>();
  const deliveredEligibleDigests = new Map<string, string>();
  for (const item of dynamicItems) {
    if (
      item.bookId === undefined ||
      item.triggerReason !== "keyword" ||
      item.isPinned ||
      pinnedSet.has(item.entryId) ||
      mutedSet.has(item.entryId) ||
      item.hasDynamicMacros ||
      (item.position !== "before_char" && item.position !== "after_char") ||
      seenDynamicEntryIds.has(item.entryId)
    ) {
      break;
    }
    const live = liveByKey.get(`${item.bookId}:${item.entryId}`);
    if (!live || live.entry.constant || live.book.staticPrefixMode === "always") {
      break;
    }
    const liveRendered = renderLiveStableLoreContent(live.entry, charName, userName);
    if (liveRendered !== item.content) {
      break;
    }
    const liveTriggerDigest = computeLoreTriggerConfigDigest(live.book, live.entry);
    if (item.triggerConfigDigest !== undefined && item.triggerConfigDigest !== liveTriggerDigest) {
      break;
    }
    seenDynamicEntryIds.add(item.entryId);
    deliveredEligibleDigests.set(item.entryId, computeTextDigest(item.content));
    eligiblePrefixEnd += 1;
  }

  // Build verified completed historical (user, assistant) turn slots along ancestry
  const ancestryById = new Map<string, MessageNodeDto>();
  for (const node of args.ancestry) {
    ancestryById.set(node.id, node);
  }
  const verifiedSlotByAssistantId = new Map<string, VerifiedHistoryTurnSlot>();
  const verifiedSlots: VerifiedHistoryTurnSlot[] = [];
  for (let i = 0; i < triggerIdx - 1; i += 1) {
    const uMsg = history[i]!;
    const aMsg = history[i + 1]!;
    const uIds = sourceNodeIds[i];
    const aIds = sourceNodeIds[i + 1];
    if (
      uMsg.role !== "user" ||
      aMsg.role !== "assistant" ||
      !uIds ||
      uIds.length !== 1 ||
      !aIds ||
      aIds.length !== 1
    ) {
      continue;
    }
    const uNode = ancestryById.get(uIds[0]!);
    const aNode = ancestryById.get(aIds[0]!);
    if (
      !uNode ||
      !aNode ||
      uNode.role !== "user" ||
      aNode.role !== "assistant" ||
      aNode.parentId !== uNode.id
    ) {
      continue;
    }
    const expectedU = expandNameMacros(uNode.content.trim(), charName, userName);
    const expectedA = expandNameMacros(stripThinkTags(aNode.content), charName, userName);
    if (uMsg.content !== expectedU || aMsg.content !== expectedA) {
      continue;
    }
    const slot: VerifiedHistoryTurnSlot = {
      userMsgIdx: i,
      assistantMsgIdx: i + 1,
      userNodeId: uNode.id,
      assistantNodeId: aNode.id,
      userContent: uMsg.content,
      assistantContent: aMsg.content,
      userContentDigest: computeTextDigest(uMsg.content),
      assistantContentDigest: computeTextDigest(aMsg.content),
    };
    verifiedSlots.push(slot);
    verifiedSlotByAssistantId.set(aNode.id, slot);
  }

  const latestVerifiedSlot = verifiedSlots.at(-1);
  const recentQaPairTokens = latestVerifiedSlot
    ? estimateTokens(latestVerifiedSlot.userContent, cal) +
      MESSAGE_OVERHEAD_TOKENS +
      estimateTokens(latestVerifiedSlot.assistantContent, cal) +
      MESSAGE_OVERHEAD_TOKENS
    : null;

  const previousAssistantNodeId =
    latestAncestryNode.parentId !== null
      ? (() => {
          const parent = ancestryById.get(latestAncestryNode.parentId);
          return parent?.role === "assistant" ? parent.id : null;
        })()
      : null;

  const naturalEvictionWhitelist = args.options.naturalEvictionEntryIds;
  const hasNaturalEvictionWhitelist =
    naturalEvictionWhitelist !== undefined && naturalEvictionWhitelist.size > 0;

  if (eligiblePrefixEnd === 0 && !hasNaturalEvictionWhitelist) {
    return passthrough("no_eligible_candidates", {
      canCommit: true,
      eligiblePrefixCount: 0,
      recentQaPairTokens,
      userNodeId: triggerUserNodeId,
      userContentDigest: triggerUserContentDigest,
      deliveredEligibleDigests,
    });
  }

  // Only inspect anchors that were ACTUALLY LIVE on the immediate parent assistant turn!
  // This guarantees zero retroactive re-injection into older turns (no cache-busting)
  // while remaining strictly branch-scoped (each branch leaf has its own immutable snapshot).
  const parentActiveAnchors = args.store.getActiveAnchors(
    args.session.id,
    previousAssistantNodeId,
  );
  const anchorsBySlotMsgIdx = new Map<number, ActiveLoreAnchorRecord[]>();
  for (const anchor of parentActiveAnchors) {
    const slot = verifiedSlotByAssistantId.get(anchor.assistantNodeId);
    if (!slot) continue;
    if (
      anchor.sessionId !== args.session.id ||
      anchor.userNodeId !== slot.userNodeId ||
      anchor.assistantNodeId !== slot.assistantNodeId ||
      anchor.userContentDigest !== slot.userContentDigest ||
      anchor.assistantContentDigest !== slot.assistantContentDigest ||
      anchor.characterId !== args.character.id ||
      anchor.charName !== charName ||
      anchor.userName !== userName ||
      anchor.renderVersion !== LORE_HISTORY_REUSE_RENDER_VERSION
    ) {
      continue;
    }
    let list = anchorsBySlotMsgIdx.get(slot.userMsgIdx);
    if (!list) {
      list = [];
      anchorsBySlotMsgIdx.set(slot.userMsgIdx, list);
    }
    list.push(anchor);
  }

  const reusedByHistoryMsgIdx = new Map<number, DynamicLoreAssemblyItem[]>();
  const reusedEntryIds: string[] = [];
  const reusedAnchors: ActiveLoreAnchorRecord[] = [];
  const usedEntryIds = new Set<string>();
  const allCurrentEntryIdSet = new Set(dynamicItems.map((i) => i.entryId));
  const naturalEvictionCandidates: NaturalEvictionCandidate[] = [];
  let nextIdx = 0;

  for (const slot of verifiedSlots) {
    const slotAnchors = anchorsBySlotMsgIdx.get(slot.userMsgIdx);
    if (!slotAnchors) continue;

    for (const anchor of slotAnchors) {
      const recEntry = anchor.entry;
      if (usedEntryIds.has(recEntry.entryId)) continue;
      if (pinnedSet.has(recEntry.entryId) || mutedSet.has(recEntry.entryId)) continue;
      const live = liveByKey.get(`${recEntry.bookId}:${recEntry.entryId}`);
      if (!live || live.entry.constant || live.book.staticPrefixMode === "always") {
        continue;
      }
      const liveRendered = renderLiveStableLoreContent(live.entry, charName, userName);
      if (liveRendered === null) continue;
      const liveRenderedDigest = computeTextDigest(liveRendered);
      const liveTriggerDigest = computeLoreTriggerConfigDigest(live.book, live.entry);
      if (
        liveRenderedDigest !== recEntry.renderedDigest ||
        liveTriggerDigest !== recEntry.triggerConfigDigest
      ) {
        continue;
      }

      if (nextIdx < eligiblePrefixEnd) {
        const expected = dynamicItems[nextIdx]!;
        if (
          expected.entryId === recEntry.entryId &&
          expected.bookId === recEntry.bookId &&
          computeTextDigest(expected.content) === recEntry.renderedDigest
        ) {
          let list = reusedByHistoryMsgIdx.get(slot.userMsgIdx);
          if (!list) {
            list = [];
            reusedByHistoryMsgIdx.set(slot.userMsgIdx, list);
          }
          list.push(expected);
          reusedEntryIds.push(expected.entryId);
          reusedAnchors.push(anchor);
          usedEntryIds.add(expected.entryId);
          nextIdx += 1;
          continue;
        }
      }

      // Isolated control ONLY: explicitly whitelisted cross-scene rule no longer in current turn
      if (
        hasNaturalEvictionWhitelist &&
        naturalEvictionWhitelist.has(recEntry.entryId) &&
        !allCurrentEntryIdSet.has(recEntry.entryId)
      ) {
        const tokens = estimateTokens(liveRendered, cal);
        naturalEvictionCandidates.push({
          historyMsgIdx: slot.userMsgIdx,
          entryId: recEntry.entryId,
          bookId: recEntry.bookId,
          content: liveRendered,
          cost: tokens + 1,
          anchor,
        });
        usedEntryIds.add(recEntry.entryId);
      }
    }
  }

  const reusedCount = nextIdx;

  // Allocate constrained natural eviction strictly within surplus Tier 2 budget
  const keptNaturalByHistoryMsgIdx = new Map<number, NaturalEvictionCandidate[]>();
  const keptNaturalCandidates: NaturalEvictionCandidate[] = [];
  if (naturalEvictionCandidates.length > 0) {
    let tier2Surplus = Math.max(0, assembly.tier2HardCap - assembly.tier2UsedTokens);
    for (const cand of naturalEvictionCandidates) {
      if (cand.cost <= tier2Surplus) {
        tier2Surplus -= cand.cost;
        keptNaturalCandidates.push(cand);
        let list = keptNaturalByHistoryMsgIdx.get(cand.historyMsgIdx);
        if (!list) {
          list = [];
          keptNaturalByHistoryMsgIdx.set(cand.historyMsgIdx, list);
        }
        list.push(cand);
      }
    }
  }

  // Decide candidate new placements from remaining eligible prefix D[reusedCount .. eligiblePrefixEnd - 1]
  const remainingEligible = dynamicItems.slice(reusedCount, eligiblePrefixEnd);
  let candidateNewItems: DynamicLoreAssemblyItem[] = [];
  if (remainingEligible.length > 0) {
    if (placementPolicy === "unconditional") {
      candidateNewItems = remainingEligible;
    } else if (placementPolicy === "volume_threshold") {
      if (recentQaPairTokens !== null) {
        const prefixTokens = estimateTokens(
          remainingEligible.map((i) => i.content).join("\n\n"),
          cal,
        );
        if (prefixTokens > recentQaPairTokens) {
          candidateNewItems = remainingEligible;
        }
      }
    } else if (placementPolicy === "wait_reappear") {
      if (recentQaPairTokens !== null && previousAssistantNodeId !== null) {
        const prevDelivered = args.store.getLastTurnDelivered(
          args.session.id,
          previousAssistantNodeId,
        );
        if (prevDelivered) {
          const reappearedPrefix: DynamicLoreAssemblyItem[] = [];
          for (const item of remainingEligible) {
            if (prevDelivered.get(item.entryId) === computeTextDigest(item.content)) {
              reappearedPrefix.push(item);
            } else {
              break;
            }
          }
          if (reappearedPrefix.length > 0) {
            const prefixTokens = estimateTokens(
              reappearedPrefix.map((i) => i.content).join("\n\n"),
              cal,
            );
            if (prefixTokens > recentQaPairTokens) {
              candidateNewItems = reappearedPrefix;
            }
          }
        }
      }
    }
  }

  // Step 1 of 3-step budget check: if baseline itself already exceeds effectiveBudget, skip experiment
  if (baselineWireTokens > effectiveBudget) {
    return passthrough("baseline_over_budget", {
      canCommit: true,
      eligiblePrefixCount: eligiblePrefixEnd,
      recentQaPairTokens,
      budgetBaselineAlreadyOver: true,
      userNodeId: triggerUserNodeId,
      userContentDigest: triggerUserContentDigest,
      deliveredEligibleDigests,
    });
  }

  const buildCandidate = (includeNew: boolean, includeNatural: boolean) => {
    const placedNow = includeNew ? candidateNewItems : [];
    const remainingLore = dynamicItems.slice(reusedCount + placedNow.length);
    const historyOverrides = new Map<number, string>();
    const observedLoreOrder: string[] = [];

    for (let i = 0; i < triggerIdx; i += 1) {
      const reusedHere = reusedByHistoryMsgIdx.get(i) ?? [];
      const naturalHere = includeNatural ? (keptNaturalByHistoryMsgIdx.get(i) ?? []) : [];
      if (reusedHere.length === 0 && naturalHere.length === 0) continue;
      for (const item of reusedHere) {
        observedLoreOrder.push(item.entryId);
      }
      const combinedContents = [
        ...reusedHere.map((r) => r.content),
        ...naturalHere.map((n) => n.content),
      ];
      historyOverrides.set(
        i,
        formatHistoryMessageWithLore(history[i]!.content, combinedContents, tagMode),
      );
    }
    for (const item of placedNow) {
      observedLoreOrder.push(item.entryId);
    }
    for (const item of remainingLore) {
      observedLoreOrder.push(item.entryId);
    }

    const triggerContent = formatTriggerMessageWithLore({
      prose: triggerMsg.content,
      placedNowContents: placedNow.map((i) => i.content),
      remainingLoreContents: remainingLore.map((i) => i.content),
      nonLoreDynamicParts: assembly.nonLoreDynamicParts,
      postHistoryTail: args.compiled.postHistoryTail,
      tagMode,
    });

    const wireMessages: WireMessageSnapshot[] = [];
    const leading = args.compiled.staticSystemPrefix.trim();
    if (leading.length > 0) {
      wireMessages.push({ role: "system", content: leading });
    }
    for (let i = 0; i < triggerIdx; i += 1) {
      wireMessages.push({
        role: history[i]!.role,
        content: historyOverrides.get(i) ?? history[i]!.content,
      });
    }
    wireMessages.push({ role: "user", content: triggerContent });

    let consistent =
      wireMessages.length === baselineWireMessages.length &&
      observedLoreOrder.length === dynamicItems.length;
    if (consistent) {
      for (let i = 0; i < dynamicItems.length; i += 1) {
        if (observedLoreOrder[i] !== dynamicItems[i]!.entryId) {
          consistent = false;
          break;
        }
      }
    }
    if (consistent) {
      for (let i = 0; i < wireMessages.length; i += 1) {
        const w = wireMessages[i]!;
        const b = baselineWireMessages[i]!;
        if (w.role !== b.role) {
          consistent = false;
          break;
        }
        if ((w.role === "system" || w.role === "assistant") && w.content !== b.content) {
          consistent = false;
          break;
        }
      }
    }
    if (consistent) {
      for (let i = 0; i < triggerIdx; i += 1) {
        if (history[i]!.role === "user") {
          const overrideText = historyOverrides.get(i);
          if (overrideText !== undefined && !overrideText.startsWith(history[i]!.content)) {
            consistent = false;
            break;
          }
        }
      }
      if (!triggerContent.startsWith(triggerMsg.content)) {
        consistent = false;
      }
    }

    const wireTokens = estimateWireMessagesTokens(wireMessages, cal);
    const naturalList = includeNatural ? keptNaturalCandidates : [];
    return {
      consistent,
      wireTokens,
      placedNow,
      remainingLore,
      naturalList,
      override: { historyOverrides, triggerContent },
    };
  };

  // Evaluate old-only first (dropping natural eviction if it causes overflow)
  let useNatural = keptNaturalCandidates.length > 0;
  let oldOnly = buildCandidate(false, useNatural);
  if (useNatural && (!oldOnly.consistent || oldOnly.wireTokens > effectiveBudget)) {
    useNatural = false;
    oldOnly = buildCandidate(false, false);
  }
  if (!oldOnly.consistent) {
    return passthrough("consistency_check_failed", {
      canCommit: true,
      eligiblePrefixCount: eligiblePrefixEnd,
      recentQaPairTokens,
      userNodeId: triggerUserNodeId,
      userContentDigest: triggerUserContentDigest,
      deliveredEligibleDigests,
    });
  }

  // Step 3: old-only still exceeds budget -> forced withdrawal to baseline
  if (oldOnly.wireTokens > effectiveBudget) {
    return passthrough("forced_withdrawal_budget", {
      canCommit: true,
      eligiblePrefixCount: eligiblePrefixEnd,
      recentQaPairTokens,
      forcedWithdrawal: true,
      userNodeId: triggerUserNodeId,
      userContentDigest: triggerUserContentDigest,
      deliveredEligibleDigests,
    });
  }

  // Step 2: decide whether to establish new placements
  let chosen = oldOnly;
  let pausedNewPlacement = false;
  if (candidateNewItems.length > 0) {
    const withNew = buildCandidate(true, useNatural);
    const headroom = effectiveBudget - oldOnly.wireTokens;
    const actualDelta = Math.max(0, withNew.wireTokens - oldOnly.wireTokens);
    const growthReserve = budgetProtection ? (recentQaPairTokens ?? 0) : 0;
    if (
      withNew.consistent &&
      withNew.wireTokens <= effectiveBudget &&
      headroom >= actualDelta + growthReserve
    ) {
      chosen = withNew;
    } else {
      pausedNewPlacement = true;
    }
  }

  const stagedNewPlacements: StagedLorePlacement[] = chosen.placedNow.map((item, idx) => ({
    entryId: item.entryId,
    bookId: item.bookId!,
    orderIndex: idx,
    renderedDigest: computeTextDigest(item.content),
    triggerConfigDigest:
      item.triggerConfigDigest ??
      computeLoreTriggerConfigDigest(
        liveByKey.get(`${item.bookId!}:${item.entryId}`)!.book,
        liveByKey.get(`${item.bookId!}:${item.entryId}`)!.entry,
      ),
  }));

  const carriedForwardAnchors: ActiveLoreAnchorRecord[] = [
    ...reusedAnchors,
    ...chosen.naturalList.map((n) => n.anchor),
  ];

  const hasAnyEffect =
    reusedCount > 0 ||
    stagedNewPlacements.length > 0 ||
    chosen.naturalList.length > 0;

  if (!hasAnyEffect) {
    return {
      usedReuse: false,
      reason: pausedNewPlacement ? "paused_new_budget" : "no_placement_change",
      canCommit: true,
      tagMode,
      placementPolicy,
      reusedCount: 0,
      reusedEntryIds: [],
      carriedForwardAnchors: [],
      stagedNewPlacements: [],
      currentOnlyEntryIds: allCurrentIds,
      naturalEvictionKeptCount: 0,
      naturalEvictionEntryIds: [],
      totalDynamicLoreCount: dynamicItems.length,
      eligiblePrefixCount: eligiblePrefixEnd,
      recentQaPairTokens,
      effectiveBudget,
      baselineWireTokens,
      oldOnlyWireTokens: oldOnly.wireTokens,
      finalWireTokens: baselineWireTokens,
      budgetBaselineAlreadyOver: false,
      pausedNewPlacement,
      forcedWithdrawal: false,
      userNodeId: triggerUserNodeId,
      userContentDigest: triggerUserContentDigest,
      deliveredEligibleDigests,
    };
  }

  return {
    usedReuse: true,
    reason: pausedNewPlacement ? "reused_only_paused_new" : "applied",
    canCommit: true,
    tagMode,
    placementPolicy,
    reusedCount,
    reusedEntryIds,
    carriedForwardAnchors,
    stagedNewPlacements,
    currentOnlyEntryIds: chosen.remainingLore.map((i) => i.entryId),
    naturalEvictionKeptCount: chosen.naturalList.length,
    naturalEvictionEntryIds: chosen.naturalList.map((n) => n.entryId),
    totalDynamicLoreCount: dynamicItems.length,
    eligiblePrefixCount: eligiblePrefixEnd,
    recentQaPairTokens,
    effectiveBudget,
    baselineWireTokens,
    oldOnlyWireTokens: oldOnly.wireTokens,
    finalWireTokens: chosen.wireTokens,
    budgetBaselineAlreadyOver: false,
    pausedNewPlacement,
    forcedWithdrawal: false,
    userNodeId: triggerUserNodeId,
    userContentDigest: triggerUserContentDigest,
    deliveredEligibleDigests,
    override: chosen.override,
  };
}

/**
 * Commits active anchor state (carried-forward anchors + verified newly placed entries)
 * AFTER a normal turn successfully persists its assistant reply. Re-queries live SQLite
 * lorebooks and drops any entry that was concurrently modified, disabled, deleted, or unbound.
 */
export function commitLoreHistoryReuse(args: {
  readonly db: SqliteDb;
  readonly store: LoreHistoryReuseStore;
  readonly sessionId: string;
  readonly character: CharacterDto;
  readonly persona: UserPersonaDto | null;
  readonly userNode: MessageNodeDto;
  readonly assistantNode: MessageNodeDto;
  readonly plan: LoreHistoryReusePlan | undefined;
}): { readonly committedEntries: number } {
  const { plan } = args;
  if (!plan || !plan.canCommit) {
    return { committedEntries: 0 };
  }
  if (
    args.assistantNode.role !== "assistant" ||
    args.assistantNode.parentId !== args.userNode.id ||
    args.userNode.id !== plan.userNodeId
  ) {
    return { committedEntries: 0 };
  }

  const charName = args.character.name.trim() || "Assistant";
  const userName = args.persona?.name.trim() || "User";
  const currentUserProse = expandNameMacros(
    args.userNode.content.trim(),
    charName,
    userName,
  );
  const currentUserDigest = computeTextDigest(currentUserProse);
  if (plan.userContentDigest !== currentUserDigest) {
    return { committedEntries: 0 };
  }
  const currentAssistantProse = expandNameMacros(
    stripThinkTags(args.assistantNode.content),
    charName,
    userName,
  );
  if (currentAssistantProse.length === 0) {
    return { committedEntries: 0 };
  }
  const currentAssistantDigest = computeTextDigest(currentAssistantProse);

  const liveBooks = listLorebooks(args.db, args.character.id);
  const liveByKey = new Map<string, { readonly book: LorebookDto; readonly entry: LorebookEntryDto }>();
  for (const book of liveBooks) {
    if (!book.enabled) continue;
    if (book.characterId !== null && book.characterId !== args.character.id) continue;
    for (const entry of book.entries) {
      if (!entry.enabled) continue;
      liveByKey.set(`${book.id}:${entry.id}`, { book, entry });
    }
  }

  const isLiveStillMatching = (
    bookId: string,
    entryId: string,
    renderedDigest: string,
    triggerConfigDigest: string,
  ): boolean => {
    const live = liveByKey.get(`${bookId}:${entryId}`);
    if (!live || live.entry.constant || live.book.staticPrefixMode === "always") {
      return false;
    }
    const liveRendered = renderLiveStableLoreContent(live.entry, charName, userName);
    if (liveRendered === null) return false;
    return (
      computeTextDigest(liveRendered) === renderedDigest &&
      computeLoreTriggerConfigDigest(live.book, live.entry) === triggerConfigDigest
    );
  };

  const nextActiveAnchors: ActiveLoreAnchorRecord[] = [];
  for (const carried of plan.carriedForwardAnchors) {
    if (
      isLiveStillMatching(
        carried.entry.bookId,
        carried.entry.entryId,
        carried.entry.renderedDigest,
        carried.entry.triggerConfigDigest,
      )
    ) {
      nextActiveAnchors.push(carried);
    }
  }

  let newCommittedCount = 0;
  for (const staged of plan.stagedNewPlacements) {
    if (
      !isLiveStillMatching(
        staged.bookId,
        staged.entryId,
        staged.renderedDigest,
        staged.triggerConfigDigest,
      )
    ) {
      continue;
    }
    nextActiveAnchors.push({
      sessionId: args.sessionId,
      userNodeId: args.userNode.id,
      assistantNodeId: args.assistantNode.id,
      userContentDigest: currentUserDigest,
      assistantContentDigest: currentAssistantDigest,
      characterId: args.character.id,
      charName,
      userName,
      renderVersion: LORE_HISTORY_REUSE_RENDER_VERSION,
      entry: {
        entryId: staged.entryId,
        bookId: staged.bookId,
        orderIndex: newCommittedCount,
        renderedDigest: staged.renderedDigest,
        triggerConfigDigest: staged.triggerConfigDigest,
      },
    });
    newCommittedCount += 1;
  }

  args.store.commitTurn(
    args.sessionId,
    args.assistantNode.id,
    nextActiveAnchors,
    plan.deliveredEligibleDigests,
  );
  return { committedEntries: newCommittedCount };
}
