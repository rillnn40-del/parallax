import type {
  BootstrapResponse,
  CreateSessionInput,
  ExecutionMode,
  SessionDetailDto,
  SessionExportFormat,
  SessionSummaryDto,
} from "@parallax/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import {
  apiClient,
  assertApiOk,
  downloadSessionExport,
  readApiJson,
} from "../../../lib/api.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import { useAppToast } from "../shared/AppToastProvider.tsx";
import { getSessionGroupKey } from "../shared/assistantProfile.ts";
import { triggerBlobDownload } from "../shared/Primitives.tsx";
import { workspaceStorage } from "../shared/storage.ts";
import { type StreamMapApi, formatActionError } from "./chatActionShared.ts";

export type CreateSessionArgs =
  | {
      readonly assistantProfile?: "rp" | "character_assistant";
      readonly characterId: string;
      readonly personaId?: string | null;
      readonly title?: string;
      readonly greetingIndex?: number;
      readonly executionMode?: ExecutionMode;
    }
  | {
      readonly assistantProfile: "general";
      readonly title?: string;
    };

export interface UseSessionActionsOptions {
  readonly stream: StreamMapApi;
  readonly upsertSessionIntoCaches: (detail: SessionDetailDto) => void;
  readonly onSessionSelected?: (sessionId: string, groupKey?: string) => void;
  readonly onSessionDeleted?: (deletedId: string) => void;
}

