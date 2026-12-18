import type { ImageSource, LoopForkSessionInput, SessionDetailDto } from "@parallax/shared";
import { type SqliteDb, runImmediateTransaction } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { createId } from "../../lib/ids.ts";
import { resetForkActionsInTx } from "../tools/policy-store.ts";
import {
  type ForkSessionHooks, type LoopForkSessionHooks,
  SESSION_SUMMARY_SELECT,
  type SessionSummaryRow,
  getSessionDetail,
  nextWriteTimestampMs,
  resolveAncestryRows,
} from "./service.ts";

import { ACTIVE_PATH_CTE } from "./branches.ts";
import { forkImageLinks, imageNotFound } from "./attachments.ts";
import { documentNotFound, forkDocumentLinks } from "../documents/store.ts";
import { parseMessageNodeMetadataJson } from "./node-codec.ts";

export function cloneSession(
  db: SqliteDb,
  sessionId: string,
  input: LoopForkSessionInput,
  loop: boolean,
  hooks?: ForkSessionHooks & LoopForkSessionHooks,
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

    // Historical text forks remain compatible. Images require current branch visibility.
    const visible = new Set(conn.prepare(`${ACTIVE_PATH_CTE} SELECT id FROM path
      WHERE EXISTS (SELECT 1 FROM path WHERE parent IS NULL)`).pluck().all(sessionId, sessionId));
    if (!visible.has(input.fromNodeId)) {
      const hasImage = conn.prepare("SELECT 1 FROM message_images WHERE node_id=?");
      if (chain.some(node => !visible.has(node.id) && hasImage.get(node.id))) throw imageNotFound();
      const hasDoc = conn.prepare("SELECT 1 FROM message_documents WHERE node_id=?");
      if (chain.some(node => !visible.has(node.id) && hasDoc.get(node.id))) throw documentNotFound();
    }
    const activeAncestryNodeIds =
      loop && sourceSession.active_leaf_id !== null &&
      sourceSession.active_leaf_id.length > 0
        ? resolveAncestryRows(
            conn,
            sessionId,
            sourceSession.active_leaf_id,
          ).chain.map((node) => node.id)
        : [];

    const idMap = new Map<string, string>();
    for (const node of chain) {
      idMap.set(node.id, createId("msg"));
    }

    const newSessionId = createId("sess");
    const clonedLeafId = idMap.get(input.fromNodeId) ?? null;
    const nextLoopCount = sourceSession.loop_count + Number(loop);
    const now = nextWriteTimestampMs();
    const requestedTitle = input.title?.trim() ?? "";
    const forkedTitle =
      requestedTitle.length > 0
        ? requestedTitle
        : !loop ? `${sourceSession.title} (分支)`.slice(0, 160)
        : `${sourceSession.title} (轮回 #${String(nextLoopCount)})`.slice(
            0,
            160,
          );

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
        nextLoopCount,
        now,
        now,
      );

    resetForkActionsInTx(conn, newSessionId);
    // A general fork carries the selected conversation, not another session's memory store.
    const cloneMemories = sourceSession.assistant_profile === "general" ? undefined : loop ? hooks?.onAfterLoopForkInTx : hooks?.onAfterForkInTx;
    const preserveExtractedAt = cloneMemories !== undefined;
    const insertNodeStmt = conn.prepare(
      `INSERT INTO message_nodes (
         id, session_id, parent_id, role, content, sibling_index,
         greeting_index, starred, metadata_json, state_snapshot_json,
         episode_summary, memory_extracted_at, version, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    );

    const copyImages = forkImageLinks(conn);
    const copyDocuments = forkDocumentLinks(conn);
    const imageMap = new Map<string, ImageSource>();
    for (const node of chain) {
      const clonedId = idMap.get(node.id);
      if (!clonedId) {
        continue;
      }
      const clonedParentId =
        node.parent_id !== null ? (idMap.get(node.parent_id) ?? null) : null;

      let metadata = node.metadata_json;
      if (metadata.includes('"imageSources"')) {
        const parsed = parseMessageNodeMetadataJson(metadata);
        const mapped = parsed.imageSources?.map(source => imageMap.get(source.id));
        if (mapped?.every(source => source !== undefined)) parsed.imageSources = mapped;
        else delete parsed.imageSources;
        metadata = JSON.stringify(parsed);
      }
      insertNodeStmt.run(
        clonedId,
        newSessionId,
        clonedParentId,
        node.role,
        node.content,
        node.greeting_index,
        node.starred,
        metadata,
        node.state_snapshot_json,
        sourceSession.assistant_profile === "general" ? null : node.episode_summary,
        preserveExtractedAt && !hooks?.isNodeExtracting?.(node.id)
          ? node.memory_extracted_at
          : null,
        node.created_at_ms,
        now,
      );
      copyImages(node.id, clonedId, imageMap);
      copyDocuments(node.id, clonedId);
    }

    cloneMemories?.(conn, {
      sourceSessionId: sessionId,
      targetSessionId: newSessionId,
      fromNodeId: input.fromNodeId,
      nodeIdMap: idMap,
      activeAncestryNodeIds,
    });

    return getSessionDetail(conn, newSessionId);
  });
}
