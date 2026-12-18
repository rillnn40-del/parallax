import type { AgentLoopConfig, AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  Api,
  AssistantMessage,
  Message,
  Model,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type {
  MessageNodeDto,
  PersistedToolCall,
  PersistedToolExchange,
  PersistedToolResult,
  RetrievedTraceItem,
  SearchDegradation,
  RetrievedTraceRef,
} from "@parallax/shared";

export const DEFAULT_TOOL_FRESHNESS_TURNS = 12;
/**
 * Fixed turn-block cadence for batch-folding expired historical `toolResult` bodies.
 * Aligning expiration to 4-turn blocks avoids mutating the prompt prefix every turn
 * after `DEFAULT_TOOL_FRESHNESS_TURNS`, preserving consecutive-turn KV prompt caching.
 */
export const DEFAULT_TOOL_FOLD_BLOCK_TURNS = 4;

export interface RecordedToolCallMeta {
  readonly degradation?: SearchDegradation;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly query: string;
  readonly refs: readonly RetrievedTraceRef[];
  readonly entryIds: readonly string[];
}

export interface HistoricalToolResultMeta {
  readonly entryIds: readonly string[];
  readonly turnsAgo: number;
  readonly turnIndex?: number;
  readonly totalTurns?: number;
}

/**
 * Determines whether a historical tool result turn should be folded into a compact
 * placeholder. When `turnIndex` and `totalTurns` are available and `maxFreshnessTurns > 0`,
 * expiration snaps to fixed `foldBlockTurns` boundaries so prefixes stay byte-identical
 * for `(foldBlockTurns - 1)` consecutive turns between batch folds.
 */
export function isHistoricalToolTurnExpired(args: {
  readonly turnsAgo: number;
  readonly turnIndex?: number;
  readonly totalTurns?: number;
  readonly maxFreshnessTurns: number;
  readonly foldBlockTurns?: number;
}): boolean {
  const maxFreshness = Math.max(0, Math.floor(args.maxFreshnessTurns));
  if (maxFreshness === 0) {
    return args.turnsAgo > 0;
  }
  const requestedBlock = Math.max(
    1,
    Math.floor(args.foldBlockTurns ?? DEFAULT_TOOL_FOLD_BLOCK_TURNS),
  );
  const effectiveBlock = Math.min(requestedBlock, maxFreshness);
  if (
    args.turnIndex !== undefined &&
    args.totalTurns !== undefined &&
    effectiveBlock > 1
  ) {
    const rawCutoff = args.totalTurns - 1 - maxFreshness;
    if (rawCutoff <= 0) {
      return false;
    }
    const alignedCutoff = Math.floor(rawCutoff / effectiveBlock) * effectiveBlock;
    return args.turnIndex < alignedCutoff;
  }
  return args.turnsAgo > maxFreshness;
}

function buildAncestryAssistantTurnIndexMap(
  ancestry: readonly MessageNodeDto[],
): {
  readonly indexByNodeId: Map<string, number>;
  readonly totalAssistantTurns: number;
} {
  const dialogNodes = ancestry.filter(
    (node) => node.role === "user" || node.role === "assistant",
  );
  const priorCount =
    dialogNodes.length > 0 && dialogNodes[dialogNodes.length - 1]?.role === "user"
      ? dialogNodes.length - 1
      : dialogNodes.length;
  const indexByNodeId = new Map<string, number>();
  let assistantIdx = 0;
  for (let i = 0; i < priorCount; i += 1) {
    const node = dialogNodes[i]!;
    if (node.role !== "assistant") {
      continue;
    }
    indexByNodeId.set(node.id, assistantIdx);
    assistantIdx += 1;
  }
  return { indexByNodeId, totalAssistantTurns: assistantIdx };
}

/**
 * Collects lorebook entry IDs fetched via successful `read_entry` tool calls
 * still sitting unfolded in prior ancestry (using the same block-aligned expiration
 * boundary as `createRetrievalTransformContext`), so dynamic ST keyword injection
 * skips verbatim duplicates without mutating the byte-stable static catalog prefix.
 */
export function collectActiveToolReadLoreIds(
  ancestry: readonly MessageNodeDto[],
  maxFreshnessTurns = DEFAULT_TOOL_FRESHNESS_TURNS,
  foldBlockTurns = DEFAULT_TOOL_FOLD_BLOCK_TURNS,
): Set<string> {
  const dialogNodes = ancestry.filter(
    (node) => node.role === "user" || node.role === "assistant",
  );
  const priorCount =
    dialogNodes.length > 0 && dialogNodes[dialogNodes.length - 1]?.role === "user"
      ? dialogNodes.length - 1
      : dialogNodes.length;
  const { indexByNodeId, totalAssistantTurns } =
    buildAncestryAssistantTurnIndexMap(ancestry);
  const activeIds = new Set<string>();
  for (let i = 0; i < priorCount; i += 1) {
    const node = dialogNodes[i]!;
    if (node.role !== "assistant") {
      continue;
    }
    const turnIndex = indexByNodeId.get(node.id);
    const turnsAgo =
      turnIndex !== undefined
        ? Math.max(0, totalAssistantTurns - 1 - turnIndex)
        : Math.max(0, Math.floor((priorCount - i) / 2));
    if (
      isHistoricalToolTurnExpired({
        turnsAgo,
        turnIndex,
        totalTurns: totalAssistantTurns,
        maxFreshnessTurns,
        foldBlockTurns,
      })
    ) {
      continue;
    }
    const exchanges = node.metadata.toolExchanges;
    if (!exchanges || exchanges.length === 0) {
      continue;
    }
    for (const exchange of exchanges) {
      const kindByCallId = new Map(
        exchange.toolCalls.map((tc) => [tc.id, tc.arguments["kind"]]),
      );
      for (const tr of exchange.toolResults) {
        if (
          tr.toolName !== "read_entry" ||
          tr.isError ||
          kindByCallId.get(tr.toolCallId) === "past_turn"
        ) {
          continue;
        }
        for (const id of tr.entryIds ?? []) {
          activeIds.add(id);
        }
      }
    }
  }
  return activeIds;
}

export function expandHistoryWithNativeToolExchanges(args: {
  readonly history: ReadonlyArray<{
    readonly role: "user" | "assistant";
    readonly content: string;
    readonly sourceNodeIds?: readonly string[];
  }>;
  readonly ancestry: readonly MessageNodeDto[];
  readonly currentModel: Model<Api>;
  readonly declaredNames?: ReadonlySet<string>;
  readonly now?: number;
  readonly maxFreshnessTurns?: number;
  readonly foldBlockTurns?: number;
}): {
  readonly messages: AgentMessage[];
  readonly toolResultMeta: Map<string, HistoricalToolResultMeta>;
  readonly recentlyReadLoreIds: Set<string>;
} {
  const now = args.now ?? Date.now();
  const maxFreshnessTurns =
    args.maxFreshnessTurns ?? DEFAULT_TOOL_FRESHNESS_TURNS;
  const foldBlockTurns = args.foldBlockTurns ?? DEFAULT_TOOL_FOLD_BLOCK_TURNS;
  const nodeById = new Map(args.ancestry.map((node) => [node.id, node]));
  const {
    indexByNodeId: ancestryAssistantIndexById,
    totalAssistantTurns: ancestryAssistantTurns,
  } = buildAncestryAssistantTurnIndexMap(args.ancestry);
  const totalMessages = args.history.length;
  let historyAssistantTurns = 0;
  for (const entry of args.history) {
    if (entry.role === "assistant") {
      historyAssistantTurns += 1;
    }
  }
  const useAncestryTurnGrid =
    ancestryAssistantTurns > 0 && ancestryAssistantTurns >= historyAssistantTurns;

  const messages: AgentMessage[] = [];
  const toolResultMeta = new Map<string, HistoricalToolResultMeta>();
  const recentlyReadLoreIds = new Set<string>();
  let historyAssistantIdx = 0;

  for (let i = 0; i < totalMessages; i += 1) {
    const entry = args.history[i]!;
    if (entry.role === "user") {
      const userMsg: UserMessage = {
        role: "user",
        content: entry.content,
        timestamp: now,
      };
      messages.push(userMsg);
      continue;
    }

    const currentHistoryAssistantIdx = historyAssistantIdx;
    historyAssistantIdx += 1;

    const fallbackTurnsAgo = Math.max(0, Math.floor((totalMessages - i) / 2));
    for (const nodeId of entry.sourceNodeIds ?? []) {
      const exchanges = nodeById.get(nodeId)?.metadata.toolExchanges;
      if (!exchanges || exchanges.length === 0) {
        continue;
      }
      const ancestryIdx = useAncestryTurnGrid
        ? ancestryAssistantIndexById.get(nodeId)
        : undefined;
      const turnIndex =
        ancestryIdx !== undefined ? ancestryIdx : currentHistoryAssistantIdx;
      const totalTurns =
        ancestryIdx !== undefined ? ancestryAssistantTurns : historyAssistantTurns;
      const turnsAgo =
        totalTurns > 0
          ? Math.max(0, totalTurns - 1 - turnIndex)
          : fallbackTurnsAgo;

      for (const exchange of exchanges) {
        const keptCalls = exchange.toolCalls.filter(
          (tc) => tc.name !== "generate_image" || !args.declaredNames || args.declaredNames.has("generate_image"),
        );
        if (keptCalls.length === 0) {
          continue;
        }
        const keptCallIds = new Set(keptCalls.map((tc) => tc.id));
        const assistantCallMsg: AssistantMessage = {
          role: "assistant",
          api: exchange.api as Api,
          provider: exchange.provider,
          model: exchange.model,
          timestamp: exchange.timestamp,
          stopReason: "toolUse",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          content: keptCalls.map(
            (tc): ToolCall => ({
              type: "toolCall",
              id: tc.id,
              name: tc.name,
              arguments: JSON.parse(
                JSON.stringify(tc.arguments),
              ) as ToolCall["arguments"],
              ...(tc.thoughtSignature
                ? { thoughtSignature: tc.thoughtSignature }
                : {}),
            }),
          ),
        };
        messages.push(assistantCallMsg);
        for (const tr of exchange.toolResults) {
          if (!keptCallIds.has(tr.toolCallId)) {
            continue;
          }
          const entryIds = tr.entryIds ?? [];
          if (tr.toolName !== "generate_image") {
            toolResultMeta.set(tr.toolCallId, {
              entryIds,
              turnsAgo,
              turnIndex,
              totalTurns,
            });
          }
          if (
            tr.toolName === "read_entry" &&
            !tr.isError &&
            !isHistoricalToolTurnExpired({
              turnsAgo,
              turnIndex,
              totalTurns,
              maxFreshnessTurns,
              foldBlockTurns,
            })
          ) {
            for (const id of entryIds) {
              recentlyReadLoreIds.add(id);
            }
          }
          const resultMsg: ToolResultMessage = {
            role: "toolResult",
            toolCallId: tr.toolCallId,
            toolName: tr.toolName,
            content: [{ type: "text", text: tr.text }],
            isError: tr.isError === true,
            timestamp: tr.timestamp,
          };
          messages.push(resultMsg);
        }
      }
    }

    const assistantTextMsg: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: entry.content }],
      api: args.currentModel.api,
      provider: args.currentModel.provider,
      model: args.currentModel.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: now,
    };
    messages.push(assistantTextMsg);
  }

  return { messages, toolResultMeta, recentlyReadLoreIds };
}

