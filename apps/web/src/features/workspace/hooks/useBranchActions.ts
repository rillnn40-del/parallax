import type {
  DeleteMessageNodeResponse,
  MessageNodeDto,
  SessionDetailDto,
} from "@parallax/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { apiClient, loopForkSession, readApiJson } from "../../../lib/api.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import { useAppToast } from "../shared/AppToastProvider.tsx";
import {
  getSessionGroupKey,
  isGeneralSession,
} from "../shared/assistantProfile.ts";
import { type StreamMapApi, formatActionError } from "./chatActionShared.ts";

export interface UseBranchActionsOptions {
  readonly stream: StreamMapApi;
  readonly upsertSessionIntoCaches: (detail: SessionDetailDto) => void;
  readonly invalidateSessionQueries: (sessionId: string) => Promise<void>;
  readonly onSessionSelected?: (sessionId: string, characterId?: string) => void;
}

export function useBranchActions({
  stream,
  upsertSessionIntoCaches,
  invalidateSessionQueries,
  onSessionSelected,
}: UseBranchActionsOptions) {
  const queryClient = useQueryClient();
  const toast = useAppToast();

  const toggleStar = useCallback(
    async (sessionId: string, nodeId: string, starred: boolean) => {
      await queryClient.cancelQueries({
        queryKey: queryKeys.sessionDetail(sessionId),
      });
      const prevDetail = queryClient.getQueryData<SessionDetailDto>(
        queryKeys.sessionDetail(sessionId),
      );
      if (prevDetail) {
        queryClient.setQueryData<SessionDetailDto>(
          queryKeys.sessionDetail(sessionId),
          {
            ...prevDetail,
            ancestry: prevDetail.ancestry.map((n) =>
              n.id === nodeId ? { ...n, starred } : n,
            ),
          },
        );
      }
      try {
        const res = await apiClient.api.sessions[":id"].messages[
          ":nodeId"
        ].star.$patch({
          param: { id: sessionId, nodeId },
          json: { starred },
        });
        const updated = await readApiJson<MessageNodeDto>(res);
        queryClient.setQueryData<SessionDetailDto>(
          queryKeys.sessionDetail(sessionId),
          (cur) =>
            cur
              ? {
                  ...cur,
                  ancestry: cur.ancestry.map((n) =>
                    n.id === nodeId ? updated : n,
                  ),
                }
              : cur,
        );
        if (starred) {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.sessionMemories(sessionId),
          });
        }
        return true;
      } catch (err) {
        if (prevDetail) {
          queryClient.setQueryData(
            queryKeys.sessionDetail(sessionId),
            prevDetail,
          );
        }
        toast.error("星标操作失败", formatActionError(err, "无法更新星标状态"));
        return false;
      }
    },
    [queryClient, toast],
  );

  const editMessage = useCallback(
    async (
      sessionId: string,
      nodeId: string,
      content: string,
      expectedVersion?: number,
    ): Promise<boolean> => {
      if (content.length === 0) {
        return false;
      }
      try {
        const res = await apiClient.api.sessions[":id"].messages[
          ":nodeId"
        ].$patch({
          param: { id: sessionId, nodeId },
          json: {
            content,
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          },
        });
        const updated = await readApiJson<MessageNodeDto>(res);
        queryClient.setQueryData<SessionDetailDto>(
          queryKeys.sessionDetail(sessionId),
          (cur) =>
            cur
              ? {
                  ...cur,
                  ancestry: cur.ancestry.map((n) =>
                    n.id === nodeId ? updated : n,
                  ),
                }
              : cur,
        );
        void queryClient.resetQueries({
          queryKey: queryKeys.sessionToolResults(sessionId),
        });
        toast.success("已保存修改");
        return true;
      } catch (err) {
        toast.error("保存失败", formatActionError(err, "无法更新消息内容"));
        return false;
      }
    },
    [queryClient, toast],
  );

  const selectBranch = useCallback(
    async (sessionId: string, nodeId: string): Promise<boolean> => {
      try {
        const res = await apiClient.api.sessions[":id"]["select-branch"].$post({
          param: { id: sessionId },
          json: { nodeId },
        });
        const detail = await readApiJson<SessionDetailDto>(res);
        stream.clearAbortedEntry(sessionId);
        queryClient.setQueryData(queryKeys.sessionDetail(sessionId), detail);
        void Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.sessionMemories(sessionId),
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.sessionToolPolicy(sessionId),
          }),
          queryClient.resetQueries({
            queryKey: queryKeys.sessionToolResults(sessionId),
          }),
        ]);
        return true;
      } catch (err) {
        toast.error("切换分支失败", formatActionError(err, "无法切换世界线分支"));
        return false;
      }
    },
    [queryClient, stream, toast],
  );

  const switchGreeting = useCallback(
    async (sessionId: string, greetingIndex: number): Promise<boolean> => {
      try {
        const res = await apiClient.api.sessions[":id"]["switch-greeting"].$post(
          {
            param: { id: sessionId },
            json: { greetingIndex },
          },
        );
        const detail = await readApiJson<SessionDetailDto>(res);
        queryClient.setQueryData(queryKeys.sessionDetail(sessionId), detail);
        void Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.sessionToolPolicy(sessionId),
          }),
          queryClient.resetQueries({
            queryKey: queryKeys.sessionToolResults(sessionId),
          }),
        ]);
        return true;
      } catch (err) {
        toast.error("切换开场白失败", formatActionError(err, "无法切换开场白"));
        return false;
      }
    },
    [queryClient, toast],
  );

  const forkFromNode = useCallback(
    async (sessionId: string, fromNodeId: string): Promise<boolean> => {
      try {
        const res = await apiClient.api.sessions[":id"].fork.$post({
          param: { id: sessionId },
          json: { fromNodeId },
        });
        const detail = await readApiJson<SessionDetailDto>(res);
        upsertSessionIntoCaches(detail);
        void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap() });
        onSessionSelected?.(
          detail.session.id,
          getSessionGroupKey(detail.session),
        );
        toast.success("已分叉新对话", detail.session.title);
        return true;
      } catch (err) {
        toast.error("分叉失败", formatActionError(err, "无法从该轮次分叉"));
        return false;
      }
    },
    [onSessionSelected, queryClient, toast, upsertSessionIntoCaches],
  );

  const loopForkFromNode = useCallback(
    async (sessionId: string, fromNodeId: string): Promise<boolean> => {
      try {
        const detail = await loopForkSession(sessionId, { fromNodeId });
        upsertSessionIntoCaches(detail);
        void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap() });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.sessionMemories(detail.session.id),
        });
        onSessionSelected?.(
          detail.session.id,
          getSessionGroupKey(detail.session),
        );
        if (isGeneralSession(detail.session)) {
          toast.success("已创建新分支对话", detail.session.title);
        } else {
          toast.success(
            `已开启第 ${String(detail.session.loopCount)} 次轮回`,
            "仅你保留了后续记忆，角色不知情",
          );
        }
        return true;
      } catch (err) {
        toast.error("轮回失败", formatActionError(err, "无法开启轮回分支"));
        return false;
      }
    },
    [onSessionSelected, queryClient, toast, upsertSessionIntoCaches],
  );

  const deleteSubtree = useCallback(
    async (sessionId: string, nodeId: string): Promise<boolean> => {
      try {
        const res = await apiClient.api.sessions[":id"].messages[
          ":nodeId"
        ].$delete({
          param: { id: sessionId, nodeId },
        });
        const result = await readApiJson<DeleteMessageNodeResponse>(res);
        stream.clearAbortedEntry(sessionId);
        queryClient.setQueryData<SessionDetailDto>(
          queryKeys.sessionDetail(sessionId),
          (cur) => ({
            session: result.session,
            ancestry: result.ancestry,
            activeWorldSnapshot: cur?.activeWorldSnapshot ?? null,
            sleepPending: false,
            serverNowMs: result.serverNowMs,
          }),
        );
        void invalidateSessionQueries(sessionId);
        toast.success(`已删除 ${String(result.deletedNodeIds.length)} 条消息`);
        return true;
      } catch (err) {
        toast.error("删除失败", formatActionError(err, "无法删除消息子树"));
        return false;
      }
    },
    [invalidateSessionQueries, queryClient, stream, toast],
  );

  return {
    toggleStar,
    editMessage,
    selectBranch,
    switchGreeting,
    forkFromNode,
    loopForkFromNode,
    deleteSubtree,
  } as const;
}
