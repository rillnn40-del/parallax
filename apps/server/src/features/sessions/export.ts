import { type SessionExportJson, SessionExportJsonSchema, SessionExportJsonlMessageSchema, SessionExportJsonlMetaSchema, type MessageNodeDto } from "@parallax/shared";
import * as v from "valibot";
import type { SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { sanitizeExportFilename } from "../../lib/http-transfer.ts";
import { getSessionCharacter, listPersonas } from "../characters/service.ts";
import { resolveAncestry } from "./ancestry.ts";
import { type MessageNodeRow, messageNodeRowToDto } from "./node-codec.ts";
import { getSessionSummary } from "./service.ts";
import { withImages } from "./attachments.ts";

function exportNode(node: MessageNodeDto) {
  const metadata = { ...node.metadata };
  delete metadata.imageSources;
  delete metadata.toolExchanges;
  const attachments = node.attachments?.map(({ kind, mime, width, height, bytes }) => ({ kind, mime, width, height, bytes }));
  const { documents: _omittedDocuments, ...rest } = node;
  return { ...rest, metadata, attachments };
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

  const nodes = withImages(db, allRows.map((row) =>
    messageNodeRowToDto(row, siblingIdsByParent.get(row.parent_id) ?? [row.id]),
  )).map(exportNode);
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
    const safe = exportNode(node);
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
      metadata: safe.metadata,
      attachments: safe.attachments,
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