export function createRetrievalTransformContext(args: {
  readonly allowReadHint?: boolean;
  readonly mutedLoreIds: ReadonlySet<string>;
  readonly toolResultMeta: ReadonlyMap<string, HistoricalToolResultMeta>;
  readonly maxFreshnessTurns?: number;
  readonly foldBlockTurns?: number;
}): NonNullable<AgentLoopConfig["transformContext"]> {
  const maxFreshnessTurns =
    args.maxFreshnessTurns ?? DEFAULT_TOOL_FRESHNESS_TURNS;
  const foldBlockTurns = args.foldBlockTurns ?? DEFAULT_TOOL_FOLD_BLOCK_TURNS;

  return async (messages) => {
    let changed = false;
    const next = messages.map((msg) => {
      if (msg.role !== "toolResult") {
        return msg;
      }
      const meta = args.toolResultMeta.get(msg.toolCallId);
      if (!meta) {
        return msg;
      }
      const isMuted = meta.entryIds.some((id) => args.mutedLoreIds.has(id));
      if (isMuted) {
        changed = true;
        return {
          ...msg,
          content: [{ type: "text" as const, text: "[已静音条目，正文已省略]" }],
        };
      }
      if (
        isHistoricalToolTurnExpired({
          turnsAgo: meta.turnsAgo,
          turnIndex: meta.turnIndex,
          totalTurns: meta.totalTurns,
          maxFreshnessTurns,
          foldBlockTurns,
        })
      ) {
        changed = true;
        const idHint =
          meta.entryIds.length > 0 ? ` (${meta.entryIds.join(", ")})` : "";
        return {
          ...msg,
          content: [
            {
              type: "text" as const,
              text: args.allowReadHint === false
                ? `[早期已查阅内容${idHint}已折叠]`
                : `[早期已查阅内容${idHint}已折叠，如需请重新调用 read_entry]`,
            },
          ],
        };
      }
      return msg;
    });
    return changed ? next : messages;
  };
}

