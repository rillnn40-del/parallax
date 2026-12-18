import { isImageMime, IMAGE_LIMITS, type CharacterDto } from "@parallax/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { readApiJson } from "../../../lib/api.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import { useAppToast } from "../shared/AppToastProvider.tsx";
import { ConfirmDialog } from "../shared/ConfirmDialog.tsx";

type Source = File | { sessionId: string; imageId: string } | null;

export function useAvatarChange() {
  const client = useQueryClient();
  const toast = useAppToast();
  const [busy, setBusy] = useState(false);
  async function change(id: string, source: Source) {
    setBusy(true);
    try {
      const file = source instanceof File;
      const response = await fetch("/api/characters/" + encodeURIComponent(id) + "/avatar", {
        method: source ? "PUT" : "DELETE",
        ...(source ? { headers: { "content-type": file ? source.type : "application/json" },
          body: file ? source : JSON.stringify(source) } : {}),
      });
      const result = await readApiJson<CharacterDto>(response);
      await client.invalidateQueries({ queryKey: queryKeys.bootstrap() });
      toast.success(source ? "头像已更新" : "头像已移除");
      return result;
    } catch {
      toast.error("头像更新失败", "请检查图片格式、大小及角色是否仍可用。");
      return null;
    } finally { setBusy(false); }
  }
  return { busy, change };
}

export function AvatarControls({ hasAvatar, disabled, onPick }: {
  hasAvatar: boolean; disabled: boolean; onPick: (file: File | null) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [confirm, setConfirm] = useState(false);
  const toast = useAppToast();
  return (
    <div className="mt-2 space-y-1 text-oa-meta">
      <input type="file" hidden ref={input} aria-label="选择头像文件" accept="image/png,image/jpeg,image/webp"
        disabled={disabled} onChange={e => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (!file) return;
          if (!isImageMime(file.type) || file.size > IMAGE_LIMITS.bytes) {
            toast.error("请选择 8 MiB 以内的 PNG、JPEG 或 WebP 图片");
            return;
          }
          onPick(file);
        }} />
      <button type="button" disabled={disabled} onClick={() => input.current?.click()}
        className="block min-h-8 w-full rounded-[var(--oa-r-in)] bg-[var(--oa-fill)] text-[var(--oa-gold)] disabled:opacity-50">
        {hasAvatar ? "更换头像" : "上传头像"}
      </button>
      {hasAvatar && <button type="button" className="min-h-7 w-full text-[var(--oa-ink-3)] hover:text-[var(--oa-danger)]"
        disabled={disabled} onClick={() => setConfirm(true)}>移除头像</button>}
      <ConfirmDialog open={confirm} onOpenChange={setConfirm} title="移除角色头像？" description="角色设定与对话会保留。"
        confirmLabel="确认移除" onConfirm={() => { setConfirm(false); onPick(null); }} />
    </div>
  );
}
