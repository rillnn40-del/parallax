import type {
  DocumentAttachment,
  ImageAttachment,
  SessionDetailDto,
} from "@parallax/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { queryKeys } from "../../../lib/queryKeys.ts";
import { getCachedImageAttachment } from "../chat/imageDrafts.ts";
import { getCachedDocumentAttachment } from "../documents/documentDrafts.ts";
import { useAppToast } from "../shared/AppToastProvider.tsx";
import type { StreamMapApi } from "./chatActionShared.ts";
import { isTerminalExecutionStatus } from "./streamExecutionState.ts";

export interface UseTurnActionsOptions {
  readonly stream: StreamMapApi;
  readonly invalidateSessionQueries: (sessionId: string) => Promise<void>;
  readonly refreshSessionAfterStream: (sessionId: string) => Promise<void>;
}

export function useTurnActions({
  stream,
  invalidateSessionQueries,
  refreshSessionAfterStream,
}: UseTurnActionsOptions) {
  const queryClient = useQueryClient();
  const toast = useAppToast();

  const sendTurn = useCallback(
    async (args: {
      readonly sessionId: string;
      readonly content: string;
      readonly directorsNote?: string;
      readonly skillIds?: readonly string[];
      readonly attachmentIds?: readonly string[];
      readonly documentIds?: readonly string[];
    }) => {
      const trimmed = args.content.trim();
      if (
        trimmed.length === 0 &&
        !args.attachmentIds?.length &&
        !args.documentIds?.length
      ) {
        return { ok: false as const };
      }
      const note = args.directorsNote?.trim();
      const skillIds = args.skillIds?.filter((id) => id.trim().length > 0);
      const optimisticUserAttachments: ImageAttachment[] = (
        args.attachmentIds ?? []
      ).map(
        (id) =>
          getCachedImageAttachment(id) ?? {
            id,
            mime: "image/png",
            kind: "image",
            width: 0,
            height: 0,
            bytes: 0,
          },
      );
      const optimisticUserDocuments: DocumentAttachment[] = (
        args.documentIds ?? []
      ).flatMap((id) => {
        const cached = getCachedDocumentAttachment(id);
        return cached ? [cached] : [];
      });
      let verifiedRolledBack: boolean | undefined;
      const result = await stream.startStream({
        sessionId: args.sessionId,
        kind: "turn",
        url: `/api/sessions/${encodeURIComponent(args.sessionId)}/turns`,
        body: {
          content: trimmed,
          ...(args.attachmentIds?.length ? { attachmentIds: [...args.attachmentIds] } : {}),
          ...(args.documentIds?.length ? { documentIds: [...args.documentIds] } : {}),
          ...(note && note.length > 0 ? { directorsNote: note } : {}),
          ...(skillIds && skillIds.length > 0 ? { skillIds } : {}),
        },
        optimisticUserText: trimmed || null,
        ...(optimisticUserAttachments.length > 0
          ? { optimisticUserAttachments }
          : {}),
        ...(optimisticUserDocuments.length > 0
          ? { optimisticUserDocuments }
          : {}),
        onExecutionUpdate: (execution) => {
          if (
            execution.status === "pending_approval" ||
            execution.status === "running" ||
            isTerminalExecutionStatus(execution.status)
          ) {
            void Promise.all([
              queryClient.invalidateQueries({
                queryKey: queryKeys.sessionToolExecutions(args.sessionId),
              }),
              queryClient.invalidateQueries({
                queryKey: queryKeys.sessionToolResultOverview(args.sessionId),
              }),
            ]);
          }
          if (
            execution.status === "running" ||
            isTerminalExecutionStatus(execution.status)
          ) {
            void queryClient.invalidateQueries({
              queryKey: queryKeys.sessionToolPolicy(args.sessionId),
            });
          }
        },
        onDone: async (frame) => {
          if (frame.toolArgumentsRejected) {
            toast.info("有工具请求的参数不符合要求，已在本机拦下", "该次请求没有发送给外部服务。");
          }
          if (frame.toolPolicyChanged) {
            toast.info(
              "本轮期间权限配置已变更，请重新发送",
              "工具或审批设置在本轮思考期间发生调整，本次未执行对应工具。",
            );
          }
          if (frame.toolResultWarning === "TOOL_RESULT_WRITE_FAILED") {
            toast.info(
              "回复已保留，但工具结果未能保存到本机",
              "执行事实已记录，系统不会自动重跑对应工具。",
            );
          }
          await refreshSessionAfterStream(args.sessionId);
        },
        onAborted: async (entry, info) => {
          await refreshSessionAfterStream(args.sessionId);
          const latest = queryClient.getQueryData<SessionDetailDto>(
            queryKeys.sessionDetail(args.sessionId),
          );
          if (info?.userNodeRolledBack !== undefined) {
            verifiedRolledBack = info.userNodeRolledBack;
          } else if (latest) {
            verifiedRolledBack =
              !entry.userNodeId ||
              !latest.ancestry.some((n) => n.id === entry.userNodeId);
          } else if (!entry.userNodeId) {
            verifiedRolledBack = true;
          }
          if (
            verifiedRolledBack === true ||
            (entry.assistantNodeId &&
              latest?.ancestry.some((n) => n.id === entry.assistantNodeId))
          ) {
            stream.clearAbortedEntry(args.sessionId);
          }
        },
      });
      if (!result.ok) {
        if (!result.userNodeRolledBack) {
          await invalidateSessionQueries(args.sessionId);
        }
        toast.error("发送失败", result.message);
        return { ok: false as const, rolledBack: result.userNodeRolledBack };
      }
      const rolledBack = result.aborted
        ? (result.userNodeRolledBack ?? verifiedRolledBack ?? false)
        : false;
      return { ok: true as const, aborted: result.aborted, rolledBack,
        ...(!result.aborted && result.frame?.autoSpeech ? { autoSpeechNodeId: result.frame.assistantNodeId } : {}),
      };
    },
    [
      invalidateSessionQueries,
      queryClient,
      refreshSessionAfterStream,
      stream,
      toast,
    ],
  );

  const swipeNode = useCallback(
    async (args: {
      readonly sessionId: string;
      readonly targetNodeId: string;
      readonly directorsNote?: string;
    }) => {
      const note = args.directorsNote?.trim();
      const result = await stream.startStream({
        sessionId: args.sessionId,
        kind: "swipe",
        url: `/api/sessions/${encodeURIComponent(args.sessionId)}/swipe`,
        body: {
          targetNodeId: args.targetNodeId,
          ...(note && note.length > 0 ? { directorsNote: note } : {}),
        },
        targetNodeId: args.targetNodeId,
        onDone: async () => {
          await refreshSessionAfterStream(args.sessionId);
        },
        onAborted: async (entry) => {
          await refreshSessionAfterStream(args.sessionId);
          const latest = queryClient.getQueryData<SessionDetailDto>(
            queryKeys.sessionDetail(args.sessionId),
          );
          if (
            entry.assistantNodeId &&
            latest?.ancestry.some((n) => n.id === entry.assistantNodeId)
          ) {
            stream.clearAbortedEntry(args.sessionId);
          }
        },
      });
      if (!result.ok) {
        await invalidateSessionQueries(args.sessionId);
        toast.error("重掷失败", result.message);
      }
      return result;
    },
    [
      invalidateSessionQueries,
      queryClient,
      refreshSessionAfterStream,
      stream,
      toast,
    ],
  );

  const continueTurn = useCallback(
    async (args: {
      readonly sessionId: string;
      readonly targetNodeId: string;
      readonly directorsNote?: string;
    }) => {
      const note = args.directorsNote?.trim();
      const cachedBefore = queryClient.getQueryData<SessionDetailDto>(
        queryKeys.sessionDetail(args.sessionId),
      );
      const targetBefore = cachedBefore?.ancestry.find(
        (n) => n.id === args.targetNodeId,
      );
      const baseTargetVersion = targetBefore?.version ?? null;
      const baseContentLength = targetBefore?.content.length ?? null;
      const result = await stream.startStream({
        sessionId: args.sessionId,
        kind: "continue",
        url: `/api/sessions/${encodeURIComponent(args.sessionId)}/continue`,
        body: {
          targetNodeId: args.targetNodeId,
          ...(note && note.length > 0 ? { directorsNote: note } : {}),
        },
        targetNodeId: args.targetNodeId,
        baseTargetVersion,
        onDone: async () => {
          await refreshSessionAfterStream(args.sessionId);
        },
        onAborted: async (entry) => {
          await refreshSessionAfterStream(args.sessionId);
          const latest = queryClient.getQueryData<SessionDetailDto>(
            queryKeys.sessionDetail(args.sessionId),
          );
          const latestTarget = latest?.ancestry.find(
            (n) => n.id === args.targetNodeId,
          );
          const persisted =
            latestTarget !== undefined &&
            ((entry.baseTargetVersion !== null &&
              entry.baseTargetVersion !== undefined &&
              latestTarget.version > entry.baseTargetVersion) ||
              (baseContentLength !== null &&
                latestTarget.content.length > baseContentLength));
          if (persisted) {
            stream.clearAbortedEntry(args.sessionId);
          }
        },
      });
      if (!result.ok) {
        await invalidateSessionQueries(args.sessionId);
        toast.error("续写失败", result.message);
      }
      return result;
    },
    [
      invalidateSessionQueries,
      queryClient,
      refreshSessionAfterStream,
      stream,
      toast,
    ],
  );

  const startAssist = useCallback(
    async (...args: Parameters<StreamMapApi["startAssistStream"]>) => {
      try {
        return await stream.startAssistStream(...args);
      } finally {
        void queryClient.invalidateQueries({ queryKey: queryKeys.usage() });
      }
    },
    [queryClient, stream],
  );

  const stopTurn = useCallback(
    (sessionId: string) => {
      stream.stopStream(sessionId, true);
    },
    [stream],
  );

  return {
    sendTurn,
    startAssist,
    swipeNode,
    continueTurn,
    stopTurn,
  } as const;
}
