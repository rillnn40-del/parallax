import type { SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";

export function hasChildNode(db: SqliteDb, sessionId: string, nodeId: string): boolean {
  return !!db.prepare("SELECT 1 FROM message_nodes WHERE session_id=? AND parent_id=? LIMIT 1")
    .get(sessionId, nodeId);
}

export function assertContinuationTarget(nodeId: string, activeLeafId: string | null, hasChildren: boolean) {
  if (nodeId !== activeLeafId || hasChildren) {
    throw new AppError(409, "CONTINUE_TARGET_CHANGED", "只能续写当前分支末尾且没有后续消息的助手回复。");
  }
}

interface DescendantEdgeRow {
  id: string;
  parent_id: string | null;
}

export function resolveDescendantLeaf(
  db: SqliteDb,
  sessionId: string,
  startNodeId: string,
): string {
  const rows = db
    .prepare(
      `SELECT id, parent_id
       FROM message_nodes
       WHERE session_id = ?
       ORDER BY updated_at_ms DESC, created_at_ms DESC, sibling_index DESC, id DESC`,
    )
    .all(sessionId) as DescendantEdgeRow[];

  const childrenByParent = new Map<string, string[]>();
  for (const row of rows) {
    if (row.parent_id === null) {
      continue;
    }
    const existing = childrenByParent.get(row.parent_id);
    if (existing) {
      existing.push(row.id);
    } else {
      childrenByParent.set(row.parent_id, [row.id]);
    }
  }

  const visited = new Set<string>([startNodeId]);
  let currId = startNodeId;

  while (true) {
    const children = childrenByParent.get(currId);
    if (!children || children.length === 0) {
      break;
    }
    const nextChildId = children.find((childId) => !visited.has(childId));
    if (!nextChildId) {
      break;
    }
    visited.add(nextChildId);
    currId = nextChildId;
  }

  return currId;
}

/** All path changes and normal appends share the session writer's transaction. */
export function setActiveLeafInTx(
  db: SqliteDb, sessionId: string, leafId: string | null, now: number,
  transition: "select" | "rollback" | "new-root" | { parentId: string | null; assistant: boolean },
): void {
  if (transition === "rollback" || transition === "new-root") {
    db.prepare("UPDATE sessions SET active_leaf_id = ?, updated_at_ms = ? WHERE id = ?")
      .run(leafId, now, sessionId);
    return;
  }
  // A fresh sibling of the active reply is a Swipe, not a return to history.
  // Still advance the revision so pending grants cannot survive a path change.
  const append = typeof transition === "object";
  const expectedLeaf = append ? transition.parentId : leafId;
  const latestSwipe = append && transition.assistant && !!db.prepare(`
    SELECT 1 FROM sessions s JOIN message_nodes n ON n.session_id=s.id AND n.id=s.active_leaf_id
    WHERE s.id=? AND n.role='assistant' AND n.parent_id IS ?`).get(sessionId, transition.parentId);
  db.prepare(`UPDATE sessions SET active_leaf_id = ?, updated_at_ms = ?,
    branch_revision = branch_revision + (active_leaf_id IS NOT ?),
    branch_confirmation_required = CASE WHEN active_leaf_id IS NOT ? AND ? THEN 1 ELSE branch_confirmation_required END
    WHERE id = ?`).run(leafId, now, expectedLeaf, expectedLeaf, Number(!latestSwipe), sessionId);
}

/** Called only by the execution writer inside a successful human-approved claim. */
export function confirmBranchInTx(db: SqliteDb, id: string, leaf: string | null, revision: number) {
  const result = db.prepare(`UPDATE sessions SET branch_confirmation_required=0
    WHERE id=? AND active_leaf_id IS ? AND branch_revision=? AND branch_confirmation_required=1`)
    .run(id, leaf, revision);
  if (result.changes !== 1) {
    throw new AppError(409, "TOOL_APPROVAL_STALE", "分支已变更，请重新确认操作。");
  }
}

/** Only a complete active path is evidence of ownership. UNION terminates even on a corrupt cycle.
 * A result belongs to one assistant reply, not to every Swipe under its user parent. */
export const ACTIVE_PATH_CTE = `
    WITH RECURSIVE path(id,parent,role) AS (
      SELECT n.id,n.parent_id,n.role FROM sessions s JOIN message_nodes n ON n.id=s.active_leaf_id
        AND n.session_id=s.id WHERE s.id=?
      UNION
      SELECT n.id,n.parent_id,n.role FROM message_nodes n JOIN path p ON n.id=p.parent WHERE n.session_id=?
    )`;

export function activeResultSources(db: SqliteDb, sessionId: string) {
  const path = db.prepare<[string, string], { id: string; parent: string | null; role: string }>(
    `${ACTIVE_PATH_CTE} SELECT id,parent,role FROM path`,
  ).all(sessionId, sessionId);
  const replies = new Map<string, string>();
  if (!path.some(node => node.parent === null)) return replies;
  const users = new Set(path.filter(n => n.role === "user").map(n => n.id));
  for (const node of path) {
    if (node.role === "assistant" && node.parent && users.has(node.parent)) replies.set(node.id, node.parent);
  }
  return replies;
}
