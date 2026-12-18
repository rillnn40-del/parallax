import type { AgentTool } from "@earendil-works/pi-agent-core";
import { ImagePromptSchema, type ImageAttachment } from "@parallax/shared";
import * as v from "valibot";
import type { ActionPlan } from "../tools/executions.ts";
import type { ActionGrant } from "../tools/policy.ts";
import type { ImageJobs } from "./jobs.ts";

const argsSchema = v.strictObject({
  prompt: ImagePromptSchema,
  referenceIndex: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(16)),
  ),
});

export function imageAction(jobs: ImageJobs, grant: ActionGrant,
  context: Pick<ActionPlan, "turnId" | "signal" | "deadlineAtMs" | "emit" | "canProceed">,
  claimed: () => void,
  options?: {
    readonly getReferenceId?: (index: number) => string | undefined;
    readonly vision?: boolean;
    readonly readImage?: (id: string) => Promise<{ data: Buffer; mime: ImageAttachment["mime"] }>;
  }): AgentTool<any> {
  return {
    name: "generate_image", label: "生成图片", executionMode: "sequential",
    description: "当用户要求画图、生成插画或基于对话中的图片修改重绘时调用。结合上下文将需求写成画面细节具体的生图提示词（prompt）；若需参考对话中看到的第 N 张图片（图片 1、图片 2…，包含之前生成的图片），传入 referenceIndex。工具会等待图片生成并返回实际结果，请根据返回状态自然回复用户；若仍在后台生成或失败，请如实说明，切勿编造图片已生成。",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", maxLength: 2000, description: "详细、画面感具体的生图提示词（包含主体、构图、光线、风格等）" },
        referenceIndex: { type: "integer", minimum: 1, maximum: 16, description: "可选：参考或修改当前对话中看到的第 N 张图片（对应图片 1、图片 2…）" },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    execute: async (callId, raw) => {
      const input = v.safeParse(argsSchema, raw);
      let text = "图片生成未获批准或未执行，请勿重试。";
      let preview: { data: string; mimeType: ImageAttachment["mime"] } | undefined;
      if (input.success) {
        let referenceId: string | undefined;
        if (input.output.referenceIndex !== undefined) {
          referenceId = options?.getReferenceId?.(input.output.referenceIndex);
          if (!referenceId) {
            return { content: [{ type: "text", text: "未找到对应编号的参考图片，请确认编号或改为不传 referenceIndex。" }], details: {} };
          }
        }
        const row = await jobs.start(grant, { ...context, callId }, input.output.prompt, referenceId);
        if (row.status === "running") {
          if (grant.branchConfirmationRequired) claimed();
          const outcome = await jobs.wait(row.executionId, context.signal);
          if (outcome.status === "succeeded") {
            const dim = outcome.width > 0 && outcome.height > 0
              ? `（${String(outcome.width)} × ${String(outcome.height)}）`
              : "";
            text = `图片已生成完成${dim}，将随本条回复直接展示给用户。`;
            if (options?.vision && options.readImage) {
              try {
                const img = await options.readImage(outcome.assetId);
                preview = { data: img.data.toString("base64"), mimeType: img.mime };
              } catch {
                // Keep text result even if inline preview read fails.
              }
            }
          } else if (outcome.status === "pending") {
            text = "绘图耗时较长，仍在后台继续生成，完成后会自动展示在本条回复下方。";
          } else if (outcome.status === "failed") {
            text = "图片生成失败，请如实告知用户，不要编造图片已生成，也不要自动重试。";
          } else if (outcome.status === "cancelled") {
            text = "绘图任务已取消。";
          } else {
            text = "无法确认绘图服务是否完成，请如实告知用户，切勿自动重试。";
          }
        }
      }
      return {
        content: preview
          ? [{ type: "text", text }, { type: "image", data: preview.data, mimeType: preview.mimeType }]
          : [{ type: "text", text }],
        details: {},
      };
    },
  };
}
