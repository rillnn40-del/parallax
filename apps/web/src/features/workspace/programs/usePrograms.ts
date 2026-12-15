import type {
  CreateProgramInput,
  ProgramDto,
  ProgramListResponse,
  SessionProgramChoice,
  SessionProgramEntry,
  SessionProgramsResponse,
  UpdateProgramInput,
} from "@parallax/shared";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiHttpError,
  createProgram,
  deleteProgram,
  fetchPrograms,
  fetchSessionPrograms,
  revokeProgramTrust,
  trustProgram,
  updateProgram,
  updateSessionPrograms,
} from "../../../lib/api.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import { useAppToast } from "../shared/AppToastProvider.tsx";

const EMPTY_PROGRAMS: readonly ProgramDto[] = [];
const EMPTY_SESSION_PROGRAMS: readonly SessionProgramEntry[] = [];

export interface FormattedProgramError {
  readonly code: string | null;
  readonly isConflict: boolean;
  readonly isNotFound: boolean;
  readonly message: string;
}

const RAW_CODE_RE = /^[A-Z0-9_]+$/;

export function formatProgramError(
  err: unknown,
  fallback: string,
): FormattedProgramError {
  if (err instanceof ApiHttpError) {
    const isConflict =
      err.status === 412 ||
      err.code === "PROGRAM_VERSION_CONFLICT" ||
      err.code === "PROGRAM_POLICY_CONFLICT";
    const isNotFound = err.status === 404 || err.code === "PROGRAM_NOT_FOUND";
    const clean = err.message.trim();
    return {
      code: err.code || null,
      isConflict,
      isNotFound,
      message: clean.length > 0 && !RAW_CODE_RE.test(clean) ? clean : fallback,
    };
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return { code: null, isConflict: false, isNotFound: false, message: err.message };
  }
  return { code: null, isConflict: false, isNotFound: false, message: fallback };
}

export type ProgramMutationOutcome<T = ProgramDto> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: FormattedProgramError };

export function usePrograms(options?: { readonly enabled?: boolean }) {
  const query = useQuery<ProgramListResponse>({
    queryKey: queryKeys.programs(),
    enabled: options?.enabled ?? true,
    retry: false,
    queryFn: fetchPrograms,
  });
  return {
    ...query,
    programs: query.data?.programs ?? EMPTY_PROGRAMS,
  } as const;
}

export function useSessionPrograms(
  sessionId: string | null,
  options?: { readonly enabled?: boolean },
) {
  const enabled = Boolean(sessionId) && (options?.enabled ?? true);
  const query = useQuery<SessionProgramsResponse>({
    queryKey: queryKeys.sessionPrograms(sessionId),
    enabled,
    retry: false,
    queryFn: async () => {
      if (!sessionId) throw new Error("Missing session ID");
      return fetchSessionPrograms(sessionId);
    },
  });
  const programs = query.data?.programs ?? EMPTY_SESSION_PROGRAMS;
  const activePrograms = useMemo(
    () => programs.filter((p) => p.effective && p.exists),
    [programs],
  );
  return {
    ...query,
    programs,
    activePrograms,
  } as const;
}

