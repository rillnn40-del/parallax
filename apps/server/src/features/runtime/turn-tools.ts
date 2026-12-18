import type { AgentTool, AgentTurnContext } from "@earendil-works/pi-agent-core";
import { DOCUMENT_LIMITS, MCP_LIMITS, PROGRAM_LIMITS, SKILL_LIMITS, WORKSPACE_LIMITS } from "@parallax/shared";
import { catalog } from "../tools/catalog.ts";
import { createToolBudgetGuards, DEFAULT_MAX_TOOL_ROUNDS, DEFAULT_MAX_TOTAL_TOOL_CALLS, type ToolBudgetGuards } from "./tool-budget.ts";
import { buildPersistedToolArtifacts, type CapturedToolExchange } from "./tool-history.ts";
import type { TurnRetrievalRuntime } from "./tool-retrieval.ts";

/** Declarations have a deterministic order; duplicate dispatch names are never shadowed. */
export function composeTurnTools(
  knowledge?: readonly AgentTool<any>[],
  additional?: readonly AgentTool<any>[],
): AgentTool<any>[] | undefined {
  if (additional?.some((tool) => catalog.some((def) => def.alias === tool.name))) {
    throw new Error("Reserved built-in tool alias");
  }
  const tools = [...(knowledge ?? []), ...(additional ?? [])];
  if (tools.length === 0) return undefined;
  const names = new Set(tools.map((tool) => tool.name));
  if (names.size !== tools.length) throw new Error("Duplicate tool alias");
  return tools.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/** Authorization and the independent read/search limits share Pi's single hook. */
function knowledgeGuards(
  runtime: TurnRetrievalRuntime,
  names: ReadonlySet<string>,
  onPolicyChanged: () => void,
): ToolBudgetGuards {
  const budget = createToolBudgetGuards({
    maxReadCalls: names.has("read_entry") ? undefined : 0,
    maxSearchCalls: names.has("search_archive") ? undefined : 0,
  });
  return {
    ...budget,
    beforeToolCall: async (ctx, signal) => {
      if (!names.has(ctx.toolCall.name)) return undefined;
      if (!runtime.canExecute(ctx.toolCall.name)) {
        onPolicyChanged();
        return { block: true, reason: "工具权限已变更，请依据已有信息回复。" };
      }
      return budget.beforeToolCall(ctx, signal);
    },
  };
}

/** Per-generation Pi hooks. Only knowledge exchanges belong to the replayable message tree. */
export function createTurnTools(
  runtime: TurnRetrievalRuntime | null, additional?: readonly AgentTool<any>[], clock?: AgentTool<any>,
  mcp: readonly AgentTool<any>[] = [], externalClosed: () => boolean = () => false,
  workspace: readonly AgentTool<any>[] = [],
  skillTool?: AgentTool<any>,
  programTool?: AgentTool<any>,
  imageTool?: AgentTool<any>,
  documentTools: readonly AgentTool<any>[] = [],
) {
  let knowledgePolicyChanged = false;
  const knowledgeNames = new Set(runtime?.tools.map((tool) => tool.name));
  const guards = runtime
    ? knowledgeGuards(runtime, knowledgeNames, () => { knowledgePolicyChanged = true; })
    : null;
  const builtins = clock ? [...(runtime?.tools ?? []), clock] : runtime?.tools;
  const external = new Set(mcp.map(t => t.name));
  const workspaceWriteNames = new Set(workspace.filter(t => t.name === "workspace_create_file" || t.name === "workspace_modify_file" || t.name === "workspace_replace_text").map(t => t.name));
  const workspaceReadNames = new Set(workspace.filter(t => !workspaceWriteNames.has(t.name)).map(t => t.name));
  const workspaceNames = new Set(workspace.map(t => t.name));
  const documentToolNames = new Set(documentTools.map(t => t.name));
  const extraTools = [
    ...(additional ?? []),
    ...mcp,
    ...workspace,
    ...(skillTool ? [skillTool] : []),
    ...(programTool ? [programTool] : []),
    ...(imageTool ? [imageTool] : []),
    ...documentTools,
  ];
  const declarations = composeTurnTools(builtins, extraTools.length ? extraTools : undefined);
  const declaredNames = new Set(declarations?.map((tool) => tool.name));
  const hasAdditionalTools = declaredNames.size > knowledgeNames.size;
  const exchanges: CapturedToolExchange[] = [];
  let calls = 0;
  let rounds = 0;
  let clockUsed = false;
  let externalUsed = false;
  let externalCalls = 0;
  let workspaceUsed = false;
  let workspaceReadCalls = 0;
  let workspaceWriteCalls = 0;
  let imageUsed = false;
  let programUsed = false;
  let programCalls = 0;
  let skillCalls = 0;
  let docSearchCalls = 0;
  let docReadCalls = 0;
  const externalFull = () => externalCalls >= MCP_LIMITS.calls || externalClosed();
  const workspaceReadFull = () => workspaceReadCalls >= WORKSPACE_LIMITS.maxCalls;
  const workspaceWriteFull = () => workspaceWriteCalls >= WORKSPACE_LIMITS.maxWriteCalls;
  const programFull = () => programCalls >= PROGRAM_LIMITS.maxTurnCalls;
  const skillFull = () => skillCalls >= SKILL_LIMITS.maxTurnReadCalls;
  const docSearchFull = () => docSearchCalls >= DOCUMENT_LIMITS.maxSearchCallsPerTurn;
  const docReadFull = () => docReadCalls >= DOCUMENT_LIMITS.maxReadCallsPerTurn;
  const actionSlots = Number(!!clock) + Number(!!imageTool)
    + (external.size ? MCP_LIMITS.calls + 1 : 0)
    + (workspaceReadNames.size ? WORKSPACE_LIMITS.maxCalls : 0)
    + (workspaceWriteNames.size ? WORKSPACE_LIMITS.maxWriteCalls : 0)
    + (programTool ? PROGRAM_LIMITS.maxTurnCalls : 0)
    + (skillTool ? SKILL_LIMITS.maxTurnReadCalls : 0)
    + (documentToolNames.size ? DOCUMENT_LIMITS.maxSearchCallsPerTurn + DOCUMENT_LIMITS.maxReadCallsPerTurn : 0);
  const maxRounds = (guards ? DEFAULT_MAX_TOOL_ROUNDS : 0) + actionSlots;
  const maxCalls = DEFAULT_MAX_TOTAL_TOOL_CALLS + actionSlots;
  const beforeToolCall: ToolBudgetGuards["beforeToolCall"] = async (ctx, signal) => {
    if (actionSlots) {
      if (rounds >= maxRounds || ++calls > maxCalls) {
        return { block: true, reason: "本次工具调用已达上限，请直接回复。" };
      }
      if (skillTool && ctx.toolCall.name === skillTool.name) {
        if (skillFull()) return { block: true, reason: "本轮技能阅读次数已达上限，请直接基于已有说明回复。" };
        skillCalls++;
        return undefined;
      }
      if (documentToolNames.has(ctx.toolCall.name)) {
        if (ctx.toolCall.name === "search_document") {
          if (docSearchFull()) return { block: true, reason: "本轮文档检索次数已达上限，请依据已检索片段回复。" };
          docSearchCalls++;
          return undefined;
        }
        if (docReadFull()) return { block: true, reason: "本轮文档读取次数已达上限，请依据已读取内容回复。" };
        docReadCalls++;
        return undefined;
      }
      if (external.has(ctx.toolCall.name)) {
        if (externalFull()) return { block: true, reason: "本轮不再执行外部工具。" };
        externalCalls++;
        externalUsed = true;
        return undefined;
      }
      if (workspaceWriteNames.has(ctx.toolCall.name)) {
        if (workspaceWriteFull()) return { block: true, reason: "本轮工作区文本修改次数已达上限，请总结当前结果回复。" };
        workspaceWriteCalls++;
        workspaceUsed = true;
        return undefined;
      }
      if (workspaceReadNames.has(ctx.toolCall.name)) {
        if (workspaceReadFull()) return { block: true, reason: "本轮工作区只读调用已达上限，请依据已读取内容回复。" };
        workspaceReadCalls++;
        workspaceUsed = true;
        return undefined;
      }
      if (imageTool && ctx.toolCall.name === imageTool.name) {
        if (imageUsed) return { block: true, reason: "每轮最多请求一次绘图。" };
        imageUsed = true;
        return undefined;
      }
      if (programTool && ctx.toolCall.name === programTool.name) {
        if (programFull()) return { block: true, reason: "本轮指定程序运行次数已达上限，请总结当前结果回复。" };
        programCalls++;
        programUsed = true;
        return undefined;
      }
      if (ctx.toolCall.name === clock?.name) {
        if (clockUsed) return { block: true, reason: "本次已请求时间，请勿重复调用。" };
        clockUsed = true;
        return undefined;
      }
    }
    return guards?.beforeToolCall(ctx, signal);
  };
  return {
    declarations,
    declaredNames,
    isActionTool: (toolName: string) =>
      toolName === clock?.name ||
      external.has(toolName) ||
      workspaceNames.has(toolName) ||
      toolName === "datetime" || toolName === "generate_image" ||
      toolName.startsWith("mcp_") ||
      toolName.startsWith("workspace_") ||
      toolName.startsWith("program_"),
    actionAttempted: () => clockUsed || imageUsed || externalUsed || workspaceUsed || programUsed,
    externalAttempted: () => externalUsed,
    policyChanged: () => knowledgePolicyChanged,
    beforeToolCall: actionSlots || guards ? beforeToolCall : undefined,
    streamBudget: hasAdditionalTools ? null : guards,
    finishTurn({ message, toolResults }: AgentTurnContext) {
      if (!toolResults.length) return false;
      if (clock && toolResults.some(result => result.toolName === clock.name)) clockUsed = true;
      if (toolResults.some(result => external.has(result.toolName))) externalUsed = true;
      if (toolResults.some(result => workspaceNames.has(result.toolName))) workspaceUsed = true;
      if (programTool && toolResults.some(result => result.toolName === programTool.name)) programUsed = true;
      // Even an invented or malformed call consumes a round. Leave one prose-only step.
      if (++rounds > (actionSlots ? maxRounds : DEFAULT_MAX_TOOL_ROUNDS + 1)) return true;
      if (guards || imageTool) {
        exchanges.push({ assistantMessage: message, toolResults: [...toolResults] });
      }
      if (!guards) return false;
      return guards.onTurnComplete(!hasAdditionalTools || toolResults.some((r) => knowledgeNames.has(r.toolName)));
    },
    prepareNextTurn({ context }: AgentTurnContext) {
      const stripKnowledge = guards && (guards.shouldStripTools() || (hasAdditionalTools && guards.isBudgetExhausted()));
      const atLimit = actionSlots && (rounds >= maxRounds || calls >= maxCalls);
      const tools = context.tools?.filter(tool => !atLimit && !(clockUsed && clock?.name === tool.name)
        && !(imageUsed && imageTool?.name === tool.name)
        && !(externalFull() && external.has(tool.name))
        && !(workspaceReadFull() && workspaceReadNames.has(tool.name))
        && !(workspaceWriteFull() && workspaceWriteNames.has(tool.name))
        && !(programTool && programFull() && tool.name === programTool.name)
        && !(skillTool && skillFull() && tool.name === skillTool.name)
        && !(docSearchFull() && tool.name === "search_document")
        && !(docReadFull() && tool.name === "read_document_range")
        && !(stripKnowledge && knowledgeNames.has(tool.name)));
      if (tools?.length === context.tools?.length) return;
      return { context: { ...context, tools } };
    },
    resetAttempt() {
      exchanges.length = 0;
      calls = 0;
      rounds = 0;
      skillCalls = 0;
      docSearchCalls = 0;
      docReadCalls = 0;
      knowledgePolicyChanged = false;
      guards?.reset();
      runtime?.resetRecorded();
    },
    artifacts() {
      if ((!runtime && !imageTool) || !exchanges.length) return null;
      return buildPersistedToolArtifacts({
        exchanges,
        knowledgeNames,
        persistableActionNames: imageTool ? new Set([imageTool.name]) : undefined,
        recordedByCallId: runtime?.getRecordedByCallId() ?? new Map(),
      });
    },
  };
}
