import type { AgentTurnContext } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { createTurnRetryPolicy } from "./turn-retry-policy.ts";

function makeTurn(stopReason: "length" | "stop" | "error", withToolResult = false): AgentTurnContext {
  const assistantMessage = {
    role: "assistant",
    content: [],
    stopReason,
    timestamp: 1,
  } as unknown as AgentTurnContext["message"];
  return {
    message: assistantMessage,
    toolResults: withToolResult ? ([{ toolName: "workspace_write_file" }] as unknown as AgentTurnContext["toolResults"]) : [],
    context: {
      systemPrompt: "sys",
      messages: [{ role: "user", content: "hi", timestamp: 1 } as never, assistantMessage],
      tools: [],
    },
  } as unknown as AgentTurnContext;
}

describe("P6 R-B · side-effect-aware turn retry & finalization policy", () => {
  it("blocks empty-prose retry once any action tool has been attempted", () => {
    const policy = createTurnRetryPolicy("turn");
    const turn = makeTurn("length");
    expect(
      policy.tryScheduleEmptyProseRetry({
        turn,
        visibleText: "",
        thinkingText: "thinking",
        actionAttempted: true,
        aborted: false,
        reasoningEffort: "high",
      }),
    ).toBe(false);
    expect(policy.emptyProseRetryUsed()).toBe(false);
  });

  it("blocks fail-open tools/budget retry after an action attempt or tool call", () => {
    const p1 = createTurnRetryPolicy("turn");
    expect(
      p1.decideFailOpenRetry({
        forceDetached: false,
        clientAborted: false,
        watchdogAborted: false,
        timeoutKind: null,
        actionAttempted: true,
        snapshot: {
          visibleText: "",
          thinkingText: "",
          finishReason: "error",
          errorMessage: "400 tools are not supported",
        },
        hasToolsRuntime: true,
        lastHttpStatus: 400,
        appliedThinkingBudgetField: null,
        requestedThinkingBudget: undefined,
      }),
    ).toBeNull();

    const p2 = createTurnRetryPolicy("turn");
    p2.markToolCallEmitted();
    expect(
      p2.decideFailOpenRetry({
        forceDetached: false,
        clientAborted: false,
        watchdogAborted: false,
        timeoutKind: null,
        actionAttempted: false,
        snapshot: {
          visibleText: "",
          thinkingText: "",
          finishReason: "error",
          errorMessage: "400 tools are not supported",
        },
        hasToolsRuntime: true,
        lastHttpStatus: 400,
        appliedThinkingBudgetField: null,
        requestedThinkingBudget: undefined,
      }),
    ).toBeNull();
  });

  it("schedules once and trims trailing assistant turn on eligible empty-prose retry", () => {
    const policy = createTurnRetryPolicy("turn");
    const turn = makeTurn("length");
    expect(
      policy.tryScheduleEmptyProseRetry({
        turn,
        visibleText: "",
        thinkingText: "",
        actionAttempted: false,
        aborted: false,
        reasoningEffort: "medium",
      }),
    ).toBe(true);
    expect(policy.emptyProseRetryUsed()).toBe(true);
    const next = policy.consumePendingEmptyProseRetry(turn);
    expect(next?.thinkingLevel).toBe("off");
    expect(next?.context.messages).toHaveLength(1);
    expect(policy.consumePendingEmptyProseRetry(turn)).toBeNull();
  });
});