export function useProgramMutations() {
  const queryClient = useQueryClient();
  const toast = useAppToast();
  const inFlightRef = useRef<Set<string>>(new Set());
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());

  const markBusy = useCallback((key: string, busy: boolean) => {
    if (busy) inFlightRef.current.add(key);
    else inFlightRef.current.delete(key);
    setBusyIds(new Set(inFlightRef.current));
  }, []);

  const invalidateAll = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.programs() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.sessionProgramsRoot() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.sessionToolExecutionsRoot() });
  }, [queryClient]);

  const create = useCallback(
    async (input: CreateProgramInput): Promise<ProgramMutationOutcome<ProgramDto>> => {
      if (inFlightRef.current.has("__create__")) {
        return {
          ok: false,
          error: { code: null, isConflict: false, isNotFound: false, message: "正在登记程序，请稍候…" },
        };
      }
      markBusy("__create__", true);
      try {
        const created = await createProgram(input);
        invalidateAll();
        toast.success("已登记指定程序", `「${created.name}」默认未信任，请核对路径后再确认信任`);
        return { ok: true, data: created };
      } catch (err) {
        const formatted = formatProgramError(err, "登记指定程序失败");
        toast.error("登记指定程序失败", formatted.message);
        return { ok: false, error: formatted };
      } finally {
        markBusy("__create__", false);
      }
    },
    [invalidateAll, markBusy, toast],
  );

  const update = useCallback(
    async (id: string, input: UpdateProgramInput): Promise<ProgramMutationOutcome<ProgramDto>> => {
      if (inFlightRef.current.has(id)) {
        return {
          ok: false,
          error: { code: null, isConflict: false, isNotFound: false, message: "正在保存程序配置…" },
        };
      }
      markBusy(id, true);
      try {
        const updated = await updateProgram(id, input);
        invalidateAll();
        toast.success(
          "已更新指定程序",
          updated.trusted
            ? `「${updated.name}」已保存`
            : `「${updated.name}」已保存（关键配置变更后需重新确认信任）`,
        );
        return { ok: true, data: updated };
      } catch (err) {
        const formatted = formatProgramError(err, "更新指定程序失败");
        if (formatted.isConflict || formatted.isNotFound) invalidateAll();
        toast.error("更新指定程序失败", formatted.message);
        return { ok: false, error: formatted };
      } finally {
        markBusy(id, false);
      }
    },
    [invalidateAll, markBusy, toast],
  );

  const trust = useCallback(
    async (id: string, expectedVersion: number): Promise<ProgramMutationOutcome<ProgramDto>> => {
      markBusy(id, true);
      try {
        const updated = await trustProgram(id, { expectedVersion });
        invalidateAll();
        toast.success("已信任指定程序", `「${updated.name}」现在可在授权会话内按审批策略运行`);
        return { ok: true, data: updated };
      } catch (err) {
        const formatted = formatProgramError(err, "确认信任失败");
        if (formatted.isConflict || formatted.isNotFound) invalidateAll();
        toast.error("确认信任失败", formatted.message);
        return { ok: false, error: formatted };
      } finally {
        markBusy(id, false);
      }
    },
    [invalidateAll, markBusy, toast],
  );

  const revokeTrust = useCallback(
    async (id: string, expectedVersion: number): Promise<ProgramMutationOutcome<ProgramDto>> => {
      markBusy(id, true);
      try {
        const updated = await revokeProgramTrust(id, { expectedVersion });
        invalidateAll();
        toast.success("已撤销程序信任", `「${updated.name}」已立即禁止运行`);
        return { ok: true, data: updated };
      } catch (err) {
        const formatted = formatProgramError(err, "撤销信任失败");
        if (formatted.isConflict || formatted.isNotFound) invalidateAll();
        toast.error("撤销信任失败", formatted.message);
        return { ok: false, error: formatted };
      } finally {
        markBusy(id, false);
      }
    },
    [invalidateAll, markBusy, toast],
  );

  const remove = useCallback(
    async (id: string, name?: string): Promise<ProgramMutationOutcome<{ readonly deleted: true }>> => {
      markBusy(id, true);
      try {
        await deleteProgram(id);
        invalidateAll();
        toast.success("已移除指定程序", name ? `「${name}」已移除` : "程序配置已移除");
        return { ok: true, data: { deleted: true } };
      } catch (err) {
        const formatted = formatProgramError(err, "移除指定程序失败");
        if (formatted.isNotFound) invalidateAll();
        toast.error("移除指定程序失败", formatted.message);
        return { ok: false, error: formatted };
      } finally {
        markBusy(id, false);
      }
    },
    [invalidateAll, markBusy, toast],
  );

  return { busyIds, create, update, trust, revokeTrust, remove } as const;
}

export function useSessionProgramMutations(sessionId: string | null) {
  const queryClient = useQueryClient();
  const toast = useAppToast();
  const activeSessionIdRef = useRef<string | null>(sessionId);
  activeSessionIdRef.current = sessionId;

  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  useEffect(() => setConflictMessage(null), [sessionId]);

  const mutationKey = queryKeys.sessionPrograms(sessionId);
  const isBusy = useIsMutating({ mutationKey }) > 0;
  const { mutateAsync } = useMutation({
    mutationKey,
    networkMode: "always",
    retry: false,
    mutationFn: ({
      id,
      input,
    }: {
      id: string;
      input: Parameters<typeof updateSessionPrograms>[1];
    }) => updateSessionPrograms(id, input),
  });

  const clearConflict = useCallback((id: string) => {
    if (id === activeSessionIdRef.current) setConflictMessage(null);
  }, []);

  const updateChoice = useCallback(
    async (args: {
      readonly programId: string;
      readonly choice: SessionProgramChoice;
      readonly expectedVersion: number;
    }): Promise<ProgramMutationOutcome<SessionProgramsResponse>> => {
      const targetSessionId = activeSessionIdRef.current;
      if (!targetSessionId) {
        return {
          ok: false,
          error: { code: null, isConflict: false, isNotFound: false, message: "当前没有活跃会话。" },
        };
      }
      try {
        const updated = await mutateAsync({
          id: targetSessionId,
          input: {
            expectedVersion: args.expectedVersion,
            changes: [{ programId: args.programId, choice: args.choice }],
          },
        });
        queryClient.setQueryData(queryKeys.sessionPrograms(targetSessionId), updated);
        void queryClient.invalidateQueries({
          queryKey: queryKeys.sessionToolExecutions(targetSessionId),
        });
        if (activeSessionIdRef.current === targetSessionId) setConflictMessage(null);
        return { ok: true, data: updated };
      } catch (err) {
        const formatted = formatProgramError(err, "更新本会话程序授权失败");
        if (formatted.isConflict) {
          if (activeSessionIdRef.current === targetSessionId) {
            setConflictMessage(formatted.message);
          }
        } else if (activeSessionIdRef.current === targetSessionId) {
          toast.error("更新程序授权失败", formatted.message);
        }
        return { ok: false, error: formatted };
      }
    },
    [mutateAsync, queryClient, toast],
  );

  return { isBusy, conflictMessage, clearConflict, updateChoice } as const;
}
