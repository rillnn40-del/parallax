import { isImageMime, IMAGE_LIMITS, type CharacterDto } from "@parallax/shared";
import { useQueryClient } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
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

export function AvatarControls({
  avatarUrl,
  alt,
  hasAvatar,
  disabled,
  onImageError,
  onPick,
}: {
  avatarUrl: string | null;
  alt: string;
  hasAvatar: boolean;
  disabled: boolean;
  onImageError?: () => void;
  onPick: (file: File | null) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [confirm, setConfirm] = useState(false);
  const toast = useAppToast();
  return (
    <div className="group relative aspect-[3/4] overflow-hidden rounded-[var(--oa-r-card)] bg-[var(--oa-field)]">
      <input
        type="file"
        hidden
        ref={input}
        aria-label="选择头像文件"
        accept="image/png,image/jpeg,image/webp"
        disabled={disabled}
        onChange={e => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (!file) return;
          if (!isImageMime(file.type) || file.size > IMAGE_LIMITS.bytes) {
            toast.error("请选择 8 MiB 以内的 PNG、JPEG 或 WebP 图片");
            return;
          }
          onPick(file);
        }}
      />
      <button
        type="button"
        disabled={disabled}
        title={hasAvatar ? "更换头像" : "上传头像"}
        onClick={() => input.current?.click()}
        className="relative flex size-full items-center justify-center overflow-hidden rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] transition-[border-color,background-color,color] duration-[120ms] ease-[var(--motion-ease-default)] hover:border-[var(--oa-line)] hover:bg-[var(--oa-fill-soft)] disabled:cursor-not-allowed disabled:opacity-50"
      >
        {avatarUrl ? (
          <>
            <img
              src={avatarUrl}
              alt={alt}
              onError={onImageError}
              className="size-full object-cover"
            />
            <span className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/50 text-white opacity-0 transition-opacity duration-[140ms] ease-[var(--motion-ease-default)] group-hover:opacity-100 group-focus-within:opacity-100">
              <Plus className="size-5" aria-hidden="true" />
              <span className="text-oa-micro">更换头像</span>
            </span>
          </>
        ) : (
          <span className="flex flex-col items-center justify-center gap-1.5 text-[var(--oa-ink-3)] transition-colors duration-[120ms] group-hover:text-[var(--oa-ink-2)]">
            <Plus className="size-5 transition-colors duration-[120ms] group-hover:text-[var(--oa-gold)]" aria-hidden="true" />
            <span className="text-oa-meta">上传头像</span>
          </span>
        )}
      </button>
      {hasAvatar && (
        <button
          type="button"
          title="移除头像"
          disabled={disabled}
          onClick={e => {
            e.stopPropagation();
            setConfirm(true);
          }}
          className="absolute top-1.5 right-1.5 flex size-6 items-center justify-center rounded-full bg-black/60 text-white/90 opacity-0 transition-[opacity,background-color] duration-[120ms] group-hover:opacity-100 group-focus-within:opacity-100 hover:bg-[var(--oa-danger)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <X className="size-3.5" aria-hidden="true" />
          <span className="sr-only">移除头像</span>
        </button>
      )}
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="移除角色头像？"
        description="角色设定与对话会保留。"
        confirmLabel="确认移除"
        onConfirm={() => {
          setConfirm(false);
          onPick(null);
        }}
      />
    </div>
  );
}
