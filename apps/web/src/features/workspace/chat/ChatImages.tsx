import { type ImageAttachment } from "@parallax/shared";
import { ArrowLeft, ImagePlus, RotateCcw, X } from "lucide-react";
import { useRef, useState } from "react";
import { ImageZoomOverlay } from "../workbench/reader/ImageZoomOverlay.tsx";
import { imageUrl, type useImageDrafts } from "./imageDrafts.ts";

export function ImagePreview({
  sessionId,
  id,
  label,
  inline = false,
  fit = "cover",
}: {
  sessionId: string;
  id: string;
  label: string;
  inline?: boolean;
  fit?: "cover" | "contain";
}) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const src = imageUrl(sessionId, id);
  return (
    <>
      <button
        type="button"
        disabled={failed}
        onClick={() => setOpen(true)}
        aria-label={"查看" + label}
        className={
          inline
            ? "rounded px-1 text-[var(--oa-gold)] underline decoration-[var(--oa-gold-line)] underline-offset-4"
            : "block size-full overflow-hidden rounded-[inherit] bg-[var(--oa-fill)] text-oa-micro text-[var(--oa-ink-3)]"
        }
      >
        {failed ? (
          "图片不可用"
        ) : inline ? (
          label
        ) : (
          <img
            loading="lazy"
            onError={() => setFailed(true)}
            src={src}
            alt={label}
            className={
              fit === "contain"
                ? "size-full object-contain"
                : "size-full object-cover"
            }
          />
        )}
      </button>
      {open && (
        <ImageZoomOverlay
          image={{ src, alt: label }}
          minimal
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

export function MessageImages({
  sessionId,
  images,
  hasText = false,
}: {
  sessionId: string;
  images: readonly ImageAttachment[];
  hasText?: boolean;
}) {
  const single = images.length === 1;
  return (
    <div className={hasText ? "mt-1 mb-2 flex flex-wrap gap-2" : "mt-1 flex flex-wrap gap-2"}>
      {images.map((image, i) => (
        <div
          key={image.id}
          style={
            single && image.width > 0 && image.height > 0
              ? { aspectRatio: `${String(image.width)} / ${String(image.height)}` }
              : undefined
          }
          className={
            single
              ? "max-h-[160px] max-w-[220px] min-h-[48px] min-w-[64px] overflow-hidden rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] bg-[var(--oa-fill)]"
              : "size-24 overflow-hidden rounded-[var(--oa-r-in)] border border-[var(--oa-line-soft)] bg-[var(--oa-fill)] sm:size-28"
          }
        >
          <ImagePreview
            sessionId={sessionId}
            id={image.id}
            label={"消息图片 " + (i + 1)}
            fit={single ? "contain" : "cover"}
          />
        </div>
      ))}
    </div>
  );
}

export function ImagePicker({
  add,
  disabled,
}: {
  add: (files: FileList) => void;
  disabled: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        hidden
        multiple
        accept="image/png,image/jpeg,image/webp"
        aria-label="选择本地图片"
        onChange={(e) => {
          if (e.target.files) add(e.target.files);
          e.target.value = "";
        }}
      />
      <button
        type="button"
        aria-label="添加图片"
        title="添加图片，也可粘贴或拖入图片"
        className="inline-flex size-8 items-center justify-center rounded-full text-[var(--oa-ink-2)] hover:bg-[var(--oa-fill)] disabled:opacity-40"
        onClick={() => input.current?.click()}
        disabled={disabled}
      >
        <ImagePlus aria-hidden="true" className="size-4" />
      </button>
    </>
  );
}

export function AttachmentStrip({
  session,
  drafts,
  error,
}: {
  session: string;
  drafts: ReturnType<typeof useImageDrafts>;
  error?: string;
}) {
  const { items, reason } = drafts;
  if (!items.length && !error) return null;
  const notice = error || reason;
  return (
    <div className="mb-2.5 space-y-1.5 text-oa-micro">
      <div className="flex flex-wrap items-center gap-2.5 pt-1">
        {items.map((item, i) => (
          <div key={item.key} className="group relative size-14 shrink-0">
            <div className="size-full overflow-hidden rounded-[10px] border border-[var(--oa-line)] bg-[var(--oa-fill)]">
              {item.image ? (
                <ImagePreview
                  sessionId={session}
                  id={item.image.id}
                  label={"待发送图片 " + (i + 1)}
                />
              ) : item.error ? (
                <button
                  type="button"
                  onClick={() => void drafts.retry(item)}
                  title={item.error}
                  className="flex size-full flex-col items-center justify-center gap-0.5 text-[var(--oa-gold)]"
                >
                  <RotateCcw className="size-3.5" aria-hidden="true" />
                  <span>重试</span>
                </button>
              ) : (
                <span className="grid size-full place-items-center text-[var(--oa-ink-3)]">
                  上传中
                </span>
              )}
            </div>
            <button
              type="button"
              aria-label={"移除图片 " + (i + 1)}
              title="移除图片"
              onClick={() => drafts.remove(item)}
              className="absolute -top-1.5 -right-1.5 inline-flex size-5 items-center justify-center rounded-full border border-[var(--oa-line)] bg-[var(--oa-lift)] text-[var(--oa-ink-2)] shadow-sm transition-colors duration-[120ms] hover:border-[var(--oa-line-hover)] hover:bg-[var(--oa-fill-strong)] hover:text-[var(--oa-ink-1)]"
            >
              <X className="size-3" aria-hidden="true" />
            </button>
            {items.length > 1 && i > 0 ? (
              <button
                type="button"
                aria-label={"前移图片 " + (i + 1)}
                title="前移顺序"
                onClick={() => drafts.move(i)}
                className="oa-hover-reveal absolute bottom-1 left-1 inline-flex size-5 items-center justify-center rounded-full border border-[var(--oa-line)] bg-[var(--oa-canvas)]/90 text-[var(--oa-ink-1)] transition-colors duration-[120ms] hover:border-[var(--oa-line-hover)] hover:bg-[var(--oa-lift)]"
              >
                <ArrowLeft className="size-3" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        ))}
      </div>
      {notice ? (
        <p role="status" className="text-[var(--oa-warn)]">
          {notice}
        </p>
      ) : null}
    </div>
  );
}
