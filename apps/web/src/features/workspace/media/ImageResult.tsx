import type { ImageJob } from "@parallax/shared";
import { Download, ImagePlus, UserCircle2 } from "lucide-react";
import { useState } from "react";
import { ImagePreview } from "../chat/ChatImages.tsx";
import { imageUrl, reuseImage } from "../chat/imageDrafts.ts";
import { useAppToast } from "../shared/AppToastProvider.tsx";
import { useAvatarChange } from "./avatar.tsx";
import type { JobControls } from "./useImageJobs.ts";

const statusText: Record<Exclude<ImageJob["status"], "succeeded">, string> = {
  queued: "等待生成图片…",
  running: "正在生成图片…",
  failed: "图片生成失败，请检查模型配置或稍后重试",
  cancelled: "已取消绘图",
  unknown: "无法确认绘图是否完成，请先核对服务记录",
};

export function ImageResult({
  job,
  control,
  characterId,
}: {
  readonly job: ImageJob;
  readonly control: JobControls;
  readonly characterId?: string;
}) {
  const { sessionId, leaf } = control;
  const { image, status } = job;
  const avatar = useAvatarChange();
  const toast = useAppToast();
  const [busy, setBusy] = useState(false);

  if (image && status === "succeeded") {
    const actionCls =
      "inline-flex items-center gap-1 rounded-[var(--oa-r-ctl)] px-1.5 py-0.5 text-oa-micro text-[var(--oa-ink-3)] transition-colors duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:opacity-45";
    return (
      <div
        data-testid={"image-job-" + job.executionId}
        className="mt-2.5 mb-1 inline-flex max-w-full flex-col items-start"
      >
        <div
          style={
            image.width > 0 && image.height > 0
              ? { aspectRatio: `${String(image.width)} / ${String(image.height)}` }
              : undefined
          }
          className="max-h-[300px] max-w-[360px] min-h-[72px] min-w-[72px] overflow-hidden rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-fill)]"
        >
          <ImagePreview
            sessionId={sessionId}
            id={image.id}
            label={job.origin === "mcp" ? "工具图片" : "生成图片"}
            fit="contain"
          />
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1 text-oa-micro text-[var(--oa-ink-3)]">
          <a
            className={actionCls}
            href={imageUrl(sessionId, image.id)}
            download={"图片-" + job.createdAtMs + "." + image.mime.slice(6)}
          >
            <Download className="size-3" aria-hidden="true" />
            <span>下载</span>
          </a>
          <button
            type="button"
            className={actionCls}
            disabled={busy || !leaf}
            onClick={async () => {
              if (!leaf) return;
              setBusy(true);
              try {
                await reuseImage(sessionId, leaf, image.id);
                toast.success("已添加到消息草稿");
              } catch {
                toast.error("无法添加图片，请检查当前分支及附件数量");
              } finally {
                setBusy(false);
              }
            }}
          >
            <ImagePlus className="size-3" aria-hidden="true" />
            <span>再次引用</span>
          </button>
          {characterId ? (
            <button
              type="button"
              className={actionCls}
              disabled={avatar.busy}
              onClick={() => void avatar.change(characterId, { sessionId, imageId: image.id })}
            >
              <UserCircle2 className="size-3" aria-hidden="true" />
              <span>设为角色头像</span>
            </button>
          ) : null}
          <span className="ml-1 font-mono text-[11px] opacity-70">
            {image.width} × {image.height}
          </span>
        </div>
      </div>
    );
  }

  const active = status === "queued" || status === "running";
  return (
    <div
      data-testid={"image-job-" + job.executionId}
      className="mt-2 mb-1 inline-flex flex-wrap items-center gap-2.5 rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-fill-soft)] px-3 py-2 text-oa-meta"
    >
      {active ? (
        <span
          aria-hidden="true"
          className="size-2 shrink-0 animate-pulse rounded-full bg-[var(--oa-gold)]"
        />
      ) : null}
      <p
        role="status"
        className={status === "unknown" ? "text-[var(--oa-warn)]" : "text-[var(--oa-ink-2)]"}
      >
        {status === "succeeded" ? "图片已就绪" : statusText[status]}
      </p>
      {job.origin !== "mcp" && active ? (
        <button
          type="button"
          disabled={control.busy}
          onClick={() => void control.cancel(job.executionId)}
          className="rounded-[var(--oa-r-ctl)] px-1.5 py-0.5 text-oa-micro text-[var(--oa-ink-3)] transition-colors duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:opacity-45"
        >
          {status === "queued" ? "取消" : "停止等待"}
        </button>
      ) : null}
    </div>
  );
}
