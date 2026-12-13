import type {
  BootstrapResponse,
  SessionDetailDto,
  SessionSamplingParams,
  SessionSummaryDto,
} from "@parallax/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import {
  apiClient,
  isConflictError,
  readApiJson,
} from "../../../lib/api.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import { useAppToast } from "../shared/AppToastProvider.tsx";
import { formatActionError } from "./chatActionShared.ts";
import { fetchSessionDetail } from "./useBootstrapData.ts";

type LorePrefState = "pinned" | "muted" | "none";

interface LoreBaseline {
  readonly pinned: readonly string[];
  readonly muted: readonly string[];
  readonly version: number | undefined;
}

interface PendingLoreOp {
  readonly opId: number;
  readonly entryId: string;
  readonly targetState: LorePrefState;
}

const SESSION_LORE_PREF_CAP = 24;

function applySingleLorePref(
  base: { readonly pinned: readonly string[]; readonly muted: readonly string[] },
  entryId: string,
  targetState: LorePrefState,
):
  | { readonly ok: true; readonly pinned: string[]; readonly muted: string[] }
  | { readonly ok: false; readonly reason: "pin_cap" | "mute_cap" } {
  const pinned = base.pinned.filter((id) => id !== entryId);
  const muted = base.muted.filter((id) => id !== entryId);
  if (targetState === "pinned") {
    if (pinned.length >= SESSION_LORE_PREF_CAP) {
      return { ok: false, reason: "pin_cap" };
    }
    return { ok: true, pinned: [...pinned, entryId], muted };
  }
  if (targetState === "muted") {
    if (muted.length >= SESSION_LORE_PREF_CAP) {
      return { ok: false, reason: "mute_cap" };
    }
    return { ok: true, pinned, muted: [...muted, entryId] };
  }
  return { ok: true, pinned, muted };
}

function projectSessionLoreParams(
  session: SessionSummaryDto,
  pinned: readonly string[],
  muted: readonly string[],
  version?: number,
): SessionSummaryDto {
  const nextParams = { ...session.samplingParams };
  if (pinned.length > 0) {
    nextParams.pinnedLoreEntryIds = [...pinned];
  } else {
    delete nextParams.pinnedLoreEntryIds;
  }
  if (muted.length > 0) {
    nextParams.mutedLoreEntryIds = [...muted];
  } else {
    delete nextParams.mutedLoreEntryIds;
  }
  return {
    ...session,
    ...(version !== undefined ? { version } : {}),
    samplingParams: nextParams,
  };
}

function extractLoreBaseline(
  session: SessionSummaryDto | undefined,
): LoreBaseline {
  return {
    pinned: [...(session?.samplingParams.pinnedLoreEntryIds ?? [])],
    muted: [...(session?.samplingParams.mutedLoreEntryIds ?? [])],
    version: session?.version,
  };
}

type ChatPreference = "reasoningEffort" | "toolRetrievalArm";

function withPreference<K extends ChatPreference>(
  detail: SessionDetailDto,
  field: K,
  value: SessionSamplingParams[K] | null,
): SessionDetailDto {
  const samplingParams = { ...detail.session.samplingParams };
  if (value == null) delete samplingParams[field];
  else samplingParams[field] = value;
  return { ...detail, session: { ...detail.session, samplingParams } };
}

