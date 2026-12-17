import type { AgentEvent, StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message, TranscriptContext, Usage } from "@earendil-works/pi-ai";
import { estimateTokens, type GenerationUsage } from "@parallax/shared";
import { normalizeStepOutputTokens, readReasoningTokens } from "./pi-client.ts";
import type { TurnMode } from "./turn-input.ts";

export type UsageRecord = GenerationUsage & {
  sessionId: string;
  nodeId: string | null;
  branchNodeId: string | null;
};
export type UsageWriter = (record: UsageRecord) => void;

function count(value: number | undefined) {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function estimateContent(content: Message["content"]) {
  if (typeof content === "string") return estimateTokens(content);
  let tokens = 0;
  for (const part of content) {
    if (part.type === "image") tokens += 1024;
    if (part.type === "text") tokens += estimateTokens(part.text);
    if (part.type === "thinking") tokens += estimateTokens(part.thinking);
    if (part.type === "toolCall") tokens += estimateTokens(part.name + JSON.stringify(part.arguments));
  }
  return tokens;
}

function estimateRequest(context: TranscriptContext) {
  let tokens = 0;
  for (const message of context.messages) {
    tokens += estimateContent(message.content) + 4;
    if (message.role === "system") {
      if (message.toolsAdded) tokens += estimateTokens(JSON.stringify(message.toolsAdded));
      if (message.sections) tokens += estimateTokens(Object.values(message.sections).join(""));
    }
  }
  return tokens;
}

function hasReport(usage?: Usage): usage is Usage {
  return !!usage && !!(count(usage.input) || count(usage.output) || count(usage.cacheRead) ||
    count(usage.cacheWrite) || count(usage.reasoning) || count(usage.totalTokens));
}

function stepCounts(usage: Usage) {
  const input = count(usage.input);
  const cacheRead = count(usage.cacheRead);
  const cacheWrite = count(usage.cacheWrite);
  const stepPromptTokens = input + cacheRead + cacheWrite;
  const stepReasoningTokens = readReasoningTokens(usage);
  const stepOutputTokens = normalizeStepOutputTokens({
    stepPromptTokens, rawOutputTokens: count(usage.output),
    reasoningTokens: stepReasoningTokens, totalTokens: usage.totalTokens,
  });
  return { input, cacheRead, cacheWrite, stepPromptTokens, stepReasoningTokens, stepOutputTokens };
}

// Legacy diagnostics have attempt-local reset rules. Generation totals span every consumed step.
export function createReportedUsage() {
  let promptTokens: number | null = null;
  let cacheReadTokens: number | null = null;
  let cacheWriteTokens: number | null = null;
  let reasoningTokens: number | null = null;
  let firstStepPromptTokens: number | null = null;
  let llmStepCount = 0;
  let completionTokens: number | null = null;
  return {
    add(usage: Usage) {
      const step = stepCounts(usage);
      const { stepPromptTokens, stepOutputTokens, stepReasoningTokens } = step;
      if (!(stepPromptTokens || stepOutputTokens || usage.totalTokens > 0 || stepReasoningTokens)) return step;
      llmStepCount++;
      if (stepPromptTokens > 0) firstStepPromptTokens ??= stepPromptTokens;
      promptTokens = (promptTokens ?? 0) + stepPromptTokens;
      if (Number.isFinite(usage.cacheRead)) cacheReadTokens = (cacheReadTokens ?? 0) + step.cacheRead;
      if (Number.isFinite(usage.cacheWrite)) cacheWriteTokens = (cacheWriteTokens ?? 0) + step.cacheWrite;
      if (stepReasoningTokens !== null) reasoningTokens = (reasoningTokens ?? 0) + stepReasoningTokens;
      completionTokens = (completionTokens ?? 0) + stepOutputTokens;
      return step;
    },
    resetReasoning() { reasoningTokens = null; },
    snapshot: () => ({ promptTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens,
      firstStepPromptTokens, llmStepCount, completionTokens }),
  };
}

export class GenerationMeter {
  private request?: TranscriptContext;
  private providerId = "";
  private modelId = "";
  private branchNodeId: string | null = null;
  private replyId: string | null = null;
  private finished = false;
  private partial = "";
  private lastReport?: Usage;
  private thinking = "";
  private readonly totals = {
    input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0,
    steps: 0, totalTokens: 0, estimatedTokens: 0,
  };

  private readonly sessionId: string;
  private readonly turnId: string;
  private readonly mode: TurnMode;
  private readonly write?: UsageWriter;

  constructor(sessionId: string, turnId: string, mode: TurnMode, write?: UsageWriter) {
    this.sessionId = sessionId;
    this.turnId = turnId;
    this.mode = mode;
    this.write = write;
  }

  track(stream: StreamFn, providerId: string, modelId: string, branchNodeId: string | null): StreamFn {
    if (!this.write) return stream;
    this.providerId = providerId;
    this.modelId = modelId;
    this.branchNodeId = branchNodeId;
    if (this.mode === "continue") this.replyId = branchNodeId;
    return (model, context, options) => {
      if (!this.finished) this.request = context;
      return stream(model, context, options);
    };
  }

  attach(nodeId: string) { this.replyId = nodeId; }

  // Some providers send usage before the final event, which may never arrive on timeout.
  observe(event: AgentEvent) {
    if (!this.request) return;
    if (event.type === "message_end" && event.message.role === "assistant") {
      this.endStep(event.message);
    } else if ((event.type === "message_start" || event.type === "message_update") &&
        event.message.role === "assistant") {
      const { usage } = event.message;
      if (hasReport(usage)) this.lastReport = usage;
      if (event.type === "message_update") {
        const sub = event.assistantMessageEvent;
        if (sub.type === "text_delta" || sub.type === "toolcall_delta") this.partial += sub.delta;
        if (sub.type === "thinking_delta") this.thinking += sub.delta;
      }
    }
  }

  private endStep(message?: AssistantMessage) {
    const context = this.request;
    if (!context) return;
    this.request = undefined;
    const totals = this.totals;
    const usage = hasReport(message?.usage) ? message.usage : this.lastReport;
    this.lastReport = undefined;
    if (usage) {
      const step = stepCounts(usage);
      totals.input += step.input;
      totals.cacheRead += step.cacheRead;
      totals.cacheWrite += step.cacheWrite;
      totals.output += step.stepOutputTokens;
      totals.reasoning += count(step.stepReasoningTokens ?? 0);
      totals.totalTokens += step.stepPromptTokens + step.stepOutputTokens || count(usage.totalTokens) || count(usage.reasoning);
      totals.steps++;
    } else {
      const reasoning = estimateTokens(this.thinking);
      const output = estimateContent(message?.content ?? []) || estimateTokens(this.partial) + reasoning;
      if (output || (message && message.stopReason !== "aborted" && message.stopReason !== "error")) {
        const input = estimateRequest(context);
        totals.input += input;
        totals.output += output;
        totals.reasoning += reasoning;
        totals.estimatedTokens += input + output;
        totals.totalTokens += input + output;
        totals.steps++;
      }
    }
    this.thinking = "";
    this.partial = "";
  }

  finish(status: GenerationUsage["status"]) {
    if (this.finished) return;
    this.finished = true;
    this.endStep();
    if (!this.totals.steps) return;
    this.write?.({
      ...this.totals, turnId: this.turnId, sessionId: this.sessionId,
      branchNodeId: this.branchNodeId, nodeId: this.replyId,
      providerId: this.providerId, modelId: this.modelId, mode: this.mode,
      source: this.totals.estimatedTokens ? "estimated" : "reported",
      status, createdAtMs: Date.now(),
    });
  }
}
