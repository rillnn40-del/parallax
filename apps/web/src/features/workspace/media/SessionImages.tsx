import type { ImagePanel, SessionDetailDto } from "@parallax/shared";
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
  return (
    <section
      data-testid="session-image-tool-section"
      className="mt-3 border-t border-[var(--oa-rule)] pt-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-oa-ctl font-medium text-[var(--oa-ink-1)]">生成图片</div>
          <div className="truncate text-oa-micro text-[var(--oa-ink-3)]">
            {data.target ?? "未绑定场景插画模型"}
          </div>
        </div>
        {data.target ? (
          <div className="inline-flex shrink-0 items-center rounded-[var(--oa-r-in)] border border-[var(--oa-line)] bg-[var(--oa-field)] p-0.5 text-oa-micro">
            <button
              type="button"
              data-testid="session-image-tool-on"
              disabled={disabled}
              aria-pressed={data.allowModel}
              onClick={() => toggle(true)}
              className={`rounded-[calc(var(--oa-r-in)-2px)] px-2 py-0.5 transition-colors duration-[120ms] ${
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
              className={`rounded-[calc(var(--oa-r-in)-2px)] px-2 py-0.5 transition-colors duration-[120ms] ${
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
