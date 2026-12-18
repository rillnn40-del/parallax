import {
  type AssistantProfile,
  AssistantProfileSchema,
  type CreateSessionInput,
  type DeleteMessageNodeResponse,
  type EditMessageNodeInput,
  type ForkSessionInput,
  type MessageNodeDto,
  type MessageNodeMetadata,
  type MessageRole,
  type SessionDetailDto,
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
import { createId } from "../../lib/ids.ts";
import {
  getCharacterById,
} from "../characters/service.ts";
import { stripThinkTags } from "../runtime/think-splitter.ts";
import { cloneSession } from "./fork-clone.ts";
import { type MessageNodeRow, messageNodeRowToDto, mergeMessageNodeMetadata, parseMessageNodeMetadataJson, parseWorldStateSnapshotJson } from "./node-codec.ts";
import { fetchSiblingIds, resolveAncestryRows } from "./ancestry.ts";
import { attachInTx, withImages, restoreDraftsInTx } from "./attachments.ts";
import {
  attachDocumentsInTx,
  restoreDocumentDraftsInTx,
  withDocuments,
} from "../documents/store.ts";
export { type MessageNodeRow, parseWorldStateSnapshotJson } from "./node-codec.ts";
export { resolveAncestry, resolveAncestryRows } from "./ancestry.ts";
export { type ExportedSessionPayload, exportSessionJson, exportSessionJsonl } from "./export.ts";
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
  return withDocuments(db, withImages(db, [messageNodeRowToDto(row, siblingIds)]))[0]!;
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
  const ancestry = withDocuments(
    db,
    withImages(
      db,
      chain.map((row) =>
        messageNodeRowToDto(row, siblingIdsByParent.get(row.parent_id) ?? [row.id]),
      ),
    ),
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
      dto: withDocuments(conn, withImages(conn, [messageNodeRowToDto(updated, siblingIds)]))[0]!,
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
    return withDocuments(conn, withImages(conn, [messageNodeRowToDto(refreshed, siblingIds)]))[0]!;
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

    if (options?.restoreActiveLeafId !== undefined) {
      restoreDraftsInTx(conn, sessionId, nodeId, options.restoreActiveLeafId);
      restoreDocumentDraftsInTx(conn, sessionId, nodeId, options.restoreActiveLeafId);
    }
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
  return cloneSession(db, sessionId, input, false, hooks);
}

function appendMessageNodeInternal(
  db: SqliteDb,
  sessionId: string,
  parentId: string | null,
  role: MessageRole,
  content: string,
  metadata: MessageNodeMetadata,
  greetingIndex: number | null,
  ids: readonly string[] = [],
  documentIds: readonly string[] = [],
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

    attachInTx(conn, sessionId, parentId, nodeId, ids);
    attachDocumentsInTx(conn, sessionId, parentId, nodeId, documentIds);
    setActiveLeafInTx(conn, sessionId, nodeId, now, { parentId, assistant: role === "assistant" });

    const inserted = conn
      .prepare("SELECT * FROM message_nodes WHERE id = ?")
      .get(nodeId) as MessageNodeRow;
    const siblingIds = fetchSiblingIds(conn, sessionId, parentId);
    const dto = messageNodeRowToDto(inserted, siblingIds);
    if (ids.length) withImages(conn, [dto]);
    if (documentIds.length) withDocuments(conn, [dto]);
    return dto;
  });
}

export function appendUserNode(
  db: SqliteDb,
  sessionId: string,
  parentId: string | null,
  content: string,
  ids: readonly string[] = [],
  documentIds: readonly string[] = [],
): MessageNodeDto {
  return appendMessageNodeInternal(
    db,
    sessionId,
    parentId,
    "user",
    content,
    {},
    null,
    ids,
    documentIds,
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
      dto: withDocuments(conn, withImages(conn, [messageNodeRowToDto(refreshed, siblingIds)]))[0]!,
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
