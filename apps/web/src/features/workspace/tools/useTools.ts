import type {
  ApprovalMode,
  CatalogTool,
  TestDateTimeResponse,
  ToolCatalogResponse,
  ToolChoice,
  ToolPolicyResponse,
  ToolScope,
  UpdateSessionToolPolicyInput,
  UpdateToolPolicyInput,
} from "@parallax/shared";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiHttpError,
  fetchCharacterToolPolicy,
  fetchGlobalToolPolicy,
  fetchSessionToolPolicy,
  fetchToolCatalog,
  isConflictError,
  patchCharacterToolPolicy,
  patchGlobalToolPolicy,
  patchSessionToolPolicy,
  testSessionDateTimeTool,
} from "../../../lib/api.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import { useAppToast } from "../shared/AppToastProvider.tsx";

export type ToolPolicyConflictCode =
  | "TOOL_POLICY_VERSION_CONFLICT"
  | "TOOL_DEFINITION_CHANGED"
  | null;

export interface ToolPolicySaveOutcome {
  readonly ok: boolean;
  readonly isConflict?: boolean;
  readonly conflictCode?: ToolPolicyConflictCode;
  readonly message?: string;
}

export function formatToolPolicyError(err: unknown, fallback: string): {
  readonly isConflict: boolean;
  readonly conflictCode: ToolPolicyConflictCode;
  readonly message: string;
} {
  if (err instanceof ApiHttpError) {
    if (err.code === "TOOL_DEFINITION_CHANGED") {
      return {
        isConflict: true,
        conflictCode: "TOOL_DEFINITION_CHANGED",
        message: "工具定义已更新，请刷新目录与策略后重新确认",
      };
    }
    if (err.code === "TOOL_POLICY_VERSION_CONFLICT" || isConflictError(err)) {
      return {
        isConflict: true,
        conflictCode: "TOOL_POLICY_VERSION_CONFLICT",
        message: "工具权限已在别处更新，请刷新最新策略后重新确认",
      };
    }
    if (err.status === 400 || err.code === "UNKNOWN_TOOL") {
      return {
        isConflict: false,
        conflictCode: null,
        message: "该工具已离线或不在当前目录中，请刷新工具清单后重试",
      };
    }
    if (err.status === 403 || err.code === "TOOL_NOT_ALLOWED") {
      return {
        isConflict: false,
        conflictCode: null,
        message: "该工具已被上级策略限制、当前检索方式未启用或定义不兼容，无法直接开启",
      };
    }
    if (err.message.trim().length > 0) {
      return {
        isConflict: false,
        conflictCode: null,
        message: err.message,
      };
    }
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return {
      isConflict: false,
      conflictCode: null,
      message: err.message,
    };
  }
  return {
    isConflict: false,
    conflictCode: null,
    message: fallback,
  };
}

export function useToolCatalog(options?: { readonly enabled?: boolean }) {
  return useQuery<ToolCatalogResponse>({
    queryKey: queryKeys.toolCatalog(),
    enabled: options?.enabled ?? true,
    staleTime: 60_000,
    retry: false,
    placeholderData: keepPreviousData,
    queryFn: fetchToolCatalog,
  });
}

export function useGlobalToolPolicy(options?: { readonly enabled?: boolean }) {
  return useQuery<ToolPolicyResponse>({
    queryKey: queryKeys.globalToolPolicy(),
    enabled: options?.enabled ?? true,
    retry: false,
    placeholderData: keepPreviousData,
    queryFn: fetchGlobalToolPolicy,
  });
}

export function useCharacterToolPolicy(
  characterId: string | null,
  options?: { readonly enabled?: boolean },
) {
  const query = useQuery<ToolPolicyResponse>({
    queryKey: queryKeys.characterToolPolicy(characterId),
    enabled: Boolean(characterId) && (options?.enabled ?? true),
    retry: false,
    placeholderData: keepPreviousData,
    queryFn: async () => {
      if (!characterId) {
        throw new Error("Missing character ID");
      }
      return fetchCharacterToolPolicy(characterId);
    },
  });

  // Strictly isolate cached placeholder policies by ownerId across character switches.
  const activePolicy =
    characterId && query.data && query.data.ownerId === characterId
      ? query.data
      : undefined;

  return {
    ...query,
    policy: activePolicy,
  } as const;
}

