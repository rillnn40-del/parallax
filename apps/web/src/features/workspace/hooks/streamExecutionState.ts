import type {
  ApprovalMode,
  ToolEffect,
  ToolExecution,
  ToolExecutionStatus,
} from "@parallax/shared";

/**
 * Execution lifecycle states aligned with Agent Engineering Spec E04.
 * Client state is strictly observational; server ledger & approval endpoints
 * remain the sole source of authorization truth.
 */
export type StreamExecutionStatus = ToolExecutionStatus;

export interface StreamExecutionRecord {
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string | null;
  readonly callId: string | null;
  readonly toolId: string | null;
  readonly toolDisplayName: string;
  readonly targetSummary: string | null;
  readonly effects: readonly ToolEffect[];
  readonly approvalMode?: ApprovalMode;
  readonly decisionMethod?: ToolExecution["decisionMethod"];
  readonly status: StreamExecutionStatus;
  readonly version: number;
  readonly approvalId: string | null;
  readonly expiresAtMs: number | null;
  readonly summary: string | null;
  readonly reason: string | null;
  readonly preview?: ToolExecution["preview"];
  readonly createdAtMs?: number;
  readonly updatedAtMs: number;
}

export interface StreamExecutionPatch {
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId?: string | null;
  readonly callId?: string | null;
  readonly toolId?: string | null;
  readonly toolDisplayName?: string;
  readonly targetSummary?: string | null;
  readonly effects?: readonly ToolEffect[];
  readonly approvalMode?: ApprovalMode;
  readonly decisionMethod?: ToolExecution["decisionMethod"];
  readonly status: StreamExecutionStatus;
  readonly version: number;
  readonly approvalId?: string | null;
  readonly expiresAtMs?: number | null;
  readonly summary?: string | null;
  readonly reason?: string | null;
  readonly preview?: ToolExecution["preview"];
  readonly createdAtMs?: number;
  readonly updatedAtMs?: number;
}

export function toolExecutionToStreamPatch(
  execution: ToolExecution,
): StreamExecutionPatch {
  return {
    executionId: execution.executionId,
    sessionId: execution.sessionId,
    turnId: execution.turnId,
    callId: execution.callId,
    toolId: execution.toolId,
    toolDisplayName: execution.toolDisplayName,
    targetSummary: execution.targetSummary,
    effects: execution.effects,
    approvalMode: execution.approvalMode,
    decisionMethod: execution.decisionMethod,
    status: execution.status,
    version: execution.version,
    approvalId: execution.approvalId,
    expiresAtMs: execution.expiresAtMs,
    summary: execution.summary,
    reason: execution.reason,
    ...(execution.preview !== undefined ? { preview: execution.preview } : {}),
    createdAtMs: execution.createdAtMs,
    updatedAtMs: execution.updatedAtMs,
  };
}

export function toolExecutionToStreamRecord(
  execution: ToolExecution,
): StreamExecutionRecord {
  return {
    executionId: execution.executionId,
    sessionId: execution.sessionId,
    turnId: execution.turnId,
    callId: execution.callId,
    toolId: execution.toolId,
    toolDisplayName: execution.toolDisplayName,
    targetSummary: execution.targetSummary,
    effects:
      execution.effects.length > 0 ? execution.effects : (["unknown"] as const),
    approvalMode: execution.approvalMode,
    decisionMethod: execution.decisionMethod,
    status: execution.status,
    version: execution.version,
    approvalId: execution.approvalId,
    expiresAtMs: execution.expiresAtMs,
    summary: execution.summary,
    reason: execution.reason,
    ...(execution.preview !== undefined ? { preview: execution.preview } : {}),
    createdAtMs: execution.createdAtMs,
    updatedAtMs: execution.updatedAtMs,
  };
}

/**
 * Per-turn execution bucket nested under a session stream entry.
 * Keeps deterministic insertion order and O(1) lookup by `executionId`.
 */
export interface SessionTurnExecutionBucket {
  readonly sessionId: string;
  readonly turnKey: string;
  readonly turnId: string | null;
  readonly executionOrder: readonly string[];
  readonly executionsById: Readonly<Record<string, StreamExecutionRecord>>;
}

