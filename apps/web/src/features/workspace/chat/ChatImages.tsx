import { IMAGE_LIMITS, type ImageAttachment } from "@parallax/shared";
import { ArrowLeft, ImagePlus, RotateCcw, X } from "lucide-react";
import { useRef, useState } from "react";
import { ImageZoomOverlay } from "../workbench/reader/ImageZoomOverlay.tsx";
import { imageUrl, type useImageDrafts } from "./imageDrafts.ts";

export function ImagePreview({ sessionId, id, label, inline = false }: {
  sessionId: string; id: string; label: string; inline?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const src = imageUrl(sessionId, id);
  return (
    <>
      <button type="button" disabled={failed} onClick={() => setOpen(true)}
        aria-label={"查看" + label}
        className={inline
          ? "rounded px-1 text-[var(--oa-gold)] underline decoration-[var(--oa-gold-line)] underline-offset-4"
          : "block size-full overflow-hidden rounded-[var(--oa-r-in)] bg-[var(--oa-fill)] text-oa-micro text-[var(--oa-ink-3)]"}>
        {failed ? "图片不可用" : inline ? label : (
          <img loading="lazy" onError={() => setFailed(true)} src={src} alt={label} className="size-full object-cover" />
        )}
      </button>
      {open && <ImageZoomOverlay image={{ src, alt: label }} onClose={() => setOpen(false)} />}
    </>
  );
}

export function MessageImages({ sessionId, images }: { sessionId: string; images: readonly ImageAttachment[] }) {
  return <div className="my-2 flex flex-wrap gap-2">
    {images.map((image, i) => (
      <div key={image.id} className="size-28 sm:size-36">
        <ImagePreview sessionId={sessionId} id={image.id} label={"消息图片 " + (i + 1)} />
      </div>
    ))}
  </div>;
}

export function ImagePicker({ add, disabled }: { add: (files: FileList) => void; disabled: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return <>
    <input ref={input} type="file" hidden multiple accept="image/png,image/jpeg,image/webp"
      aria-label="选择本地图片" onChange={e => {
        if (e.target.files) add(e.target.files);
        e.target.value = "";
      }} />
    <button type="button" aria-label="添加图片" title="添加图片，也可粘贴或拖入图片"
      className="inline-flex size-8 items-center justify-center rounded-full text-[var(--oa-ink-2)] hover:bg-[var(--oa-fill)] disabled:opacity-40"
      onClick={() => input.current?.click()} disabled={disabled}>
      <ImagePlus aria-hidden="true" className="size-4" />
    </button>
  </>;
}

export function AttachmentStrip({ session, drafts, error }: {
  session: string; drafts: ReturnType<typeof useImageDrafts>; error?: string;
}) {
  const { items, reason } = drafts;
  if (!items.length && !error) return null;
  return (
    <div className="mb-2 space-y-1.5 text-oa-micro">
      <div className="flex flex-wrap gap-2">
        {items.map((item, i) => (
          <div key={item.key} className="w-16">
            <div className="size-16 rounded-[var(--oa-r-in)] bg-[var(--oa-fill)]">
              {item.image ? <ImagePreview sessionId={session} id={item.image.id} label={"待发送图片 " + (i + 1)} />
                : item.error ? <button type="button" onClick={() => void drafts.retry(item)} title={item.error}
                  className="flex size-full flex-col items-center justify-center gap-1 text-[var(--oa-gold)]">
                  <RotateCcw className="size-4" />重试</button>
                : <span className="grid size-full place-items-center">上传中</span>}
            </div>
            <div className="flex items-center justify-between text-[var(--oa-ink-2)]">
              <button type="button" disabled={!i} aria-label={"前移图片 " + (i + 1)}
                onClick={() => drafts.move(i)} className="p-1.5 disabled:invisible"><ArrowLeft className="size-3.5" /></button>
              {i + 1}
              <button type="button" aria-label={"移除图片 " + (i + 1)} onClick={() => drafts.remove(item)}
                className="p-1.5"><X className="size-3.5" /></button>
            </div>
          </div>
        ))}
      </div>
      <p role="status" className={error || reason ? "text-[var(--oa-warn)]" : "text-[var(--oa-ink-3)]"}>
        {error || reason || `发送后，图片将随对话发给当前模型 · ${items.length}/${IMAGE_LIMITS.count}`}
      </p>
    </div>
  );
}
