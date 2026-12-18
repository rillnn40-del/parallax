import type { BootstrapResponse, SessionDetailDto } from "@parallax/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { ApiHttpError, isConflictError } from "../../../lib/api.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import type { useSessionStreamMap } from "./useSessionStreamMap.ts";

export type StreamMapApi = ReturnType<typeof useSessionStreamMap>;

export function formatActionError(err: unknown, fallback: string): string {
  if (isConflictError(err)) {
    return "内容已在别处更新，请刷新后重试";
  }
  if (
    err instanceof ApiHttpError &&
    (err.status === 409 || err.code === "SESSION_STREAM_ACTIVE")
  ) {
    return "当前会话正在生成中，请先停止后再修改";
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return fallback;
}

export function useSessionCacheHelpers() {
  const queryClient = useQueryClient();

  const upsertSessionIntoCaches = useCallback(
    (detail: SessionDetailDto) => {
      queryClient.setQueryData(
        queryKeys.sessionDetail(detail.session.id),
        detail,
      );
      queryClient.setQueryData<BootstrapResponse>(
        queryKeys.bootstrap(),
        (cur) => {
          if (!cur) {
            return cur;
          }
          const exists = cur.sessions.some((s) => s.id === detail.session.id);
          return {
            ...cur,
            sessions: exists
              ? cur.sessions.map((s) =>
                  s.id === detail.session.id ? detail.session : s,
                )
              : [detail.session, ...cur.sessions],
          };
        },
      );
    },
    [queryClient],
  );

  const invalidateSessionQueries = useCallback(
    async (sessionId: string) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.usage() }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.sessionDetail(sessionId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.sessionDocumentsRoot(sessionId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.sessionMemories(sessionId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.sessionDocumentsRoot(sessionId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.sessionToolPolicy(sessionId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.sessionToolExecutions(sessionId),
        }),
        queryClient.resetQueries({
          queryKey: queryKeys.sessionToolResults(sessionId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.bootstrap(),
        }),
      ]);
    },
    [queryClient],
  );

  const refreshSessionAfterStream = useCallback(
    async (sessionId: string) => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.sessionDetail(sessionId),
      });
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.usage() }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.sessionMemories(sessionId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.sessionDocumentsRoot(sessionId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.sessionToolPolicy(sessionId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.sessionToolExecutions(sessionId),
        }),
        queryClient.resetQueries({
          queryKey: queryKeys.sessionToolResults(sessionId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.bootstrap(),
        }),
      ]);
    },
    [queryClient],
  );

  return {
    upsertSessionIntoCaches,
    invalidateSessionQueries,
    refreshSessionAfterStream,
  } as const;
}
