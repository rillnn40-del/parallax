import { defaultSpeech } from "@parallax/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CharacterVoice } from "../speech/CharacterVoice.tsx";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("角色朗读独立保存，试听只提交音色和语速，失败不打开自动朗读", async () => {
  const api = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") return Response.json({ error: { code: "SPEECH_NOT_CONFIGURED", message: "请先绑定语音服务" } }, { status: 400 });
    return Response.json(init?.method === "PUT" ? { ...defaultSpeech, voice: "huihui", speed: 1.5, auto: true, version: 1 } : defaultSpeech);
  });
  vi.stubGlobal("fetch", api);
  render(<CharacterVoice characterId="char_1" />);
  fireEvent.click(screen.getByText("角色声音"));
  fireEvent.change(await screen.findByLabelText("音色"), { target: { value: "huihui" } });
  fireEvent.change(screen.getByLabelText("语速"), { target: { value: "1.5" } });
  fireEvent.click(screen.getByText("试听"));
  await screen.findByText("请先绑定语音服务");
  const automatic = screen.getByLabelText("自动朗读新回复");
  expect((automatic as HTMLInputElement).checked).toBe(false);
  expect(JSON.parse(String(api.mock.calls[1]?.[1]?.body))).toEqual({ kind: "preview", voice: "huihui", speed: 1.5,
    characterId: "char_1", confirmed: true, requestId: expect.any(String) });
  fireEvent.click(automatic);
  fireEvent.click(screen.getByText("保存声音设置"));
  await waitFor(() => expect(api.mock.calls[2]?.[0]).toBe("/api/characters/char_1/speech"));
  expect(JSON.parse(String(api.mock.calls[2]?.[1]?.body))).toEqual({ voice: "huihui", speed: 1.5,
    auto: true, range: "full", expectedVersion: 0 });
});
