import type { SqliteDb } from "../../db/database.ts";
import type { TaskTracker } from "../../lib/task-tracker.ts";
import { resolveAncestry } from "../sessions/service.ts";
import {
  extractMemoriesForConfirmedNode,
  maybeDistillEpisodeSummary,
} from "./extraction.ts";
import type { MemoryServiceDeps } from "./vec-store.ts";

const MAX_TRACKED_FAILED_NODES_PER_SESSION = 8;
const MAX_AUTO_RETRY_ATTEMPTS_PER_NODE = 3;

export interface MemoryMaintenanceScheduler {
  readonly getQueuedExtractionCount: (sessionId: string) => number;
  readonly hasRetryableFailedNode: (sessionId: string, nodeId: string) => boolean;
  readonly clearFailedNodes: (sessionId: string, nodeIds?: readonly string[]) => void;
  readonly schedule: (
    sessionId: string,
    confirmedNodeId: string,
    options?: { readonly allowCompensatingRetry?: boolean },
  ) => void;
}

/**
 * Per-session serialized background memory extraction & episode distillation
 * scheduler with bounded FIFO tracking for transient #5b rollback retries.
 */
export function createMemoryMaintenanceScheduler(args: {
  readonly db: SqliteDb;
  readonly taskTracker: TaskTracker;
  readonly shutdownSignal: AbortSignal;
  readonly getMemoryDeps: () => MemoryServiceDeps;
}): MemoryMaintenanceScheduler {
  const { db, taskTracker, shutdownSignal, getMemoryDeps } = args;
  const memoryQueueBySession = new Map<string, Promise<void>>();
  const queuedMemoryTasksBySession = new Map<string, number>();
  // Tracks `sessionId -> (nodeId -> autoRetryAttemptsUsed)` for transient #5b rollbacks.
  const retryableFailedNodesBySession = new Map<string, Map<string, number>>();

  const recordFailedMemoryNode = (
    sessionId: string,
    nodeId: string,
    isAutoRetry: boolean,
  ): void => {
    let sessionFailures = retryableFailedNodesBySession.get(sessionId);
    if (!sessionFailures) {
      sessionFailures = new Map<string, number>();
      retryableFailedNodesBySession.set(sessionId, sessionFailures);
    }
    const prevAttempts = sessionFailures.get(nodeId);
    const nextAttempts = isAutoRetry ? (prevAttempts ?? 0) + 1 : 0;
    // Refresh insertion order for bounded FIFO eviction
    sessionFailures.delete(nodeId);
    sessionFailures.set(nodeId, nextAttempts);
    while (sessionFailures.size > MAX_TRACKED_FAILED_NODES_PER_SESSION) {
      const oldestKey = sessionFailures.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      sessionFailures.delete(oldestKey);
    }
  };

  const clearFailedNodes = (
    sessionId: string,
    nodeIds?: readonly string[],
  ): void => {
    if (!nodeIds) {
      retryableFailedNodesBySession.delete(sessionId);
      return;
    }
    const sessionFailures = retryableFailedNodesBySession.get(sessionId);
    if (!sessionFailures) {
      return;
    }
    for (const id of nodeIds) {
      sessionFailures.delete(id);
    }
    if (sessionFailures.size === 0) {
      retryableFailedNodesBySession.delete(sessionId);
    }
  };

  const pickNextRetryableFailedNode = (
    sessionId: string,
    excludeNodeId: string,
  ): string | null => {
    const sessionFailures = retryableFailedNodesBySession.get(sessionId);
    if (!sessionFailures || sessionFailures.size === 0) {
      return null;
    }
    const ancestry = resolveAncestry(db, sessionId, excludeNodeId);
    for (let i = ancestry.length - 1; i >= 0; i -= 1) {
      const node = ancestry[i];
      if (!node || node.id === excludeNodeId || node.role !== "assistant") {
        continue;
      }
      const attempts = sessionFailures.get(node.id);
      if (attempts === undefined) {
        continue;
      }
      if (node.memoryExtractedAt !== null) {
        sessionFailures.delete(node.id);
        continue;
      }
      if (attempts < MAX_AUTO_RETRY_ATTEMPTS_PER_NODE) {
        return node.id;
      }
    }
    if (sessionFailures.size === 0) {
      retryableFailedNodesBySession.delete(sessionId);
    }
    return null;
  };

  const decrementQueuedMemoryTask = (sessionId: string): void => {
    const prev = queuedMemoryTasksBySession.get(sessionId) ?? 0;
    if (prev <= 1) {
      queuedMemoryTasksBySession.delete(sessionId);
    } else {
      queuedMemoryTasksBySession.set(sessionId, prev - 1);
    }
  };

  const schedule = (
    sessionId: string,
    confirmedNodeId: string,
    options?: { readonly allowCompensatingRetry?: boolean },
  ): void => {
    const allowCompensatingRetry = options?.allowCompensatingRetry === true;
    queuedMemoryTasksBySession.set(
      sessionId,
      (queuedMemoryTasksBySession.get(sessionId) ?? 0) + 1,
    );
    let dequeued = false;
    const markDequeued = () => {
      if (dequeued) {
        return;
      }
      dequeued = true;
      decrementQueuedMemoryTask(sessionId);
    };

    const previous = memoryQueueBySession.get(sessionId) ?? Promise.resolve();
    let queued!: Promise<void>;
    queued = previous
      .catch(() => undefined)
      .then(async () => {
        if (shutdownSignal.aborted) {
          markDequeued();
          return;
        }
        const memoryDeps = getMemoryDeps();
        // Start synchronously so in-flight counter increments before dequeuing (zero blip / double-count).
        const extractPromise = extractMemoriesForConfirmedNode(
          memoryDeps,
          sessionId,
          confirmedNodeId,
          shutdownSignal,
        );
        markDequeued();
        let primaryFailed = false;
        try {
          const result = await extractPromise;
          if (result.failed === true) {
            primaryFailed = true;
            recordFailedMemoryNode(sessionId, confirmedNodeId, false);
          } else if (!result.skipped) {
            clearFailedNodes(sessionId, [confirmedNodeId]);
          }
        } catch (err) {
          if (!shutdownSignal.aborted) {
            primaryFailed = true;
            recordFailedMemoryNode(sessionId, confirmedNodeId, false);
          }
          throw err;
        }
        if (shutdownSignal.aborted) {
          return;
        }
        if (allowCompensatingRetry && !primaryFailed) {
          const retryNodeId = pickNextRetryableFailedNode(
            sessionId,
            confirmedNodeId,
          );
          if (retryNodeId !== null) {
            try {
              const retryResult = await extractMemoriesForConfirmedNode(
                memoryDeps,
                sessionId,
                retryNodeId,
                shutdownSignal,
              );
              if (retryResult.failed === true) {
                recordFailedMemoryNode(sessionId, retryNodeId, true);
              } else if (!retryResult.skipped) {
                clearFailedNodes(sessionId, [retryNodeId]);
              }
            } catch {
              if (!shutdownSignal.aborted) {
                recordFailedMemoryNode(sessionId, retryNodeId, true);
              }
            }
          }
        }
        if (shutdownSignal.aborted) {
          return;
        }
        await maybeDistillEpisodeSummary(memoryDeps, sessionId, {
          signal: shutdownSignal,
        });
      })
      .finally(() => {
        markDequeued();
        if (memoryQueueBySession.get(sessionId) === queued) {
          memoryQueueBySession.delete(sessionId);
        }
      });
    memoryQueueBySession.set(sessionId, queued);
    void taskTracker.track(`memory:${sessionId}:${confirmedNodeId}`, queued);
  };

  return {
    getQueuedExtractionCount: (sessionId) =>
      queuedMemoryTasksBySession.get(sessionId) ?? 0,
    hasRetryableFailedNode: (sessionId, nodeId) =>
      retryableFailedNodesBySession.get(sessionId)?.has(nodeId) ?? false,
    clearFailedNodes,
    schedule,
  };
}
