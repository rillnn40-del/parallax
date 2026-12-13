import type {
  LorebookDto,
  MessageNodeDto,
  PromptInspectorPayload,
  RetrievedTraceItem,
  SessionSummaryDto,
} from "@parallax/shared";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiClient, readApiJson } from "../../../lib/api.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import type { ContextSubTab } from "../navigation.ts";
import {
  getAssistantProfileLabel,
  resolveSessionProfile,
} from "../shared/assistantProfile.ts";
import { CassiniArcs } from "../shared/Motifs.tsx";
import {
  DelayedSkeleton,
  OaButton,
  SegmentedControl,
  StageHeader,
} from "../shared/Primitives.tsx";
import { useHasTabSwitched } from "../shared/useTabReveal.ts";
import type { DirtyGuardHandler } from "../shell/WorkspaceShell.tsx";
import { ContextBudgetPane } from "./ContextBudgetPane.tsx";
import { ContextPreviewPane } from "./ContextPreviewPane.tsx";
import { ContextSamplingForm } from "./ContextSamplingForm.tsx";
import { computeContextBudgetBreakdown } from "./contextHelpers.ts";

export interface ContextParamsViewProps {
  readonly activeTab?: ContextSubTab;
  readonly onTabChange?: (next: ContextSubTab) => void;
  readonly sessionId: string | null;
  readonly session: SessionSummaryDto | null;
  readonly ancestry?: readonly MessageNodeDto[];
  readonly lorebooks?: readonly LorebookDto[];
  readonly busyLoreEntryIds?: ReadonlySet<string>;
  readonly lastTurnRetrievedTrace?: readonly RetrievedTraceItem[];
  readonly isStreaming: boolean;
  readonly onBackToChat: () => void;
  readonly onReloadLatest: () => Promise<unknown>;
  readonly onRegisterDirtyGuard: (handler: DirtyGuardHandler | null) => void;
  readonly onRemovePinnedLore?: (entryId: string) => Promise<number | null>;
  readonly onRemoveMutedLore?: (entryId: string) => Promise<number | null>;
}

const CONTEXT_TAB_OPTIONS = [
  { value: "params", label: "采样与检索", testId: "context-tab-params" },
  { value: "budget", label: "预算与词条", testId: "context-tab-budget" },
  { value: "preview", label: "命中与预览", testId: "context-tab-preview" },
] as const;

const GENERAL_CONTEXT_TAB_OPTIONS = [
  { value: "params", label: "采样与记忆", testId: "context-tab-params" },
  { value: "budget", label: "预算分配", testId: "context-tab-budget" },
  { value: "preview", label: "编译预览", testId: "context-tab-preview" },
] as const;