function useChatPreference<K extends ChatPreference>(field: K) {
  const queryClient = useQueryClient();
  const toast = useAppToast();
  const inFlight = useRef(new Set<string>());
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());

  const update = useCallback(async (
    sessionId: string,
    value: NonNullable<SessionSamplingParams[K]> | null,
    expectedVersion?: number,
  ): Promise<boolean> => {
    if (inFlight.current.has(sessionId)) return false;
    inFlight.current.add(sessionId);
    setBusy(new Set(inFlight.current));
    const key = queryKeys.sessionDetail(sessionId);
    const isArm = field === "toolRetrievalArm";
    const accept = (updated: SessionSummaryDto) => {
      if (updated.id !== sessionId) return;
      // Either the conflict refresh or a concurrent PATCH can finish last.
      const replace = (cur: SessionSummaryDto) =>
        cur.id === sessionId && cur.version <= updated.version ? updated : cur;
      queryClient.setQueryData<SessionDetailDto>(key, (cur) =>
        cur && { ...cur, session: replace(cur.session) },
      );
      queryClient.setQueryData<BootstrapResponse>(queryKeys.bootstrap(), (cur) =>
        cur && { ...cur, sessions: cur.sessions.map(replace) },
      );
    };

    let original: SessionSummaryDto | undefined;
    try {
      await queryClient.cancelQueries({ queryKey: key });
      original = queryClient.getQueryData<SessionDetailDto>(key)?.session;
      if (original?.id === sessionId) {
        queryClient.setQueryData<SessionDetailDto>(key, (cur) =>
          cur && withPreference(cur, field, value),
        );
      }
      const res = await apiClient.api.sessions[":id"].$patch({
        param: { id: sessionId },
        json: { samplingParams: { [field]: value }, expectedVersion },
      });
      accept(await readApiJson<SessionSummaryDto>(res));
      if (isArm) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.sessionToolPolicy(sessionId) });
      }
      return true;
    } catch (err) {
      // Never restore an ancestry, another preference or a newer revision.
      queryClient.setQueryData<SessionDetailDto>(key, (cur) => {
        if (
          !original || !cur || cur.session.id !== sessionId ||
          cur.session.version !== original.version ||
          cur.session.samplingParams[field] !== (value ?? undefined)
        ) return cur;
        return withPreference(cur, field, original.samplingParams[field]);
      });
      if (isConflictError(err)) {
        try {
          accept((await fetchSessionDetail(sessionId)).session);
        } catch {
          // Leave stale caches eligible for a later read, never retry the write.
          void queryClient.invalidateQueries({ queryKey: key, refetchType: "none" });
          void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap(), refetchType: "none" });
        }
      }
      const label = isArm ? "设定检索方式" : "推理深度";
      toast.error(`${label}更新失败`, formatActionError(err, `无法更新当前对话的${label}`));
      return false;
    } finally {
      inFlight.current.delete(sessionId);
      setBusy(new Set(inFlight.current));
    }
  }, [field, queryClient, toast]);

  return [update, busy] as const;
}

/**
 * Owns per-session preference mutations (reasoning depth, retrieval arm, and
 * serialized lorebook pin/mute overrides with expectedVersion ordering & 412 replay),
 * separated from general chat turn/session lifecycle actions.
 */