export function useSessionToolPolicy(
  sessionId: string | null,
  options?: { readonly enabled?: boolean },
) {
  const query = useQuery<ToolPolicyResponse>({
    queryKey: queryKeys.sessionToolPolicy(sessionId),
    enabled: Boolean(sessionId) && (options?.enabled ?? true),
    retry: false,
    placeholderData: keepPreviousData,
    queryFn: async () => {
      if (!sessionId) {
        throw new Error("Missing session ID");
      }
      return fetchSessionToolPolicy(sessionId);
    },
  });

  // Strictly isolate cached placeholder policies by scope, ownerId, and shape across session switches.
  const activePolicy =
    sessionId &&
    query.data &&
    query.data.scope === "session" &&
    query.data.ownerId === sessionId &&
    Array.isArray(query.data.tools) &&
    typeof query.data.version === "number"
      ? query.data
      : undefined;

  return {
    ...query,
    policy: activePolicy,
    approvalMode: activePolicy?.approvalMode ?? ("ask" as ApprovalMode),
    branchConfirmationRequired:
      activePolicy?.branchConfirmationRequired === true,
  } as const;
}

export interface UseScopedToolPolicyDraftOptions {
  readonly scope: Extract<ToolScope, "global" | "character">;
  readonly ownerId: string | null;
  readonly catalog: readonly CatalogTool[];
  readonly policy: ToolPolicyResponse | undefined;
  readonly onReload: () => Promise<unknown>;
  readonly silentSuccessToast?: boolean;
}

/**
 * Coordinates local unsaved tool-choice drafts, diff-only PATCH payloads,
 * version resynchronization, and non-overwriting 412 conflict recovery
 * for global and character tool policy views.
 */
