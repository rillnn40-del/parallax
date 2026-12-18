import { Dialog } from "@base-ui/react/dialog";
import { RotateCcw, X, ZoomIn, ZoomOut } from "lucide-react";
import { useRef, useState } from "react";

export function ImageZoomOverlay({
  image,
  onClose,
  minimal = false,
}: {
  readonly image: { readonly src: string; readonly alt: string };
  readonly onClose: () => void;
  readonly minimal?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const [scale, setScale] = useState(1);

  const closeButton = useRef<HTMLButtonElement>(null);

  const zoomOut = () =>
    setScale((prev) => Math.max(0.5, Math.round((prev - 0.25) * 100) / 100));
  const zoomIn = () =>
    setScale((prev) => Math.min(2.5, Math.round((prev + 0.25) * 100) / 100));

  return (
    <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Popup
          data-testid="doc-image-zoom-overlay"
          initialFocus={closeButton}
          className="fixed inset-0 z-[var(--oa-z-dialog)] flex flex-col bg-[var(--oa-scrim)] backdrop-blur-[2px]"
        >
          {minimal ? (
            <>
              <Dialog.Title className="sr-only">
                图片预览：{image.alt}
              </Dialog.Title>
              <button
                type="button"
                ref={closeButton}
                aria-label="关闭预览"
                data-testid="doc-image-zoom-close"
                onClick={onClose}
                className="sr-only"
              >
                关闭预览
              </button>
            </>
          ) : (
            <div
              className="flex items-center justify-between gap-2 border-b border-[var(--oa-rule)] bg-[var(--oa-canvas)]/88 px-4 py-2.5 backdrop-blur-sm"
            >
              <Dialog.Title className="truncate text-oa-meta text-[var(--oa-ink-1)]">
                <span className="sr-only">图片预览：</span>{image.alt}
              </Dialog.Title>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  aria-label="缩小"
                  data-testid="doc-image-zoom-out"
                  onClick={zoomOut}
                  className="inline-flex size-7 items-center justify-center rounded-[var(--oa-r-ctl)] text-[var(--oa-ink-2)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                >
                  <ZoomOut className="size-3.5" aria-hidden="true" />
                </button>
                <span
                  data-testid="doc-image-zoom-level"
                  className="oa-tnum min-w-[44px] text-center font-mono text-oa-micro text-[var(--oa-ink-2)]"
                >
                  {String(Math.round(scale * 100))}%
                </span>
                <button
                  type="button"
                  aria-label="放大"
                  data-testid="doc-image-zoom-in"
                  onClick={zoomIn}
                  className="inline-flex size-7 items-center justify-center rounded-[var(--oa-r-ctl)] text-[var(--oa-ink-2)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                >
                  <ZoomIn className="size-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label="重置缩放"
                  data-testid="doc-image-zoom-reset"
                  onClick={() => setScale(1)}
                  className="inline-flex size-7 items-center justify-center rounded-[var(--oa-r-ctl)] text-[var(--oa-ink-2)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                >
                  <RotateCcw className="size-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  ref={closeButton}
                  aria-label="关闭预览"
                  data-testid="doc-image-zoom-close"
                  onClick={onClose}
                  className="ml-1 inline-flex size-7 items-center justify-center rounded-[var(--oa-r-ctl)] text-[var(--oa-ink-2)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                >
                  <X className="size-4" aria-hidden="true" />
                </button>
              </div>
            </div>
          )}

          <div
            data-testid="doc-image-zoom-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                onClose();
              }
            }}
            className="flex min-h-0 flex-1 cursor-zoom-out items-center justify-center overflow-auto p-6"
          >
            {failed ? <p role="status" className="cursor-default">图片已失效或当前分支不可访问</p> : <img
              onError={() => setFailed(true)}
              src={image.src}
              alt={image.alt}
              style={minimal ? undefined : { transform: `scale(${String(scale)})` }}
              className="max-h-full max-w-full cursor-default rounded-[var(--oa-r-card)] object-contain transition-transform duration-[140ms]"
            />}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