export function useSessionPreferences() {
  const queryClient = useQueryClient();
  const toast = useAppToast();
  const [busyLoreEntryIds, setBusyLoreEntryIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [setReasoningEffort, updatingReasoningSessionIds] = useChatPreference("reasoningEffort");
  const [setToolRetrievalArm, updatingRetrievalArmSessionIds] = useChatPreference("toolRetrievalArm");
  const busyLoreCountsRef = useRef<Map<string, number>>(new Map());
  const loreQueueRef = useRef<Map<string, Promise<void>>>(new Map());
  const loreBaselineRef = useRef<Map<string, LoreBaseline>>(new Map());
  const pendingLoreOpsRef = useRef<Map<string, PendingLoreOp[]>>(new Map());
  const loreOpSeqRef = useRef(0);

  const toggleSessionLorePreference = useCallback(
    async (
      sessionId: string,
      entryId: string,
      kind: "pin" | "mute",
      entryTitle?: string,
    ): Promise<number | null> => {
      const cleanId = entryId.trim();
      if (cleanId.length === 0) {
        return null;
      }

      const readCachedSession = (): SessionSummaryDto | undefined => {
        const detail = queryClient.getQueryData<SessionDetailDto>(
          queryKeys.sessionDetail(sessionId),
        );
        if (detail?.session) {
          return detail.session;
        }
        const bootstrap = queryClient.getQueryData<BootstrapResponse>(
          queryKeys.bootstrap(),
        );
        return bootstrap?.sessions.find((s) => s.id === sessionId);
      };

      const reconcileLoreCache = (authoritativeSession?: SessionSummaryDto) => {
        const base =
          loreBaselineRef.current.get(sessionId) ??
          extractLoreBaseline(authoritativeSession ?? readCachedSession());
        const queue = pendingLoreOpsRef.current.get(sessionId) ?? [];
        let projectedPinned = [...base.pinned];
        let projectedMuted = [...base.muted];
        for (const op of queue) {
          const step = applySingleLorePref(
            { pinned: projectedPinned, muted: projectedMuted },
            op.entryId,
            op.targetState,
          );
          if (step.ok) {
            projectedPinned = step.pinned;
            projectedMuted = step.muted;
          }
        }
        const applyToSession = (cur: SessionSummaryDto): SessionSummaryDto =>
          projectSessionLoreParams(
            authoritativeSession ?? cur,
            projectedPinned,
            projectedMuted,
            authoritativeSession?.version ?? base.version,
          );

        queryClient.setQueryData<SessionDetailDto>(
          queryKeys.sessionDetail(sessionId),
          (cur) =>
            cur ? { ...cur, session: applyToSession(cur.session) } : cur,
        );
        queryClient.setQueryData<BootstrapResponse>(
          queryKeys.bootstrap(),
          (cur) =>
            cur
              ? {
                  ...cur,
                  sessions: cur.sessions.map((s) =>
                    s.id === sessionId ? applyToSession(s) : s,
                  ),
                }
              : cur,
        );
      };

      const removePendingOp = (opId: number) => {
        const list = pendingLoreOpsRef.current.get(sessionId);
        if (!list) {
          return;
        }
        const filtered = list.filter((item) => item.opId !== opId);
        if (filtered.length === 0) {
          pendingLoreOpsRef.current.delete(sessionId);
        } else {
          pendingLoreOpsRef.current.set(sessionId, filtered);
        }
      };

      const notifyCapExceeded = (reason: "pin_cap" | "mute_cap") => {
        if (reason === "pin_cap") {
          toast.error("无法设为常驻", "单段对话最多固定 24 条世界书词条");
        } else {
          toast.error("无法设为静音", "单段对话最多静音 24 条世界书词条");
        }
      };

      const currentSession = readCachedSession();
      const curPinned = currentSession?.samplingParams.pinnedLoreEntryIds ?? [];
      const curMuted = currentSession?.samplingParams.mutedLoreEntryIds ?? [];
      const targetState: LorePrefState =
        kind === "pin"
          ? curPinned.includes(cleanId)
            ? "none"
            : "pinned"
          : curMuted.includes(cleanId)
            ? "none"
            : "muted";
      const enabledNext = targetState !== "none";

      const precheck = applySingleLorePref(
        { pinned: curPinned, muted: curMuted },
        cleanId,
        targetState,
      );
      if (!precheck.ok) {
        notifyCapExceeded(precheck.reason);
        return null;
      }

      const existingOps = pendingLoreOpsRef.current.get(sessionId);
      if (!existingOps || existingOps.length === 0) {
        loreBaselineRef.current.set(
          sessionId,
          extractLoreBaseline(currentSession),
        );
      }

      const opId = ++loreOpSeqRef.current;
      const nextOps = [
        ...(existingOps ?? []),
        { opId, entryId: cleanId, targetState },
      ];
      pendingLoreOpsRef.current.set(sessionId, nextOps);
      reconcileLoreCache();

      busyLoreCountsRef.current.set(
        cleanId,
        (busyLoreCountsRef.current.get(cleanId) ?? 0) + 1,
      );
      setBusyLoreEntryIds((prev) => {
        if (prev.has(cleanId)) {
          return prev;
        }
        const next = new Set(prev);
        next.add(cleanId);
        return next;
      });

      const sendSinglePatch = async (
        base: LoreBaseline,
      ): Promise<SessionSummaryDto | "cap_exceeded"> => {
        const applied = applySingleLorePref(base, cleanId, targetState);
        if (!applied.ok) {
          notifyCapExceeded(applied.reason);
          return "cap_exceeded";
        }
        const res = await apiClient.api.sessions[":id"].$patch({
          param: { id: sessionId },
          json: {
            ...(base.version !== undefined
              ? { expectedVersion: base.version }
              : {}),
            samplingParams: {
              pinnedLoreEntryIds:
                applied.pinned.length > 0 ? applied.pinned : null,
              mutedLoreEntryIds:
                applied.muted.length > 0 ? applied.muted : null,
            },
          },
        });
        return readApiJson<SessionSummaryDto>(res);
      };

      const previousChain =
        loreQueueRef.current.get(sessionId) ?? Promise.resolve();
      let resultVersion: number | null = null;
      let currentChain!: Promise<void>;
      currentChain = previousChain
        .catch(() => undefined)
        .then(async () => {
          await queryClient.cancelQueries({
            queryKey: queryKeys.sessionDetail(sessionId),
          });
          const latestBaseline =
            loreBaselineRef.current.get(sessionId) ??
            extractLoreBaseline(readCachedSession());
          let outcome: SessionSummaryDto | "cap_exceeded";
          try {
            outcome = await sendSinglePatch(latestBaseline);
          } catch (err) {
            if (!isConflictError(err)) {
              throw err;
            }
            const freshDetail = await fetchSessionDetail(sessionId);
            const freshBaseline = extractLoreBaseline(freshDetail.session);
            loreBaselineRef.current.set(sessionId, freshBaseline);
            reconcileLoreCache(freshDetail.session);
            outcome = await sendSinglePatch(freshBaseline);
          }

          if (outcome === "cap_exceeded") {
            removePendingOp(opId);
            reconcileLoreCache();
            resultVersion = null;
            return;
          }

          loreBaselineRef.current.set(sessionId, extractLoreBaseline(outcome));
          removePendingOp(opId);
          reconcileLoreCache(outcome);
          void queryClient.invalidateQueries({
            queryKey: queryKeys.promptInspectorSession(sessionId),
          });
          const label = entryTitle?.trim()
            ? `「${entryTitle.trim()}」`
            : "该词条";
          if (kind === "pin") {
            toast.success(
              enabledNext
                ? `已将${label}设为本会话常驻`
                : `已取消${label}的本会话常驻`,
            );
          } else {
            toast.success(
              enabledNext
                ? `已在本会话静音${label}`
                : `已取消${label}的本会话静音`,
            );
          }
          resultVersion = outcome.version;
        })
        .catch((err: unknown) => {
          removePendingOp(opId);
          reconcileLoreCache();
          toast.error(
            "词条偏好更新失败",
            formatActionError(err, "无法更新当前对话的世界书偏好"),
          );
          resultVersion = null;
        })
        .finally(() => {
          const remaining = pendingLoreOpsRef.current.get(sessionId);
          if (!remaining || remaining.length === 0) {
            loreBaselineRef.current.delete(sessionId);
          }
          if (loreQueueRef.current.get(sessionId) === currentChain) {
            loreQueueRef.current.delete(sessionId);
          }
          const nextCount = (busyLoreCountsRef.current.get(cleanId) ?? 1) - 1;
          if (nextCount <= 0) {
            busyLoreCountsRef.current.delete(cleanId);
            setBusyLoreEntryIds((prev) => {
              if (!prev.has(cleanId)) {
                return prev;
              }
              const next = new Set(prev);
              next.delete(cleanId);
              return next;
            });
          } else {
            busyLoreCountsRef.current.set(cleanId, nextCount);
          }
        });

      loreQueueRef.current.set(sessionId, currentChain);
      await currentChain;
      return resultVersion;
    },
    [queryClient, toast],
  );

  return {
    setReasoningEffort,
    updatingReasoningSessionIds,
    setToolRetrievalArm,
    updatingRetrievalArmSessionIds,
    busyLoreEntryIds,
    toggleSessionLorePreference,
  } as const;
}
