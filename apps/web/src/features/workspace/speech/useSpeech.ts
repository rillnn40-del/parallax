import type { StartSpeech } from "@parallax/shared";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { ApiHttpError } from "../../../lib/api.ts";
import { requestAudio } from "./speechRequest.ts";

type Playback = "loading" | "playing" | "paused" | "blocked";
type Run = { controller: AbortController; audio?: HTMLAudioElement; url?: string };

function dispose(run: Run) {
  run.controller.abort();
  if (run.audio) {
    run.audio.onended = run.audio.onerror = null;
    run.audio.pause();
    run.audio.removeAttribute("src");
    run.audio.load();
  }
  if (run.url) URL.revokeObjectURL(run.url);
}

export function useSpeech(scope: string | null) {
  const active = useRef<Run | null>(null);
  const [state, setState] = useState<Playback | null>(null);
  const [error, setError] = useState("");
  const stop = useCallback(() => {
    const run = active.current;
    active.current = null;
    if (run) dispose(run);
    setState(null);
    setError("");
  }, []);

  useLayoutEffect(() => {
    window.addEventListener("pagehide", stop);
    return () => {
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, [scope, stop]);

  const fail = useCallback((run: Run, message: string) => {
    if (active.current !== run) return;
    stop();
    setError(message);
  }, [stop]);

  const resume = useCallback(async () => {
    const run = active.current;
    if (!run?.audio) return;
    try {
      await run.audio.play();
      if (active.current === run) setState("playing");
    } catch (err) {
      if (active.current !== run) return;
      if (err instanceof DOMException && err.name === "NotAllowedError") setState("blocked");
      else fail(run, "无法播放此音频，请检查浏览器支持的音频格式。");
    }
  }, [fail]);

  const start = useCallback(async (input: StartSpeech) => {
    stop();
    const run: Run = { controller: new AbortController() };
    active.current = run;
    setState("loading");
    try {
      const result = await requestAudio(input, run.controller.signal);
      if (active.current !== run) return;
      if (!result.blob) return fail(run, result.error);
      run.url = URL.createObjectURL(result.blob);
      run.audio = new Audio(run.url);
      run.audio.onended = () => { if (active.current === run) stop(); };
      run.audio.onerror = () => fail(run, "音频损坏或浏览器不支持此格式，请检查语音服务。");
      await resume();
    } catch (err) {
      fail(run, err instanceof ApiHttpError ? err.message : "语音服务连接中断，可能已收费，请核对后再试。");
    }
  }, [fail, resume, stop]);

  function pause() {
    active.current?.audio?.pause();
    setState("paused");
  }
  return { state, error, start, stop, pause, resume };
}
