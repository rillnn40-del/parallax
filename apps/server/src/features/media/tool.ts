import type { AgentTool } from "@earendil-works/pi-agent-core";
import { ImagePromptSchema } from "@parallax/shared";
import * as v from "valibot";
import type { ActionPlan } from "../tools/executions.ts";
import type { ActionGrant } from "../tools/policy.ts";
import type { ImageJobs } from "./jobs.ts";

const argsSchema = v.strictObject({ prompt: ImagePromptSchema });

export function imageAction(jobs: ImageJobs, grant: ActionGrant,
  context: Pick<ActionPlan, "turnId" | "signal" | "deadlineAtMs" | "emit" | "canProceed">,
  claimed: () => void): AgentTool<any> {
  return {
    name: "generate_image", label: "生成图片", executionMode: "sequential",
    description: "仅在用户请求绘图时提交一张可能收费的图片。结果稍后单独展示，未完成前不要声称已经生成或编造引用。",
    parameters: { type: "object", properties: { prompt: { type: "string", maxLength: 2000 } },
      required: ["prompt"], additionalProperties: false },
    execute: async (callId, raw) => {
      const input = v.safeParse(argsSchema, raw);
      let text = "图片生成未获批准或未执行，请勿重试。";
      if (input.success) {
        const row = await jobs.start(grant, { ...context, callId }, input.output.prompt);
        if (row.status === "running") {
          if (grant.branchConfirmationRequired) claimed();
          text = "已提交绘图任务，结果将单独展示，尚未确认完成。";
        }
      }
      return { content: [{ type: "text", text }], details: {} };
    },
  };
}
