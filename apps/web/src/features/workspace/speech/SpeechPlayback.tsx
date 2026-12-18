import { requestId } from "./speechRequest.ts";
import { Popover } from "@base-ui/react/popover";
import type { MessageNodeDto, SpeechPreferences, SpeechRange } from "@parallax/shared";
import { AlertCircle, Loader2, MessageSquareQuote, Pause, Play, SlidersHorizontal, Square, Volume2 } from "lucide-react";
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ApiHttpError, readApiJson } from "../../../lib/api.ts";
import { OaButton, OaInput } from "../shared/Primitives.tsx";
import { useSpeech } from "./useSpeech.ts";

type Actions = {
  characterId: string | null;
  read: (node: MessageNodeDto, range: SpeechRange) => void;
  automatic: (nodeId: string) => void;
};
const Context = createContext<Actions | null>(null);
export const useSpeechActions = () => useContext(Context);

export function PlaybackControls({ player, inline = false }: {
  player: ReturnType<typeof useSpeech>;
  inline?: boolean;
}) {
  const { state, error, stop, resume, pause } = player;
  if (!state && !error) return null;

  const statusText = error || (state === "loading" ? "正在准备语音…" :
    state === "blocked" ? "浏览器已阻止自动播放，点击继续即可收听" :
    state === "paused" ? "已暂停" : "正在朗读");

  const shellClass = inline
    ? "flex flex-wrap items-center justify-between gap-2.5 rounded-[var(--oa-r-in)] border border-[var(--oa-line)] bg-[var(--oa-lift)] px-3 py-2 text-oa-meta text-[var(--oa-ink-2)]"
    : "mx-auto my-2 flex w-fit max-w-[calc(100%-2rem)] shrink-0 flex-wrap items-center justify-center gap-2.5 rounded-full border border-[var(--oa-line)] bg-[var(--oa-lift)] px-3.5 py-1.5 text-oa-meta text-[var(--oa-ink-2)] shadow-[var(--oa-shadow-float)]";

  return <div className={shellClass}>
    <div className="flex min-w-0 items-center gap-2">
      {error ? (
        <AlertCircle className="size-3.5 shrink-0 text-[var(--oa-danger)]" aria-hidden="true" />
      ) : state === "loading" ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin text-[var(--oa-gold)] motion-reduce:animate-none" aria-hidden="true" />
      ) : (
        <Volume2 className="size-3.5 shrink-0 text-[var(--oa-gold)]" aria-hidden="true" />
      )}
      <span role="status" className={error ? "text-[var(--oa-danger)]" : "text-[var(--oa-ink-1)]"}>
        {statusText}
      </span>
    </div>
    <div className="flex shrink-0 items-center gap-1.5">
      {state && state !== "loading" && <OaButton type="button" size="sm" variant="secondary"
        className="h-7 px-2.5"
        onClick={state === "playing" ? pause : () => void resume()}>
        {state === "playing"
          ? <><Pause className="size-3" aria-hidden="true" /><span>暂停朗读</span></>
          : <><Play className="size-3" aria-hidden="true" /><span>继续朗读</span></>}
      </OaButton>}
      <OaButton type="button" size="sm" variant="ghost" className="h-7 rounded-full px-2.5" onClick={stop}>
        {!error && <Square className="size-3" aria-hidden="true" />}
        <span>{error ? "关闭提示" : "停止朗读"}</span>
      </OaButton>
    </div>
  </div>;
}

