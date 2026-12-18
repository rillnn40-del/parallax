import type { MessageNodeDto } from "@parallax/shared";
import type { SqliteDb } from "../../db/database.ts";
import { type MessageNodeRow, messageNodeRowToDto } from "./node-codec.ts";
import { withDocuments } from "../documents/store.ts";
import { withImages } from "./attachments.ts";

export function fetchSiblingIds(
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
  return withDocuments(
    db,
    withImages(
      db,
      chain.map((row) =>
        messageNodeRowToDto(
          row,
          siblingIdsByParent.get(row.parent_id) ?? [row.id],
        ),
      ),
    ),
  );
}
