import type { ImagePanel, SessionDetailDto } from "@parallax/shared";
import { Image as ImageIcon } from "lucide-react";
import { createContext, useContext, useState, type ReactNode } from "react";
import { ImageResult } from "./ImageResult.tsx";
import { useImageJobs, type JobControls } from "./useImageJobs.ts";

interface SessionMedia {
  control: JobControls;
  characterId?: string;
  detail?: SessionDetailDto;
}
const Media = createContext<SessionMedia | null>(null);

export function SessionImages({ detail, children }: { detail?: SessionDetailDto; children: ReactNode }) {
  const session = detail?.session;
  const sessionId = session?.id ?? "";
  const control = useImageJobs(sessionId, session?.activeLeafId ?? null, !!detail?.hasImageJobs);
  const characterId = session?.assistantProfile === "general" ? undefined : session?.characterId;
  return (
    <Media.Provider value={{ control, characterId, detail }}>
      {children}
    </Media.Provider>
  );
}

export function ReplyImages({ nodeId, sessionId }: { nodeId: string; sessionId: string }) {
  const media = useContext(Media);
  if (!media || media.control.sessionId !== sessionId) return null;
  const jobs = media.control.query.data?.items?.filter((item) => item.nodeId === nodeId);
  if (!jobs?.length) return null;
  return (
    <div className="space-y-2">
      {jobs.map((job) => (
        <ImageResult
          key={job.executionId}
          job={job}
          characterId={media.characterId}
          control={media.control}
        />
      ))}
    </div>
  );
}

export function SessionImageToolSection({
  sessionId,
  enabled,
  isStreaming,
}: {
  readonly sessionId: string | null;
  readonly enabled: boolean;
  readonly isStreaming?: boolean;
}) {
  const media = useContext(Media);
  const control = useImageJobs(
    sessionId ?? "",
    media?.detail?.session.activeLeafId ?? null,
    enabled && Boolean(sessionId),
  );
  const data = control.query.data;
  if (!enabled || !sessionId || !data || !data.canGrant) {
    return null;
  }
  return (
    <ImageToolRow
      key={`${sessionId}:${data.targetVersion}`}
      sessionId={sessionId}
      data={data}
      characterId={media?.characterId}
      control={control}
      disabled={Boolean(isStreaming) || control.busy}
    />
  );
}

function ImageToolRow({
  sessionId,
  data,
  characterId,
  control,
  disabled,
}: {
  readonly sessionId: string;
  readonly data: ImagePanel;
  readonly characterId?: string;
  readonly control: JobControls;
  readonly disabled: boolean;
}) {
  const [style, setStyle] = useState(data.style);
  const styleDirty = style !== data.style;
  const toggle = (allowModel: boolean) => {
    if (!data.target || allowModel === data.allowModel || disabled) return;
    void control.save({
      sessionId,
      style,
      allowModel,
      targetVersion: data.targetVersion,
    });
  };
  const saveStyle = () => {
    if (!styleDirty || disabled) return;
    void control.save({
      sessionId,
      style,
      allowModel: data.allowModel,
      targetVersion: data.targetVersion,
    });
  };
  const isOn = Boolean(data.target && data.allowModel);
  return (
    <section
      data-testid="session-image-tool-section"
      className={`rounded-[var(--oa-r-card)] border px-3 py-2.5 transition-[background-color,border-color] duration-[120ms] ${
        isOn
          ? "border-[var(--oa-gold-line)] bg-[var(--oa-gold-soft)]"
          : "border-transparent bg-[var(--oa-field)] hover:border-[var(--oa-line)]"
      }`}
    >
      <div className="flex items-center justify-between gap-2.5">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center gap-1.5">
            <ImageIcon
              className={`size-3.5 shrink-0 ${
                isOn ? "text-[var(--oa-gold)]" : "text-[var(--oa-ink-3)]"
              }`}
              aria-hidden="true"
            />
            <span className="truncate text-oa-meta font-medium text-[var(--oa-ink-1)]">
              生成图片
            </span>
          </div>
          <div className="truncate text-oa-micro text-[var(--oa-ink-3)]">
            {data.target ?? "未绑定场景插画模型"}
          </div>
        </div>
        {data.target ? (
          <div className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[var(--oa-canvas)]/60 p-0.5 text-oa-micro">
            <button
              type="button"
              data-testid="session-image-tool-on"
              disabled={disabled}
              aria-pressed={data.allowModel}
              onClick={() => toggle(true)}
              className={`h-6 rounded-full px-2.5 whitespace-nowrap transition-[background-color,color] duration-[120ms] disabled:cursor-not-allowed disabled:opacity-40 ${
                data.allowModel
                  ? "bg-[var(--oa-fill-strong)] font-medium text-[var(--oa-ink-1)]"
                  : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
              }`}
            >
              开启
            </button>
            <button
              type="button"
              data-testid="session-image-tool-off"
              disabled={disabled}
              aria-pressed={!data.allowModel}
              onClick={() => toggle(false)}
              className={`h-6 rounded-full px-2.5 whitespace-nowrap transition-[background-color,color] duration-[120ms] disabled:cursor-not-allowed disabled:opacity-40 ${
                !data.allowModel
                  ? "bg-[var(--oa-fill-strong)] font-medium text-[var(--oa-ink-1)]"
                  : "text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
              }`}
            >
              关闭
            </button>
          </div>
        ) : null}
      </div>
      {data.target && characterId ? (
        <div className="mt-2 flex items-center gap-1.5">
          <input
            aria-label="角色绘图偏好"
            maxLength={240}
            value={style}
            disabled={disabled}
            placeholder="角色绘图偏好（如水彩、低饱和度）"
            onChange={(e) => setStyle(e.target.value)}
            onBlur={saveStyle}
            className="h-7 min-w-0 flex-1 rounded-[var(--oa-r-in)] border border-[var(--oa-line)] bg-[var(--oa-field)] px-2 text-oa-micro text-[var(--oa-ink-1)] placeholder:text-[var(--oa-ink-3)] focus:border-[var(--oa-line-hover)] focus:outline-none"
          />
          {styleDirty ? (
            <button
              type="button"
              disabled={disabled}
              onClick={saveStyle}
              className="h-7 shrink-0 rounded-[var(--oa-r-in)] bg-[var(--oa-fill-strong)] px-2 text-oa-micro text-[var(--oa-ink-1)] hover:bg-[var(--oa-fill)]"
            >
              保存
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
