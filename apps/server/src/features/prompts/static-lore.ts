import { createHash } from "node:crypto";
import type {
  LorebookDto,
  LorebookEntryDto,
  StaticLoreLock,
} from "@parallax/shared";
import { estimateLoreTokens } from "./lore-tokens.ts";
import { normalizeLorePosition } from "./tier2-allocator.ts";

/** Conservative `D-3` small-book auto static prefix threshold (uncalibrated raw tokens). */
export const STATIC_LORE_AUTO_MAX_TOKENS = 8_000;
export const STATIC_LORE_AUTO_BUDGET_RATIO = 0.22;
/** Hard safety cap preventing `static_prefix_mode = "always"` from starving the latest user turn. */
export const STATIC_LORE_SAFETY_CAP_RATIO = 0.35;

export interface PromotedStaticLoreEntry {
  readonly bookId: string;
  readonly entry: LorebookEntryDto;
  readonly rawTokens: number;
}

export interface ResolveStaticLoreInput {
  readonly books: readonly LorebookDto[];
  readonly effectiveBudget: number;
  readonly existingLock: StaticLoreLock | null;
  readonly mutedEntryIds: readonly string[];
  readonly charName: string;
  readonly userName: string;
  readonly staticSeed: string;
  readonly nowMs?: number;
  /** Optional `auto` books promoted statically due to low catalog compression ratio. */
  readonly extraStaticBookIds?: ReadonlySet<string>;
}

export interface ResolveStaticLoreOutput {
  readonly lock: StaticLoreLock;
  readonly shouldPersist: boolean;
  readonly lockedBookIds: ReadonlySet<string>;
  readonly promotedEntries: readonly PromotedStaticLoreEntry[];
  readonly promotedEntryIds: ReadonlySet<string>;
  readonly promotedRawTokens: number;
}

/**
 * Returns true strictly when `position` resolves to in-chat `at_depth` injection.
 * SillyTavern exports often carry legacy numeric `depth` (e.g. `4`) alongside
 * `position = "before_char"`; those entries belong in system lore and must NEVER
 * be skipped via `entry.depth > 0`.
 */
export function isAtDepthLoreEntry(
  entry: Pick<LorebookEntryDto, "position" | "depth">,
): boolean {
  return normalizeLorePosition(entry.position) === "at_depth";
}

export function computeStaticLoreAutoThreshold(effectiveBudget: number): number {
  if (!Number.isFinite(effectiveBudget) || effectiveBudget <= 0) {
    return 0;
  }
  return Math.min(
    STATIC_LORE_AUTO_MAX_TOKENS,
    Math.floor(effectiveBudget * STATIC_LORE_AUTO_BUDGET_RATIO),
  );
}

export function computeStaticLoreSafetyCap(effectiveBudget: number): number {
  if (!Number.isFinite(effectiveBudget) || effectiveBudget <= 0) {
    return 0;
  }
  return Math.floor(effectiveBudget * STATIC_LORE_SAFETY_CAP_RATIO);
}

