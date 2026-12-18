import { IMAGE_LIMITS, isImageMime, parseImageAttachment, type ImageAttachment } from "@parallax/shared";
import { useSyncExternalStore } from "react";
import { readApiJson } from "../../../lib/api.ts";

export function imageUrl(sessionId: string, id: string) {
  return "/api/media/" + encodeURIComponent(id) + "?sessionId=" + encodeURIComponent(sessionId);
}

interface Draft {
  key: string;
  file?: File;
  controller?: AbortController;
  image?: ImageAttachment;
  error?: string;
}

// Only in-memory state, scoped across route changes. Successful uploads release the File.
const drafts = new Map<string, readonly Draft[]>();
const uploadedAttachments = new Map<string, ImageAttachment>();
const MAX_CACHED_ATTACHMENTS = 64;
const empty: readonly Draft[] = [];
const listeners = new Set<() => void>();

function rememberUploadedAttachment(image: ImageAttachment) {
  uploadedAttachments.delete(image.id);
  uploadedAttachments.set(image.id, image);
  if (uploadedAttachments.size > MAX_CACHED_ATTACHMENTS) {
    const oldestKey = uploadedAttachments.keys().next().value;
    if (oldestKey !== undefined) {
      uploadedAttachments.delete(oldestKey);
    }
  }
}

export function getCachedImageAttachment(id: string): ImageAttachment | undefined {
  return uploadedAttachments.get(id);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function update(scopeKey: string, items: readonly Draft[]) {
  if (items.length) drafts.set(scopeKey, items);
  else drafts.delete(scopeKey);
  for (const listener of listeners) listener();
}
function removeRemote(session: string, id: string) {
  uploadedAttachments.delete(id);
  void fetch(imageUrl(session, id), { method: "DELETE" }).catch(() => undefined);
}

async function upload(session: string, scopeKey: string, item: Draft) {
  const file = item.file;
  if (!file) return;
  const controller = new AbortController();
  const replace = (next: Draft) => update(scopeKey, (drafts.get(scopeKey) ?? empty)
    .map(draft => draft.key === item.key ? next : draft));
  replace({ key: item.key, controller });
  try {
    const res = await fetch("/api/media?sessionId=" + encodeURIComponent(session), {
      method: "POST", headers: { "Content-Type": file.type }, body: file, signal: controller.signal,
    });
    const image = parseImageAttachment(await readApiJson(res));
    if (controller.signal.aborted) removeRemote(session, image.id);
    else {
      rememberUploadedAttachment(image);
      replace({ key: item.key, image });
    }
  } catch {
    if (!controller.signal.aborted) replace({ ...item, error: "上传失败，请检查图片格式、大小或网络" });
  }
}

export async function reuseImage(sessionId: string, leaf: string, id: string) {
  const scope = sessionId + "\0" + leaf;
  const result = await fetch("/api/media/" + encodeURIComponent(id) + "/reuse?sessionId=" + encodeURIComponent(sessionId)
    + "&leaf=" + encodeURIComponent(leaf), { method: "POST" });
  const image = parseImageAttachment(await readApiJson(result));
  const existing = drafts.get(scope) ?? empty;
  if (existing.length >= IMAGE_LIMITS.count) {
    removeRemote(sessionId, image.id);
    throw new Error("每条消息最多添加 4 张图片");
  }
  rememberUploadedAttachment(image);
  update(scope, [...existing, { key: crypto.randomUUID(), image }]);
}

export function useImageDrafts(
  sessionId: string | null,
  activeLeafId: string | null,
  supported: boolean,
  busy: boolean,
) {
  const session = sessionId ?? "";
  const scopeKey = session ? `${session}\0${activeLeafId ?? ""}` : "";
  const current = () => drafts.get(scopeKey) ?? empty;
  const items = useSyncExternalStore(subscribe, current);
  const ids = items.flatMap(item => item.image ? [item.image.id] : []);
  const reason = items.length && !supported ? "请切换到视觉模型或移除图片"
    : items.some(item => item.error) ? "请重试或移除上传失败的图片"
    : ids.length < items.length ? "图片上传中，请稍候" : undefined;
  const add = (files: FileList | File[]) => {
    if (!session || busy) return;
    for (const file of Array.from(files)) {
      if (current().length >= IMAGE_LIMITS.count) return "每条消息最多添加 4 张图片";
      if (!isImageMime(file.type) || file.size > IMAGE_LIMITS.bytes) {
        return "请选择 8 MiB 以内的 PNG、JPEG 或 WebP 图片";
      }
      const item = { key: crypto.randomUUID(), file };
      update(scopeKey, [...current(), item]);
      void upload(session, scopeKey, item);
    }
  };
  function remove(item: Draft) {
    item.controller?.abort();
    if (item.image) removeRemote(session, item.image.id);
    update(scopeKey, current().filter(d => d.key !== item.key));
  }
  function move(index: number) {
    const list = [...current()];
    const item = list[index];
    if (!item || index < 1) return;
    list.splice(index, 1);
    list.splice(index - 1, 0, item);
    update(scopeKey, list);
  }
  return {
    items, ids, reason, add, remove, move,
    retry: (item: Draft) => upload(session, scopeKey, item),
    take() {
      if (items.length) update(scopeKey, empty);
      return () => {
        if (items.length) update(scopeKey, [...items, ...current()].slice(0, IMAGE_LIMITS.count));
      };
    },
  };
}