export function createRetrievalConvertToLlm(options: {
  readonly shouldFlattenTools: () => boolean;
  readonly declaredNames?: ReadonlySet<string>;
  readonly externalDiagnostic?: (text: string) => string | undefined;
  readonly projectExternal?: (details: unknown) => string | undefined;
}): AgentLoopConfig["convertToLlm"] {
  return (messages) => {
    const flatten = options.shouldFlattenTools();
    const names = options.declaredNames;
    const errorCallIds = new Set<string>();
    for (const msg of messages) {
      if (msg.role === "toolResult" && msg.isError) {
        errorCallIds.add(msg.toolCallId);
      }
    }
    const hideArgs = (name: string, id: string) =>
      name === "datetime" ||
      name.startsWith("mcp_") ||
      !names?.has(name) ||
      (name === "generate_image" && errorCallIds.has(id));
    const out: Message[] = [];
    for (const msg of messages) {
      if (
        msg.role !== "system" &&
        msg.role !== "user" &&
        msg.role !== "assistant" &&
        msg.role !== "toolResult"
      ) {
        continue;
      }
      if (
        msg.role === "toolResult" &&
        (msg.toolName.startsWith("mcp_") ||
          msg.toolName.startsWith("workspace_") ||
          msg.toolName === "search_document" ||
          msg.toolName === "read_document_range")
      ) {
        if (flatten) continue;
        const first = msg.content[0];
        const fallbackError = msg.toolName.startsWith("workspace_")
          ? "工作区读取请求参数无效，未执行。"
          : msg.toolName === "search_document" || msg.toolName === "read_document_range"
            ? "文档读取参数无效，未执行。"
            : "外部工具请求未执行。";
        const text = msg.isError
          ? (first?.type === "text" && options.externalDiagnostic?.(first.text)) || fallbackError
          : options.projectExternal?.(msg.details);
        out.push(text ? { ...msg, content: [{ type: "text", text }] } : msg);
        continue;
      }
      if (!flatten) {
        // Pi retains failed calls for the next step. Keep the call/result pairing
        // but never echo arbitrary arguments from an undeclared model action.
        if (msg.role === "toolResult" && msg.toolName === "datetime" && names?.has(msg.toolName) && msg.isError) {
          out.push({ ...msg, content: [{ type: "text", text: "未获得当前时间。" }] });
          continue;
        }
        if (names && msg.role === "assistant" && msg.content.some(
          (block) => block.type === "toolCall" && hideArgs(block.name, block.id),
        )) {
          out.push({ ...msg, content: msg.content.map((block) =>
            block.type === "toolCall" && hideArgs(block.name, block.id)
              ? { ...block, arguments: {} } : block,
          ) });
        } else {
          out.push(msg);
        }
        continue;
      }
      if (msg.role === "assistant") {
        const textBlocks = msg.content.filter((b) => b.type === "text");
        if (textBlocks.length === 0) {
          continue;
        }
        out.push({ ...msg, content: textBlocks });
        continue;
      }
      if (msg.role === "toolResult") {
        const text = msg.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text.trim())
          .filter((t) => t.length > 0)
          .join("\n");
        if (
          text.length === 0 ||
          msg.isError ||
          text === "[已静音条目，正文已省略]"
        ) {
          continue;
        }
        const prev = out.at(-1);
        const note = `[历史查阅参考]\n${text}`;
        if (prev && prev.role === "user" && typeof prev.content === "string") {
          out[out.length - 1] = {
            ...prev,
            content: `${prev.content}\n\n${note}`,
          };
        } else {
          out.push({ role: "user", content: note, timestamp: msg.timestamp });
        }
        continue;
      }
      out.push(msg);
    }
    return out;
  };
}

