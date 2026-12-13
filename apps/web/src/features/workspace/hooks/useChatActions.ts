import { type StreamMapApi, useSessionCacheHelpers } from "./chatActionShared.ts";
import { useBranchActions } from "./useBranchActions.ts";
import { useSessionActions } from "./useSessionActions.ts";
import { useTurnActions } from "./useTurnActions.ts";

export interface UseChatActionsOptions {
  readonly stream: StreamMapApi;
  readonly onSessionSelected?: (sessionId: string, characterId?: string) => void;
  readonly onSessionDeleted?: (deletedId: string) => void;
}

export function useChatActions({
  stream,
  onSessionSelected,
  onSessionDeleted,
}: UseChatActionsOptions) {
  const {
    upsertSessionIntoCaches,
    invalidateSessionQueries,
    refreshSessionAfterStream,
  } = useSessionCacheHelpers();

  const turnActions = useTurnActions({
    stream,
    invalidateSessionQueries,
    refreshSessionAfterStream,
  });

  const sessionActions = useSessionActions({
    stream,
    upsertSessionIntoCaches,
    onSessionSelected,
    onSessionDeleted,
  });

  const branchActions = useBranchActions({
    stream,
    upsertSessionIntoCaches,
    invalidateSessionQueries,
    onSessionSelected,
  });

  return {
    ...turnActions,
    ...sessionActions,
    ...branchActions,
    invalidateSessionQueries,
  } as const;
}
