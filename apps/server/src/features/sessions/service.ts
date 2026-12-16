import {
  type AssistantProfile,
  AssistantProfileSchema,
  type CreateSessionInput,
  type DeleteMessageNodeResponse,
  type EditMessageNodeInput,
  type ForkSessionInput,
  type MessageNodeDto,
  type MessageNodeMetadata,
  MessageNodeMetadataSchema,
  type MessageRole,
  type SessionDetailDto,
  type SessionExportJson,
  SessionExportJsonSchema,
  SessionExportJsonlMessageSchema,
  SessionExportJsonlMetaSchema,
  type SessionSummaryDto,
  type StaticLoreLock,
  StaticLoreLockSchema,
  type UpdateSessionInput,
  type WorldStateSnapshot,
  WorldStateSnapshotSchema,
} from "@parallax/shared";
import * as v from "valibot";
import type { SqliteDb } from "../../db/database.ts";
import { runImmediateTransaction } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { sanitizeExportFilename } from "../../lib/http-transfer.ts";
import { createId } from "../../lib/ids.ts";
import {
  getCharacterById,
  getSessionCharacter,
  listPersonas,
} from "../characters/service.ts";
import { stripThinkTags } from "../runtime/think-splitter.ts";
import { resetForkActionsInTx } from "../tools/policy-store.ts";
import { assertContinuationTarget, hasChildNode, resolveDescendantLeaf, setActiveLeafInTx } from "./branches.ts";
import { assertPersonaExists, createSessionInTx, resolveGreeting } from "./creation.ts";
import {
  mergeSamplingParams,
  parseSamplingParamsJson,
  parseStoredSamplingParamsJson,
  serializeStoredSamplingParams,
} from "./sampling-params.ts";

export interface NodeMemoryInvalidationHooks {
  readonly onMessageEditedInTx?: (conn: SqliteDb, sessionId: string, nodeId: string) => void;
  readonly onBeforeInvalidateNodeMemoriesInTx?: (
    conn: SqliteDb,
    sessionId: string,
    nodeIds: readonly string[],
  ) => void;
  readonly onNodeMemoryInvalidated?: (
    sessionId: string,
    nodeId: string,
  ) => void;
  readonly shouldRetryFailedNodeExtraction?: (
    sessionId: string,
    nodeId: string,
  ) => boolean;
}

export interface ForkSessionHooks {
  readonly isNodeExtracting?: (nodeId: string) => boolean;
  readonly onAfterForkInTx?: (
    conn: SqliteDb,
    args: {
      readonly sourceSessionId: string;
      readonly targetSessionId: string;
      readonly nodeIdMap: ReadonlyMap<string, string>;
    },
  ) => void;
}

export interface LoopForkSessionHooks {
  readonly isNodeExtracting?: (nodeId: string) => boolean;
  readonly onAfterLoopForkInTx?: (
    conn: SqliteDb,
    args: {
      readonly sourceSessionId: string;
      readonly targetSessionId: string;
      readonly fromNodeId: string;
      readonly nodeIdMap: ReadonlyMap<string, string>;
      readonly activeAncestryNodeIds: readonly string[];
    },
  ) => void;
}

export interface SessionServiceDeps
  extends NodeMemoryInvalidationHooks,
    ForkSessionHooks,
    LoopForkSessionHooks {
  readonly db: SqliteDb;
  readonly onNodeStarred?: (sessionId: string, nodeId: string) => void;
  readonly onBeforeDeleteSessionInTx?: (
    conn: SqliteDb,
    sessionId: string,
  ) => void;
  readonly isSessionStreaming?: (sessionId: string) => boolean;
  readonly abortSessionStream?: (sessionId: string) => boolean;
  readonly isSleepPending?: (sessionId: string) => boolean;
  readonly preemptSleep?: (sessionId: string) => void;
}

export interface SessionSummaryRow {
  id: string;
  character_id: string;
  assistant_profile: AssistantProfile;
  persona_id: string | null;
  title: string;
  active_leaf_id: string | null;
  sampling_params_json: string;
  loop_count: number;
  message_count: number;
  version: number;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface MessageNodeRow {
  id: string;
  session_id: string;
  parent_id: string | null;
  role: MessageRole;
  content: string;
  sibling_index: number;
  greeting_index: number | null;
  starred: number;
  metadata_json: string;
  state_snapshot_json: string | null;
  episode_summary: string | null;
  memory_extracted_at: number | null;
  version: number;
  created_at_ms: number;
  updated_at_ms: number;
}

export { resolveDescendantLeaf } from "./branches.ts";

export const SESSION_SUMMARY_SELECT = `
  SELECT
    s.id,
    s.character_id,
    s.assistant_profile,
    s.persona_id,
    s.title,
    s.active_leaf_id,
    s.sampling_params_json,
    s.loop_count,
    (SELECT COUNT(*) FROM message_nodes m WHERE m.session_id = s.id) AS message_count,
    s.version,
    s.created_at_ms,
    s.updated_at_ms
  FROM sessions s
`;

let lastWriteTimestampMs = 0;

export function nextWriteTimestampMs(): number {
  const now = Date.now();
  lastWriteTimestampMs =
    now > lastWriteTimestampMs ? now : lastWriteTimestampMs + 1;
  return lastWriteTimestampMs;
}

/** Reads the internal derived session-level small-book static prefix lock. */
export function getSessionStaticLoreLock(
  db: SqliteDb,
  sessionId: string,
): StaticLoreLock | null {
  const row = db
    .prepare("SELECT sampling_params_json FROM sessions WHERE id = ?")
    .get(sessionId) as { sampling_params_json: string } | undefined;
  if (!row) {
    return null;
  }
  return parseStoredSamplingParamsJson(row.sampling_params_json).staticLoreLock ?? null;
}

/**
 * Persists the derived session-level `staticLoreLock` inside `sessions.sampling_params_json`
 * without incrementing optimistic `version` or `updated_at_ms` so active parameter editors
 * do not receive spurious self-412 conflicts (single-writer owner: `sessions`).
 */
export function saveSessionStaticLoreLock(
  db: SqliteDb,
  sessionId: string,
  lock: StaticLoreLock,
): void {
  const validated = v.parse(StaticLoreLockSchema, lock);
  runImmediateTransaction(db, (conn) => {
    const row = conn
      .prepare("SELECT sampling_params_json FROM sessions WHERE id = ?")
      .get(sessionId) as { sampling_params_json: string } | undefined;
    if (!row) {
      return;
    }
    const stored = parseStoredSamplingParamsJson(row.sampling_params_json);
    if (stored.unparseable) {
      return;
    }
    const nextJson = serializeStoredSamplingParams(
      stored.params,
      validated,
      stored.unknownFields,
    );
    if (nextJson === row.sampling_params_json) {
      return;
    }
    conn
      .prepare("UPDATE sessions SET sampling_params_json = ? WHERE id = ?")
      .run(nextJson, sessionId);
  });
}

function parseMessageNodeMetadataJson(raw: string): MessageNodeMetadata {
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = v.safeParse(MessageNodeMetadataSchema, parsed);
    return result.success ? result.output : {};
  } catch {
    return {};
  }
}

export function parseWorldStateSnapshotJson(
  raw: string | null | undefined,
): WorldStateSnapshot | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = v.safeParse(WorldStateSnapshotSchema, parsed);
    return result.success ? result.output : null;
  } catch {
    return null;
  }
}

