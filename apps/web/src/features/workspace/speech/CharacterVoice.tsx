import { requestId } from "./speechRequest.ts";
import { SPEECH_SAMPLE, type SpeechPreferences, type SpeechRange } from "@parallax/shared";
import { ChevronDown, Play, Volume2 } from "lucide-react";
import { useEffect, useState } from "react";
import { ApiHttpError, readApiJson } from "../../../lib/api.ts";
import { OaButton, OaInput, SegmentedControl } from "../shared/Primitives.tsx";
import { PlaybackControls } from "./SpeechPlayback.tsx";
import { useSpeech } from "./useSpeech.ts";

const RANGE_OPTIONS: ReadonlyArray<{ readonly value: SpeechRange; readonly label: string }> = [
  { value: "full", label: "全文" },
  { value: "dialogue", label: "仅对白" },
];

function VoiceEditor({ characterId }: { characterId: string }) {
  const [draft, setDraft] = useState<SpeechPreferences | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [revision, reload] = useState(0);
  const player = useSpeech(characterId);
  const path = "/api/characters/" + encodeURIComponent(characterId) + "/speech";

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void fetch(path, { signal }).then(readApiJson<SpeechPreferences>).then(data => {
      if (!signal.aborted) setDraft(data);
    }).catch(() => {
      if (!signal.aborted) setError("无法读取声音设置，请重试。");
    });
    return () => controller.abort();
  }, [path, revision]);

  function update(patch: Partial<SpeechPreferences>) {
    if (!draft) return;
    setSaved(false);
    setDraft({ ...draft, ...patch });
    if (patch.voice !== undefined || patch.speed !== undefined) player.stop();
  }

  async function save() {
    if (!draft || busy) return;
    setBusy(true);
    setError("");
    const { version, ...values } = draft;
    try {
      const result = await readApiJson<SpeechPreferences>(await fetch(path, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...values, expectedVersion: version }),
      }));
      setDraft(result);
      setSaved(true);
    } catch (err) {
      setError(err instanceof ApiHttpError ? err.message : "保存失败，请检查连接。");
    } finally {
      setBusy(false);
    }
  }

  return <div className="mt-3 space-y-4 rounded-[var(--oa-r-card)] bg-[var(--oa-field)] p-4 text-oa-meta text-[var(--oa-ink-2)]">
    {error && <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-danger-line)] bg-[var(--oa-danger-soft)] px-3 py-2 text-[var(--oa-danger)]">
      <span>{error}</span>
      <OaButton type="button" variant="ghost" size="sm" className="h-7 px-2.5 text-[var(--oa-danger)]" onClick={() => {
        setDraft(null); setError(""); reload(n => n + 1);
      }}>重新读取</OaButton>
    </div>}
    {draft ? <fieldset disabled={busy} className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block space-y-1.5">
          <span className="block text-oa-ctl text-[var(--oa-ink-1)]">音色</span>
          <OaInput aria-label="音色" maxLength={120} value={draft.voice}
            onChange={e => update({ voice: e.target.value })} placeholder="例如 alloy 或网关提供的音色标识" />
        </label>
        <label className="block space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-oa-ctl text-[var(--oa-ink-1)]">语速</span>
            <span className="font-mono text-oa-meta tabular-nums text-[var(--oa-gold)]">{draft.speed.toFixed(2)}×</span>
          </div>
          <div className="flex h-9 items-center">
            <input className="block h-2 w-full cursor-pointer accent-[var(--oa-gold)]" aria-label="语速" type="range"
              min="0.25" max="4" step="0.05" value={draft.speed} onChange={e => update({ speed: Number(e.target.value) })} />
          </div>
        </label>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--oa-r-card)] bg-[var(--oa-lift)] px-3.5 py-2.5">
        <label className="inline-flex cursor-pointer items-center gap-2.5 text-oa-ctl text-[var(--oa-ink-1)]">
          <input type="checkbox" className="size-4 cursor-pointer rounded accent-[var(--oa-gold)]"
            checked={draft.auto} onChange={e => update({ auto: e.target.checked })} />
          <span>自动朗读新回复</span>
        </label>
        <SegmentedControl
          ariaLabel="自动朗读范围"
          compact
          value={draft.range}
          options={RANGE_OPTIONS.map(opt => ({ ...opt, disabled: !draft.auto }))}
          onChange={range => update({ range })}
        />
      </div>

      <div className="space-y-1 rounded-[var(--oa-r-card)] bg-[var(--oa-fill-soft)] px-3.5 py-2.5 text-oa-micro">
        <p className="text-[var(--oa-ink-2)]">试听示例：{SPEECH_SAMPLE}</p>
        <p className="text-[var(--oa-ink-3)]">试听与自动朗读会将示例或回复正文发送至语音服务，可能产生费用；合成音频缓存在本机。</p>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2">
        <OaButton type="button" size="sm" variant="secondary" disabled={!draft.voice.trim() || !!player.state}
          onClick={() => void player.start({ kind: "preview", characterId, voice: draft.voice.trim(), speed: draft.speed,
            confirmed: true, requestId: requestId() })}>
          <Play className="size-3" aria-hidden="true" />
          <span>试听</span>
        </OaButton>
        <OaButton type="button" size="sm" variant="primary" disabled={!draft.voice.trim() || saved} onClick={() => void save()}>
          {saved ? "声音设置已保存" : "保存声音设置"}
        </OaButton>
      </div>
    </fieldset> : !error && <p className="py-1 text-[var(--oa-ink-3)]">正在读取声音设置…</p>}
    <PlaybackControls player={player} inline />
  </div>;
}

export function CharacterVoice({ characterId }: { characterId: string }) {
  const [open, setOpen] = useState(false);
  return <section className="border-t border-[var(--oa-rule)] pt-4">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
      className="flex w-full items-center justify-between rounded-[var(--oa-r-in)] py-1 text-left transition-[color] duration-[120ms] ease-[var(--motion-ease-default)] hover:text-[var(--oa-ink-1)]">
      <span className="inline-flex items-center gap-2 text-oa-body font-medium text-[var(--oa-ink-1)]">
        <Volume2 className="size-4 text-[var(--oa-gold)]" aria-hidden="true" />
        <span>角色声音</span>
      </span>
      <span className="inline-flex items-center gap-1.5 text-oa-meta text-[var(--oa-ink-3)]">
        <span>{open ? "收起" : "音色、语速与自动朗读"}</span>
        <ChevronDown className={`size-4 transition-transform duration-[140ms] ease-[var(--motion-ease-default)] ${open ? "rotate-180" : ""}`} aria-hidden="true" />
      </span>
    </button>
    {open && <VoiceEditor key={characterId} characterId={characterId} />}
  </section>;
}
