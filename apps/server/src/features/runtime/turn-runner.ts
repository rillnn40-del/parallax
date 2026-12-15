import {
  type AgentEvent,
  type AgentLoopConfig,
  type AgentTool,
  type AgentTurnContext,
  type StreamFn,
  runAgentLoop,
} from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  type AssistantProfile,
  type CharacterDto,
  type ContinueTurnInput,
  type ImpersonateInput,
  type MessageNodeDto,
  type MessageNodeMetadata,
  type SendTurnInput,
  type SessionDetailDto,
  type SessionSamplingParams,
  type SseFrame,
  type SwipeTurnInput,
  type UserPersonaDto,
} from "@parallax/shared";
import { AppError } from "../../lib/errors.ts";
import type { FetchImpl, LookupFn } from "../../lib/outbound.ts";
import {
  type WirePrefixDiagnosticsStore,
  extractWireStaticPrefix,
} from "../prompts/prefix-diagnostics.ts";
import type { ProviderSecretRecord } from "../providers/service.ts";
import type { TurnSkillsRuntime } from "../skills/runtime.ts";
import { createFauxStreamFn } from "./faux-stream.ts";
import {
  buildPiModel,
  buildPiThinkingBudgets,
  buildProviderOnPayload,
  buildSamplingOverrides,
  isThinkingBudgetRejectionError,
  resolveKnownModelContextWindow,
  resolvePiApiKey,
  resolvePiReasoningOption,
  resolvePiStreamSimple,
} from "./pi-client.ts";
import {
  type LoopExecutionSummary,
  buildTurnMetadata,
  classifyEmptyCompletionReason,
  createTurnOutput,
} from "./turn-output.ts";
import { wrapStreamFnForToolBudget } from "./tool-budget.ts";
import {
  type HistoricalToolResultMeta,
  createRetrievalConvertToLlm,
  createRetrievalTransformContext,
} from "./tool-history.ts";
import type { TurnRetrievalRuntime } from "./tool-retrieval.ts";
import { isToolsUnsupportedError } from "./tool-compatibility.ts";
import { captureActions, type ActionSource } from "../tools/action-turn.ts";
import { createTurnTools } from "./turn-tools.ts";
import {
  createMainTurnOutcomeLogger,
  PostMcpFailure,
  logEmptyProseRetryFallback,
  logThinkingBudgetDowngrade,
  logToolsDowngrade,
  recordTurnPrefix,
} from "./turn-diagnostics.ts";
import {
  type CompiledTurnPrompt,
  type PromptCompilerFn,
  type TurnMode,
  buildAttemptInput,
  defaultPromptCompiler,
} from "./turn-input.ts";
import { type TurnTimeouts, createTurnWatchdog } from "./turn-watchdog.ts";
import { type PreparedStreamHandle, TurnStreams } from "./turn-streams.ts";

export {
  type CompiledTurnPrompt,
  type PromptCompilerFn,
  buildAgentInput,
  defaultPromptCompiler,
} from "./turn-input.ts";
export type { PreparedStreamHandle } from "./turn-streams.ts";
export { buildPiModel, normalizeStepOutputTokens, readReasoningTokens } from "./pi-client.ts";

export interface RuntimeSessionStore {
  getSessionDetail(sessionId: string): SessionDetailDto;
  getCharacterById(characterId: string, profile?: AssistantProfile): CharacterDto | null;
  getPersonaById(personaId: string | null): UserPersonaDto | null;
  appendUserNode(
    sessionId: string,
    parentId: string | null,
    content: string,
  ): MessageNodeDto;
  appendAssistantNode(
    sessionId: string,
    parentId: string | null,
    content: string,
    metadata?: MessageNodeMetadata,
    greetingIndex?: number | null,
  ): MessageNodeDto;
  appendToAssistantNode(
    sessionId: string,
    nodeId: string,
    deltaText: string,
    metadataPatch?: Partial<MessageNodeMetadata>,
  ): MessageNodeDto;
  getMessageNode?(sessionId: string, nodeId: string): MessageNodeDto | null;
  deleteMessageNode?(
    sessionId: string,
    nodeId: string,
    options?: { readonly restoreActiveLeafId?: string | null },
  ): void;
}

export interface ResolvedChatProvider {
  readonly provider: ProviderSecretRecord;
  readonly modelId: string;
}

export interface TurnRunnerDeps extends TurnTimeouts {
  readonly store: RuntimeSessionStore;
  readonly resolveChatProvider: () => ResolvedChatProvider | null;
  readonly promptCompiler?: PromptCompilerFn;
  readonly streamFnOverride?: StreamFn;
  readonly fauxChunkDelayMs?: number;
  readonly tools?: AgentTool<any>[];
  readonly actions?: ActionSource;
  readonly resolveTurnSkills?: (args: {
    readonly session: SessionDetailDto["session"];
    readonly explicitSkillIds?: readonly string[];
  }) => TurnSkillsRuntime | null;
  readonly resolveRetrievalRuntime?: (args: {
    readonly session: SessionDetailDto["session"];
    readonly character: CharacterDto;
    readonly persona: UserPersonaDto | null;
    readonly ancestry: readonly MessageNodeDto[];
    readonly compiled: CompiledTurnPrompt;
    readonly mode: "turn" | "swipe";
    readonly targetModelId: string;
    readonly modelContextWindow?: number;
    readonly directorsNote?: string;
  }) => TurnRetrievalRuntime<CompiledTurnPrompt> | null;
  readonly onTurnConfirmed?: (
    sessionId: string,
    confirmedAssistantNodeId: string,
  ) => void;
  readonly outboundFetchImpl?: FetchImpl;
  readonly lookupFn?: LookupFn;
  readonly prefixDiagnostics?: WirePrefixDiagnosticsStore;
}

export class TurnRunner {
  private readonly deps: TurnRunnerDeps;
  private readonly compilePrompt: PromptCompilerFn;
  private readonly streams = new TurnStreams();

  constructor(deps: TurnRunnerDeps) {
    this.deps = deps;
    this.compilePrompt = deps.promptCompiler ?? defaultPromptCompiler;
  }

  isSessionActive(sessionId: string): boolean {
    return this.streams.isSessionActive(sessionId);
  }

  abortSession(sessionId: string, expectedTurnId?: string): boolean {
    return this.streams.abortSession(sessionId, expectedTurnId);
  }

  abortAll(): void {
    this.streams.abortAll();
  }

  private resolveTurnResources(sessionId: string): {
    readonly detail: SessionDetailDto;
    readonly character: CharacterDto;
    readonly persona: UserPersonaDto | null;
    readonly resolvedProvider: ResolvedChatProvider;
  } {
    const detail = this.deps.store.getSessionDetail(sessionId);
    const character = this.deps.store.getCharacterById(detail.session.characterId, detail.session.assistantProfile);
    if (!character) {
      throw new AppError(
        404,
        "CHARACTER_NOT_FOUND",
        "Character for this session was not found.",
      );
    }
    const persona = this.deps.store.getPersonaById(detail.session.personaId);
    const resolvedProvider = this.deps.resolveChatProvider();
    if (!resolvedProvider) {
      throw new AppError(
        400,
        "PROVIDER_NOT_CONFIGURED",
        "No chat model provider is bound to the chat slot.",
      );
    }
    return { detail, character, persona, resolvedProvider };
  }

