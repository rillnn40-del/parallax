import type { ImageJob } from "@parallax/shared";
import { useState } from "react";
import { ImagePreview } from "../chat/ChatImages.tsx";
import { imageUrl, reuseImage } from "../chat/imageDrafts.ts";
import { useAppToast } from "../shared/AppToastProvider.tsx";
import { useAvatarChange } from "./avatar.tsx";
import type { JobControls } from "./useImageJobs.ts";

const statusText: Record<ImageJob["status"], string> = {
  queued: "等待生成", running: "正在生成图片", succeeded: "已保存到本机",
  failed: "图片处理失败，请检查服务和输入", cancelled: "已取消，未发送",
  unknown: "结果未知，服务可能已收费。请先核对服务记录，避免重复生成。",
};

export function ImageResult({ job, control, characterId, compact }: {
  job: ImageJob; control: JobControls; characterId?: string; compact?: boolean;
}) {
  const { sessionId, leaf } = control;
  const { image, status } = job;
  const avatar = useAvatarChange();
  const toast = useAppToast();
  const [busy, setBusy] = useState(false);
  const button = "inline-flex min-h-7 items-center text-oa-meta text-[var(--oa-gold)] hover:underline disabled:opacity-45";
  return (
    <div data-testid={compact ? undefined : "image-job-" + job.executionId}
      className="my-2 flex flex-wrap items-center gap-3 rounded-[var(--oa-r-card)] bg-[var(--oa-fill-soft)] p-2.5 text-oa-meta">
      {image && <div className={compact ? "size-16 rounded-lg" : "size-32 rounded-lg"}>
        <ImagePreview sessionId={sessionId} id={image.id} label={job.origin === "mcp" ? "工具图片" : "生成图片"} fit="contain" />
      </div>}
      <div className="min-w-0 flex-1">
        <div className="text-[var(--oa-ink-2)]">{job.origin === "mcp" ? "工具图片" : "场景插画"}
          {image ? " · " + image.width + " × " + image.height : ""}</div>
        <p role="status" className={status === "unknown" ? "text-[var(--oa-warn)]" : "text-[var(--oa-ink-3)]"}>{statusText[status]}</p>
        {image && <div className="mt-1 flex flex-wrap gap-x-3">
          <a className={button} href={imageUrl(sessionId, image.id)} download={"图片-" + job.createdAtMs + "." + image.mime.slice(6)}>下载</a>
          <button type="button" className={button} disabled={busy || !leaf} onClick={async () => {
            if (!leaf) return;
            setBusy(true);
            try {
              await reuseImage(sessionId, leaf, image.id);
              toast.success("已添加到消息草稿");
            } catch { toast.error("无法添加图片，请检查当前分支及附件数量"); }
            finally { setBusy(false); }
          }}>再次引用</button>
          {characterId && <button type="button" className={button} disabled={avatar.busy}
            onClick={() => void avatar.change(characterId, { sessionId, imageId: image.id })}>设为角色头像</button>}
        </div>}
        {job.origin !== "mcp" && (status === "queued" || status === "running") && (
          <button type="button" className={button} disabled={control.busy} onClick={() => void control.cancel(job.executionId)}>
            {status === "queued" ? "取消任务" : "停止等待（可能已收费）"}
          </button>
        )}
      </div>
    </div>
  );
}