const EXECUTION_STATUS_RANK: Readonly<Record<StreamExecutionStatus, number>> = {
  requested: 0,
  pending_approval: 1,
  approved: 2,
  running: 3,
  succeeded: 4,
  failed: 4,
  cancelled: 4,
  denied: 4,
  unknown: 4,
};

export function isTerminalExecutionStatus(
  status: StreamExecutionStatus,
): boolean {
  return EXECUTION_STATUS_RANK[status] >= 4;
}

export function getExecutionStatusRank(status: StreamExecutionStatus): number {
  return EXECUTION_STATUS_RANK[status];
}

export function buildTurnKey(
  turnId: string | null,
  startedAtMs: number,
): string {
  const trimmed = turnId?.trim();
  return trimmed && trimmed.length > 0
    ? trimmed
    : `pending:${String(startedAtMs)}`;
}

export function createEmptyTurnExecutionBucket(
  sessionId: string,
  turnId: string | null,
  startedAtMs: number,
): SessionTurnExecutionBucket {
  return {
    sessionId,
    turnKey: buildTurnKey(turnId, startedAtMs),
    turnId,
    executionOrder: [],
    executionsById: {},
  };
}

/**
 * Attaches the server-assigned `turnId` from `meta` to the active turn bucket
 * and backfills any pre-meta records belonging to this turn.
 */
export function bindTurnBucketTurnId(
  bucket: SessionTurnExecutionBucket,
  turnId: string,
): SessionTurnExecutionBucket {
  const cleanTurnId = turnId.trim();
  if (cleanTurnId.length === 0 || bucket.turnId === cleanTurnId) {
    return bucket;
  }
  let changed = false;
  const nextById: Record<string, StreamExecutionRecord> = {};
  for (const id of bucket.executionOrder) {
    const rec = bucket.executionsById[id];
    if (!rec) {
      continue;
    }
    if (rec.turnId === null) {
      nextById[id] = { ...rec, turnId: cleanTurnId };
      changed = true;
    } else {
      nextById[id] = rec;
    }
  }
  return {
    ...bucket,
    turnKey: cleanTurnId,
    turnId: cleanTurnId,
    executionsById: changed ? nextById : bucket.executionsById,
  };
}

/**
 * Pure monotonic reducer merging an execution update keyed by
 * `(sessionId, turnId, executionId)`.
 *
 * Rejects:
 * - cross-session events (`patch.sessionId !== bucket.sessionId`)
 * - stale-turn events (`bucket.turnId && patch.turnId && patch.turnId !== bucket.turnId`)
 * - lower-version overwrites (`patch.version < existing.version`)
 * - same-version lifecycle regressions or terminal overwrites
 */