function mergeMessageNodeMetadata(
  existing: MessageNodeMetadata,
  patch?: Partial<MessageNodeMetadata>,
): MessageNodeMetadata {
  if (!patch) {
    return existing;
  }
  const merged: MessageNodeMetadata = { ...existing };
  if (patch.thinking !== undefined) {
    merged.thinking = patch.thinking;
  }
  if (patch.modelId !== undefined) {
    merged.modelId = patch.modelId;
  }
  if (patch.providerId !== undefined) {
    merged.providerId = patch.providerId;
  }
  if (patch.promptTokens !== undefined) {
    merged.promptTokens = patch.promptTokens;
  }
  if (patch.cacheReadTokens !== undefined) {
    merged.cacheReadTokens = patch.cacheReadTokens;
  }
  if (patch.cacheWriteTokens !== undefined) {
    merged.cacheWriteTokens = patch.cacheWriteTokens;
  }
  if (patch.reasoningTokens !== undefined) {
    merged.reasoningTokens = patch.reasoningTokens;
  }
  if (patch.wirePrefixHash !== undefined) {
    merged.wirePrefixHash = patch.wirePrefixHash;
  }
  if (patch.estimatedPromptTokens !== undefined) {
    merged.estimatedPromptTokens = patch.estimatedPromptTokens;
  }
  if (patch.completionTokens !== undefined) {
    merged.completionTokens = patch.completionTokens;
  }
  if (patch.finishReason !== undefined) {
    merged.finishReason = patch.finishReason;
  }
  if ("emptyReason" in patch) {
    if (patch.emptyReason === undefined) {
      delete merged.emptyReason;
    } else {
      merged.emptyReason = patch.emptyReason;
    }
  }
  if (patch.executionMode !== undefined) {
    merged.executionMode = patch.executionMode;
  }
  if (patch.sceneBrief !== undefined) {
    merged.sceneBrief = patch.sceneBrief;
  }
  if (patch.usedPrewarmedBrief !== undefined) {
    merged.usedPrewarmedBrief = patch.usedPrewarmedBrief;
  }
  if (patch.retrievedTrace !== undefined) {
    merged.retrievedTrace = patch.retrievedTrace;
  }
  return merged;
}