export function buildStaticLoreModeSignature(
  books: readonly LorebookDto[],
): string {
  const canonical = books
    .filter((book) => book.enabled)
    .map((book) => `${book.id}:${book.staticPrefixMode ?? "auto"}`)
    .sort((a, b) => a.localeCompare(b))
    .join(",");
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Resolves whole-book promotion into `staticSystemPrefix`.
 * Measures enabled non-`at_depth` entries using uncalibrated raw tokens (`1.0`)
 * and latches the `"auto"` decision per session until enabled books or their
 * `staticPrefixMode` change, insulating KV cache prefixes from 3-turn EMA drift.
 */
export function resolveStaticLoreSelection(
  input: ResolveStaticLoreInput,
): ResolveStaticLoreOutput {
  const enabledBooks = input.books
    .filter((book) => book.enabled)
    .sort((a, b) => a.id.localeCompare(b.id));
  const modeSignature = buildStaticLoreModeSignature(enabledBooks);
  const measuredByBook = new Map<string, PromotedStaticLoreEntry[]>();
  const rawTokensByBook = new Map<string, number>();
  let rawTotalTokens = 0;
  let alwaysRawTokens = 0;

  for (const book of enabledBooks) {
    if (book.staticPrefixMode === "never") {
      continue;
    }
    const items: PromotedStaticLoreEntry[] = [];
    let bookTokens = 0;
    for (const entry of book.entries) {
      if (!entry.enabled || isAtDepthLoreEntry(entry)) {
        continue;
      }
      const rawTokens = estimateLoreTokens(
        entry,
        input.charName,
        input.userName,
        input.staticSeed,
      );
      if (rawTokens <= 0) {
        continue;
      }
      rawTotalTokens += rawTokens;
      bookTokens += rawTokens;
      items.push({ bookId: book.id, entry, rawTokens });
    }
    measuredByBook.set(book.id, items);
    rawTokensByBook.set(book.id, bookTokens);
    if (book.staticPrefixMode === "always") {
      alwaysRawTokens += bookTokens;
    }
  }

  const thresholdTokens = computeStaticLoreAutoThreshold(input.effectiveBudget);
  const hasEnabledAutoBook = enabledBooks.some(
    (book) => (book.staticPrefixMode ?? "auto") === "auto",
  );
  let lock: StaticLoreLock;
  let shouldPersist = false;
  if (
    input.existingLock &&
    input.existingLock.modeSignature === modeSignature &&
    input.existingLock.thresholdTokens === thresholdTokens
  ) {
    lock = input.existingLock;
  } else {
    // Evaluate `auto` static promotion per book so an oversized global lorebook does not
    // prevent smaller character-bound lorebooks from locking into `staticSystemPrefix`.
    const remainingAutoBudget = Math.max(0, thresholdTokens - alwaysRawTokens);
    const autoCandidatesByBook = enabledBooks
      .filter(
        (book) =>
          (book.staticPrefixMode ?? "auto") === "auto" &&
          (rawTokensByBook.get(book.id) ?? 0) > 0,
      )
      .sort((a, b) => {
        const aChar = a.characterId !== null ? 0 : 1;
        const bChar = b.characterId !== null ? 0 : 1;
        if (aChar !== bChar) return aChar - bChar;
        const aTok = rawTokensByBook.get(a.id) ?? 0;
        const bTok = rawTokensByBook.get(b.id) ?? 0;
        if (aTok !== bTok) return aTok - bTok;
        return a.id.localeCompare(b.id);
      });
    const autoLockedBookIds: string[] = [];
    let autoBudgetUsed = 0;
    for (const book of autoCandidatesByBook) {
      const bookTokens = rawTokensByBook.get(book.id) ?? 0;
      if (autoBudgetUsed + bookTokens <= remainingAutoBudget) {
        autoLockedBookIds.push(book.id);
        autoBudgetUsed += bookTokens;
      }
    }
    autoLockedBookIds.sort((a, b) => a.localeCompare(b));
    const autoEligible = autoLockedBookIds.length > 0;
    lock = {
      autoEligible,
      autoLockedBookIds,
      thresholdTokens,
      rawTotalTokens,
      modeSignature,
      lockedAtMs: input.nowMs ?? Date.now(),
    };
    // Avoid permanently latching `autoEligible = false` while an enabled auto book is still empty.
    shouldPersist = !(rawTotalTokens === 0 && hasEnabledAutoBook);
  }

  const autoLockedSet = new Set(lock.autoLockedBookIds);
  const mutedSet = new Set(input.mutedEntryIds);
  const alwaysCandidates: PromotedStaticLoreEntry[] = [];
  const autoCandidates: PromotedStaticLoreEntry[] = [];
  const lockedBookIds = new Set<string>();

  for (const book of enabledBooks) {
    const items = measuredByBook.get(book.id) ?? [];
    const mode = book.staticPrefixMode ?? "auto";
    if (mode === "always") {
      lockedBookIds.add(book.id);
      for (const item of items) {
        if (!mutedSet.has(item.entry.id)) {
          alwaysCandidates.push(item);
        }
      }
    } else if (
      mode === "auto" &&
      ((lock.autoEligible && autoLockedSet.has(book.id)) ||
        input.extraStaticBookIds?.has(book.id) === true)
    ) {
      lockedBookIds.add(book.id);
      for (const item of items) {
        if (!mutedSet.has(item.entry.id)) {
          autoCandidates.push(item);
        }
      }
    }
  }

  const byPriority = (
    a: PromotedStaticLoreEntry,
    b: PromotedStaticLoreEntry,
  ): number =>
    b.entry.insertionOrder - a.entry.insertionOrder ||
    a.entry.id.localeCompare(b.entry.id);
  alwaysCandidates.sort(byPriority);
  autoCandidates.sort(byPriority);

  const safetyCap = computeStaticLoreSafetyCap(input.effectiveBudget);
  const selected: PromotedStaticLoreEntry[] = [];
  let promotedRawTokens = 0;

  for (const item of [...alwaysCandidates, ...autoCandidates]) {
    if (promotedRawTokens + item.rawTokens > safetyCap) {
      continue;
    }
    promotedRawTokens += item.rawTokens;
    selected.push(item);
  }

  selected.sort(
    (a, b) =>
      a.entry.insertionOrder - b.entry.insertionOrder ||
      a.entry.id.localeCompare(b.entry.id),
  );

  return {
    lock,
    shouldPersist,
    lockedBookIds,
    promotedEntries: selected,
    promotedEntryIds: new Set(selected.map((item) => item.entry.id)),
    promotedRawTokens,
  };
}
