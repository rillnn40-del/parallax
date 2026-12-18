import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { IMAGE_LIMITS, type ImageSource, type MessageNodeDto } from "@parallax/shared";
import { AppError } from "../../lib/errors.ts";
import type { ImageStore } from "../media/store.ts";
import type { CompiledTurnPrompt, TurnMode } from "./turn-input.ts";
import { buildPiModel } from "./pi-client.ts";
import type { ResolvedChatProvider } from "./turn-runner.ts";

const MAX_GENERATED_HISTORY_IMAGES = 2;

export function supportsImages(chat: ResolvedChatProvider | null) {
  return Boolean(chat && chat.provider.kind !== "faux" && buildPiModel(chat.provider, chat.modelId, {}).input.includes("image"));
}

export const unsupportedImages = () => new AppError(400, "VISION_UNSUPPORTED",
  "当前模型不支持图片或未标明视觉能力，请切换视觉模型或移除图片。");

type ImageTarget =
  | { readonly kind: "user"; readonly message: UserMessage; readonly generatedHint?: boolean }
  | { readonly kind: "toolResult"; readonly message: ToolResultMessage };

/** Resolve the compiler's surviving user and generated-image nodes against the actual Pi messages,
 * including re-expanded tool exchanges. Never attach by matching user prose. */
export async function addImageInput(args: {
  store: ImageStore; sessionId: string; ancestry: readonly MessageNodeDto[];
  compiled: CompiledTurnPrompt; messages: AgentMessage[]; prompts: AgentMessage[];
  mode: TurnMode; vision: boolean; signal: AbortSignal;
}): Promise<ImageSource[]> {
  const { store, sessionId, ancestry, compiled, mode } = args;
  const last = ancestry.at(-1);
  const required = (mode === "turn" || mode === "swipe") && last?.role === "user" ? last.attachments : undefined;
  if (!args.vision) {
    if (required?.length) throw unsupportedImages();
    return [];
  }
  const allMessages = [...args.messages, ...args.prompts];
  const users = allMessages.filter((m): m is UserMessage => m.role === "user");
  const toolResultsByCallId = new Map<string, ToolResultMessage>();
  for (const m of args.messages) {
    if (m.role === "toolResult") {
      toolResultsByCallId.set(m.toolCallId, m);
    }
  }
  const byId = new Map(ancestry.map(node => [node.id, node]));
  const generatedByNode = store.listVisibleGeneratedByNode(sessionId);
  const candidates: { target: ImageTarget; source: ImageSource; bytes: number; origin: "user" | "generated" }[] = [];
  let userIndex = 0;
  compiled.history.forEach((entry, index) => {
    const nodeIds = entry.sourceNodeIds ?? compiled.historySourceNodeIds?.[index] ?? [];
    if (entry.role === "user") {
      const message = users[userIndex++];
      if (!message) return;
      for (const nodeId of nodeIds) {
        for (const image of byId.get(nodeId)?.attachments ?? []) {
          candidates.push({ target: { kind: "user", message }, source: { id: image.id, nodeId }, bytes: image.bytes, origin: "user" });
        }
      }
      return;
    }
    for (const nodeId of nodeIds) {
      const generated = generatedByNode.get(nodeId);
      if (!generated?.length) continue;
      let toolResultMsg: ToolResultMessage | undefined;
      for (const ex of byId.get(nodeId)?.metadata.toolExchanges ?? []) {
        for (const tr of ex.toolResults) {
          if (tr.toolName === "generate_image") {
            const matched = toolResultsByCallId.get(tr.toolCallId);
            if (matched) toolResultMsg = matched;
          }
        }
      }
      const nextUser = users[userIndex];
      const target: ImageTarget | undefined = toolResultMsg
        ? { kind: "toolResult", message: toolResultMsg }
        : nextUser
          ? { kind: "user", message: nextUser, generatedHint: true }
          : undefined;
      if (!target) continue;
      for (const image of generated) {
        candidates.push({ target, source: { id: image.id, nodeId }, bytes: image.bytes, origin: "generated" });
      }
    }
  });

  const requiredIds = new Set(required?.map(image => image.id) ?? []);
  const userMaxCount = compiled.imageBudget ?? IMAGE_LIMITS.context;
  let remaining = IMAGE_LIMITS.bytes * IMAGE_LIMITS.count;
  const indexed = candidates.map((item, order) => ({ ...item, order }));
  const chosen: typeof indexed = [];

  // 1. User-uploaded images keep priority under the compiled imageBudget.
  let userCount = 0;
  for (const item of [...indexed].reverse()) {
    if (item.origin !== "user") continue;
    if (userCount >= userMaxCount || item.bytes > remaining) break;
    userCount += 1;
    remaining -= item.bytes;
    chosen.push(item);
  }
  if (required?.some(image => !chosen.some(item => item.source.id === image.id))) {
    throw new AppError(400, "IMAGE_CONTEXT_LIMIT", "当前上下文无法容纳这些图片，请减少图片或调整历史窗口。");
  }

  // 2. Include up to MAX_GENERATED_HISTORY_IMAGES recent generated images within global limits.
  let generatedCount = 0;
  for (const item of [...indexed].reverse()) {
    if (item.origin !== "generated") continue;
    if (
      generatedCount >= MAX_GENERATED_HISTORY_IMAGES ||
      chosen.length >= IMAGE_LIMITS.context ||
      item.bytes > remaining
    ) {
      continue;
    }
    generatedCount += 1;
    remaining -= item.bytes;
    chosen.push(item);
  }

  const selected = chosen.sort((a, b) => a.order - b.order);

  const sources: ImageSource[] = [];
  for (const { target, source, origin } of selected) {
    args.signal.throwIfAborted();
    try {
      const image = await store.read(sessionId, source.id);
      sources.push(source);
      const idx = sources.length;
      if (target.kind === "toolResult") {
        target.message.content.push(
          { type: "text", text: "图片 " + idx + "，引用时写 [[image:" + idx + "]]（改图可传 referenceIndex: " + idx + "）" },
          { type: "image", data: image.data.toString("base64"), mimeType: image.mime },
        );
      } else {
        if (typeof target.message.content === "string") {
          target.message.content = [{ type: "text", text: target.message.content }];
        }
        const label = target.generatedHint
          ? "（上一轮生成的图片 " + idx + "，引用时写 [[image:" + idx + "]]，改图可传 referenceIndex: " + idx + "）"
          : "图片 " + idx + "，引用时写 [[image:" + idx + "]]";
        target.message.content.push(
          { type: "text", text: label },
          { type: "image", data: image.data.toString("base64"), mimeType: image.mime },
        );
      }
    } catch (err) {
      if (origin === "generated") {
        if (err instanceof AppError && (err.code === "IMAGE_UNAVAILABLE" || err.code === "IMAGE_NOT_FOUND")) {
          continue;
        }
        throw err;
      }
      if (requiredIds.has(source.id) || !(err instanceof AppError) || err.code !== "IMAGE_UNAVAILABLE") {
        throw err;
      }
      if (target.kind === "user") {
        if (typeof target.message.content === "string") {
          target.message.content = [{ type: "text", text: target.message.content }];
        }
        target.message.content.push({ type: "text", text: "[历史图片不可用]" });
      }
    }
  }
  args.signal.throwIfAborted();
  return sources;
}