function sessionRowToDto(row: SessionSummaryRow): SessionSummaryDto {
  return {
    id: row.id,
    characterId: row.character_id,
    assistantProfile: v.parse(AssistantProfileSchema, row.assistant_profile),
    personaId: row.persona_id,
    title: row.title,
    activeLeafId: row.active_leaf_id,
    samplingParams: parseSamplingParamsJson(row.sampling_params_json),
    loopCount: row.loop_count,
    messageCount: row.message_count,
    version: row.version,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function messageNodeRowToDto(
  row: MessageNodeRow,
  siblingIds: string[],
): MessageNodeDto {
  const normalizedSiblings = siblingIds.length > 0 ? siblingIds : [row.id];
  const foundIndex = normalizedSiblings.indexOf(row.id);
  return {
    id: row.id,
    sessionId: row.session_id,
    parentId: row.parent_id,
    role: row.role,
    content: row.content,
    siblingIndex: foundIndex >= 0 ? foundIndex : 0,
    siblingCount: normalizedSiblings.length,
    siblingIds: normalizedSiblings,
    greetingIndex: row.greeting_index,
    starred: row.starred === 1,
    metadata: parseMessageNodeMetadataJson(row.metadata_json),
    episodeSummary: row.episode_summary,
    memoryExtractedAt: row.memory_extracted_at,
    version: row.version,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function fetchSiblingIds(
  conn: SqliteDb,
  sessionId: string,
  parentId: string | null,
): string[] {
  const rows =
    parentId === null
      ? (conn
          .prepare(
            `SELECT id FROM message_nodes
             WHERE session_id = ? AND parent_id IS NULL
             ORDER BY sibling_index ASC, created_at_ms ASC, id ASC`,
          )
          .all(sessionId) as Array<{ id: string }>)
      : (conn
          .prepare(
            `SELECT id FROM message_nodes
             WHERE session_id = ? AND parent_id = ?
             ORDER BY sibling_index ASC, created_at_ms ASC, id ASC`,
          )
          .all(sessionId, parentId) as Array<{ id: string }>);
  return rows.map((r) => r.id);
}

function getNextSiblingIndex(
  conn: SqliteDb,
  sessionId: string,
  parentId: string | null,
): number {
  const row =
    parentId === null
      ? (conn
          .prepare(
            `SELECT COALESCE(MAX(sibling_index), -1) + 1 AS next_index
             FROM message_nodes
             WHERE session_id = ? AND parent_id IS NULL`,
          )
          .get(sessionId) as { next_index: number })
      : (conn
          .prepare(
            `SELECT COALESCE(MAX(sibling_index), -1) + 1 AS next_index
             FROM message_nodes
             WHERE session_id = ? AND parent_id = ?`,
          )
          .get(sessionId, parentId) as { next_index: number });
  return row.next_index;
}

function assertSessionExists(conn: SqliteDb, sessionId: string): void {
  const existing = conn
    .prepare("SELECT id FROM sessions WHERE id = ?")
    .get(sessionId) as { id: string } | undefined;
  if (!existing) {
    throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
  }
}

export function resolveAncestryRows(
  conn: SqliteDb,
  sessionId: string,
  leafNodeId: string,
): {
  readonly chain: MessageNodeRow[];
  readonly siblingIdsByParent: Map<string | null, string[]>;
} {
  const allRows = conn
    .prepare(
      `SELECT * FROM message_nodes
       WHERE session_id = ?
       ORDER BY sibling_index ASC, created_at_ms ASC, id ASC`,
    )
    .all(sessionId) as MessageNodeRow[];

  const byId = new Map<string, MessageNodeRow>();
  const siblingIdsByParent = new Map<string | null, string[]>();

  for (const row of allRows) {
    byId.set(row.id, row);
    const list = siblingIdsByParent.get(row.parent_id);
    if (list) {
      list.push(row.id);
    } else {
      siblingIdsByParent.set(row.parent_id, [row.id]);
    }
  }

  const reversedChain: MessageNodeRow[] = [];
  const visited = new Set<string>();
  let currId: string | null = leafNodeId;

  while (currId !== null) {
    if (visited.has(currId)) {
      break;
    }
    const row = byId.get(currId);
    if (!row) {
      break;
    }
    visited.add(currId);
    reversedChain.push(row);
    currId = row.parent_id;
  }

  reversedChain.reverse();
  return { chain: reversedChain, siblingIdsByParent };
}

export function listSessions(
  db: SqliteDb,
  characterId?: string,
): SessionSummaryDto[] {
  const rows =
    characterId !== undefined
      ? (db
          .prepare(
            `${SESSION_SUMMARY_SELECT}
             WHERE s.character_id = ?
             ORDER BY s.updated_at_ms DESC, s.created_at_ms DESC, s.id DESC`,
          )
          .all(characterId) as SessionSummaryRow[])
      : (db
          .prepare(
            `${SESSION_SUMMARY_SELECT}
             ORDER BY s.updated_at_ms DESC, s.created_at_ms DESC, s.id DESC`,
          )
          .all() as SessionSummaryRow[]);

  return rows.map(sessionRowToDto);
}

/** Recheck opt-in after asynchronous work without loading or counting messages. */
export function generalMemoryEnabled(db: SqliteDb, id: string): boolean {
  const row = db.prepare<[string], { sampling_params_json: string }>(
    "SELECT sampling_params_json FROM sessions WHERE id = ? AND assistant_profile = 'general'",
  ).get(id);
  return !!row && parseSamplingParamsJson(row.sampling_params_json).memoryExtractionEnabled === true;
}

/** Avoid counting the entire message tree on every tool authorization check. */
export function getSessionToolContext(db: SqliteDb, id: string) {
  type ContextRow = Pick<SessionSummaryRow, "character_id" | "assistant_profile" | "sampling_params_json">
    & { branch_confirmation_required: number; branch_revision: number; active_leaf_id: string | null };
  const row = db.prepare<[string], ContextRow>(
    "SELECT character_id, assistant_profile, sampling_params_json, branch_confirmation_required, branch_revision, active_leaf_id FROM sessions WHERE id = ?",
  ).get(id);
  if (!row) return null;
  return {
    id, characterId: row.character_id,
    revision: row.branch_revision, leaf: row.active_leaf_id,
    branchConfirmationRequired: row.branch_confirmation_required === 1,
    assistantProfile: v.parse(AssistantProfileSchema, row.assistant_profile),
    arm: parseSamplingParamsJson(row.sampling_params_json).toolRetrievalArm ?? "st_keyword" as const,
  };
}

export function getSessionSummary(
  db: SqliteDb,
  sessionId: string,
): SessionSummaryDto | null {
  const row = db
    .prepare(`${SESSION_SUMMARY_SELECT} WHERE s.id = ?`)
    .get(sessionId) as SessionSummaryRow | undefined;
  return row ? sessionRowToDto(row) : null;
}

export function getMessageNode(
  db: SqliteDb,
  sessionId: string,
  nodeId: string,
): MessageNodeDto | null {
  const row = db
    .prepare("SELECT * FROM message_nodes WHERE id = ? AND session_id = ?")
    .get(nodeId, sessionId) as MessageNodeRow | undefined;
  if (!row) {
    return null;
  }
  const siblingIds = fetchSiblingIds(db, sessionId, row.parent_id);
  return messageNodeRowToDto(row, siblingIds);
}

export function resolveAncestry(
  db: SqliteDb,
  sessionId: string,
  leafNodeId?: string | null,
): MessageNodeDto[] {
  let targetLeafId: string | null;
  if (leafNodeId === undefined) {
    const sessionRow = db
      .prepare("SELECT active_leaf_id FROM sessions WHERE id = ?")
      .get(sessionId) as { active_leaf_id: string | null } | undefined;
    targetLeafId = sessionRow?.active_leaf_id ?? null;
  } else {
    targetLeafId = leafNodeId;
  }

  if (targetLeafId === null || targetLeafId.length === 0) {
    return [];
  }

  const { chain, siblingIdsByParent } = resolveAncestryRows(
    db,
    sessionId,
    targetLeafId,
  );
  return chain.map((row) =>
    messageNodeRowToDto(row, siblingIdsByParent.get(row.parent_id) ?? [row.id]),
  );
}

export interface GetSessionDetailOptions {
  readonly sleepPending?: boolean;
}

export function getSessionDetail(
  db: SqliteDb,
  sessionId: string,
  options?: GetSessionDetailOptions,
): SessionDetailDto {
  const sleepPending = options?.sleepPending ?? false;
  const session = getSessionSummary(db, sessionId);
  if (!session) {
    throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
  }
  if (session.activeLeafId === null || session.activeLeafId.length === 0) {
    return {
      session,
      ancestry: [],
      activeWorldSnapshot: null,
      sleepPending,
      serverNowMs: Date.now(),
    };
  }
  const { chain, siblingIdsByParent } = resolveAncestryRows(
    db,
    sessionId,
    session.activeLeafId,
  );
  const ancestry = chain.map((row) =>
    messageNodeRowToDto(row, siblingIdsByParent.get(row.parent_id) ?? [row.id]),
  );
  const leafRow = chain.at(-1);
  const activeWorldSnapshot =
    leafRow && leafRow.id === session.activeLeafId
      ? parseWorldStateSnapshotJson(leafRow.state_snapshot_json)
      : null;
  return {
    session,
    ancestry,
    activeLeafHasChildren: siblingIdsByParent.has(session.activeLeafId),
    activeWorldSnapshot,
    sleepPending,
    serverNowMs: Date.now(),
  };
}

export function createSession(
  db: SqliteDb,
  input: CreateSessionInput,
): SessionDetailDto {
  return runImmediateTransaction(db, (conn) => {
    const sessionId = createSessionInTx(conn, input, nextWriteTimestampMs);
    return getSessionDetail(conn, sessionId);
  });
}

export function updateSession(
  db: SqliteDb,
  sessionId: string,
  input: UpdateSessionInput,
): SessionSummaryDto {
  return runImmediateTransaction(db, (conn) => {
    const existing = conn
      .prepare(`${SESSION_SUMMARY_SELECT} WHERE s.id = ?`)
      .get(sessionId) as SessionSummaryRow | undefined;

    if (!existing) {
      throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
    }

    if (
      input.expectedVersion !== undefined &&
      existing.version !== input.expectedVersion
    ) {
      throw new AppError(
        412,
        "CONFLICT_STALE_VERSION",
        "Session was updated elsewhere; reload before saving.",
      );
    }

    if (existing.assistant_profile === "general" && input.personaId != null) {
      throw new AppError(400, "VALIDATION_FAILED", "General chat has no roleplay persona.");
    }
    let nextPersonaId = existing.persona_id;
    if (input.personaId !== undefined) {
      if (input.personaId === null) {
        nextPersonaId = null;
      } else {
        assertPersonaExists(conn, input.personaId);
        nextPersonaId = input.personaId;
      }
    }

    const nextTitle = input.title ?? existing.title;
    const storedParams = parseStoredSamplingParamsJson(
      existing.sampling_params_json,
    );
    const nextParams =
      input.samplingParams !== undefined
        ? mergeSamplingParams(storedParams.params, input.samplingParams)
        : storedParams.params;
    const nextParamsJson =
      storedParams.unparseable && input.samplingParams === undefined
        ? existing.sampling_params_json
        : serializeStoredSamplingParams(
            nextParams,
            storedParams.staticLoreLock,
            storedParams.unknownFields,
          );
    const now = nextWriteTimestampMs();

    if (input.expectedVersion !== undefined) {
      const result = conn
        .prepare(
          `UPDATE sessions
           SET title = ?, persona_id = ?, sampling_params_json = ?,
               version = version + 1, updated_at_ms = ?
           WHERE id = ? AND version = ?`,
        )
        .run(
          nextTitle,
          nextPersonaId,
          nextParamsJson,
          now,
          sessionId,
          input.expectedVersion,
        );
      if (result.changes === 0) {
        throw new AppError(
          412,
          "CONFLICT_STALE_VERSION",
          "Session was updated elsewhere; reload before saving.",
        );
      }
    } else {
      conn
        .prepare(
          `UPDATE sessions
           SET title = ?, persona_id = ?, sampling_params_json = ?,
               version = version + 1, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(nextTitle, nextPersonaId, nextParamsJson, now, sessionId);
    }

    const updated = conn
      .prepare(`${SESSION_SUMMARY_SELECT} WHERE s.id = ?`)
      .get(sessionId) as SessionSummaryRow;
    return sessionRowToDto(updated);
  });
}

export function deleteSession(
  db: SqliteDb,
  sessionId: string,
  hooks?: {
    readonly onBeforeDeleteSessionInTx?: (
      conn: SqliteDb,
      sessionId: string,
    ) => void;
  },
): void {
  const deleted = runImmediateTransaction(db, (conn) => {
    hooks?.onBeforeDeleteSessionInTx?.(conn, sessionId);
    const res = conn.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
    return res.changes;
  });

  if (deleted === 0) {
    throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
  }
}

export function switchGreeting(
  db: SqliteDb,
  sessionId: string,
  greetingIndex: number,
): SessionDetailDto {
  return runImmediateTransaction(db, (conn) => {
    const sessionRow = conn
      .prepare("SELECT id, character_id, assistant_profile FROM sessions WHERE id = ?")
      .get(sessionId) as Pick<SessionSummaryRow, "id" | "character_id" | "assistant_profile"> | undefined;

    if (!sessionRow) {
      throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
    }

    if (sessionRow.assistant_profile === "general") {
      throw new AppError(400, "VALIDATION_FAILED", "General chat has no greeting.");
    }
    const character = getCharacterById(conn, sessionRow.character_id);
    if (!character) {
      throw new AppError(404, "CHARACTER_NOT_FOUND", "Character not found.");
    }

    const content = resolveGreeting(character, greetingIndex);
    const existingRoot = conn
      .prepare(
        `SELECT id FROM message_nodes
         WHERE session_id = ?
           AND parent_id IS NULL
           AND role = 'assistant'
           AND greeting_index = ?
         ORDER BY sibling_index ASC, created_at_ms ASC, id ASC
         LIMIT 1`,
      )
      .get(sessionId, greetingIndex) as { id: string } | undefined;

    const now = nextWriteTimestampMs();
    let targetLeafId: string | null;

    if (existingRoot) {
      targetLeafId = resolveDescendantLeaf(conn, sessionId, existingRoot.id);
    } else {
      if (content.trim().length === 0) {
        // Align with createSession: never insert an empty assistant root node.
        const existingUserRoot = conn
          .prepare(
            `SELECT id FROM message_nodes
             WHERE session_id = ?
               AND parent_id IS NULL
               AND role = 'user'
               AND trim(content) != ''
             ORDER BY updated_at_ms DESC, created_at_ms DESC, sibling_index DESC, id DESC
             LIMIT 1`,
          )
          .get(sessionId) as { id: string } | undefined;
        targetLeafId = existingUserRoot
          ? resolveDescendantLeaf(conn, sessionId, existingUserRoot.id)
          : null;
      } else {
        const nextIndex = getNextSiblingIndex(conn, sessionId, null);
        const newRootId = createId("msg");
        conn
          .prepare(
            `INSERT INTO message_nodes (
               id, session_id, parent_id, role, content, sibling_index,
               greeting_index, starred, metadata_json, state_snapshot_json,
               episode_summary, memory_extracted_at, version, created_at_ms, updated_at_ms
             ) VALUES (?, ?, NULL, 'assistant', ?, ?, ?, 0, '{}', NULL, NULL, NULL, 1, ?, ?)`,
          )
          .run(newRootId, sessionId, content, nextIndex, greetingIndex, now, now);
        targetLeafId = newRootId;
      }
    }

    // Opening choices alone are not conversation history, even on a return
    // to a greeting already materialized as a root.
    const newGreeting = (!existingRoot && content.trim().length > 0) ||
      !conn.prepare("SELECT 1 FROM message_nodes WHERE session_id=? AND role='user' LIMIT 1").get(sessionId);
    setActiveLeafInTx(conn, sessionId, targetLeafId, now, newGreeting ? "new-root" : "select");

    return getSessionDetail(conn, sessionId);
  });
}

export function selectBranch(
  db: SqliteDb,
  sessionId: string,
  nodeId: string,
): SessionDetailDto {
  return runImmediateTransaction(db, (conn) => {
    assertSessionExists(conn, sessionId);

    const targetNode = conn
      .prepare("SELECT id FROM message_nodes WHERE id = ? AND session_id = ?")
      .get(nodeId, sessionId) as { id: string } | undefined;

    if (!targetNode) {
      throw new AppError(
        404,
        "MESSAGE_NODE_NOT_FOUND",
        "Message node not found in this session.",
      );
    }

    const leafId = resolveDescendantLeaf(conn, sessionId, nodeId);
    const now = nextWriteTimestampMs();

    setActiveLeafInTx(conn, sessionId, leafId, now, "select");

    return getSessionDetail(conn, sessionId);
  });
}

function clearSubtreeEpisodeSummariesInTx(
  conn: SqliteDb,
  sessionId: string,
  rootNodeId: string,
): void {
  conn
    .prepare(
      `WITH RECURSIVE subtree(id) AS (
         SELECT id FROM message_nodes WHERE id = ? AND session_id = ?
         UNION ALL
         SELECT m.id FROM message_nodes m
         INNER JOIN subtree s ON m.parent_id = s.id
         WHERE m.session_id = ?
       )
       UPDATE message_nodes
       SET episode_summary = NULL
       WHERE id IN (SELECT id FROM subtree)
         AND episode_summary IS NOT NULL`,
    )
    .run(rootNodeId, sessionId, sessionId);
}

export function editMessageNode(
  db: SqliteDb,
  sessionId: string,
  nodeId: string,
  input: EditMessageNodeInput,
  hooks?: NodeMemoryInvalidationHooks,
): MessageNodeDto {
  const { dto, reextractNodeIds } = runImmediateTransaction(db, (conn) => {
    assertSessionExists(conn, sessionId);

    const existing = conn
      .prepare("SELECT * FROM message_nodes WHERE id = ? AND session_id = ?")
      .get(nodeId, sessionId) as MessageNodeRow | undefined;

    if (!existing) {
      throw new AppError(
        404,
        "MESSAGE_NODE_NOT_FOUND",
        "Message node not found in this session.",
      );
    }

    if (
      input.expectedVersion !== undefined &&
      existing.version !== input.expectedVersion
    ) {
      throw new AppError(
        412,
        "CONFLICT_STALE_VERSION",
        "Message node was updated elsewhere; reload before saving.",
      );
    }

    const now = nextWriteTimestampMs();

    if (input.expectedVersion !== undefined) {
      const result = conn
        .prepare(
          `UPDATE message_nodes
           SET content = ?, version = version + 1, updated_at_ms = ?
           WHERE id = ? AND session_id = ? AND version = ?`,
        )
        .run(input.content, now, nodeId, sessionId, input.expectedVersion);
      if (result.changes === 0) {
        throw new AppError(
          412,
          "CONFLICT_STALE_VERSION",
          "Message node was updated elsewhere; reload before saving.",
        );
      }
    } else {
      conn
        .prepare(
          `UPDATE message_nodes
           SET content = ?, version = version + 1, updated_at_ms = ?
           WHERE id = ? AND session_id = ?`,
        )
        .run(input.content, now, nodeId, sessionId);
    }

    const toReextract: string[] = [];
    if (input.content !== existing.content) {
      hooks?.onMessageEditedInTx?.(conn, sessionId, nodeId);
      clearSubtreeEpisodeSummariesInTx(conn, sessionId, nodeId);

      let targetIds: string[] = [];
      if (existing.role === "assistant") {
        targetIds = [nodeId];
        if (
          existing.memory_extracted_at !== null ||
          existing.starred === 1 ||
          hooks?.shouldRetryFailedNodeExtraction?.(sessionId, nodeId) === true
        ) {
          toReextract.push(nodeId);
        }
      } else if (existing.role === "user") {
        const childRows = conn
          .prepare(
            `SELECT id, memory_extracted_at, starred FROM message_nodes
             WHERE session_id = ?
               AND parent_id = ?
               AND role = 'assistant'`,
          )
          .all(sessionId, nodeId) as Array<{
          id: string;
          memory_extracted_at: number | null;
          starred: number;
        }>;
        targetIds = childRows
          .filter(
            (row) =>
              row.memory_extracted_at !== null ||
              row.starred === 1 ||
              hooks?.shouldRetryFailedNodeExtraction?.(sessionId, row.id) ===
                true,
          )
          .map((row) => row.id);
        toReextract.push(...targetIds);
      }

      if (targetIds.length > 0) {
        hooks?.onBeforeInvalidateNodeMemoriesInTx?.(conn, sessionId, targetIds);
        const resetStmt = conn.prepare(
          "UPDATE message_nodes SET memory_extracted_at = NULL WHERE id = ? AND session_id = ?",
        );
        for (const targetId of targetIds) {
          resetStmt.run(targetId, sessionId);
        }
      }
    }

    conn
      .prepare("UPDATE sessions SET updated_at_ms = ? WHERE id = ?")
      .run(now, sessionId);

    const updated = conn
      .prepare("SELECT * FROM message_nodes WHERE id = ? AND session_id = ?")
      .get(nodeId, sessionId) as MessageNodeRow;
    const siblingIds = fetchSiblingIds(conn, sessionId, updated.parent_id);
    return {
      dto: messageNodeRowToDto(updated, siblingIds),
      reextractNodeIds: toReextract,
    };
  });

  if (hooks?.onNodeMemoryInvalidated) {
    for (const targetId of reextractNodeIds) {
      hooks.onNodeMemoryInvalidated(sessionId, targetId);
    }
  }

  return dto;
}

export function starMessageNode(
  deps: SessionServiceDeps,
  sessionId: string,
  nodeId: string,
  starred: boolean,
): MessageNodeDto {
  const updated = runImmediateTransaction(deps.db, (conn) => {
    assertSessionExists(conn, sessionId);

    const existing = conn
      .prepare("SELECT * FROM message_nodes WHERE id = ? AND session_id = ?")
      .get(nodeId, sessionId) as MessageNodeRow | undefined;

    if (!existing) {
      throw new AppError(
        404,
        "MESSAGE_NODE_NOT_FOUND",
        "Message node not found in this session.",
      );
    }

    const now = nextWriteTimestampMs();
    conn
      .prepare(
        `UPDATE message_nodes
         SET starred = ?, version = version + 1, updated_at_ms = ?
         WHERE id = ? AND session_id = ?`,
      )
      .run(starred ? 1 : 0, now, nodeId, sessionId);

    conn
      .prepare("UPDATE sessions SET updated_at_ms = ? WHERE id = ?")
      .run(now, sessionId);

    const refreshed = conn
      .prepare("SELECT * FROM message_nodes WHERE id = ? AND session_id = ?")
      .get(nodeId, sessionId) as MessageNodeRow;
    const siblingIds = fetchSiblingIds(conn, sessionId, refreshed.parent_id);
    return messageNodeRowToDto(refreshed, siblingIds);
  });

  if (
    starred &&
    deps.onNodeStarred &&
    updated.role === "assistant" &&
    stripThinkTags(updated.content).trim().length > 0
  ) {
    deps.onNodeStarred(sessionId, nodeId);
  }

  return updated;
}

export interface DeleteMessageNodeOptions {
  readonly restoreActiveLeafId?: string | null;
}

export function deleteMessageNode(
  db: SqliteDb,
  sessionId: string,
  nodeId: string,
  hooks?: NodeMemoryInvalidationHooks,
  options?: DeleteMessageNodeOptions,
): DeleteMessageNodeResponse {
  return runImmediateTransaction(db, (conn) => {
    const sessionRow = conn
      .prepare("SELECT id, active_leaf_id FROM sessions WHERE id = ?")
      .get(sessionId) as
      | { id: string; active_leaf_id: string | null }
      | undefined;

    if (!sessionRow) {
      throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
    }

    const existing = conn
      .prepare(
        "SELECT id, parent_id FROM message_nodes WHERE id = ? AND session_id = ?",
      )
      .get(nodeId, sessionId) as
      | { id: string; parent_id: string | null }
      | undefined;

    if (!existing) {
      throw new AppError(
        404,
        "MESSAGE_NODE_NOT_FOUND",
        "Message node not found in this session.",
      );
    }

    const subtreeRows = conn
      .prepare(
        `WITH RECURSIVE subtree(id) AS (
           SELECT id FROM message_nodes WHERE id = ? AND session_id = ?
           UNION ALL
           SELECT m.id FROM message_nodes m
           INNER JOIN subtree s ON m.parent_id = s.id
           WHERE m.session_id = ?
         )
         SELECT id FROM subtree`,
      )
      .all(nodeId, sessionId, sessionId) as Array<{ id: string }>;
    const deletedNodeIds = subtreeRows.map((row) => row.id);
    const deletedSet = new Set(deletedNodeIds);

    const siblingsBefore = fetchSiblingIds(conn, sessionId, existing.parent_id);
    const deletedSiblingIndex = siblingsBefore.indexOf(nodeId);

    // Clear affected subtree episode summaries before cascading delete.
    clearSubtreeEpisodeSummariesInTx(conn, sessionId, nodeId);

    // Single-writer narrow boundary: delegate non-global memory/vec purging to memory slice.
    hooks?.onBeforeInvalidateNodeMemoriesInTx?.(conn, sessionId, deletedNodeIds);

    // Foreign key ON DELETE CASCADE removes the entire descendant subtree atomically.
    conn
      .prepare("DELETE FROM message_nodes WHERE id = ? AND session_id = ?")
      .run(nodeId, sessionId);

    let nextActiveLeafId = sessionRow.active_leaf_id;
    if (options && options.restoreActiveLeafId !== undefined) {
      const preferred = options.restoreActiveLeafId;
      if (preferred === null) {
        nextActiveLeafId = null;
      } else {
        const stillExists = conn
          .prepare(
            "SELECT id FROM message_nodes WHERE id = ? AND session_id = ?",
          )
          .get(preferred, sessionId) as { id: string } | undefined;
        if (stillExists) {
          nextActiveLeafId = preferred;
        }
      }
    }

    if (nextActiveLeafId !== null && deletedSet.has(nextActiveLeafId)) {
      const fallbackSiblingId =
        deletedSiblingIndex > 0
          ? siblingsBefore[deletedSiblingIndex - 1]
          : siblingsBefore[deletedSiblingIndex + 1];
      if (fallbackSiblingId !== undefined && !deletedSet.has(fallbackSiblingId)) {
        nextActiveLeafId = resolveDescendantLeaf(
          conn,
          sessionId,
          fallbackSiblingId,
        );
      } else {
        nextActiveLeafId = existing.parent_id;
      }
    }

    const now = nextWriteTimestampMs();
    const rollback = options?.restoreActiveLeafId === existing.parent_id && sessionRow.active_leaf_id === nodeId
      && nextActiveLeafId === existing.parent_id;
    setActiveLeafInTx(conn, sessionId, nextActiveLeafId, now, rollback ? "rollback" : "select");

    const detail = getSessionDetail(conn, sessionId);
    return {
      session: detail.session,
      ancestry: detail.ancestry,
      deletedNodeIds,
      serverNowMs: detail.serverNowMs,
    };
  });
}

export function forkSessionFromNode(
  db: SqliteDb,
  sessionId: string,
  input: ForkSessionInput,
  hooks?: ForkSessionHooks,
): SessionDetailDto {
  return runImmediateTransaction(db, (conn) => {
    const sourceSession = conn
      .prepare(`${SESSION_SUMMARY_SELECT} WHERE s.id = ?`)
      .get(sessionId) as SessionSummaryRow | undefined;

    if (!sourceSession) {
      throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
    }

    const targetNode = conn
      .prepare("SELECT id FROM message_nodes WHERE id = ? AND session_id = ?")
      .get(input.fromNodeId, sessionId) as { id: string } | undefined;

    if (!targetNode) {
      throw new AppError(
        404,
        "MESSAGE_NODE_NOT_FOUND",
        "Message node not found in this session.",
      );
    }

    const { chain } = resolveAncestryRows(conn, sessionId, input.fromNodeId);
    if (chain.length === 0) {
      throw new AppError(
        404,
        "MESSAGE_NODE_NOT_FOUND",
        "Message node not found in this session.",
      );
    }

    const idMap = new Map<string, string>();
    for (const node of chain) {
      idMap.set(node.id, createId("msg"));
    }

    const newSessionId = createId("sess");
    const clonedLeafId = idMap.get(input.fromNodeId) ?? null;
    const now = nextWriteTimestampMs();
    const requestedTitle = input.title?.trim() ?? "";
    const forkedTitle =
      requestedTitle.length > 0
        ? requestedTitle
        : `${sourceSession.title} (分支)`.slice(0, 160);

    conn
      .prepare(
        `INSERT INTO sessions (
           id, character_id, assistant_profile, persona_id, title, active_leaf_id,
           sampling_params_json, loop_count, version, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        newSessionId,
        sourceSession.character_id,
        sourceSession.assistant_profile,
        sourceSession.persona_id,
        forkedTitle,
        clonedLeafId,
        sourceSession.sampling_params_json,
        sourceSession.loop_count,
        now,
        now,
      );

    resetForkActionsInTx(conn, newSessionId);
    // A general fork carries the selected conversation, not another session's memory store.
    const cloneMemories = sourceSession.assistant_profile === "general" ? undefined : hooks?.onAfterForkInTx;
    const preserveExtractedAt = cloneMemories !== undefined;
    const insertNodeStmt = conn.prepare(
      `INSERT INTO message_nodes (
         id, session_id, parent_id, role, content, sibling_index,
         greeting_index, starred, metadata_json, state_snapshot_json,
         episode_summary, memory_extracted_at, version, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    );

    for (const node of chain) {
      const clonedId = idMap.get(node.id);
      if (!clonedId) {
        continue;
      }
      const clonedParentId =
        node.parent_id !== null ? (idMap.get(node.parent_id) ?? null) : null;

      insertNodeStmt.run(
        clonedId,
        newSessionId,
        clonedParentId,
        node.role,
        node.content,
        node.greeting_index,
        node.starred,
        node.metadata_json,
        node.state_snapshot_json,
        sourceSession.assistant_profile === "general" ? null : node.episode_summary,
        preserveExtractedAt && !hooks?.isNodeExtracting?.(node.id)
          ? node.memory_extracted_at
          : null,
        node.created_at_ms,
        now,
      );
    }

    cloneMemories?.(conn, {
      sourceSessionId: sessionId,
      targetSessionId: newSessionId,
      nodeIdMap: idMap,
    });

    return getSessionDetail(conn, newSessionId);
  });
}

function appendMessageNodeInternal(
  db: SqliteDb,
  sessionId: string,
  parentId: string | null,
  role: MessageRole,
  content: string,
  metadata: MessageNodeMetadata,
  greetingIndex: number | null,
): MessageNodeDto {
  return runImmediateTransaction(db, (conn) => {
    assertSessionExists(conn, sessionId);

    if (parentId !== null) {
      const parentExists = conn
        .prepare("SELECT id FROM message_nodes WHERE id = ? AND session_id = ?")
        .get(parentId, sessionId) as { id: string } | undefined;
      if (!parentExists) {
        throw new AppError(
          404,
          "MESSAGE_NODE_NOT_FOUND",
          "Parent message node not found in this session.",
        );
      }
    }

    const nodeId = createId("msg");
    const siblingIndex = getNextSiblingIndex(conn, sessionId, parentId);
    const now = nextWriteTimestampMs();

    conn
      .prepare(
        `INSERT INTO message_nodes (
           id, session_id, parent_id, role, content, sibling_index,
           greeting_index, starred, metadata_json, state_snapshot_json,
           episode_summary, memory_extracted_at, version, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, NULL, NULL, 1, ?, ?)`,
      )
      .run(
        nodeId,
        sessionId,
        parentId,
        role,
        content,
        siblingIndex,
        greetingIndex,
        JSON.stringify(metadata),
        now,
        now,
      );

    setActiveLeafInTx(conn, sessionId, nodeId, now, { parentId, assistant: role === "assistant" });

    const inserted = conn
      .prepare("SELECT * FROM message_nodes WHERE id = ?")
      .get(nodeId) as MessageNodeRow;
    const siblingIds = fetchSiblingIds(conn, sessionId, parentId);
    return messageNodeRowToDto(inserted, siblingIds);
  });
}

export function appendUserNode(
  db: SqliteDb,
  sessionId: string,
  parentId: string | null,
  content: string,
): MessageNodeDto {
  return appendMessageNodeInternal(
    db,
    sessionId,
    parentId,
    "user",
    content,
    {},
    null,
  );
}

export function appendAssistantNode(
  db: SqliteDb,
  sessionId: string,
  parentId: string | null,
  content: string,
  metadata?: MessageNodeMetadata,
  greetingIndex?: number | null,
): MessageNodeDto {
  return appendMessageNodeInternal(
    db,
    sessionId,
    parentId,
    "assistant",
    content,
    metadata ?? {},
    greetingIndex ?? null,
  );
}

export function appendToAssistantNode(
  db: SqliteDb,
  sessionId: string,
  nodeId: string,
  deltaText: string,
  metadataPatch?: Partial<MessageNodeMetadata>,
  hooks?: NodeMemoryInvalidationHooks,
): MessageNodeDto {
  const { dto, shouldReextract } = runImmediateTransaction(db, (conn) => {
    const session = conn.prepare<[string], { active_leaf_id: string | null }>(
      "SELECT active_leaf_id FROM sessions WHERE id=?",
    ).get(sessionId);
    if (!session) throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");

    const existing = conn
      .prepare("SELECT * FROM message_nodes WHERE id = ? AND session_id = ?")
      .get(nodeId, sessionId) as MessageNodeRow | undefined;

    if (!existing) {
      throw new AppError(
        404,
        "MESSAGE_NODE_NOT_FOUND",
        "Message node not found in this session.",
      );
    }

    if (existing.role !== "assistant") {
      throw new AppError(
        400,
        "VALIDATION_FAILED",
        "Only assistant message nodes can be continued.",
      );
    }

    assertContinuationTarget(nodeId, session.active_leaf_id, hasChildNode(conn, sessionId, nodeId));
    const nextContent = existing.content + deltaText;
    const existingMetadata = parseMessageNodeMetadataJson(existing.metadata_json);
    const nextMetadata = mergeMessageNodeMetadata(
      existingMetadata,
      metadataPatch,
    );
    const now = nextWriteTimestampMs();

    conn
      .prepare(
        `UPDATE message_nodes
         SET content = ?, metadata_json = ?, version = version + 1, updated_at_ms = ?
         WHERE id = ? AND session_id = ?`,
      )
      .run(
        nextContent,
        JSON.stringify(nextMetadata),
        now,
        nodeId,
        sessionId,
      );

    let reextract = false;
    if (deltaText.length > 0) {
      clearSubtreeEpisodeSummariesInTx(conn, sessionId, nodeId);
      hooks?.onBeforeInvalidateNodeMemoriesInTx?.(conn, sessionId, [nodeId]);
      conn
        .prepare(
          "UPDATE message_nodes SET memory_extracted_at = NULL WHERE id = ? AND session_id = ?",
        )
        .run(nodeId, sessionId);
      reextract = existing.memory_extracted_at !== null || existing.starred === 1;
    }

    conn
      .prepare("UPDATE sessions SET updated_at_ms = ? WHERE id = ?")
      .run(now, sessionId);

    const refreshed = conn
      .prepare("SELECT * FROM message_nodes WHERE id = ? AND session_id = ?")
      .get(nodeId, sessionId) as MessageNodeRow;
    const siblingIds = fetchSiblingIds(conn, sessionId, refreshed.parent_id);
    return {
      dto: messageNodeRowToDto(refreshed, siblingIds),
      shouldReextract: reextract,
    };
  });

  if (shouldReextract && hooks?.onNodeMemoryInvalidated) {
    hooks.onNodeMemoryInvalidated(sessionId, nodeId);
  }

  return dto;
}

export function updateNodeEpisodeSummary(
  db: SqliteDb,
  nodeId: string,
  summary: string,
  options?: {
    readonly onlyIfEmpty?: boolean;
    readonly expectedChunkVersions?: ReadonlyArray<{
      readonly id: string;
      readonly version: number;
    }>;
    readonly clearSupersededSummaryNodeIds?: readonly string[];
  },
): boolean {
  return runImmediateTransaction(db, (conn) => {
    if (options?.expectedChunkVersions && options.expectedChunkVersions.length > 0) {
      const selectVersionStmt = conn.prepare(
        "SELECT version FROM message_nodes WHERE id = ?",
      );
      for (const expected of options.expectedChunkVersions) {
        const row = selectVersionStmt.get(expected.id) as
          | { version: number }
          | undefined;
        if (!row || row.version !== expected.version) {
          return false;
        }
      }
    }

    const clearLegacySummaries = () => {
      if (
        !options?.clearSupersededSummaryNodeIds ||
        options.clearSupersededSummaryNodeIds.length === 0
      ) {
        return;
      }
      const clearStmt = conn.prepare(
        "UPDATE message_nodes SET episode_summary = NULL WHERE id = ? AND id != ? AND episode_summary IS NOT NULL",
      );
      for (const staleId of options.clearSupersededSummaryNodeIds) {
        clearStmt.run(staleId, nodeId);
      }
    };

    if (options?.onlyIfEmpty) {
      const res = conn
        .prepare(
          `UPDATE message_nodes
           SET episode_summary = ?
           WHERE id = ? AND (episode_summary IS NULL OR trim(episode_summary) = '')`,
        )
        .run(summary, nodeId);
      if (res.changes === 1) {
        clearLegacySummaries();
        return true;
      }
      if (options.expectedChunkVersions !== undefined) {
        return false;
      }
      const exists = conn
        .prepare("SELECT id FROM message_nodes WHERE id = ?")
        .get(nodeId) as { id: string } | undefined;
      if (!exists) {
        throw new AppError(
          404,
          "MESSAGE_NODE_NOT_FOUND",
          "Message node not found.",
        );
      }
      return false;
    }

    const res = conn
      .prepare("UPDATE message_nodes SET episode_summary = ? WHERE id = ?")
      .run(summary, nodeId);
    if (res.changes === 0) {
      throw new AppError(
        404,
        "MESSAGE_NODE_NOT_FOUND",
        "Message node not found.",
      );
    }
    clearLegacySummaries();
    return true;
  });
}

export function markNodeMemoryExtracted(
  db: SqliteDb,
  nodeId: string,
  extractedAtMs: number,
): boolean {
  return runImmediateTransaction(db, (conn) => {
    const res = conn
      .prepare(
        "UPDATE message_nodes SET memory_extracted_at = ? WHERE id = ? AND memory_extracted_at IS NULL",
      )
      .run(extractedAtMs, nodeId);
    return res.changes === 1;
  });
}

export function clearNodeMemoryExtracted(
  db: SqliteDb,
  nodeId: string,
  expectedExtractedAtMs: number,
): boolean {
  return runImmediateTransaction(db, (conn) => {
    const res = conn
      .prepare(
        "UPDATE message_nodes SET memory_extracted_at = NULL WHERE id = ? AND memory_extracted_at = ?",
      )
      .run(nodeId, expectedExtractedAtMs);
    return res.changes === 1;
  });
}

export const DEFAULT_PRUNE_ANCESTOR_PREWARM_DEPTH = 5;

export interface SaveNodeWorldSnapshotInput {
  readonly sessionId: string;
  readonly nodeId: string;
  readonly snapshot: WorldStateSnapshot;
  readonly pruneAncestorPrewarmDepth?: number;
  readonly expectedNodeVersion?: number;
  readonly onAfterSaveInTx?: (conn: SqliteDb) => void;
}

const MAX_ANCESTRY_CTE_DEPTH = 10_000;

/**
 * Single-writer persistence for node-anchored `WorldStateSnapshot`:
 * re-verifies `sessions.active_leaf_id === nodeId` (and optional `expectedNodeVersion`)
 * inside a `< 5ms` `BEGIN IMMEDIATE` transaction before saving `state_snapshot_json`,
 * prunes `prewarmedBrief` to `null` on ancestors strictly deeper than `pruneAncestorPrewarmDepth`
 * (default `5`), and optionally runs `onAfterSaveInTx` atomically inside the same fence.
 */
export function saveNodeWorldSnapshot(
  db: SqliteDb,
  input: SaveNodeWorldSnapshotInput,
): boolean {
  const validatedSnapshot = v.parse(WorldStateSnapshotSchema, input.snapshot);
  const rawDepth =
    input.pruneAncestorPrewarmDepth ?? DEFAULT_PRUNE_ANCESTOR_PREWARM_DEPTH;
  const pruneDepth = Number.isFinite(rawDepth)
    ? Math.max(0, Math.floor(rawDepth))
    : DEFAULT_PRUNE_ANCESTOR_PREWARM_DEPTH;
  const serialized = JSON.stringify(validatedSnapshot);

  return runImmediateTransaction(db, (conn) => {
    const sessionRow = conn
      .prepare("SELECT active_leaf_id FROM sessions WHERE id = ?")
      .get(input.sessionId) as { active_leaf_id: string | null } | undefined;
    if (!sessionRow || sessionRow.active_leaf_id !== input.nodeId) {
      return false;
    }

    const nodeRow = conn
      .prepare(
        "SELECT id, version FROM message_nodes WHERE id = ? AND session_id = ?",
      )
      .get(input.nodeId, input.sessionId) as
      | { id: string; version: number }
      | undefined;
    if (!nodeRow) {
      return false;
    }
    if (
      input.expectedNodeVersion !== undefined &&
      nodeRow.version !== input.expectedNodeVersion
    ) {
      return false;
    }

    conn
      .prepare(
        "UPDATE message_nodes SET state_snapshot_json = ? WHERE id = ? AND session_id = ?",
      )
      .run(serialized, input.nodeId, input.sessionId);

    const oldAncestors = conn
      .prepare(
        `WITH RECURSIVE anc(id, parent_id, state_snapshot_json, depth) AS (
           SELECT id, parent_id, state_snapshot_json, 0
           FROM message_nodes
           WHERE id = ? AND session_id = ?
           UNION ALL
           SELECT m.id, m.parent_id, m.state_snapshot_json, a.depth + 1
           FROM message_nodes m
           INNER JOIN anc a ON m.id = a.parent_id
           WHERE m.session_id = ? AND a.depth < ?
         )
         SELECT id, state_snapshot_json
         FROM anc
         WHERE depth > ? AND state_snapshot_json IS NOT NULL`,
      )
      .all(
        input.nodeId,
        input.sessionId,
        input.sessionId,
        MAX_ANCESTRY_CTE_DEPTH,
        pruneDepth,
      ) as Array<{ id: string; state_snapshot_json: string }>;

    if (oldAncestors.length > 0) {
      const pruneStmt = conn.prepare(
        "UPDATE message_nodes SET state_snapshot_json = ? WHERE id = ? AND session_id = ?",
      );
      for (const ancestor of oldAncestors) {
        const parsed = parseWorldStateSnapshotJson(ancestor.state_snapshot_json);
        if (parsed !== null && parsed.prewarmedBrief !== null) {
          pruneStmt.run(
            JSON.stringify({ ...parsed, prewarmedBrief: null }),
            ancestor.id,
            input.sessionId,
          );
        }
      }
    }

    input.onAfterSaveInTx?.(conn);
    return true;
  });
}

export function updateNodeStateSnapshot(
  db: SqliteDb,
  nodeId: string,
  stateSnapshotJson: string,
): void {
  const updated = runImmediateTransaction(db, (conn) => {
    const res = conn
      .prepare("UPDATE message_nodes SET state_snapshot_json = ? WHERE id = ?")
      .run(stateSnapshotJson, nodeId);
    return res.changes;
  });

  if (updated === 0) {
    throw new AppError(
      404,
      "MESSAGE_NODE_NOT_FOUND",
      "Message node not found.",
    );
  }
}

export interface ExportedSessionPayload {
  readonly filename: string;
  readonly contentType: string;
  readonly body: string;
}

function loadSessionExportContext(db: SqliteDb, sessionId: string) {
  const session = getSessionSummary(db, sessionId);
  if (!session) {
    throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
  }
  const character = getSessionCharacter(db, session.characterId, session.assistantProfile);
  const persona = session.personaId
    ? (listPersonas(db).find((p) => p.id === session.personaId) ?? null)
    : null;
  return { session, character, persona };
}

/**
 * Exports the full branching message tree for a session as structured JSON backup.
 */
export function exportSessionJson(
  db: SqliteDb,
  sessionId: string,
): ExportedSessionPayload {
  const { session, character, persona } = loadSessionExportContext(db, sessionId);
  const allRows = db
    .prepare(
      `SELECT * FROM message_nodes
       WHERE session_id = ?
       ORDER BY created_at_ms ASC, sibling_index ASC, id ASC`,
    )
    .all(sessionId) as MessageNodeRow[];

  const siblingIdsByParent = new Map<string | null, string[]>();
  const rowsForSiblings = [...allRows].sort(
    (a, b) =>
      a.sibling_index - b.sibling_index ||
      a.created_at_ms - b.created_at_ms ||
      a.id.localeCompare(b.id),
  );
  for (const row of rowsForSiblings) {
    const list = siblingIdsByParent.get(row.parent_id);
    if (list) {
      list.push(row.id);
    } else {
      siblingIdsByParent.set(row.parent_id, [row.id]);
    }
  }

  const nodes = allRows.map((row) =>
    messageNodeRowToDto(row, siblingIdsByParent.get(row.parent_id) ?? [row.id]),
  );
  const activeAncestryIds = resolveAncestry(
    db,
    sessionId,
    session.activeLeafId,
  ).map((node) => node.id);

  const payload: SessionExportJson = v.parse(SessionExportJsonSchema, {
    format: "parallax-session-tree-v1",
    exportedAtMs: Date.now(),
    session,
    character: character ? { id: character.id, name: character.name } : null,
    persona: persona ? { id: persona.id, name: persona.name } : null,
    activeAncestryIds,
    nodes,
  });

  return {
    filename: sanitizeExportFilename(session.title || "session", "json", "session"),
    contentType: "application/json; charset=utf-8",
    body: JSON.stringify(payload, null, 2),
  };
}

/**
 * Exports the active linear branch (`root -> active_leaf_id`) as single-line
 * JSONL compatible with backup tools and SillyTavern-style chat logs.
 */
export function exportSessionJsonl(
  db: SqliteDb,
  sessionId: string,
): ExportedSessionPayload {
  const { session, character, persona } = loadSessionExportContext(db, sessionId);
  const ancestry = resolveAncestry(db, sessionId, session.activeLeafId);
  const charName = character?.name || "Assistant";
  const userName = persona?.name || "User";

  const metaLine = v.parse(SessionExportJsonlMetaSchema, {
    type: "meta",
    format: "parallax-session-branch-v1",
    exportedAtMs: Date.now(),
    sessionId: session.id,
    assistantProfile: session.assistantProfile,
    title: session.title,
    character_name: charName,
    user_name: userName,
    activeLeafId: session.activeLeafId,
    messageCount: ancestry.length,
  });

  const lines: string[] = [JSON.stringify(metaLine)];
  for (const node of ancestry) {
    const isUser = node.role === "user";
    const isSystem = node.role === "system";
    const speakerName = isUser ? userName : isSystem ? "System" : charName;
    const record = v.parse(SessionExportJsonlMessageSchema, {
      type: "message",
      id: node.id,
      parentId: node.parentId,
      role: node.role,
      name: speakerName,
      is_user: isUser,
      is_system: isSystem,
      mes: node.content,
      content: node.content,
      send_date: node.createdAtMs,
      greetingIndex: node.greetingIndex,
      starred: node.starred,
      metadata: node.metadata,
      episodeSummary: node.episodeSummary,
    });
    lines.push(JSON.stringify(record));
  }

  return {
    filename: sanitizeExportFilename(
      session.title || "session",
      "jsonl",
      "session",
    ),
    contentType: "application/x-ndjson; charset=utf-8",
    body: `${lines.join("\n")}\n`,
  };
}
