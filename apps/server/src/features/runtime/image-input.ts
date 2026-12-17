import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { UserMessage } from "@earendil-works/pi-ai";
import { IMAGE_LIMITS, type ImageSource, type MessageNodeDto } from "@parallax/shared";
import { AppError } from "../../lib/errors.ts";
import type { ImageStore } from "../media/store.ts";
import type { CompiledTurnPrompt, TurnMode } from "./turn-input.ts";
import { buildPiModel } from "./pi-client.ts";
import type { ResolvedChatProvider } from "./turn-runner.ts";

export function supportsImages(chat: ResolvedChatProvider | null) {
  return Boolean(chat && chat.provider.kind !== "faux" && buildPiModel(chat.provider, chat.modelId, {}).input.includes("image"));
}

export const unsupportedImages = () => new AppError(400, "VISION_UNSUPPORTED",
  "当前模型不支持图片或未标明视觉能力，请切换视觉模型或移除图片。");

/** Resolve the compiler's surviving user nodes against the actual Pi messages,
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
  const users = [...args.messages, ...args.prompts].filter((m): m is UserMessage => m.role === "user");
  const byId = new Map(ancestry.map(node => [node.id, node]));
  const candidates: { message: UserMessage; source: ImageSource; bytes: number }[] = [];
  let userIndex = 0;
  compiled.history.forEach((entry, index) => {
    if (entry.role !== "user") return;
    const message = users[userIndex++];
    if (!message) return;
    for (const nodeId of entry.sourceNodeIds ?? compiled.historySourceNodeIds?.[index] ?? []) {
      for (const image of byId.get(nodeId)?.attachments ?? []) {
        candidates.push({ message, source: { id: image.id, nodeId }, bytes: image.bytes });
      }
    }
  });
  let remaining = IMAGE_LIMITS.bytes * IMAGE_LIMITS.count;
  const selected: typeof candidates = [];
  for (const item of candidates.reverse()) {
    if (selected.length >= (compiled.imageBudget ?? IMAGE_LIMITS.context) || item.bytes > remaining) break;
    remaining -= item.bytes;
    selected.unshift(item);
  }
  if (required?.some(image => !selected.some(item => item.source.id === image.id))) {
    throw new AppError(400, "IMAGE_CONTEXT_LIMIT", "当前上下文无法容纳这些图片，请减少图片或调整历史窗口。");
  }
  const requiredIds = new Set(required?.map(image => image.id) ?? []);
  const sources: ImageSource[] = [];
  for (const { message, source } of selected) {
    args.signal.throwIfAborted();
    if (typeof message.content === "string") message.content = [{ type: "text", text: message.content }];
    try {
      const image = await store.read(sessionId, source.id);
      sources.push(source);
      message.content.push({ type: "text", text: "图片 " + sources.length + "，引用时写 [[image:" + sources.length + "]]" },
        { type: "image", data: image.data.toString("base64"), mimeType: image.mime });
    } catch (err) {
      if (requiredIds.has(source.id) || !(err instanceof AppError) || err.code !== "IMAGE_UNAVAILABLE") {
        throw err;
      }
      message.content.push({ type: "text", text: "[历史图片不可用]" });
    }
  }
  args.signal.throwIfAborted();
  return sources;
}