export function ContextParamsView({
  activeTab,
  onTabChange,
  sessionId,
  session,
  ancestry,
  lorebooks,
  busyLoreEntryIds,
  lastTurnRetrievedTrace,
  isStreaming,
  onBackToChat,
  onReloadLatest,
  onRegisterDirtyGuard,
  onRemovePinnedLore,
  onRemoveMutedLore,
}: ContextParamsViewProps) {
  const queryClient = useQueryClient();
  const assistantProfile = resolveSessionProfile(session);
  const isGeneral = assistantProfile === "general";
  const [internalTab, setInternalTab] = useState<ContextSubTab>("params");
  const currentTab: ContextSubTab = activeTab ?? internalTab;
  const hasTabSwitched = useHasTabSwitched(currentTab);
  const handleTabChange = (next: ContextSubTab) => {
    setInternalTab(next);
    onTabChange?.(next);
  };
  const [reloadNonce, setReloadNonce] = useState(0);
  const [externalVersionBump, setExternalVersionBump] = useState<{
    readonly sessionId: string;
    readonly version: number;
  } | null>(null);
  const latestBumpedVersionRef = useRef<{
    readonly sessionId: string;
    readonly version: number;
  } | null>(null);
  const pendingLoreRemovesRef = useRef<Set<Promise<number | null>>>(new Set());

  // Ensure dirty guard clears when switching into empty state without an active session.
  useEffect(() => {
    if (!session) {
      onRegisterDirtyGuard(null);
    }
  }, [onRegisterDirtyGuard, session]);

  const inspectorQuery = useQuery<PromptInspectorPayload>({
    queryKey: queryKeys.promptInspector(sessionId, ""),
    enabled: Boolean(sessionId),
    placeholderData: keepPreviousData,
    queryFn: async () => {
      if (!sessionId) {
        throw new Error("缺少当前对话标识");
      }
      const res = await apiClient.api.sessions[":id"]["prompt-inspector"].$get({
        param: { id: sessionId },
      });
      return readApiJson<PromptInspectorPayload>(res);
    },
  });

  const inspector =
    sessionId && inspectorQuery.data?.sessionId === sessionId
      ? inspectorQuery.data
      : undefined;

  const isInitialLoading =
    Boolean(sessionId) && !inspector && inspectorQuery.isPending;
  const isError = Boolean(sessionId) && !inspector && inspectorQuery.isError;

  const breakdown = useMemo(
    () => (inspector ? computeContextBudgetBreakdown(inspector) : null),
    [inspector],
  );

  const handleRemoveLorePref = useCallback(
    async (kind: "pin" | "mute", entryId: string) => {
      const handler = kind === "pin" ? onRemovePinnedLore : onRemoveMutedLore;
      if (!handler || !sessionId) {
        return;
      }
      const targetSessionId = sessionId;
      const pending = Promise.resolve(handler(entryId));
      pendingLoreRemovesRef.current.add(pending);
      try {
        const nextVersion = await pending;
        if (typeof nextVersion === "number") {
          const prevRef = latestBumpedVersionRef.current;
          if (
            !prevRef ||
            prevRef.sessionId !== targetSessionId ||
            prevRef.version < nextVersion
          ) {
            latestBumpedVersionRef.current = {
              sessionId: targetSessionId,
              version: nextVersion,
            };
          }
          setExternalVersionBump((prev) =>
            prev &&
            prev.sessionId === targetSessionId &&
            prev.version >= nextVersion
              ? prev
              : { sessionId: targetSessionId, version: nextVersion },
          );
        }
      } finally {
        pendingLoreRemovesRef.current.delete(pending);
      }
    },
    [onRemoveMutedLore, onRemovePinnedLore, sessionId],
  );

  const flushPendingLoreRemoves = useCallback(async (): Promise<
    number | null
  > => {
    while (pendingLoreRemovesRef.current.size > 0) {
      await Promise.allSettled(Array.from(pendingLoreRemovesRef.current));
    }
    const bumped = latestBumpedVersionRef.current;
    return sessionId && bumped && bumped.sessionId === sessionId
      ? bumped.version
      : null;
  }, [sessionId]);

  const handleSavedSession = useCallback(async () => {
    if (!sessionId) {
      return;
    }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap() }),
      queryClient.invalidateQueries({
        queryKey: queryKeys.sessionDetail(sessionId),
      }),
      queryClient.invalidateQueries({
        queryKey: queryKeys.promptInspectorSession(sessionId),
      }),
      queryClient.invalidateQueries({
        queryKey: queryKeys.sessionToolPolicy(sessionId),
      }),
    ]);
  }, [queryClient, sessionId]);

  const handleRequestHardReload = useCallback(() => {
    setExternalVersionBump(null);
    void onReloadLatest().finally(() => {
      setReloadNonce((prev) => prev + 1);
    });
    if (sessionId) {
      void inspectorQuery.refetch();
    }
  }, [inspectorQuery, onReloadLatest, sessionId]);

  return (
    <div
      data-testid="context-params-view"
      className="oa-stage-enter flex h-full min-h-0 flex-col bg-[var(--oa-canvas)]"
    >
      <StageHeader
        left={
          <div className="min-w-0">
            <h1 className="truncate font-semibold text-oa-title tracking-[-0.015em] text-[var(--oa-ink-1)]">
              上下文与参数
            </h1>
            {session ? (
              <p className="truncate text-oa-meta text-[var(--oa-ink-3)]">
                {assistantProfile === "rp"
                  ? session.title
                  : `${session.title} · ${getAssistantProfileLabel(assistantProfile)}`}
              </p>
            ) : null}
          </div>
        }
        center={
          sessionId ? (
            <SegmentedControl
              ariaLabel="上下文与参数分区"
              value={currentTab}
              options={
                isGeneral ? GENERAL_CONTEXT_TAB_OPTIONS : CONTEXT_TAB_OPTIONS
              }
              onChange={handleTabChange}
              compact
            />
          ) : undefined
        }
        hideRight={currentTab === "params"}
        right={
          sessionId ? (
            <OaButton
              variant="secondary"
              size="sm"
              disabled={inspectorQuery.isFetching}
              onClick={() => {
                void inspectorQuery.refetch();
              }}
              data-testid="context-refresh-preview"
            >
              <RefreshCw
                className={`size-3.5 ${
                  inspectorQuery.isFetching ? "animate-spin" : ""
                }`}
                aria-hidden="true"
              />
              <span>刷新预览</span>
            </OaButton>
          ) : null
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-28 sm:px-8">
        <div className="oa-optical-col oa-col space-y-8 pt-2">
          {!sessionId ? (
            <div className="flex flex-col items-center justify-center py-20 text-center">
              <CassiniArcs className="mb-5 text-[var(--oa-ink-4)]" />
              <p className="text-oa-lead font-medium text-[var(--oa-ink-2)]">
                尚未选定对话
              </p>
              <p className="mt-1.5 max-w-sm text-oa-note text-[var(--oa-ink-3)]">
                请先在左侧选择或发起一段对话，再查看本轮上下文预算分配与单会话采样覆盖。
              </p>
              <OaButton
                variant="secondary"
                size="md"
                onClick={onBackToChat}
                className="mt-5"
              >
                返回对话
              </OaButton>
            </div>
          ) : (
            <>
              {/* Budget & Dual-Pool Allocation + Session Lore Preferences */}
              <div
                data-testid="context-tab-pane-budget"
                className={
                  currentTab === "budget"
                    ? `${hasTabSwitched ? "oa-stage-enter " : ""}space-y-8`
                    : "hidden"
                }
              >
                <ContextBudgetPane
                  session={session}
                  inspector={inspector}
                  breakdown={breakdown}
                  isInitialLoading={isInitialLoading}
                  isError={isError}
                  errorMessage={
                    inspectorQuery.error instanceof Error
                      ? inspectorQuery.error.message
                      : undefined
                  }
                  onRetry={() => {
                    void inspectorQuery.refetch();
                  }}
                  lorebooks={lorebooks}
                  busyLoreEntryIds={busyLoreEntryIds}
                  lastTurnRetrievedTrace={lastTurnRetrievedTrace}
                  isStreaming={isStreaming}
                  hasRemovePinnedHandler={Boolean(onRemovePinnedLore)}
                  hasRemoveMutedHandler={Boolean(onRemoveMutedLore)}
                  onRemoveLorePref={(kind, entryId) => {
                    void handleRemoveLorePref(kind, entryId);
                  }}
                />
              </div>

              {/* Current Turn Hit Breakdown & Compiled Preview */}
              <div
                data-testid="context-tab-pane-preview"
                className={
                  currentTab === "preview"
                    ? `${hasTabSwitched ? "oa-stage-enter " : ""}space-y-8`
                    : "hidden"
                }
              >
                <ContextPreviewPane
                  inspector={inspector}
                  breakdown={breakdown}
                  assistantProfile={assistantProfile}
                />
              </div>

              {/* Per-Session Sampling Overrides (kept mounted to preserve unsaved drafts across tabs) */}
              <div
                data-testid="context-tab-pane-params"
                className={
                  currentTab === "params"
                    ? hasTabSwitched
                      ? "oa-stage-enter"
                      : undefined
                    : "hidden"
                }
              >
                {session ? (
                  <ContextSamplingForm
                    key={`${session.id}:${String(reloadNonce)}`}
                    initialSession={session}
                    ancestry={ancestry}
                    externalVersionBump={
                      externalVersionBump?.sessionId === session.id
                        ? externalVersionBump.version
                        : null
                    }
                    hasBusyLorePrefs={(busyLoreEntryIds?.size ?? 0) > 0}
                    onFlushPendingLorePrefs={flushPendingLoreRemoves}
                    isStreaming={isStreaming}
                    onReloadLatest={onReloadLatest}
                    onRequestHardReload={handleRequestHardReload}
                    onSavedSession={handleSavedSession}
                    onRegisterDirtyGuard={onRegisterDirtyGuard}
                  />
                ) : (
                  <section className="space-y-3 border-t border-[var(--oa-line-soft)] pt-7">
                    <DelayedSkeleton className="h-5 w-44" />
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                      <DelayedSkeleton className="h-16 w-full rounded-[var(--oa-r-card)]" />
                      <DelayedSkeleton className="h-16 w-full rounded-[var(--oa-r-card)]" />
                      <DelayedSkeleton className="h-16 w-full rounded-[var(--oa-r-card)]" />
                    </div>
                  </section>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