export function useSessionActions({
  stream,
  upsertSessionIntoCaches,
  onSessionSelected,
  onSessionDeleted,
}: UseSessionActionsOptions) {
  const queryClient = useQueryClient();
  const toast = useAppToast();

  const createSession = useCallback(
    async (args: CreateSessionArgs): Promise<SessionDetailDto | null> => {
      try {
        const defaultThinking = workspaceStorage.readDefaultThinkingPrefs();
        const trimmedTitle = args.title?.trim() ?? "";

        let payload: CreateSessionInput;
        if (args.assistantProfile === "general") {
          const generalSamplingParams = {
            ...(defaultThinking.reasoningEffort !== undefined
              ? { reasoningEffort: defaultThinking.reasoningEffort }
              : {}),
            ...(defaultThinking.thinkingBudgetTokens !== undefined
              ? { thinkingBudgetTokens: defaultThinking.thinkingBudgetTokens }
              : {}),
          };
          payload = {
            assistantProfile: "general",
            ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
            ...(Object.keys(generalSamplingParams).length > 0
              ? { samplingParams: generalSamplingParams }
              : {}),
          };
        } else {
          const initialSamplingParams = {
            ...(defaultThinking.reasoningEffort !== undefined
              ? { reasoningEffort: defaultThinking.reasoningEffort }
              : {}),
            ...(defaultThinking.thinkingBudgetTokens !== undefined
              ? { thinkingBudgetTokens: defaultThinking.thinkingBudgetTokens }
              : {}),
            ...(args.executionMode
              ? { executionMode: args.executionMode }
              : {}),
          };
          payload = {
            ...(args.assistantProfile === "character_assistant"
              ? { assistantProfile: "character_assistant" as const }
              : {}),
            characterId: args.characterId,
            ...(args.personaId !== undefined
              ? { personaId: args.personaId }
              : {}),
            ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
            greetingIndex: args.greetingIndex ?? 0,
            ...(Object.keys(initialSamplingParams).length > 0
              ? { samplingParams: initialSamplingParams }
              : {}),
          };
        }

        const res = await apiClient.api.sessions.$post({
          json: payload,
        });
        const detail = await readApiJson<SessionDetailDto>(res);
        upsertSessionIntoCaches(detail);
        void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap() });
        onSessionSelected?.(
          detail.session.id,
          getSessionGroupKey(detail.session),
        );
        return detail;
      } catch (err) {
        toast.error("新建对话失败", formatActionError(err, "无法创建新对话"));
        return null;
      }
    },
    [onSessionSelected, queryClient, toast, upsertSessionIntoCaches],
  );

  const renameSession = useCallback(
    async (
      sessionId: string,
      nextTitle: string,
      expectedVersion?: number,
    ): Promise<boolean> => {
      const trimmed = nextTitle.trim();
      if (trimmed.length === 0) {
        return false;
      }
      await queryClient.cancelQueries({ queryKey: queryKeys.bootstrap() });
      const prevBootstrap = queryClient.getQueryData<BootstrapResponse>(
        queryKeys.bootstrap(),
      );
      const prevDetail = queryClient.getQueryData<SessionDetailDto>(
        queryKeys.sessionDetail(sessionId),
      );

      if (prevBootstrap) {
        queryClient.setQueryData<BootstrapResponse>(queryKeys.bootstrap(), {
          ...prevBootstrap,
          sessions: prevBootstrap.sessions.map((s) =>
            s.id === sessionId ? { ...s, title: trimmed } : s,
          ),
        });
      }
      if (prevDetail) {
        queryClient.setQueryData<SessionDetailDto>(
          queryKeys.sessionDetail(sessionId),
          {
            ...prevDetail,
            session: { ...prevDetail.session, title: trimmed },
          },
        );
      }

      try {
        const res = await apiClient.api.sessions[":id"].$patch({
          param: { id: sessionId },
          json: {
            title: trimmed,
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          },
        });
        const updated = await readApiJson<SessionSummaryDto>(res);
        queryClient.setQueryData<BootstrapResponse>(
          queryKeys.bootstrap(),
          (cur) =>
            cur
              ? {
                  ...cur,
                  sessions: cur.sessions.map((s) =>
                    s.id === sessionId ? updated : s,
                  ),
                }
              : cur,
        );
        queryClient.setQueryData<SessionDetailDto>(
          queryKeys.sessionDetail(sessionId),
          (cur) => (cur ? { ...cur, session: updated } : cur),
        );
        toast.success("已重命名对话");
        return true;
      } catch (err) {
        if (prevBootstrap) {
          queryClient.setQueryData(queryKeys.bootstrap(), prevBootstrap);
        }
        if (prevDetail) {
          queryClient.setQueryData(
            queryKeys.sessionDetail(sessionId),
            prevDetail,
          );
        }
        toast.error("重命名失败", formatActionError(err, "无法重命名对话"));
        return false;
      }
    },
    [queryClient, toast],
  );

  const deleteSession = useCallback(
    async (sessionId: string): Promise<boolean> => {
      try {
        const res = await apiClient.api.sessions[":id"].$delete({
          param: { id: sessionId },
        });
        await assertApiOk(res);
        stream.clearAbortedEntry(sessionId);
        queryClient.removeQueries({
          queryKey: queryKeys.sessionDetail(sessionId),
        });
        queryClient.removeQueries({
          queryKey: queryKeys.sessionMemories(sessionId),
        });
        queryClient.setQueryData<BootstrapResponse>(
          queryKeys.bootstrap(),
          (cur) =>
            cur
              ? {
                  ...cur,
                  sessions: cur.sessions.filter((s) => s.id !== sessionId),
                }
              : cur,
        );
        onSessionDeleted?.(sessionId);
        toast.success("已删除对话");
        return true;
      } catch (err) {
        toast.error("删除失败", formatActionError(err, "无法删除对话"));
        return false;
      }
    },
    [onSessionDeleted, queryClient, stream, toast],
  );

  const exportSession = useCallback(
    async (
      sessionId: string,
      format: SessionExportFormat,
      fallbackTitle: string,
    ) => {
      try {
        const { blob, filename } = await downloadSessionExport(
          sessionId,
          format,
          fallbackTitle,
        );
        triggerBlobDownload(blob, filename);
        toast.success(`已导出 ${format.toUpperCase()}`);
      } catch (err) {
        toast.error("导出失败", formatActionError(err, "无法导出对话记录"));
      }
    },
    [toast],
  );

  return {
    createSession,
    renameSession,
    deleteSession,
    exportSession,
  } as const;
}