export function SpeechPlayback({ sessionId, characterId = null, nodes, leafId, children, composer }: {
  sessionId: string | null; characterId?: string | null; nodes: readonly MessageNodeDto[]; leafId: string | null; children: ReactNode; composer: ReactNode;
}) {
  const player = useSpeech(sessionId);
  const { start, stop } = player;
  const active = useRef<{ id: string; content: string } | null>(null);
  const [offer, setOffer] = useState<string | null>(null);
  const lifetime = useMemo(() => ({ mounted: false }), [sessionId]);
  useLayoutEffect(() => {
    lifetime.mounted = true;
    return () => {
      lifetime.mounted = false;
      active.current = null;
      setOffer(null);
    };
  }, [lifetime]);

  const actions = useMemo<Actions>(() => ({
    characterId,
    read(node, range) {
      if (!sessionId || node.sessionId !== sessionId || !lifetime.mounted) return;
      setOffer(null);
      active.current = { id: node.id, content: node.content };
      void start({ kind: "message", nodeId: node.id, version: node.version, sessionId, range,
        confirmed: true, requestId: requestId() });
    },
    automatic(nodeId) {
      if (lifetime.mounted) setOffer(nodeId);
    },
  }), [characterId, sessionId, lifetime, start]);

  useLayoutEffect(() => {
    const target = active.current;
    if (target && !nodes.some(n => n.id === target.id && n.content === target.content)) {
      active.current = null;
      stop();
    }
    if (!sessionId || !offer || leafId !== offer) return;
    const node = nodes.find(n => n.id === offer);
    if (!node) return;
    setOffer(null);
    if (node.role !== "assistant" || node.version !== 1) return;
    active.current = { id: node.id, content: node.content };
    void start({ kind: "automatic", nodeId: node.id, sessionId });
  }, [nodes, sessionId, leafId, offer, start, stop]);

  return <Context.Provider value={actions}>
    {children}
    <PlaybackControls player={player} />
    {composer}
  </Context.Provider>;
}

function InlineVoiceEditor({
  characterId,
  onDone,
}: {
  characterId: string;
  onDone: () => void;
}) {
  const [draft, setDraft] = useState<SpeechPreferences | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const path = "/api/characters/" + encodeURIComponent(characterId) + "/speech";

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    void fetch(path, { signal })
      .then(readApiJson<SpeechPreferences>)
      .then(data => { if (!signal.aborted) setDraft(data); })
      .catch(() => { if (!signal.aborted) setError("读取音色失败"); });
    return () => controller.abort();
  }, [path]);

  async function save() {
    if (!draft || busy || !draft.voice.trim()) return;
    setBusy(true);
    setError("");
    const { version, ...values } = draft;
    try {
      const updated = await readApiJson<SpeechPreferences>(await fetch(path, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...values, voice: values.voice.trim(), expectedVersion: version }),
      }));
      setDraft(updated);
      onDone();
    } catch (err) {
      setError(err instanceof ApiHttpError ? err.message : "保存音色失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-2.5 space-y-2.5 rounded-[var(--oa-r-card)] bg-[var(--oa-field)] p-3">
      {error ? <p role="alert" className="text-oa-micro text-[var(--oa-danger)]">{error}</p> : null}
      {draft ? (
        <fieldset disabled={busy} className="space-y-2.5">
          <label className="block space-y-1">
            <span className="block text-oa-micro text-[var(--oa-ink-2)]">音色</span>
            <OaInput
              aria-label="当前朗读音色"
              maxLength={120}
              value={draft.voice}
              onChange={e => setDraft({ ...draft, voice: e.target.value })}
              placeholder="例如 FunAudioLLM/CosyVoice2-0.5B:claire"
              className="py-1.5 text-oa-meta"
            />
          </label>
          <label className="block space-y-1">
            <div className="flex items-center justify-between text-oa-micro">
              <span className="text-[var(--oa-ink-2)]">语速</span>
              <span className="font-mono tabular-nums text-[var(--oa-gold)]">{draft.speed.toFixed(2)}×</span>
            </div>
            <input
              aria-label="当前朗读语速"
              type="range"
              min="0.25"
              max="4"
              step="0.05"
              value={draft.speed}
              onChange={e => setDraft({ ...draft, speed: Number(e.target.value) })}
              className="block h-2 w-full cursor-pointer accent-[var(--oa-gold)]"
            />
          </label>
          <div className="flex items-center justify-end gap-1.5 pt-0.5">
            <OaButton type="button" size="sm" variant="ghost" className="h-7 px-2.5" onClick={onDone}>
              取消
            </OaButton>
            <OaButton type="button" size="sm" variant="primary" className="h-7 px-3" disabled={!draft.voice.trim()} onClick={() => void save()}>
              保存音色
            </OaButton>
          </div>
        </fieldset>
      ) : !error ? (
        <p className="text-oa-micro text-[var(--oa-ink-3)]">正在读取当前音色…</p>
      ) : null}
    </div>
  );
}

