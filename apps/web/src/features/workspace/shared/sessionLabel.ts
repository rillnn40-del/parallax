import type { SessionSummaryDto } from "@parallax/shared";
import {
  GENERAL_ASSISTANT_DISPLAY_NAME,
  getSessionGroupKey,
  isGeneralSession,
} from "./assistantProfile.ts";

export type SessionLabelInput = Pick<
  SessionSummaryDto,
  "id" | "characterId" | "title" | "createdAtMs" | "assistantProfile"
>;

export interface SessionDisplayMeta {
  /** Deduplicated title suitable for headers, banners, and tooltips. */
  readonly cleanTitle: string;
  /** Compact label under a character/neutral group (or pinned row with subtitle). */
  readonly sidebarTitle: string;
  /** Non-null ("存档 N" or "对话 N") when the session has not been renamed away from its default title. */
  readonly archiveLabel: string | null;
}

const CONSECUTIVE_LOOP_SUFFIX_RE =
  /((?:\s*[（(]轮回\s*#?(\d+)[）)]){2,})$/;

const SINGLE_LOOP_TAG_RE = /[（(]轮回\s*#?(\d+)[）)]/g;

/**
 * Collapses chained loop-fork suffixes such as
 * `"林霖零 (轮回 #1) (轮回 #2)"` into `"林霖零 (轮回 #2)"` for display only
 * without mutating persisted session titles.
 */
export function dedupeSessionTitle(rawTitle: string): string {
  const trimmed = rawTitle.trim();
  if (trimmed.length === 0) {
    return "";
  }
  const match = CONSECUTIVE_LOOP_SUFFIX_RE.exec(trimmed);
  if (!match) {
    return trimmed;
  }
  const suffixRun = match[1] ?? "";
  let lastNum = "";
  for (const tag of suffixRun.matchAll(SINGLE_LOOP_TAG_RE)) {
    if (tag[1]) {
      lastNum = tag[1];
    }
  }
  if (!lastNum) {
    return trimmed;
  }
  const prefix = trimmed.slice(0, match.index).trimEnd();
  return prefix.length > 0
    ? `${prefix} (轮回 #${lastNum})`
    : `轮回 #${lastNum}`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildArchiveIndexMap(
  sessions: readonly SessionLabelInput[],
): Map<string, number> {
  const byGroup = new Map<string, SessionLabelInput[]>();
  for (const session of sessions) {
    const groupKey = getSessionGroupKey(session);
    const list = byGroup.get(groupKey);
    if (list) {
      list.push(session);
    } else {
      byGroup.set(groupKey, [session]);
    }
  }

  const indexMap = new Map<string, number>();
  for (const list of byGroup.values()) {
    list.sort(
      (a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id),
    );
    list.forEach((item, idx) => {
      indexMap.set(item.id, idx + 1);
    });
  }
  return indexMap;
}

function resolveWithIndex(
  session: SessionLabelInput,
  archiveIndex: number,
  characterName: string | null | undefined,
): SessionDisplayMeta {
  const trimmedRaw = session.title.trim();
  const isGeneral = isGeneralSession(session);
  const defaultOwnerName = isGeneral
    ? GENERAL_ASSISTANT_DISPLAY_NAME
    : (characterName ?? "").trim();
  const cleanTitle =
    dedupeSessionTitle(trimmedRaw) || defaultOwnerName || "未命名对话";

  if (
    defaultOwnerName.length > 0 &&
    (trimmedRaw === defaultOwnerName || trimmedRaw.length === 0)
  ) {
    const archiveLabel = isGeneral
      ? `对话 ${String(archiveIndex)}`
      : `存档 ${String(archiveIndex)}`;
    return {
      cleanTitle,
      sidebarTitle: archiveLabel,
      archiveLabel,
    };
  }

  if (defaultOwnerName.length > 0) {
    const ownerLoopPattern = new RegExp(
      `^${escapeRegExp(defaultOwnerName)}\\s*[（(](轮回\\s*#?\\d+)[）)]$`,
    );
    const loopMatch = ownerLoopPattern.exec(cleanTitle);
    if (loopMatch?.[1]) {
      const normalizedLoop = loopMatch[1].replace(/\s+/g, " ").trim();
      return {
        cleanTitle,
        sidebarTitle: normalizedLoop,
        archiveLabel: null,
      };
    }
  }

  return {
    cleanTitle,
    sidebarTitle: cleanTitle,
    archiveLabel: null,
  };
}

/**
 * Computes display titles and stable chronological archive indices (`存档 N` / `对话 N`)
 * for all sessions in one pass so sidebar rows and the chat header always agree.
 */
export function buildSessionDisplayMetaMap(
  sessions: readonly SessionLabelInput[],
  characterNameById: ReadonlyMap<string, string>,
): Map<string, SessionDisplayMeta> {
  const archiveIndexMap = buildArchiveIndexMap(sessions);
  const result = new Map<string, SessionDisplayMeta>();
  for (const session of sessions) {
    const idx = archiveIndexMap.get(session.id) ?? 1;
    result.set(
      session.id,
      resolveWithIndex(
        session,
        idx,
        isGeneralSession(session)
          ? GENERAL_ASSISTANT_DISPLAY_NAME
          : characterNameById.get(session.characterId),
      ),
    );
  }
  return result;
}

/**
 * Resolves the display metadata for a single active session against all known
 * sessions in the same group (character or general neutral group).
 */
export function resolveSessionDisplayMeta(
  session: SessionLabelInput,
  allSessions: readonly SessionLabelInput[],
  characterName: string | null | undefined,
): SessionDisplayMeta {
  const groupKey = getSessionGroupKey(session);
  const siblings = allSessions.filter(
    (item) => getSessionGroupKey(item) === groupKey,
  );
  const hasSelf = siblings.some((item) => item.id === session.id);
  const pool = hasSelf ? siblings : [...siblings, session];
  pool.sort(
    (a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id),
  );
  const idx = pool.findIndex((item) => item.id === session.id) + 1;
  return resolveWithIndex(
    session,
    idx > 0 ? idx : 1,
    isGeneralSession(session) ? GENERAL_ASSISTANT_DISPLAY_NAME : characterName,
  );
}