  private resolveStreamFn(
    provider: ProviderSecretRecord,
    model: Model<Api>,
    assistantProfile: AssistantProfile = "rp",
  ): StreamFn {
    if (this.deps.streamFnOverride) {
      return this.deps.streamFnOverride;
    }
    if (provider.kind === "faux") {
      return createFauxStreamFn({
        chunkDelayMs: this.deps.fauxChunkDelayMs,
        assistantProfile,
      });
    }
    return resolvePiStreamSimple(model);
  }

  private async runPiAgentStream(args: {
    readonly sessionId: string;
    readonly mode: TurnMode;
    readonly compiled: CompiledTurnPrompt;
    readonly ancestry?: readonly MessageNodeDto[];
    readonly retrievalRuntime?: TurnRetrievalRuntime<CompiledTurnPrompt> | null;
    readonly resolvedProvider: ResolvedChatProvider;
    readonly assistantProfile?: AssistantProfile;
    readonly samplingParams: SessionSamplingParams;
    readonly disableTools?: boolean;
    readonly actions?: ReturnType<typeof captureActions>;
    readonly turnSkills?: TurnSkillsRuntime | null;
    readonly emit: (frame: SseFrame) => void;
    readonly signal: AbortSignal;
  }): Promise<LoopExecutionSummary> {
    const {
      sessionId,
      mode,
      compiled,
      ancestry,
      retrievalRuntime = null,
      resolvedProvider,
      samplingParams,
      disableTools,
      emit,
      signal,
    } = args;
    const { provider, modelId } = resolvedProvider;
    const model = buildPiModel(provider, modelId, samplingParams);
    const streamFn = this.resolveStreamFn(provider, model, args.assistantProfile);
    const apiKey = resolvePiApiKey(provider);

    let lastHttpStatus: number | null = null;
    let activeCompiled = compiled;
    let budgetDowngradeUsed = false;
    let toolsDowngradeUsed = false;
    let flattenTools = false;
    const mutedLoreIds = new Set(samplingParams.mutedLoreEntryIds ?? []);
    const watchdog = createTurnWatchdog(signal, this.deps, {
      fetchImpl: this.deps.outboundFetchImpl,
      lookupFn: this.deps.lookupFn,
      useOutboundProxy: provider.useOutboundProxy,
    });
    const enabled = mode === "turn" && !disableTools;
    const actions = enabled ? args.actions?.prepare({ emit, signal: watchdog.signal, deadlineAtMs: watchdog.deadlineAtMs }) : undefined;
    const turnTools = createTurnTools(
      retrievalRuntime,
      enabled ? this.deps.tools : undefined,
      actions?.clock,
      actions?.mcp,
      actions?.externalClosed,
      actions?.workspace,
      enabled ? args.turnSkills?.tool : undefined,
    );
    const { declarations, declaredNames } = turnTools;
    let emptyProseRetryUsed = false;
    let emptyProseRetryInitialStopReason: "length" | "stop" = "length";
    let pendingEmptyProseRetry = false;
    let liveReasoningEffort = samplingParams.reasoningEffort;
    let liveThinkingBudgetTokens = samplingParams.thinkingBudgetTokens;
    let thinkingBudgetAppliedField: string | null = null;
    let anyToolCallEmitted = false;
    let wirePrefixHash: string | null = null;
    const output = createTurnOutput(
      sessionId,
      model.api,
      modelId.trim() || provider.defaultModel.trim(),
      (frame) => {
        if (!watchdog.settled) emit(frame);
      },
    );

    const shouldRetryEmptyProse = (turn: AgentTurnContext): boolean => {
      const { visibleText, thinkingText } = output.snapshot();
      return (
        (mode === "turn" || mode === "swipe") &&
        !turnTools.actionAttempted() &&
        !emptyProseRetryUsed &&
        !watchdog.signal.aborted &&
        (turn.message.stopReason === "length" ||
          (turn.message.stopReason === "stop" &&
            thinkingText.trim().length > 0)) &&
        turn.toolResults.length === 0 &&
        visibleText.length === 0 &&
        liveReasoningEffort !== "off"
      );
    };

    const observedSafeFetch: typeof fetch = async (fetchInput, fetchInit) => {
      lastHttpStatus = null;
      const response = await watchdog.safeFetch(fetchInput, fetchInit);
      lastHttpStatus = response.status;
      return response;
    };

    const createAttemptConfig = (
      toolResultMeta: ReadonlyMap<string, HistoricalToolResultMeta>,
    ): AgentLoopConfig => ({
      model,
      apiKey,
      sessionId,
      cacheRetention: "short",
      fetch: observedSafeFetch,
      temperature: samplingParams.temperature,
      maxTokens: samplingParams.maxTokens,
      reasoning: resolvePiReasoningOption(
        model,
        liveReasoningEffort,
        liveThinkingBudgetTokens,
      ),
      thinkingBudgets: buildPiThinkingBudgets(liveThinkingBudgetTokens),
      samplingParams: buildSamplingOverrides(samplingParams),
      onPayload: buildProviderOnPayload(samplingParams, {
        getEffectiveReasoningEffort: () => liveReasoningEffort,
        getEffectiveThinkingBudgetTokens: () => liveThinkingBudgetTokens,
        onThinkingBudgetApplied: (_appliedBudget, field) => {
          thinkingBudgetAppliedField = field;
        },
      }),
      maxRetries: 0,
      ...(toolResultMeta.size > 0
        ? {
            transformContext: createRetrievalTransformContext({
              mutedLoreIds,
              allowReadHint: compiled.retrievalContext?.config.usesReadTool,
              toolResultMeta,
            }),
          }
        : {}),
      ...(!toolsDowngradeUsed && turnTools.beforeToolCall
        ? { beforeToolCall: turnTools.beforeToolCall }
        : {}),
      finishTurn: (turn) => {
        if (!toolsDowngradeUsed && turnTools.finishTurn(turn)) return { action: "end" };
        if (shouldRetryEmptyProse(turn)) {
          emptyProseRetryUsed = true;
          emptyProseRetryInitialStopReason =
            turn.message.stopReason === "stop" ? "stop" : "length";
          pendingEmptyProseRetry = true;
          return { action: "continue" };
        }
        return undefined;
      },
      prepareNextTurn: (turn) => {
        if (!pendingEmptyProseRetry) {
          return toolsDowngradeUsed ? undefined : turnTools.prepareNextTurn(turn);
        }
        pendingEmptyProseRetry = false;
        liveReasoningEffort = "off";
        liveThinkingBudgetTokens = undefined;
        output.resetForEmptyProseRetry();
        const lastMsg = turn.context.messages.at(-1);
        const trimmedMessages =
          lastMsg === turn.message || lastMsg?.role === "assistant"
            ? turn.context.messages.slice(0, -1)
            : [...turn.context.messages];
        return {
          context: {
            ...turn.context,
            messages: trimmedMessages,
          },
          thinkingLevel: "off",
        };
      },
      convertToLlm: createRetrievalConvertToLlm({
        shouldFlattenTools: () => flattenTools,
        declaredNames, projectExternal: actions?.project, externalDiagnostic: actions?.diagnostic,
      }),
    });

    const handleEvent = (event: AgentEvent) => {
      if (watchdog.settled) return;
      if (event.type === "tool_execution_start") anyToolCallEmitted = true;
      watchdog.observe(event.type);
      // Pi emits start even for unknown names, before validation. Never project
      // undeclared arguments or synthetic results into the user's SSE history.
      if ((event.type === "tool_execution_start" || event.type === "tool_execution_end") &&
          (toolsDowngradeUsed || event.toolName === "datetime" || event.toolName.startsWith("mcp_") || event.toolName.startsWith("workspace_") || !declaredNames.has(event.toolName))) return;
      output.handleEvent(event);
    };

    const resetAttemptState = () => {
      watchdog.resetAttempt();
      lastHttpStatus = null;
      output.resetAttempt();
      turnTools.resetAttempt();
      args.turnSkills?.resetAttempt();
    };

    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const activeTools = toolsDowngradeUsed ? undefined : declarations;
        flattenTools =
          toolsDowngradeUsed || !(activeTools && activeTools.length > 0);
        const { context, prompts, toolResultMeta } = buildAttemptInput(
          activeCompiled,
          model,
          activeTools,
          ancestry,
        );
        if (attempt === 0) {
          wirePrefixHash = recordTurnPrefix(
            this.deps.prefixDiagnostics,
            { sessionId, mode, provider, modelId },
            extractWireStaticPrefix(context.messages),
          );
        }
        const config = createAttemptConfig(toolResultMeta);
        watchdog.armIdleTimer();
        const loopPromise = runAgentLoop(
          prompts,
          context,
          config,
          handleEvent,
          watchdog.signal,
          !toolsDowngradeUsed && turnTools.streamBudget
            ? wrapStreamFnForToolBudget(streamFn, turnTools.streamBudget)
            : streamFn,
        );
        // Prevent unhandled rejection if a hung provider rejects after force-detach
        loopPromise.catch(() => undefined);

        await Promise.race([loopPromise, watchdog.detachPromise]);
        if (!watchdog.forceDetached) {
          output.flush();
        }

        const { visibleText, thinkingText, finishReason, errorMessage } = output.snapshot();
        const canFailOpenRetry =
          !watchdog.forceDetached &&
          !signal.aborted &&
          !watchdog.signal.aborted &&
          watchdog.timeoutKind === null &&
          !emptyProseRetryUsed &&
          !anyToolCallEmitted &&
          visibleText.length === 0 &&
          thinkingText.length === 0 &&
          finishReason === "error";

        const shouldFailOpenTools =
          canFailOpenRetry &&
          (retrievalRuntime !== null || actions !== undefined || (args.turnSkills ?? null) !== null) &&
          !toolsDowngradeUsed &&
          isToolsUnsupportedError(lastHttpStatus, errorMessage);

        if (shouldFailOpenTools) {
          toolsDowngradeUsed = true;
          logToolsDowngrade(
            { sessionId, mode, provider, modelId },
            lastHttpStatus,
            errorMessage,
          );
          activeCompiled = retrievalRuntime ? await retrievalRuntime.compileFallbackPrompt(watchdog.signal) : compiled;
          resetAttemptState();
          continue;
        }

        const appliedField = thinkingBudgetAppliedField;
        const requestedBudget = liveThinkingBudgetTokens;
        const shouldFailOpenBudget =
          canFailOpenRetry &&
          !budgetDowngradeUsed &&
          appliedField !== null &&
          requestedBudget !== undefined &&
          isThinkingBudgetRejectionError(lastHttpStatus, errorMessage);

        if (
          !shouldFailOpenBudget ||
          appliedField === null ||
          requestedBudget === undefined
        ) {
          break;
        }

        budgetDowngradeUsed = true;
        logThinkingBudgetDowngrade({
          sessionId,
          mode,
          provider,
          modelId,
          httpStatus: lastHttpStatus,
          requestedBudgetTokens: requestedBudget,
          appliedField,
          fallbackEffort: liveReasoningEffort ?? "auto",
          message: errorMessage,
        });

        liveThinkingBudgetTokens = undefined;
        thinkingBudgetAppliedField = null;
        resetAttemptState();
      }
    } catch (err) {
      if (watchdog.timeoutKind === null || signal.aborted) {
        if (turnTools.externalAttempted()) throw new PostMcpFailure(err, lastHttpStatus);
        throw err;
      }
    } finally {
      watchdog.dispose();
    }

    const { timeoutKind } = watchdog;
    const result = output.snapshot();
    const { visibleText, finishReason, errorMessage } = result;
    if (timeoutKind !== null && !signal.aborted) {
      if (emptyProseRetryUsed && visibleText.length === 0) {
        logEmptyProseRetryFallback(provider, modelId, "timeout");
        return {
          ...result,
          wirePrefixHash,
          finishReason: emptyProseRetryInitialStopReason,
          aborted: false,
          errorMessage: null,
          httpStatus: lastHttpStatus,
          timeoutKind,
        };
      }
      return {
        ...result,
        wirePrefixHash,
        finishReason: "error",
        aborted: false,
        errorMessage: watchdog.timeoutMessages[timeoutKind],
        httpStatus: lastHttpStatus,
        timeoutKind,
      };
    }

    const aborted = signal.aborted || finishReason === "aborted";
    if (!aborted && emptyProseRetryUsed && visibleText.length === 0 && errorMessage !== null) {
      logEmptyProseRetryFallback(provider, modelId, "upstream_error");
      return {
        ...result,
        wirePrefixHash,
        finishReason: emptyProseRetryInitialStopReason,
        aborted: false,
        errorMessage: null,
        httpStatus: lastHttpStatus,
        timeoutKind: null,
      };
    }
    const postMcp = !aborted && errorMessage && turnTools.externalAttempted()
      ? new PostMcpFailure(errorMessage, lastHttpStatus) : undefined;
    const toolArtifacts = toolsDowngradeUsed ? null : turnTools.artifacts();
    return {
      ...result,
      wirePrefixHash,
      finishReason: aborted ? "aborted" : finishReason,
      aborted,
      errorMessage: aborted ? null : postMcp?.message ?? errorMessage,
      diagnostic: postMcp?.diagnostic,
      httpStatus: lastHttpStatus,
      timeoutKind: null,
      ...(toolArtifacts && toolArtifacts.toolExchanges.length > 0
        ? { toolExchanges: toolArtifacts.toolExchanges }
        : {}),
      ...(toolArtifacts && toolArtifacts.retrievedTrace.length > 0
        ? { retrievedTrace: toolArtifacts.retrievedTrace }
        : {}),
      ...(args.turnSkills && args.turnSkills.getSkillTrace().length > 0
        ? { skillTrace: args.turnSkills.getSkillTrace() }
        : {}),
      ...(turnTools.policyChanged() ? { toolPolicyChanged: true as const } : {}),
    };
  }

  prepareTurn(sessionId: string, input: SendTurnInput): PreparedStreamHandle {
    const resources = this.resolveTurnResources(sessionId);
    const previousActiveLeafId = resources.detail.session.activeLeafId;
    const parentId =
      input.parentNodeId !== undefined
        ? input.parentNodeId
        : previousActiveLeafId;

    const parentIndex =
      parentId !== null
        ? resources.detail.ancestry.findIndex((node) => node.id === parentId)
        : -1;
    let parentNode =
      parentIndex >= 0 ? resources.detail.ancestry[parentIndex] : undefined;
    if (parentId !== null && parentIndex < 0 && this.deps.store.getMessageNode) {
      const lookup = this.deps.store.getMessageNode(sessionId, parentId);
      if (!lookup) {
        throw new AppError(
          404,
          "MESSAGE_NODE_NOT_FOUND",
          "Parent message node not found in this session.",
        );
      }
      parentNode = lookup;
    }
    const confirmedAssistantNodeId =
      parentNode?.role === "assistant" ? parentNode.id : null;
    const baseAncestry =
      parentId === null
        ? []
        : parentIndex >= 0
          ? resources.detail.ancestry.slice(0, parentIndex + 1)
          : resources.detail.ancestry;
    const shouldRollbackOnPreChunkFailure =
      input.rollbackOnPreChunkFailure !== false;

    return this.streams.prepare(sessionId, "turn", async ({ turnId, emit, signal, canProceed, isCurrent, release }) => {
      if (!canProceed()) {
        emit({
          type: "done",
          assistantNodeId: "",
          promptTokens: null,
          completionTokens: null,
          finishReason: "aborted",
          serverNowMs: Date.now(),
        });
        return;
      }

      const userNode = this.deps.store.appendUserNode(
        sessionId,
        parentId,
        input.content,
      );

      let confirmedEmitted = false;
      const emitTurnConfirmedOnce = () => {
        if (
          confirmedEmitted ||
          confirmedAssistantNodeId === null ||
          !isCurrent()
        ) {
          return;
        }
        confirmedEmitted = true;
        this.deps.onTurnConfirmed?.(sessionId, confirmedAssistantNodeId);
      };

      let userNodeRolledBack = false;
      const tryRollbackOrphanUserNode = (): boolean => {
        if (userNodeRolledBack) {
          return true;
        }
        if (
          !shouldRollbackOnPreChunkFailure ||
          !isCurrent() ||
          !this.deps.store.deleteMessageNode
        ) {
          return false;
        }
        try {
          this.deps.store.deleteMessageNode(sessionId, userNode.id, {
            restoreActiveLeafId: previousActiveLeafId,
          });
          userNodeRolledBack = true;
          return true;
        } catch {
          return false;
        }
      };

      const refreshed = this.deps.store.getSessionDetail(sessionId);
      const ancestryForPrompt =
        refreshed.ancestry.at(-1)?.id === userNode.id
          ? refreshed.ancestry
          : [...baseAncestry, userNode];

      emit({
        type: "meta",
        turnId,
        userNodeId: userNode.id,
        assistantNodeId: `pending_${turnId}`,
        serverNowMs: Date.now(),
      });

      const logOutcome = createMainTurnOutcomeLogger({
        sessionId,
        turnId,
        mode: "turn",
        provider: resources.resolvedProvider.provider,
        modelId: resources.resolvedProvider.modelId,
        startedAtMs: Date.now(),
      });
      const isSingularity =
        refreshed.session.samplingParams.executionMode === "singularity";

      let compiled: CompiledTurnPrompt;
      let actions: ReturnType<typeof captureActions>;
      let turnSkills: TurnSkillsRuntime | null = null;
      try {
        if (!isSingularity && this.deps.actions) {
          actions = captureActions(this.deps.actions, sessionId, userNode.id, turnId,
            resources.resolvedProvider, this.deps.resolveChatProvider, canProceed);
        }
        if (
          !isSingularity &&
          (refreshed.session.assistantProfile ?? "rp") !== "rp" &&
          this.deps.resolveTurnSkills
        ) {
          turnSkills = this.deps.resolveTurnSkills({
            session: refreshed.session,
            explicitSkillIds: input.skillIds,
          });
        }
        compiled = await this.compilePrompt({
          session: refreshed.session,
          character: resources.character,
          persona: resources.persona,
          ancestry: ancestryForPrompt,
          directorsNote: input.directorsNote,
          staticSkillsBlock: turnSkills?.staticSkillsBlock,
          explicitSkillsBlock: turnSkills?.explicitSkillsBlock,
          mode: "turn",
          targetModelId: resources.resolvedProvider.modelId,
          modelContextWindow: resolveKnownModelContextWindow(
            resources.resolvedProvider.provider,
            resources.resolvedProvider.modelId,
          ),
          emit,
          signal,
        });
      } catch (err) {
        if (!canProceed()) {
          const rolledBack = tryRollbackOrphanUserNode();
          logOutcome({
            outcome: isCurrent() ? "compile_aborted" : "superseded",
            abortedByClient: signal.aborted,
            userNodeRolledBack: rolledBack,
          });
          emit({
            type: "done",
            assistantNodeId: "",
            promptTokens: null,
            completionTokens: null,
            finishReason: "aborted",
            ...(rolledBack ? { userNodeRolledBack: true } : {}),
            serverNowMs: Date.now(),
          });
          return;
        }
        const rolledBack = tryRollbackOrphanUserNode();
        const code =
          err instanceof AppError ? err.code : "STREAM_EXECUTION_ERROR";
        const message =
          err instanceof Error ? err.message : "Prompt compilation failed.";
        logOutcome({
          outcome: "compile_error",
          errorCode: code,
          httpStatus: err instanceof AppError ? err.status : null,
          userNodeRolledBack: rolledBack,
          message,
        });
        emit({
          type: "error",
          code,
          message,
          requestId: turnId,
          ...(rolledBack ? { userNodeRolledBack: true } : {}),
        });
        return;
      }
      if (!canProceed()) {
        const rolledBack = tryRollbackOrphanUserNode();
        logOutcome({
          outcome: isCurrent() ? "compile_aborted" : "superseded",
          abortedByClient: signal.aborted,
          userNodeRolledBack: rolledBack,
        });
        emit({
          type: "done",
          assistantNodeId: "",
          promptTokens: null,
          completionTokens: null,
          finishReason: "aborted",
          ...(rolledBack ? { userNodeRolledBack: true } : {}),
          serverNowMs: Date.now(),
        });
        return;
      }

      let streamedAnyChunk = false;
      let streamedVisibleChunk = false;
      const emitWithConfirm = (frame: SseFrame) => {
        if (
          (frame.type === "delta" || frame.type === "thinking_delta") &&
          frame.delta.length > 0
        ) {
          streamedAnyChunk = true;
          if (frame.type === "delta") {
            streamedVisibleChunk = true;
          }
          emitTurnConfirmedOnce();
        }
        emit(frame);
      };

      let summary: LoopExecutionSummary;
      try {
        const retrievalRuntime =
          this.deps.resolveRetrievalRuntime?.({
            session: refreshed.session,
            character: resources.character,
            persona: resources.persona,
            ancestry: ancestryForPrompt,
            compiled,
            mode: "turn",
            targetModelId: resources.resolvedProvider.modelId,
            modelContextWindow: resolveKnownModelContextWindow(
              resources.resolvedProvider.provider,
              resources.resolvedProvider.modelId,
            ),
            directorsNote: input.directorsNote,
          }) ?? null;

        summary = await this.runPiAgentStream({
          sessionId,
          mode: "turn",
          compiled,
          ancestry: ancestryForPrompt,
          retrievalRuntime,
          resolvedProvider: resources.resolvedProvider,
          assistantProfile: refreshed.session.assistantProfile,
          samplingParams: refreshed.session.samplingParams,
          disableTools: isSingularity,
          actions,
          turnSkills,
          emit: emitWithConfirm,
          signal,
        });
      } catch (err) {
        if (!canProceed()) {
          const rolledBack = !streamedVisibleChunk
            ? tryRollbackOrphanUserNode()
            : false;
          logOutcome({
            outcome: isCurrent()
              ? "aborted"
              : "superseded",
            abortedByClient: signal.aborted,
            userNodeRolledBack: rolledBack,
          });
          emit({
            type: "done",
            assistantNodeId: "",
            promptTokens: null,
            completionTokens: null,
            finishReason: "aborted",
            ...(rolledBack ? { userNodeRolledBack: true } : {}),
            serverNowMs: Date.now(),
          });
          return;
        }
        const rolledBack = !streamedAnyChunk ? tryRollbackOrphanUserNode() : false;
        const code =
          err instanceof AppError ? err.code : "STREAM_EXECUTION_ERROR";
        const message =
          err instanceof Error ? err.message : "Stream execution failed.";
        logOutcome({
          outcome: "upstream_error",
          errorCode: code,
          httpStatus: err instanceof PostMcpFailure ? err.httpStatus : err instanceof AppError ? err.status : null,
          abortedByClient: signal.aborted,
          userNodeRolledBack: rolledBack,
          message: err instanceof PostMcpFailure ? err.diagnostic : message,
        });
        emit({
          type: "error",
          code,
          message,
          requestId: turnId,
          ...(rolledBack ? { userNodeRolledBack: true } : {}),
        });
        return;
      }

      // Generation fence: superseded streams must perform zero DB writes.
      if (!isCurrent()) {
        logOutcome({
          outcome: "superseded",
          httpStatus: summary.httpStatus,
          timeoutKind: summary.timeoutKind,
          abortedByClient: signal.aborted,
          visibleChars: summary.visibleText.length,
          thinkingChars: summary.thinkingText.length,
        });
        emit({
          type: "done",
          assistantNodeId: "",
          promptTokens: summary.promptTokens,
          completionTokens: summary.completionTokens,
          finishReason: "aborted",
          serverNowMs: Date.now(),
        });
        return;
      }

      const noChunksArrived =
        summary.visibleText.length === 0 && summary.thinkingText.length === 0;

      const metadata = buildTurnMetadata(summary, compiled, resources.resolvedProvider, {
        mode: "turn",
        isSingularity,
      });

      if (summary.errorMessage && !summary.aborted) {
        let rolledBack = false;
        let partialPersisted = false;
        if (summary.visibleText.trim().length > 0) {
          emitTurnConfirmedOnce();
          this.deps.store.appendAssistantNode(
            sessionId,
            userNode.id,
            summary.visibleText,
            metadata,
          );
          partialPersisted = true;
        } else if (noChunksArrived) {
          rolledBack = tryRollbackOrphanUserNode();
        }
        logOutcome({
          outcome: summary.timeoutKind !== null ? "timeout" : "upstream_error",
          errorCode: "UPSTREAM_STREAM_ERROR",
          httpStatus: summary.httpStatus,
          timeoutKind: summary.timeoutKind,
          partialPersisted,
          userNodeRolledBack: rolledBack,
          visibleChars: summary.visibleText.length,
          thinkingChars: summary.thinkingText.length,
          message: summary.diagnostic ?? summary.errorMessage,
        });
        emit({
          type: "error",
          code: "UPSTREAM_STREAM_ERROR",
          message: summary.errorMessage,
          requestId: turnId,
          ...(rolledBack ? { userNodeRolledBack: true } : {}),
        });
        return;
      }

      const { emptyReason } = metadata;

      if (summary.aborted) {
        let persistedId = "";
        let rolledBack = false;
        if (summary.visibleText.trim().length > 0) {
          emitTurnConfirmedOnce();
          const partialNode = this.deps.store.appendAssistantNode(
            sessionId,
            userNode.id,
            summary.visibleText,
            metadata,
          );
          persistedId = partialNode.id;
        } else {
          // Option A: roll back orphan user node on abort whenever zero visible prose arrived
          // (including mid-thinking cancellations where `thinking_delta` already streamed).
          rolledBack = tryRollbackOrphanUserNode();
        }
        logOutcome({
          outcome: "aborted",
          httpStatus: summary.httpStatus,
          timeoutKind: summary.timeoutKind,
          abortedByClient: signal.aborted,
          partialPersisted: persistedId.length > 0,
          userNodeRolledBack: rolledBack,
          visibleChars: summary.visibleText.length,
          thinkingChars: summary.thinkingText.length,
        });
        emit({
          type: "done",
          assistantNodeId: persistedId,
          promptTokens: summary.promptTokens,
          completionTokens: summary.completionTokens,
          finishReason: summary.finishReason,
          ...(rolledBack ? { userNodeRolledBack: true } : {}),
          serverNowMs: Date.now(),
        });
        return;
      }

      emitTurnConfirmedOnce();
      const assistantNode = this.deps.store.appendAssistantNode(
        sessionId,
        userNode.id,
        summary.visibleText,
        metadata,
      );
      const toolResultWarning = actions?.publish(assistantNode.id, assistantNode.content.length);
      release();

      emit({
        type: "done",
        ...(actions?.argumentsRejected() ? { toolArgumentsRejected: true as const } : {}),
        ...(actions?.policyChanged() || summary.toolPolicyChanged ? { toolPolicyChanged: true as const } : {}),
        ...(toolResultWarning ? { toolResultWarning } : {}),
        assistantNodeId: assistantNode.id,
        promptTokens: summary.promptTokens,
        completionTokens: summary.completionTokens,
        finishReason: summary.finishReason,
        ...(emptyReason ? { emptyReason } : {}),
        serverNowMs: Date.now(),
      });
    });
  }

  prepareSwipe(sessionId: string, input: SwipeTurnInput): PreparedStreamHandle {
    const resources = this.resolveTurnResources(sessionId);
    const targetId = input.targetNodeId ?? resources.detail.session.activeLeafId;
    const targetIndex = targetId
      ? resources.detail.ancestry.findIndex((node) => node.id === targetId)
      : -1;
    if (targetIndex < 0) {
      throw new AppError(
        404,
        "MESSAGE_NODE_NOT_FOUND",
        "Target message node was not found in the active branch.",
      );
    }
    const targetNode = resources.detail.ancestry[targetIndex]!;
    if (targetNode.role !== "assistant" && targetNode.role !== "user") {
      throw new AppError(
        400,
        "VALIDATION_FAILED",
        "Swipe target must be an assistant or user message node.",
      );
    }

    const isUserTarget = targetNode.role === "user";
    const generationParentId = isUserTarget ? targetNode.id : targetNode.parentId;
    const ancestryForPrompt = isUserTarget
      ? resources.detail.ancestry.slice(0, targetIndex + 1)
      : resources.detail.ancestry.slice(0, targetIndex);
    const metaUserNodeId = isUserTarget
      ? targetNode.id
      : (() => {
          const parentNode = ancestryForPrompt.at(-1);
          return parentNode?.role === "user" ? parentNode.id : null;
        })();

    // Auto-abort any prior active stream on this session and advance the generation fence.
    return this.streams.prepare(sessionId, "swipe", async ({ turnId, emit, signal, canProceed, isCurrent, release }) => {
      emit({
        type: "meta",
        turnId,
        userNodeId: metaUserNodeId,
        assistantNodeId: `pending_${turnId}`,
        serverNowMs: Date.now(),
      });

      const logOutcome = createMainTurnOutcomeLogger({
        sessionId,
        turnId,
        mode: "swipe",
        provider: resources.resolvedProvider.provider,
        modelId: resources.resolvedProvider.modelId,
        startedAtMs: Date.now(),
      });
      const isSingularity =
        resources.detail.session.samplingParams.executionMode === "singularity";

      let compiled: CompiledTurnPrompt;
      try {
        compiled = await this.compilePrompt({
          session: resources.detail.session,
          character: resources.character,
          persona: resources.persona,
          ancestry: ancestryForPrompt,
          directorsNote: input.directorsNote,
          mode: "swipe",
          targetModelId: resources.resolvedProvider.modelId,
          modelContextWindow: resolveKnownModelContextWindow(
            resources.resolvedProvider.provider,
            resources.resolvedProvider.modelId,
          ),
          emit,
          signal,
        });
      } catch (err) {
        if (!canProceed()) {
          logOutcome({
            outcome: isCurrent() ? "compile_aborted" : "superseded",
            abortedByClient: signal.aborted,
          });
          emit({
            type: "done",
            assistantNodeId: "",
            promptTokens: null,
            completionTokens: null,
            finishReason: "aborted",
            serverNowMs: Date.now(),
          });
          return;
        }
        logOutcome({
          outcome: "compile_error",
          errorCode: err instanceof AppError ? err.code : "STREAM_EXECUTION_ERROR",
          httpStatus: err instanceof AppError ? err.status : null,
          message: err instanceof Error ? err.message : "Prompt compilation failed.",
        });
        throw err;
      }
      if (!canProceed()) {
        logOutcome({
          outcome: isCurrent() ? "compile_aborted" : "superseded",
          abortedByClient: signal.aborted,
        });
        emit({
          type: "done",
          assistantNodeId: "",
          promptTokens: null,
          completionTokens: null,
          finishReason: "aborted",
          serverNowMs: Date.now(),
        });
        return;
      }

      const retrievalRuntime =
        this.deps.resolveRetrievalRuntime?.({
          session: resources.detail.session,
          character: resources.character,
          persona: resources.persona,
          ancestry: ancestryForPrompt,
          compiled,
          mode: "swipe",
          targetModelId: resources.resolvedProvider.modelId,
          modelContextWindow: resolveKnownModelContextWindow(
            resources.resolvedProvider.provider,
            resources.resolvedProvider.modelId,
          ),
          directorsNote: input.directorsNote,
        }) ?? null;

      let summary: LoopExecutionSummary;
      try {
        summary = await this.runPiAgentStream({
          sessionId,
          mode: "swipe",
          compiled,
          ancestry: ancestryForPrompt,
          retrievalRuntime,
          resolvedProvider: resources.resolvedProvider,
          assistantProfile: resources.detail.session.assistantProfile,
          samplingParams: resources.detail.session.samplingParams,
          disableTools: isSingularity,
          emit,
          signal,
        });
      } catch (err) {
        logOutcome({
          outcome: isCurrent()
            ? "upstream_error"
            : "superseded",
          errorCode: err instanceof AppError ? err.code : "STREAM_EXECUTION_ERROR",
          httpStatus: err instanceof AppError ? err.status : null,
          abortedByClient: signal.aborted,
          message: err instanceof Error ? err.message : "Stream execution failed.",
        });
        throw err;
      }

      // Generation fence: superseded streams must perform zero DB writes.
      if (!isCurrent()) {
        logOutcome({
          outcome: "superseded",
          httpStatus: summary.httpStatus,
          timeoutKind: summary.timeoutKind,
          abortedByClient: signal.aborted,
          visibleChars: summary.visibleText.length,
          thinkingChars: summary.thinkingText.length,
        });
        emit({
          type: "done",
          assistantNodeId: "",
          promptTokens: summary.promptTokens,
          completionTokens: summary.completionTokens,
          finishReason: "aborted",
          serverNowMs: Date.now(),
        });
        return;
      }

      const metadata = buildTurnMetadata(summary, compiled, resources.resolvedProvider, {
        mode: "swipe",
        isSingularity,
      });

      if (summary.errorMessage && !summary.aborted) {
        let partialPersisted = false;
        if (summary.visibleText.trim().length > 0) {
          this.deps.store.appendAssistantNode(
            sessionId,
            generationParentId,
            summary.visibleText,
            metadata,
          );
          partialPersisted = true;
        }
        logOutcome({
          outcome: summary.timeoutKind !== null ? "timeout" : "upstream_error",
          errorCode: "UPSTREAM_STREAM_ERROR",
          httpStatus: summary.httpStatus,
          timeoutKind: summary.timeoutKind,
          partialPersisted,
          visibleChars: summary.visibleText.length,
          thinkingChars: summary.thinkingText.length,
          message: summary.errorMessage,
        });
        emit({
          type: "error",
          code: "UPSTREAM_STREAM_ERROR",
          message: summary.errorMessage,
          requestId: turnId,
        });
        return;
      }

      const { emptyReason } = metadata;

      if (summary.aborted) {
        let persistedId = "";
        if (summary.visibleText.trim().length > 0) {
          const siblingNode = this.deps.store.appendAssistantNode(
            sessionId,
            generationParentId,
            summary.visibleText,
            metadata,
          );
          persistedId = siblingNode.id;
        }
        logOutcome({
          outcome: "aborted",
          httpStatus: summary.httpStatus,
          timeoutKind: summary.timeoutKind,
          abortedByClient: signal.aborted,
          partialPersisted: persistedId.length > 0,
          visibleChars: summary.visibleText.length,
          thinkingChars: summary.thinkingText.length,
        });
        emit({
          type: "done",
          assistantNodeId: persistedId,
          promptTokens: summary.promptTokens,
          completionTokens: summary.completionTokens,
          finishReason: summary.finishReason,
          serverNowMs: Date.now(),
        });
        return;
      }

      const siblingNode = this.deps.store.appendAssistantNode(
        sessionId,
        generationParentId,
        summary.visibleText,
        metadata,
      );
      release();

      emit({
        type: "done",
        assistantNodeId: siblingNode.id,
        promptTokens: summary.promptTokens,
        completionTokens: summary.completionTokens,
        finishReason: summary.finishReason,
        ...(emptyReason ? { emptyReason } : {}),
        serverNowMs: Date.now(),
      });
    });
  }

  prepareContinue(
    sessionId: string,
    input: ContinueTurnInput,
  ): PreparedStreamHandle {
    const resources = this.resolveTurnResources(sessionId);
    const targetId = input.targetNodeId ?? resources.detail.session.activeLeafId;
    const targetIndex = targetId
      ? resources.detail.ancestry.findIndex((node) => node.id === targetId)
      : -1;
    if (targetIndex < 0) {
      throw new AppError(
        404,
        "MESSAGE_NODE_NOT_FOUND",
        "Target assistant message node was not found in the active branch.",
      );
    }
    const targetNode = resources.detail.ancestry[targetIndex]!;
    if (targetNode.role !== "assistant") {
      throw new AppError(
        400,
        "VALIDATION_FAILED",
        "Continue target must be an assistant message node.",
      );
    }

    const ancestryForPrompt = resources.detail.ancestry.slice(0, targetIndex + 1);
    return this.streams.prepare(sessionId, "continue", async ({ turnId, emit, signal, canProceed, isCurrent }) => {
      emit({
        type: "meta",
        turnId,
        userNodeId: null,
        assistantNodeId: targetNode.id,
        serverNowMs: Date.now(),
      });

      const logOutcome = createMainTurnOutcomeLogger({
        sessionId,
        turnId,
        mode: "continue",
        provider: resources.resolvedProvider.provider,
        modelId: resources.resolvedProvider.modelId,
        startedAtMs: Date.now(),
      });
      let compiled: CompiledTurnPrompt;
      try {
        compiled = await this.compilePrompt({
          session: resources.detail.session,
          character: resources.character,
          persona: resources.persona,
          ancestry: ancestryForPrompt,
          directorsNote: input.directorsNote,
          mode: "continue",
          targetModelId: resources.resolvedProvider.modelId,
          modelContextWindow: resolveKnownModelContextWindow(
            resources.resolvedProvider.provider,
            resources.resolvedProvider.modelId,
          ),
          signal,
        });
      } catch (err) {
        if (!canProceed()) {
          logOutcome({
            outcome: isCurrent()
              ? "compile_aborted"
              : "superseded",
            abortedByClient: signal.aborted,
          });
          emit({
            type: "done",
            assistantNodeId: "",
            promptTokens: null,
            completionTokens: null,
            serverNowMs: Date.now(),
          });
          return;
        }
        logOutcome({
          outcome: "compile_error",
          errorCode: err instanceof AppError ? err.code : "STREAM_EXECUTION_ERROR",
          httpStatus: err instanceof AppError ? err.status : null,
          message: err instanceof Error ? err.message : "Prompt compilation failed.",
        });
        throw err;
      }
      if (!canProceed()) {
        logOutcome({
          outcome: isCurrent()
            ? "compile_aborted"
            : "superseded",
          abortedByClient: signal.aborted,
        });
        emit({
          type: "done",
          assistantNodeId: "",
          promptTokens: null,
          completionTokens: null,
          serverNowMs: Date.now(),
        });
        return;
      }

      let summary: LoopExecutionSummary;
      try {
        summary = await this.runPiAgentStream({
          sessionId,
          mode: "continue",
          compiled,
          resolvedProvider: resources.resolvedProvider,
          assistantProfile: resources.detail.session.assistantProfile,
          samplingParams: resources.detail.session.samplingParams,
          emit,
          signal,
        });
      } catch (err) {
        logOutcome({
          outcome: isCurrent()
            ? "upstream_error"
            : "superseded",
          errorCode: err instanceof AppError ? err.code : "STREAM_EXECUTION_ERROR",
          httpStatus: err instanceof AppError ? err.status : null,
          abortedByClient: signal.aborted,
          message: err instanceof Error ? err.message : "Stream execution failed.",
        });
        throw err;
      }

      // Generation fence: superseded streams must perform zero DB writes.
      if (!isCurrent()) {
        logOutcome({
          outcome: "superseded",
          httpStatus: summary.httpStatus,
          timeoutKind: summary.timeoutKind,
          abortedByClient: signal.aborted,
          visibleChars: summary.visibleText.length,
          thinkingChars: summary.thinkingText.length,
        });
        emit({
          type: "done",
          assistantNodeId: "",
          promptTokens: summary.promptTokens,
          completionTokens: summary.completionTokens,
          finishReason: "aborted",
          serverNowMs: Date.now(),
        });
        return;
      }

      const continuationMetadata = () =>
        buildTurnMetadata(summary, compiled, resources.resolvedProvider, {
          mode: "continue",
          previous: targetNode.metadata,
        });

      if (summary.errorMessage && !summary.aborted) {
        let partialPersisted = false;
        if (summary.visibleText.trim().length > 0) {
          this.deps.store.appendToAssistantNode(
            sessionId,
            targetNode.id,
            summary.visibleText,
            continuationMetadata(),
          );
          partialPersisted = true;
        }
        logOutcome({
          outcome: summary.timeoutKind !== null ? "timeout" : "upstream_error",
          errorCode: "UPSTREAM_STREAM_ERROR",
          httpStatus: summary.httpStatus,
          timeoutKind: summary.timeoutKind,
          partialPersisted,
          visibleChars: summary.visibleText.length,
          thinkingChars: summary.thinkingText.length,
          message: summary.errorMessage,
        });
        emit({
          type: "error",
          code: "UPSTREAM_STREAM_ERROR",
          message: summary.errorMessage,
          requestId: turnId,
        });
        return;
      }

      if (summary.aborted) {
        logOutcome({
          outcome: "aborted",
          httpStatus: summary.httpStatus,
          timeoutKind: summary.timeoutKind,
          abortedByClient: signal.aborted,
          partialPersisted: summary.visibleText.trim().length > 0,
          visibleChars: summary.visibleText.length,
          thinkingChars: summary.thinkingText.length,
        });
      }

      const emptyReason = classifyEmptyCompletionReason(summary);
      if (summary.visibleText.trim().length > 0) {
        this.deps.store.appendToAssistantNode(
          sessionId,
          targetNode.id,
          summary.visibleText,
          continuationMetadata(),
        );
      }

      emit({
        type: "done",
        assistantNodeId: targetNode.id,
        promptTokens: summary.promptTokens,
        completionTokens: summary.completionTokens,
        finishReason: summary.finishReason,
        ...(emptyReason ? { emptyReason } : {}),
        serverNowMs: Date.now(),
      });
    });
  }

  prepareImpersonate(
    sessionId: string,
    input: ImpersonateInput,
  ): PreparedStreamHandle {
    const resources = this.resolveTurnResources(sessionId);
    return this.streams.prepare(sessionId, "impersonate", async ({ turnId, emit, signal, canProceed, isCurrent }) => {
      // Strictly read-only: NEVER mutates message_nodes or sessions.
      emit({
        type: "meta",
        turnId,
        userNodeId: null,
        assistantNodeId: "draft",
        serverNowMs: Date.now(),
      });

      const logOutcome = createMainTurnOutcomeLogger({
        sessionId,
        turnId,
        mode: "impersonate",
        provider: resources.resolvedProvider.provider,
        modelId: resources.resolvedProvider.modelId,
        startedAtMs: Date.now(),
      });
      let compiled: CompiledTurnPrompt;
      try {
        compiled = await this.compilePrompt({
          session: resources.detail.session,
          character: resources.character,
          persona: resources.persona,
          ancestry: resources.detail.ancestry,
          mode: "impersonate",
          draftHint: input.draftHint,
          targetModelId: resources.resolvedProvider.modelId,
          modelContextWindow: resolveKnownModelContextWindow(
            resources.resolvedProvider.provider,
            resources.resolvedProvider.modelId,
          ),
          signal,
        });
      } catch (err) {
        if (!canProceed()) {
          logOutcome({
            outcome: isCurrent()
              ? "compile_aborted"
              : "superseded",
            abortedByClient: signal.aborted,
          });
          emit({
            type: "done",
            assistantNodeId: "",
            promptTokens: null,
            completionTokens: null,
            serverNowMs: Date.now(),
          });
          return;
        }
        logOutcome({
          outcome: "compile_error",
          errorCode: err instanceof AppError ? err.code : "STREAM_EXECUTION_ERROR",
          httpStatus: err instanceof AppError ? err.status : null,
          message: err instanceof Error ? err.message : "Prompt compilation failed.",
        });
        throw err;
      }
      if (!canProceed()) {
        logOutcome({
          outcome: isCurrent()
            ? "compile_aborted"
            : "superseded",
          abortedByClient: signal.aborted,
        });
        emit({
          type: "done",
          assistantNodeId: "",
          promptTokens: null,
          completionTokens: null,
          serverNowMs: Date.now(),
        });
        return;
      }

      let summary: LoopExecutionSummary;
      try {
        summary = await this.runPiAgentStream({
          sessionId,
          mode: "impersonate",
          compiled,
          resolvedProvider: resources.resolvedProvider,
          assistantProfile: resources.detail.session.assistantProfile,
          samplingParams: resources.detail.session.samplingParams,
          emit,
          signal,
        });
      } catch (err) {
        logOutcome({
          outcome: isCurrent()
            ? "upstream_error"
            : "superseded",
          errorCode: err instanceof AppError ? err.code : "STREAM_EXECUTION_ERROR",
          httpStatus: err instanceof AppError ? err.status : null,
          abortedByClient: signal.aborted,
          message: err instanceof Error ? err.message : "Stream execution failed.",
        });
        throw err;
      }

      if (summary.errorMessage && !summary.aborted) {
        logOutcome({
          outcome: summary.timeoutKind !== null ? "timeout" : "upstream_error",
          errorCode: "UPSTREAM_STREAM_ERROR",
          httpStatus: summary.httpStatus,
          timeoutKind: summary.timeoutKind,
          visibleChars: summary.visibleText.length,
          thinkingChars: summary.thinkingText.length,
          message: summary.errorMessage,
        });
        emit({
          type: "error",
          code: "UPSTREAM_STREAM_ERROR",
          message: summary.errorMessage,
          requestId: turnId,
        });
        return;
      }

      if (summary.aborted) {
        logOutcome({
          outcome: isCurrent()
            ? "aborted"
            : "superseded",
          httpStatus: summary.httpStatus,
          timeoutKind: summary.timeoutKind,
          abortedByClient: signal.aborted,
          visibleChars: summary.visibleText.length,
          thinkingChars: summary.thinkingText.length,
        });
      }

      const emptyReason = classifyEmptyCompletionReason(summary);
      if (emptyReason !== undefined) {
        emit({
          type: "error",
          code:
            emptyReason === "reasoning_exhausted"
              ? "REASONING_EXHAUSTED"
              : "EMPTY_COMPLETION",
          message:
            emptyReason === "reasoning_exhausted"
              ? "思考过程已耗尽单次回复上限，未能生成代写草稿。请适当调大 Max Tokens 或降低推理强度后重试。"
              : "模型未返回任何可见草稿内容，请稍后重试或调整采样设置。",
          requestId: turnId,
        });
        return;
      }

      emit({
        type: "done",
        assistantNodeId: "draft",
        promptTokens: summary.promptTokens,
        completionTokens: summary.completionTokens,
        finishReason: summary.finishReason,
        serverNowMs: Date.now(),
      });
    });
  }

  async runTurn(
    sessionId: string,
    input: SendTurnInput,
    emit: (frame: SseFrame) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const prepared = this.prepareTurn(sessionId, input);
    await prepared.execute(emit, signal);
  }

  async runSwipe(
    sessionId: string,
    input: SwipeTurnInput,
    emit: (frame: SseFrame) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const prepared = this.prepareSwipe(sessionId, input);
    await prepared.execute(emit, signal);
  }

  async runContinue(
    sessionId: string,
    input: ContinueTurnInput,
    emit: (frame: SseFrame) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const prepared = this.prepareContinue(sessionId, input);
    await prepared.execute(emit, signal);
  }

  async runImpersonate(
    sessionId: string,
    input: ImpersonateInput,
    emit: (frame: SseFrame) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const prepared = this.prepareImpersonate(sessionId, input);
    await prepared.execute(emit, signal);
  }
}