export function SpeechButton({ node }: { node: MessageNodeDto }) {
  const actions = useSpeechActions();
  const [open, setOpen] = useState(false);
  const [editingVoice, setEditingVoice] = useState(false);
  if (!actions) return null;
  const read = (range: SpeechRange) => {
    setOpen(false);
    setEditingVoice(false);
    actions.read(node, range);
  };
  return <Popover.Root open={open} onOpenChange={(next) => { setOpen(next); if (!next) setEditingVoice(false); }}>
    <Popover.Trigger aria-label="朗读消息" title="朗读消息"
      className="oa-touch-target inline-flex h-8 items-center rounded-[var(--oa-r-in)] px-2.5 text-[var(--oa-ink-3)] transition-[background-color,color] duration-[120ms] ease-[var(--motion-ease-default)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]">
      <Volume2 className="size-3.5" aria-hidden="true" />
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner sideOffset={6} className="z-[var(--oa-z-popover)]">
        <Popover.Popup aria-label="朗读范围" className="oa-menu-popup w-80 rounded-[var(--oa-r-panel)] border border-[var(--oa-line)] bg-[var(--oa-lift)] p-3.5 text-oa-meta text-[var(--oa-ink-2)] shadow-[var(--oa-shadow-float)]">
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <span className="text-oa-ctl font-medium text-[var(--oa-ink-1)]">选择朗读范围</span>
            {actions.characterId ? (
              <button
                type="button"
                onClick={() => setEditingVoice(v => !v)}
                className={`inline-flex items-center gap-1 rounded-[var(--oa-r-in)] px-2 py-0.5 text-oa-micro transition-colors duration-[120ms] ${
                  editingVoice
                    ? "bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
                    : "text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                }`}
              >
                <SlidersHorizontal className="size-3" aria-hidden="true" />
                <span>{editingVoice ? "收起音色" : "音色设置"}</span>
              </button>
            ) : (
              <span className="text-oa-micro text-[var(--oa-ink-3)]">本地缓存优先</span>
            )}
          </div>
          <div className="space-y-1.5">
            <button type="button" onClick={() => read("full")}
              className="group block w-full space-y-1 rounded-[var(--oa-r-card)] border border-transparent bg-[var(--oa-field)] px-3 py-2.5 text-left transition-[background-color,border-color,color] duration-[120ms] ease-[var(--motion-ease-default)] hover:border-[var(--oa-line)] hover:bg-[var(--oa-fill)]">
              <span className="flex items-center gap-1.5 text-oa-ctl font-medium text-[var(--oa-ink-1)]">
                <Volume2 className="size-3.5 shrink-0 text-[var(--oa-ink-3)] transition-colors duration-[120ms] group-hover:text-[var(--oa-gold)]" aria-hidden="true" />
                <span>朗读全文</span>
              </span>
              <span className="block text-oa-micro text-[var(--oa-ink-3)]">朗读完整正文，跳过思考过程与代码块</span>
            </button>
            <button type="button" onClick={() => read("dialogue")}
              className="group block w-full space-y-1 rounded-[var(--oa-r-card)] border border-transparent bg-[var(--oa-field)] px-3 py-2.5 text-left transition-[background-color,border-color,color] duration-[120ms] ease-[var(--motion-ease-default)] hover:border-[var(--oa-line)] hover:bg-[var(--oa-fill)]">
              <span className="flex items-center gap-1.5 text-oa-ctl font-medium text-[var(--oa-ink-1)]">
                <MessageSquareQuote className="size-3.5 shrink-0 text-[var(--oa-ink-3)] transition-colors duration-[120ms] group-hover:text-[var(--oa-gold)]" aria-hidden="true" />
                <span>仅朗读对白</span>
              </span>
              <span className="block text-oa-micro text-[var(--oa-ink-3)]">只提取成对引号内的角色台词</span>
            </button>
          </div>
          {editingVoice && actions.characterId ? (
            <InlineVoiceEditor
              characterId={actions.characterId}
              onDone={() => setEditingVoice(false)}
            />
          ) : null}
          <p className="mt-3 border-t border-[var(--oa-rule)] pt-2.5 text-oa-micro text-[var(--oa-ink-3)]">
            本地缓存优先；首次合成会发送所选文字至语音服务。
          </p>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}
