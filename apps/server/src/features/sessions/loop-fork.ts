import type { LoopForkSessionInput, SessionDetailDto } from "@parallax/shared";
import type { SqliteDb } from "../../db/database.ts";
import type { LoopForkSessionHooks } from "./service.ts";
import { cloneSession } from "./fork-clone.ts";

/**
 * Atomically forks a session back to `input.fromNodeId` as a time-loop branch
 * inside a single `< 5ms` `BEGIN IMMEDIATE` transaction:
 * - Verifies `sessionId` exists and `fromNodeId` belongs to `sessionId`.
 * - Clones the `root -> fromNodeId` linear node chain (preserving `state_snapshot_json`
 *   on `fromNodeId` and every ancestor node).
 * - Creates the new session with `loop_count = sourceSession.loop_count + 1`.
 * - Invokes `hooks.onAfterLoopForkInTx` so the `memory` single-writer slice clones
 *   ancestral non-global memories/edges and carries over active post-`fromNodeId`
 *   user-visible memories as `is_loop_carryover = 1, holders_json = '["user"]'`.
 */
export function loopForkSessionFromNode(
  db: SqliteDb,
  sessionId: string,
  input: LoopForkSessionInput,
  hooks?: LoopForkSessionHooks,
): SessionDetailDto {
  return cloneSession(db, sessionId, input, true, hooks);
}