export function useScopedToolPolicyDraft({
  scope,
  ownerId,
  catalog,
  policy,
  onReload,
  silentSuccessToast = false,
}: UseScopedToolPolicyDraftOptions) {
  const queryClient = useQueryClient();
  const toast = useAppToast();

  const [draftChoices, setDraftChoices] = useState<
    Readonly<Record<string, ToolChoice>>
  >({});
  const [readOnlyMarks, setReadOnlyMarks] = useState<Record<string, boolean>>({});
  const [reconfirmIds, setReconfirmIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [expectedVersion, setExpectedVersion] = useState<number>(
    policy?.version ?? 0,
  );
  const [isSaving, setIsSaving] = useState(false);
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [conflictCode, setConflictCode] =
    useState<ToolPolicyConflictCode>(null);
  const isSavingRef = useRef(false);
  const prevOwnerKeyRef = useRef(`${scope}:${ownerId ?? "global"}`);

  const ownerKey = `${scope}:${ownerId ?? "global"}`;
  useEffect(() => {
    if (prevOwnerKeyRef.current !== ownerKey) {
      prevOwnerKeyRef.current = ownerKey;
      setDraftChoices({});
      setReadOnlyMarks({});
      setReconfirmIds(new Set());
      setConflictMessage(null);
      setConflictCode(null);
      setExpectedVersion(policy?.version ?? 0);
    }
  }, [ownerKey, policy?.version]);

  const policyById = useMemo(() => {
    const map = new Map<string, ToolPolicyResponse["tools"][number]>();
    for (const item of policy?.tools ?? []) {
      map.set(item.toolId, item);
    }
    return map;
  }, [policy?.tools]);

  const offlineById = useMemo(() => {
    const map = new Map<
      string,
      NonNullable<ToolPolicyResponse["offlineMcpTools"]>[number]
    >();
    for (const item of policy?.offlineMcpTools ?? []) {
      map.set(item.toolId, item);
    }
    return map;
  }, [policy?.offlineMcpTools]);

  const catalogById = useMemo(() => {
    const map = new Map<string, CatalogTool>();
    for (const item of catalog) {
      map.set(item.toolId, item);
    }
    return map;
  }, [catalog]);

  const pendingChanges = useMemo<UpdateToolPolicyInput["changes"]>(() => {
    if (!policy) {
      return [];
    }
    const changes: UpdateToolPolicyInput["changes"] = [];
    for (const def of catalog) {
      const entry = policyById.get(def.toolId);
      const serverChoice: ToolChoice = entry?.choice ?? "inherit";
      const draftChoice = draftChoices[def.toolId];
      const wantsReconfirm = reconfirmIds.has(def.toolId);

      const mark = readOnlyMarks[def.fingerprint];
      const markChanged = (draftChoice ?? serverChoice) === "enabled" && mark !== undefined && mark !== !!entry?.readOnly;
      const nextChoice = draftChoice ?? serverChoice;
      if (nextChoice === serverChoice && !wantsReconfirm && !markChanged) {
        continue;
      }
      changes.push({
        toolId: def.toolId,
        choice: nextChoice,
        ...(markChanged && nextChoice === "enabled" ? { readOnly: mark } : {}),
        ...(nextChoice === "enabled" ? { fingerprint: def.fingerprint } : {}),
      });
    }
    // Offline MCP tools can only be revoked (`choice: "disabled"`, strictly without fingerprint).
    for (const offline of policy.offlineMcpTools ?? []) {
      if (catalogById.has(offline.toolId)) {
        continue;
      }
      const draftChoice = draftChoices[offline.toolId];
      if (draftChoice === "disabled" && offline.choice !== "disabled") {
        changes.push({
          toolId: offline.toolId,
          choice: "disabled",
        });
      }
    }
    return changes;
  }, [catalog, catalogById, draftChoices, policy, policyById, reconfirmIds, readOnlyMarks]);

  const isDirty = pendingChanges.length > 0;

  // Keep expectedVersion synchronized while pristine after silent refetches.
  useEffect(() => {
    if (policy && !isDirty && !conflictMessage) {
      setExpectedVersion(policy.version);
    }
  }, [conflictMessage, isDirty, policy]);

  const setToolChoice = useCallback(
    (
      toolId: string,
      nextChoice: ToolChoice,
      options?: { readonly reconfirm?: boolean },
    ) => {
      const serverEntry = policyById.get(toolId);
      const offlineEntry = offlineById.get(toolId);
      const serverChoice: ToolChoice =
        serverEntry?.choice ?? offlineEntry?.choice ?? "inherit";

      setDraftChoices((prev) => {
        if (nextChoice === serverChoice) {
          if (!(toolId in prev)) {
            return prev;
          }
          const copy = { ...prev };
          delete copy[toolId];
          return copy;
        }
        return { ...prev, [toolId]: nextChoice };
      });

      setReconfirmIds((prev) => {
        const shouldReconfirm =
          Boolean(options?.reconfirm) && nextChoice === "enabled";
        if (shouldReconfirm) {
          if (prev.has(toolId)) {
            return prev;
          }
          const next = new Set(prev);
          next.add(toolId);
          return next;
        }
        if (!prev.has(toolId)) {
          return prev;
        }
        const next = new Set(prev);
        next.delete(toolId);
        return next;
      });
    },
    [offlineById, policyById],
  );

  const discard = useCallback(() => {
    setDraftChoices({});
    setReadOnlyMarks({});
    setReconfirmIds(new Set());
    setConflictMessage(null);
    setConflictCode(null);
    if (policy) {
      setExpectedVersion(policy.version);
    }
  }, [policy]);

  const reloadLatest = useCallback(async () => {
    await onReload();
    setDraftChoices({});
    setReadOnlyMarks({});
    setReconfirmIds(new Set());
    setConflictMessage(null);
    setConflictCode(null);
  }, [onReload]);

  const save = useCallback(
    async (options?: {
      readonly silentToast?: boolean;
    }): Promise<ToolPolicySaveOutcome> => {
    if (isSavingRef.current) {
      return { ok: false };
    }
    if (!policy) {
      return { ok: true };
    }
    if (pendingChanges.length === 0) {
      return { ok: true };
    }
    if (scope === "character" && !ownerId) {
      return { ok: false, message: "未选择目标角色" };
    }

    const input: UpdateToolPolicyInput = {
      expectedVersion,
      changes: pendingChanges,
    };

    isSavingRef.current = true;
    setIsSaving(true);
    setConflictMessage(null);
    setConflictCode(null);
    try {
      const updated =
        scope === "global"
          ? await patchGlobalToolPolicy(input)
          : await patchCharacterToolPolicy(ownerId!, input);

      if (scope === "global") {
        queryClient.setQueryData(queryKeys.globalToolPolicy(), updated);
        void Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.characterToolPolicyRoot(),
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.sessionToolPolicyRoot(),
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.promptInspectorRoot(),
          }),
        ]);
      } else {
        queryClient.setQueryData(
          queryKeys.characterToolPolicy(ownerId),
          updated,
        );
        void Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.sessionToolPolicyRoot(),
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.promptInspectorRoot(),
          }),
        ]);
      }

      setDraftChoices({});
      setReadOnlyMarks({});
      setReconfirmIds(new Set());
      setExpectedVersion(updated.version);
      if (!(options?.silentToast ?? silentSuccessToast)) {
        toast.success("已保存工具权限");
      }
      return { ok: true };
    } catch (err) {
      const parsed = formatToolPolicyError(err, "无法保存工具权限");
      if (parsed.isConflict) {
        setConflictMessage(parsed.message);
        setConflictCode(parsed.conflictCode);
        return {
          ok: false,
          isConflict: true,
          conflictCode: parsed.conflictCode,
          message: parsed.message,
        };
      }
      toast.error("保存失败", parsed.message);
      return { ok: false, message: parsed.message };
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  }, [
    expectedVersion,
    ownerId,
    pendingChanges,
    policy,
    queryClient,
    scope,
    silentSuccessToast,
    toast,
  ]);

  return {
    draftChoices,
    readOnlyMarks,
    setReadOnlyMarks,
    reconfirmIds,
    pendingChanges,
    isDirty,
    isSaving,
    isSavingRef,
    conflictMessage,
    conflictCode,
    setToolChoice,
    discard,
    reloadLatest,
    save,
  } as const;
}