export function mergeExecutionRecord(
  bucket: SessionTurnExecutionBucket,
  patch: StreamExecutionPatch,
  nowMs = Date.now(),
): SessionTurnExecutionBucket {
  const executionId = patch.executionId.trim();
  if (executionId.length === 0) {
    return bucket;
  }
  if (patch.sessionId !== bucket.sessionId) {
    return bucket;
  }
  const incomingTurnId = patch.turnId?.trim() || null;
  if (
    bucket.turnId !== null &&
    incomingTurnId !== null &&
    incomingTurnId !== bucket.turnId
  ) {
    return bucket;
  }

  const existing = bucket.executionsById[executionId];
  if (existing) {
    if (patch.version < existing.version) {
      return bucket;
    }
    if (patch.version === existing.version) {
      if (isTerminalExecutionStatus(existing.status)) {
        return bucket;
      }
      if (
        getExecutionStatusRank(patch.status) <
        getExecutionStatusRank(existing.status)
      ) {
        return bucket;
      }
    }
  }

  const nextRecord: StreamExecutionRecord = {
    executionId,
    sessionId: bucket.sessionId,
    turnId: incomingTurnId ?? existing?.turnId ?? bucket.turnId,
    callId:
      patch.callId !== undefined ? patch.callId : (existing?.callId ?? null),
    toolId:
      patch.toolId !== undefined ? patch.toolId : (existing?.toolId ?? null),
    toolDisplayName:
      patch.toolDisplayName?.trim() ||
      existing?.toolDisplayName ||
      "外部操作",
    targetSummary:
      patch.targetSummary !== undefined
        ? patch.targetSummary
        : (existing?.targetSummary ?? null),
    effects:
      patch.effects && patch.effects.length > 0
        ? patch.effects
        : (existing?.effects ?? ["unknown"]),
    ...(patch.approvalMode !== undefined
      ? { approvalMode: patch.approvalMode }
      : existing?.approvalMode !== undefined
        ? { approvalMode: existing.approvalMode }
        : {}),
    ...(patch.decisionMethod !== undefined
      ? { decisionMethod: patch.decisionMethod }
      : existing?.decisionMethod !== undefined
        ? { decisionMethod: existing.decisionMethod }
        : {}),
    status: patch.status,
    version: patch.version,
    approvalId:
      patch.approvalId !== undefined
        ? patch.approvalId
        : (existing?.approvalId ?? null),
    expiresAtMs:
      patch.expiresAtMs !== undefined
        ? patch.expiresAtMs
        : (existing?.expiresAtMs ?? null),
    summary:
      patch.summary !== undefined ? patch.summary : (existing?.summary ?? null),
    reason:
      patch.reason !== undefined ? patch.reason : (existing?.reason ?? null),
    ...(patch.preview !== undefined
      ? { preview: patch.preview }
      : existing?.preview !== undefined
        ? { preview: existing.preview }
        : {}),
    ...(patch.createdAtMs !== undefined
      ? { createdAtMs: patch.createdAtMs }
      : existing?.createdAtMs !== undefined
        ? { createdAtMs: existing.createdAtMs }
        : {}),
    updatedAtMs: patch.updatedAtMs ?? nowMs,
  };

  const nextOrder = existing
    ? bucket.executionOrder
    : [...bucket.executionOrder, executionId];

  return {
    ...bucket,
    executionOrder: nextOrder,
    executionsById: {
      ...bucket.executionsById,
      [executionId]: nextRecord,
    },
  };
}

/**
 * Reconciles active execution records when a stream disconnects or is aborted:
 * - Pre-execution (`requested`, `pending_approval`, `approved`) becomes `cancelled`
 *   so stale disconnected cards can never be mistaken for valid authorization.
 * - Already `running` operations become `unknown` ("结果待核实") instead of
 *   pretending they were rolled back or succeeded.
 * - Terminal records remain untouched.
 */
export function settleActiveExecutionsOnDisconnect(
  bucket: SessionTurnExecutionBucket,
  nowMs = Date.now(),
): SessionTurnExecutionBucket {
  if (bucket.executionOrder.length === 0) {
    return bucket;
  }
  let changed = false;
  const nextById: Record<string, StreamExecutionRecord> = {};
  for (const id of bucket.executionOrder) {
    const rec = bucket.executionsById[id];
    if (!rec) {
      continue;
    }
    if (isTerminalExecutionStatus(rec.status)) {
      nextById[id] = rec;
      continue;
    }
    changed = true;
    if (rec.status === "running") {
      nextById[id] = {
        ...rec,
        status: "unknown",
        reason: rec.reason ?? "连接已中断，实际执行结果待核实",
        updatedAtMs: nowMs,
      };
    } else {
      nextById[id] = {
        ...rec,
        status: "cancelled",
        reason: rec.reason ?? "连接已中断，未开始执行",
        updatedAtMs: nowMs,
      };
    }
  }
  if (!changed) {
    return bucket;
  }
  return {
    ...bucket,
    executionsById: nextById,
  };
}

export function selectOrderedExecutions(
  bucket: SessionTurnExecutionBucket | null | undefined,
): readonly StreamExecutionRecord[] {
  if (!bucket || bucket.executionOrder.length === 0) {
    return EMPTY_EXECUTIONS;
  }
  const items: StreamExecutionRecord[] = [];
  for (const id of bucket.executionOrder) {
    const rec = bucket.executionsById[id];
    if (rec) {
      items.push(rec);
    }
  }
  return items;
}

export function hasPendingApprovalExecution(
  bucket: SessionTurnExecutionBucket | null | undefined,
): boolean {
  if (!bucket || bucket.executionOrder.length === 0) {
    return false;
  }
  for (const id of bucket.executionOrder) {
    if (bucket.executionsById[id]?.status === "pending_approval") {
      return true;
    }
  }
  return false;
}

const EMPTY_EXECUTIONS: readonly StreamExecutionRecord[] = [];
