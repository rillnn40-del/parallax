import type {
  SkillSessionChoice,
  UpdateSkillSettingsInput,
} from "@parallax/shared";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import {
  fetchSessionSkills,
  fetchSkillDetail,
  fetchSkills,
  isConflictError,
  refreshSkills,
  updateSessionSkills,
  updateSkillGlobal,
  updateSkillSettings,
} from "../../../lib/api.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import { useAppToast } from "../shared/AppToastProvider.tsx";

export function useSkillsList(options?: { readonly enabled?: boolean }) {
  return useQuery({
    queryKey: queryKeys.skillsList(),
    queryFn: () => fetchSkills(),
    enabled: options?.enabled ?? true,
    placeholderData: keepPreviousData,
    staleTime: 10_000,
  });
}

export function useSkillDetail(
  skillId: string | null,
  refPath?: string,
  options?: { readonly enabled?: boolean },
) {
  return useQuery({
    queryKey: queryKeys.skillDetail(skillId, refPath ?? ""),
    queryFn: () => {
      if (!skillId) {
        throw new Error("Missing skill ID");
      }
      return fetchSkillDetail(skillId, refPath);
    },
    enabled: Boolean(skillId) && (options?.enabled ?? true),
    staleTime: 10_000,
  });
}

export function useSessionSkills(
  sessionId: string | null,
  options?: { readonly enabled?: boolean },
) {
  return useQuery({
    queryKey: queryKeys.sessionSkills(sessionId),
    queryFn: () => {
      if (!sessionId) {
        throw new Error("Missing session ID");
      }
      return fetchSessionSkills(sessionId);
    },
    enabled: Boolean(sessionId) && (options?.enabled ?? true),
    placeholderData: keepPreviousData,
    staleTime: 10_000,
  });
}

export function useSkillActions() {
  const queryClient = useQueryClient();
  const toast = useAppToast();
  const [busySkillIds, setBusySkillIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [settingsConflict, setSettingsConflict] = useState(false);

  const invalidateAll = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.skillsRoot() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.sessionSkillsRoot() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.promptInspectorRoot() }),
    ]);
  }, [queryClient]);

  const refreshMutation = useMutation({
    mutationFn: () => refreshSkills(),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.skillsList(), data);
      setSettingsConflict(false);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.sessionSkillsRoot(),
      });
    },
    onError: (err) => {
      toast.error(
        "刷新技能目录失败",
        err instanceof Error ? err.message : "请稍后重试",
      );
    },
  });

  const toggleGlobal = useCallback(
    async (skillId: string, enabled: boolean): Promise<boolean> => {
      setBusySkillIds((prev) => new Set(prev).add(skillId));
      try {
        await updateSkillGlobal(skillId, { enabled });
        await invalidateAll();
        return true;
      } catch (err) {
        toast.error(
          "更新技能开关失败",
          err instanceof Error ? err.message : "请稍后重试",
        );
        return false;
      } finally {
        setBusySkillIds((prev) => {
          const next = new Set(prev);
          next.delete(skillId);
          return next;
        });
      }
    },
    [invalidateAll, toast],
  );

  const saveSettingsMutation = useMutation({
    mutationFn: (input: UpdateSkillSettingsInput) => updateSkillSettings(input),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.skillsList(), data);
      setSettingsConflict(false);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.sessionSkillsRoot(),
      });
      toast.success("已更新附加技能目录");
    },
    onError: (err) => {
      if (isConflictError(err)) {
        setSettingsConflict(true);
        return;
      }
      toast.error(
        "保存附加目录失败",
        err instanceof Error ? err.message : "请检查路径是否为有效本机文件夹",
      );
    },
  });

  return {
    busySkillIds,
    settingsConflict,
    clearSettingsConflict: () => setSettingsConflict(false),
    isRefreshing: refreshMutation.isPending,
    isSavingSettings: saveSettingsMutation.isPending,
    refresh: () => refreshMutation.mutateAsync(),
    toggleGlobal,
    saveSettings: (input: UpdateSkillSettingsInput) =>
      saveSettingsMutation.mutateAsync(input),
  };
}

export function useSessionSkillActions(sessionId: string | null) {
  const queryClient = useQueryClient();
  const toast = useAppToast();
  const [busySkillIds, setBusySkillIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const setChoice = useCallback(
    async (skillId: string, choice: SkillSessionChoice): Promise<boolean> => {
      if (!sessionId) {
        return false;
      }
      setBusySkillIds((prev) => new Set(prev).add(skillId));
      try {
        const updated = await updateSessionSkills(sessionId, {
          choices: [{ skillId, choice }],
        });
        queryClient.setQueryData(queryKeys.sessionSkills(sessionId), updated);
        void queryClient.invalidateQueries({
          queryKey: queryKeys.promptInspectorSession(sessionId),
        });
        return true;
      } catch (err) {
        toast.error(
          "更新会话技能失败",
          err instanceof Error ? err.message : "请稍后重试",
        );
        return false;
      } finally {
        setBusySkillIds((prev) => {
          const next = new Set(prev);
          next.delete(skillId);
          return next;
        });
      }
    },
    [queryClient, sessionId, toast],
  );

  return {
    busySkillIds,
    setChoice,
  };
}
