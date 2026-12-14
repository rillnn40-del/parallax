import type { AgentTool } from "@earendil-works/pi-agent-core";
import * as v from "valibot";
import { catalog, CLOCK_ID } from "./catalog.ts";
import type { ActionPlan, ActionTurn } from "./executions.ts";

const clock = catalog.find(tool => tool.toolId === CLOCK_ID)!;
const noArguments = v.strictObject({});

export function clockAction(
  turn: ActionTurn,
  context: Pick<ActionPlan, "signal" | "deadlineAtMs" | "emit">,
  hooks?: { onArgumentRejected?: () => void; onPolicyChanged?: () => void },
): AgentTool<any> {
  return {
    name: clock.alias, label: clock.displayName, description: clock.description, parameters: clock.parameters,
    prepareArguments: args => {
      if (!v.is(noArguments, args)) {
        hooks?.onArgumentRejected?.();
        throw new Error("当前时间不接受参数。");
      }
      return args;
    },
    execute: async (callId, args) => {
      const { executions, destination, ...binding } = turn;
      const row = await executions.run({
        ...binding, ...context, callId,
        inspect: () => ({
          effects: [...clock.effects], trusted: clock.trusted, args, target: "本机时间（UTC）",
          permitted: clock.resource === "clock" && v.is(noArguments, args), revision: clock.fingerprint, destination,
        }),
        execute: () => new Date().toISOString(),
      });
      if (!row && !context.signal.aborted && turn.canProceed() && !executions.authorized(turn.grant)) {
        hooks?.onPolicyChanged?.();
      }
      const text = row?.status === "succeeded" && row.summary ? row.summary : "未获得当前时间，请依据已有信息回复。";
      return { content: [{ type: "text", text }], details: {} };
    },
  };
}
