import type { ImageJobInput, ImagePanel, SessionDetailDto } from "@parallax/shared";
import { Images, X } from "lucide-react";
import { createContext, useContext, useState, type ReactNode } from "react";
import { imageUrl } from "../chat/imageDrafts.ts";
import { ImagePreview } from "../chat/ChatImages.tsx";
import { ConfirmDialog } from "../shared/ConfirmDialog.tsx";
import { OaButton } from "../shared/Primitives.tsx";
import { ImageResult } from "./ImageResult.tsx";
import { useImageJobs, type JobControls } from "./useImageJobs.ts";

interface SessionMedia {
  control: JobControls;
  characterId?: string;
  detail?: SessionDetailDto;
  open: boolean;
  toggle: () => void;
}
const Media = createContext<SessionMedia | null>(null);

export function SessionImages({ detail, children }: { detail?: SessionDetailDto; children: ReactNode }) {
  const session = detail?.session;
  const [selected, select] = useState<string>();
  const sessionId = session?.id ?? "";
  const open = !!sessionId && selected === sessionId;
  const control = useImageJobs(sessionId, session?.activeLeafId ?? null, open || !!detail?.hasImageJobs);
  const characterId = session?.assistantProfile === "general" ? undefined : session?.characterId;
  return <Media.Provider value={{ control, characterId, detail, open, toggle: () => select(open ? undefined : sessionId) }}>
    {children}
  </Media.Provider>;
}

export function ReplyImages({ nodeId, sessionId }: { nodeId: string; sessionId: string }) {
  const media = useContext(Media);
  if (!media || media.control.sessionId !== sessionId) return null;
  return media.control.query.data?.items?.filter(item => item.nodeId === nodeId).map(job =>
    <ImageResult key={job.executionId} job={job} characterId={media.characterId} control={media.control} />);
}

export function MediaToggle() {
  const media = useContext(Media);
  if (!media?.detail) return null;
  return <button type="button" aria-label="会话图片" title="生成图片与查看本会话图片" aria-expanded={media.open}
    className="inline-flex size-8 items-center justify-center rounded-full text-[var(--oa-ink-2)] hover:bg-[var(--oa-fill)] aria-expanded:text-[var(--oa-gold)]"
    onClick={media.toggle}><Images className="size-4" /></button>;
}

export function MediaPanel() {
  const media = useContext(Media);
  if (!media?.open) return null;
  const { query } = media.control;
  return <section aria-label="会话图片与绘图" className="mb-3 max-h-[42vh] overflow-auto border-b border-[var(--oa-rule)] pb-2 text-oa-ctl">
    <div className="flex items-center justify-between">
      <h3 className="font-medium">会话图片</h3>
      <button type="button" aria-label="收起图片面板" className="p-2" onClick={media.toggle}><X className="size-4" /></button>
    </div>
    {query.isError ? <button type="button" onClick={() => void query.refetch()}>图片记录读取失败，点击重试</button>
      : query.data ? <ImageForm key={media.control.sessionId + ":" + media.control.leaf + ":" + query.data.targetVersion}
        media={media} data={query.data} /> : <span role="status">正在读取图片记录…</span>}
  </section>;
}

function ImageForm({ media, data }: { media: SessionMedia; data: ImagePanel }) {
  const { characterId, detail, control } = media;
  const { sessionId, leaf, busy } = control;
  const [prompt, setPrompt] = useState("");
  const [style, setStyle] = useState(data.style);
  const [allowModel, setAllowModel] = useState(data.allowModel);
  const [referenceId, setReference] = useState<string>();
  const [confirmation, confirm] = useState<ImageJobInput>();
  const dirty = style !== data.style || allowModel !== data.allowModel;
  const inputs = detail?.ancestry.flatMap(n => n.attachments ?? []) ?? [];
  const candidates = [...inputs, ...data.items.flatMap(j => j.image ? [j.image] : [])];
  const field = "min-h-9 w-full rounded-[var(--oa-r-in)] border border-[var(--oa-line)] bg-[var(--oa-field)] px-2 py-1.5 text-oa-ctl";
  return <div className="space-y-2">
    {data.target ? <>
      <textarea className={field} aria-label="图片描述" rows={2} maxLength={2000} placeholder="描述想画的场景、人物和光线"
        value={prompt} onChange={e => setPrompt(e.target.value)} />
      {candidates.length > 0 && <div className="flex items-center gap-2 overflow-auto">
        <span className="shrink-0 text-oa-meta">参考图</span>
        {candidates.map((img, index) => <button key={img.id} type="button" aria-pressed={img.id === referenceId}
          aria-label={"选用参考图 " + (index + 1)} onClick={() => setReference(img.id === referenceId ? undefined : img.id)}
          className="size-12 shrink-0 overflow-hidden rounded-md border-2 border-transparent aria-pressed:border-[var(--oa-gold)]">
          <img alt="" loading="lazy" className="size-full object-cover" src={imageUrl(sessionId, img.id)} />
        </button>)}
      </div>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="break-all text-oa-meta text-[var(--oa-ink-3)]">{data.target} · 可能收费</span>
        <OaButton size="sm" variant="primary" disabled={busy || !prompt.trim() || !leaf || dirty}
          onClick={() => leaf && confirm({ sessionId, nodeId: leaf, prompt: prompt.trim(), confirmed: true,
            requestId: crypto.randomUUID(), targetVersion: data.targetVersion, ...(referenceId ? { referenceId } : {}) })}>生成图片</OaButton>
      </div>
      {!leaf && <p className="text-oa-meta">请先发送一条消息，图片会保存在对应消息下方。</p>}
      {characterId && <input aria-label="角色绘图偏好" className={field} maxLength={240}
        value={style} placeholder="角色绘图偏好，如水彩、低饱和度" onChange={e => setStyle(e.target.value)} />}
      {data.canGrant && <label className="flex items-center gap-2 text-oa-meta">
        <input type="checkbox" checked={allowModel} onChange={e => setAllowModel(e.target.checked)} />
        允许本会话的助手请求绘图，按审批设置执行，完全访问时可能自动扣费
      </label>}
      {dirty && <OaButton size="sm" variant="secondary" disabled={busy} onClick={() => void control.save({
        sessionId, style, allowModel, targetVersion: data.targetVersion,
      })}>保存绘图设置</OaButton>}
      <ConfirmDialog open={!!confirmation} onOpenChange={open => { if (!open) confirm(undefined); }}
        title="提交一次绘图请求？" confirmLabel="确认生成" busy={busy}
        description={"将把描述" + (data.style ? "和角色绘图偏好" : "") + (referenceId ? "及选中的参考图" : "") +
          "发送给 " + data.target + "，生成 1 张图片。服务可能收费，停止等待不一定能取消扣费。"}
        onConfirm={async () => {
          if (!confirmation) return;
          const sent = await control.submit(confirmation);
          confirm(undefined);
          if (sent) { setPrompt(""); setReference(undefined); }
        }} />
    </> : <p className="text-oa-meta text-[var(--oa-ink-2)]">请在「模型连接 → 场景插画」绑定支持绘图的 OpenAI 兼容模型。</p>}
    {inputs.length > 0 && <div className="flex flex-wrap gap-2">
      {inputs.map((img,i) => <div key={img.id} className="size-14 rounded-md">
        <ImagePreview id={img.id} sessionId={sessionId} label={"历史图片 " + (i + 1)} />
      </div>)}
    </div>}
    {data.items.map(job => <ImageResult key={job.executionId} compact job={job} characterId={characterId} control={control} />)}
  </div>;
}