export interface CapturedToolExchange {
  readonly assistantMessage: AssistantMessage;
  readonly toolResults: readonly ToolResultMessage[];
}

export function buildPersistedToolArtifacts(args: {
  readonly knowledgeNames: ReadonlySet<string>;
  readonly persistableActionNames?: ReadonlySet<string>;
  readonly exchanges: readonly CapturedToolExchange[];
  readonly recordedByCallId: ReadonlyMap<string, RecordedToolCallMeta>;
}): {
  readonly toolExchanges: PersistedToolExchange[];
  readonly retrievedTrace: RetrievedTraceItem[];
} {
  const toolExchanges: PersistedToolExchange[] = [];
  const retrievedTrace: RetrievedTraceItem[] = [];

  for (let i = 0; i < args.exchanges.length && toolExchanges.length < 4; i += 1) {
    const turn = args.exchanges[i]!;
    const resultByCallId = new Map(turn.toolResults.map((tr) => [tr.toolCallId, tr]));
    const toolCalls: PersistedToolCall[] = [];
    for (const block of turn.assistantMessage.content) {
      if (block.type !== "toolCall") {
        continue;
      }
      const isKnowledge = args.knowledgeNames.has(block.name);
      const isPersistableAction = !isKnowledge && Boolean(args.persistableActionNames?.has(block.name));
      if (!isKnowledge && !isPersistableAction) {
        continue;
      }
      const rawArgs =
        block.arguments &&
        typeof block.arguments === "object" &&
        !Array.isArray(block.arguments)
          ? (block.arguments as Record<string, unknown>)
          : {};
      let persistedArgs: Record<string, unknown> = rawArgs;
      if (isPersistableAction) {
        const tr = resultByCallId.get(block.id);
        if (!tr || tr.isError) continue;
        const resultText = tr.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("\n");
        if (
          !resultText.startsWith("图片已生成完成") &&
          !resultText.startsWith("绘图耗时较长")
        ) {
          continue;
        }
        persistedArgs = {};
        if (typeof rawArgs["prompt"] === "string") {
          const prompt = rawArgs["prompt"].trim();
          persistedArgs["prompt"] = prompt.length > 500 ? `${prompt.slice(0, 500)}…` : prompt;
        }
        if (typeof rawArgs["referenceIndex"] === "number" && Number.isInteger(rawArgs["referenceIndex"])) {
          persistedArgs["referenceIndex"] = rawArgs["referenceIndex"];
        }
      }
      toolCalls.push({
        id: block.id,
        name: block.name,
        arguments: persistedArgs,
        ...(block.thoughtSignature
          ? { thoughtSignature: block.thoughtSignature }
          : {}),
      });
    }
    if (toolCalls.length === 0) {
      continue;
    }

    const matched = turn.toolResults.filter((result) =>
      toolCalls.some((call) => call.id === result.toolCallId && call.name === result.toolName),
    );
    const toolResults: PersistedToolResult[] = matched.map((tr) => {
      const meta = args.recordedByCallId.get(tr.toolCallId);
      const text = tr.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      if (meta && retrievedTrace.length < 10) {
        retrievedTrace.push({
          toolName: meta.toolName,
          query: meta.query,
          ...(meta.degradation ? { degradation: meta.degradation } : {}),
          hitCount: meta.refs.length,
          round: i + 1,
          refs: [...meta.refs],
        });
      }
      return {
        toolCallId: tr.toolCallId,
        toolName: tr.toolName,
        text,
        ...(tr.isError ? { isError: true } : {}),
        ...(meta && meta.entryIds.length > 0 ? { entryIds: [...meta.entryIds] } : {}),
        timestamp: tr.timestamp,
      };
    });

    toolExchanges.push({
      api: turn.assistantMessage.api,
      provider: turn.assistantMessage.provider,
      model: turn.assistantMessage.model,
      timestamp: turn.assistantMessage.timestamp,
      toolCalls,
      toolResults,
    });
  }

  return { toolExchanges, retrievedTrace };
}