export interface SessionToolChoiceOutcome {
  readonly ok: boolean;
  readonly isConflict?: boolean;
  readonly conflictCode?: ToolPolicyConflictCode;
  readonly message?: string;
}

export function useSessionToolActions(sessionId: string | null) {
  const queryClient = useQueryClient();
  const toast = useAppToast();
  const [busyToolIds, setBusyToolIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [testingDateTime, setTestingDateTime] = useState(false);
  const [dateTimeResult, setDateTimeResult] = useState<{
    readonly sessionId: string;
    readonly iso: string;
    readonly serverNowMs: number;
  } | null>(null);

  const activeSessionIdRef = useRef<string | null>(sessionId);
  activeSessionIdRef.current = sessionId;

  useEffect(() => {
    setConflictMessage(null);
    setDateTimeResult((prev) => (prev?.sessionId === sessionId ? prev : null));
  }, [sessionId]);

  const updateToolChoice = useCallback(
    async (args: {
      readonly toolId: string;
      readonly source?: CatalogTool["source"];
      readonly choice: ToolChoice;
      readonly fingerprint?: string;
      readonly expectedVersion: number;
    }): Promise<SessionToolChoiceOutcome> => {
      const targetSessionId = activeSessionIdRef.current;
      if (!targetSessionId) {
        return { ok: false, message: "当前无可用会话" };
      }
      setBusyToolIds((prev) => {
        if (prev.has(args.toolId)) {
          return prev;
        }
        const next = new Set(prev);
        next.add(args.toolId);
        return next;
      });
      setConflictMessage(null);
      const includeFingerprint =
        Boolean(args.fingerprint) &&
        (args.choice === "enabled" ||
          (args.source === "mcp" && args.choice === "inherit"));
      try {
        const updated = await patchSessionToolPolicy(targetSessionId, {
          expectedVersion: args.expectedVersion,
          changes: [
            {
              toolId: args.toolId,
              choice: args.choice,
              ...(includeFingerprint ? { fingerprint: args.fingerprint } : {}),
            },
          ],
        });
        queryClient.setQueryData(
          queryKeys.sessionToolPolicy(targetSessionId),
          updated,
        );
        void queryClient.invalidateQueries({
          queryKey: queryKeys.promptInspectorSession(targetSessionId),
        });
        return { ok: true };
      } catch (err) {
        const parsed = formatToolPolicyError(err, "无法更新本会话工具设置");
        if (activeSessionIdRef.current === targetSessionId) {
          if (parsed.isConflict) {
            setConflictMessage(parsed.message);
          } else {
            toast.error("工具设置未生效", parsed.message);
            if (err instanceof ApiHttpError && err.code === "UNKNOWN_TOOL") {
              void Promise.all([
                queryClient.invalidateQueries({
                  queryKey: queryKeys.toolCatalog(),
                }),
                queryClient.invalidateQueries({
                  queryKey: queryKeys.sessionToolPolicy(targetSessionId),
                }),
              ]);
            }
          }
        }
        return {
          ok: false,
          isConflict: parsed.isConflict,
          conflictCode: parsed.conflictCode,
          message: parsed.message,
        };
      } finally {
        setBusyToolIds((prev) => {
          if (!prev.has(args.toolId)) {
            return prev;
          }
          const next = new Set(prev);
          next.delete(args.toolId);
          return next;
        });
      }
    },
    [queryClient, toast],
  );

  const runDateTimeTest = useCallback(async (): Promise<
    | { readonly ok: true; readonly data: TestDateTimeResponse }
    | { readonly ok: false; readonly message: string }
  > => {
    const targetSessionId = activeSessionIdRef.current;
    if (!targetSessionId || testingDateTime) {
      return { ok: false, message: "当前无可用会话" };
    }
    setTestingDateTime(true);
    try {
      const data = await testSessionDateTimeTool(targetSessionId);
      if (activeSessionIdRef.current === targetSessionId) {
        setDateTimeResult({
          sessionId: targetSessionId,
          iso: data.iso,
          serverNowMs: data.serverNowMs,
        });
      }
      return { ok: true, data };
    } catch (err) {
      const parsed = formatToolPolicyError(err, "无法测试当前日期和时间");
      if (activeSessionIdRef.current === targetSessionId) {
        toast.error("测试失败", parsed.message);
      }
      return { ok: false, message: parsed.message };
    } finally {
      setTestingDateTime(false);
    }
  }, [testingDateTime, toast]);

  const clearConflict = useCallback(() => {
    setConflictMessage(null);
  }, []);

  return {
    busyToolIds,
    conflictMessage,
    clearConflict,
    testingDateTime,
    dateTimeResult:
      dateTimeResult && dateTimeResult.sessionId === sessionId
        ? dateTimeResult
        : null,
    updateToolChoice,
    runDateTimeTest,
  } as const;
}

export type UpdateApprovalModeRequest =
  | {
      readonly expectedVersion: number;
      readonly approvalMode: "ask" | "smart";
    }
  | {
      readonly expectedVersion: number;
      readonly approvalMode: "auto";
      readonly confirmAuto: true;
    };

export interface ApprovalModeSaveOutcome {
  readonly ok: boolean;
  readonly isConflict?: boolean;
  readonly policy?: ToolPolicyResponse;
  readonly refreshedPolicy?: ToolPolicyResponse;
  readonly message?: string;
}

/**
 * Coordinates session-scoped approval mode changes sharing the same server
 * policy version as tool toggles. Never performs blind retries on 412 conflicts:
 * reloads the latest server policy so the user can review and decide again.
 */
export function useSessionApprovalMode(sessionId: string | null) {
  const queryClient = useQueryClient();
  const toast = useAppToast();
  const [updatingSessionIds, setUpdatingSessionIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [conflictState, setConflictState] = useState<{
    readonly sessionId: string;
    readonly message: string;
  } | null>(null);
  const updatingSessionsRef = useRef<Set<string>>(new Set());
  const activeSessionIdRef = useRef<string | null>(sessionId);
  activeSessionIdRef.current = sessionId;

  useEffect(() => {
    setConflictState((prev) =>
      prev && prev.sessionId === sessionId ? prev : null,
    );
  }, [sessionId]);

  const setApprovalMode = useCallback(
    async (
      input: UpdateApprovalModeRequest,
    ): Promise<ApprovalModeSaveOutcome> => {
      const targetSessionId = activeSessionIdRef.current;
      if (!targetSessionId) {
        return { ok: false, message: "当前无可用会话" };
      }
      if (updatingSessionsRef.current.has(targetSessionId)) {
        return { ok: false };
      }

      updatingSessionsRef.current.add(targetSessionId);
      setUpdatingSessionIds((prev) => {
        if (prev.has(targetSessionId)) {
          return prev;
        }
        const next = new Set(prev);
        next.add(targetSessionId);
        return next;
      });
      setConflictState((prev) =>
        prev && prev.sessionId === targetSessionId ? null : prev,
      );

      const payload: UpdateSessionToolPolicyInput =
        input.approvalMode === "auto"
          ? {
              expectedVersion: input.expectedVersion,
              approvalMode: "auto",
              confirmAuto: true,
            }
          : {
              expectedVersion: input.expectedVersion,
              approvalMode: input.approvalMode,
            };

      try {
        const updated = await patchSessionToolPolicy(targetSessionId, payload);
        queryClient.setQueryData(
          queryKeys.sessionToolPolicy(targetSessionId),
          updated,
        );
        return { ok: true, policy: updated };
      } catch (err) {
        const parsed = formatToolPolicyError(err, "无法切换本会话审批模式");
        if (parsed.isConflict) {
          let refreshedPolicy: ToolPolicyResponse | undefined;
          try {
            refreshedPolicy = await queryClient.fetchQuery({
              queryKey: queryKeys.sessionToolPolicy(targetSessionId),
              queryFn: () => fetchSessionToolPolicy(targetSessionId),
              staleTime: 0,
            });
          } catch {
            // Keep conflict message even if immediate reload fails.
          }
          const conflictMessage =
            "本会话的工具权限或审批模式已在别处更新，已重新读取最新状态，请核对后再重新决定。";
          if (activeSessionIdRef.current === targetSessionId) {
            setConflictState({
              sessionId: targetSessionId,
              message: conflictMessage,
            });
          }
          return {
            ok: false,
            isConflict: true,
            refreshedPolicy,
            message: conflictMessage,
          };
        }
        if (activeSessionIdRef.current === targetSessionId) {
          toast.error("审批模式未生效", parsed.message);
        }
        return {
          ok: false,
          isConflict: false,
          message: parsed.message,
        };
      } finally {
        updatingSessionsRef.current.delete(targetSessionId);
        setUpdatingSessionIds((prev) => {
          if (!prev.has(targetSessionId)) {
            return prev;
          }
          const next = new Set(prev);
          next.delete(targetSessionId);
          return next;
        });
      }
    },
    [queryClient, toast],
  );

  const clearConflict = useCallback(() => {
    setConflictState(null);
  }, []);

  return {
    isUpdating: sessionId ? updatingSessionIds.has(sessionId) : false,
    conflictMessage:
      conflictState && conflictState.sessionId === sessionId
        ? conflictState.message
        : null,
    clearConflict,
    setApprovalMode,
  } as const;
}
