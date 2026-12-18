import type {
  CharacterDto,
  MemoryItemDto,
  MessageNodeDto,
  SessionDetailDto,
  UserPersonaDto,
} from "@parallax/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatStage, type ChatStageProps } from "../chat/ChatStage.tsx";
import { ComposerDock } from "../chat/ComposerDock.tsx";
import { EmptyChatStage } from "../chat/EmptyChatStage.tsx";
import type { SessionStreamEntry } from "../hooks/useSessionStreamMap.ts";
import { ActionTooltipProvider } from "../shared/ActionTooltip.tsx";
import { AppToastProvider } from "../shared/AppToastProvider.tsx";

const NOW = 1_760_000_000_000;

const CHAR: CharacterDto = {
  id: "char_1",
  name: "林暮零",
  description: "守望雾港天文台的观测员",
  personality: "",
  scenario: "",
  firstMes: "「欢迎回来。」",
  alternateGreetings: ["「今晚的星图偏了一度。」"],
  mesExample: "",
  creatorNotes: "",
  systemPrompt: "",
  postHistoryInstructions: "",
  tags: [],
  creator: "",
  characterVersion: "1.0",
  specVersion: "v3",
  hasAvatar: false,
  avatarUrl: null,
  embeddedBookEntryCount: 0,
  embeddedBook: null,
  version: 1,
  createdAtMs: NOW,
  updatedAtMs: NOW,
};

const PERSONA: UserPersonaDto = {
  id: "per_1",
  name: "旅人",
  description: "",
  isDefault: true,
  version: 1,
  createdAtMs: NOW,
  updatedAtMs: NOW,
};

function makeNode(overrides: Partial<MessageNodeDto>): MessageNodeDto {
  return {
    id: "n_1",
    sessionId: "s_1",
    parentId: null,
    role: "assistant",
    content: "她推开窗，「海风真冷。」",
    siblingIndex: 0,
    siblingCount: 1,
    siblingIds: ["n_1"],
    greetingIndex: null,
    starred: false,
    metadata: {},
    episodeSummary: null,
    memoryExtractedAt: null,
    version: 1,
    createdAtMs: NOW - 10_000,
    updatedAtMs: NOW - 10_000,
    ...overrides,
  };
}

function makeMemory(overrides: Partial<MemoryItemDto>): MemoryItemDto {
  return {
    id: "m_1",
    sessionId: "s_1",
    characterId: "char_1",
    sourceNodeId: "n_1",
    isGlobal: false,
    category: "fact",
    content: "钥匙藏在钟楼砖缝里",
    salience: 0.8,
    epistemicType: "fact",
    holders: ["*"],
    isLoopCarryover: false,
    embeddingModel: null,
    embeddingDim: null,
    version: 1,
    createdAtMs: NOW,
    updatedAtMs: NOW,
    ...overrides,
  };
}

function renderChatStage(overrides: Partial<ChatStageProps> = {}) {
  const defaultDetail: SessionDetailDto = {
    session: {
      id: "s_1",
      characterId: "char_1",
      personaId: "per_1",
      title: "观星台雨夜",
      activeLeafId: "n_1",
      samplingParams: { executionMode: "singularity" },
      loopCount: 0,
      messageCount: 1,
      version: 1,
      createdAtMs: NOW,
      updatedAtMs: NOW,
    },
    ancestry: [makeNode({})],
    activeWorldSnapshot: {
      worldTick: "午夜",
      tension: 0.68,
      chekhovGuns: [],
      prewarmedBrief: null,
      updatedAtMs: NOW,
    },
    sleepPending: false,
    serverNowMs: NOW,
  };

  const props: ChatStageProps = {
    sessionId: "s_1",
    sessionDetail: defaultDetail,
    isInitialLoading: false,
    isError: false,
    onRetryLoad: vi.fn(),
    character: CHAR,
    persona: PERSONA,
    hasConnectedProvider: true,
    memories: [],
    pendingExtractionCount: 0,
    serverOffsetMs: 0,
    streamEntry: null,
    isAssistStreaming: false,
    showMarginNotes: true,
    onToggleMarginNotes: vi.fn(),
    flashNodeId: null,
    onOpenContext: vi.fn(),
    onOpenPersonaPicker: vi.fn(),
    onSendTurn: vi.fn(async () => ({ ok: true })),
    onStopTurn: vi.fn(),
    onStartAssist: vi.fn(async () => ({ ok: true, text: "" })),
    onStopAssist: vi.fn(),
    onSwipeNode: vi.fn(),
    onContinueNode: vi.fn(),
    onEditNode: vi.fn(async () => true),
    onToggleStar: vi.fn(),
    onSelectBranch: vi.fn(),
    onSwitchGreeting: vi.fn(),
    onForkFromNode: vi.fn(),
    onLoopForkFromNode: vi.fn(async () => true),
    onDeleteSubtree: vi.fn(async () => true),
    onDismissAborted: vi.fn(),
    ...overrides,
  };

  return {
    props,
    ...render(
      <AppToastProvider>
        <ActionTooltipProvider>
          <ChatStage {...props} />
        </ActionTooltipProvider>
      </AppToastProvider>,
    ),
  };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("消息朗读", () => {
  function player() {
    const audio = { pause: vi.fn(), play: vi.fn(async () => {}), removeAttribute: vi.fn(), load: vi.fn() };
    vi.stubGlobal("Audio", class { constructor() { return audio; } });
    const revoke = vi.fn();
    vi.stubGlobal("URL", class extends URL {
      static override createObjectURL = () => "blob:test";
      static override revokeObjectURL = revoke;
    });
    const api = vi.fn(async (_url: string, init?: RequestInit) => init?.method === "POST"
      ? Response.json({ id: "audio1", status: "succeeded", cached: true })
      : new Response("wav", { headers: { "content-type": "audio/wav" } }));
    vi.stubGlobal("fetch", api);
    return { api, audio, revoke };
  }

  it("仅主动朗读时请求合成，暂停和继续不重复请求，版本变化释放资源", async () => {
    const { api, audio, revoke } = player();
    const { props, rerender } = renderChatStage();
    expect(api).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("朗读消息"));
    fireEvent.click(await screen.findByText("仅朗读对白"));
    fireEvent.click(await screen.findByText("暂停朗读"));
    expect(audio.pause).toHaveBeenCalled();
    fireEvent.click(screen.getByText("继续朗读"));
    await waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2));
    expect(JSON.parse(String(api.mock.calls[0]?.[1]?.body))).toMatchObject({ nodeId: "n_1", range: "dialogue", version: 1 });
    expect(api).toHaveBeenCalledTimes(2);
    rerender(<AppToastProvider><ActionTooltipProvider><ChatStage {...props}
      sessionDetail={{ ...props.sessionDetail!, ancestry: [makeNode({ version: 2, starred: true })] }} />
    </ActionTooltipProvider></AppToastProvider>);
    expect(revoke).not.toHaveBeenCalled();
    expect(audio.removeAttribute).not.toHaveBeenCalled();
    rerender(<AppToastProvider><ActionTooltipProvider><ChatStage {...props}
      sessionDetail={{ ...props.sessionDetail!, ancestry: [makeNode({ version: 3, content: "改写后的台词" })] }} />
    </ActionTooltipProvider></AppToastProvider>);
    expect(revoke).toHaveBeenCalledWith("blob:test");
    expect(audio.removeAttribute).toHaveBeenCalledWith("src");
  });

  it("新回复授权后自动朗读，浏览器限制自动播放时保留原音频", async () => {
    const { api, audio, revoke } = player();
    audio.play.mockRejectedValueOnce(new DOMException("blocked", "NotAllowedError"));
    renderChatStage({ onSendTurn: async () => ({ ok: true, autoSpeechNodeId: "n_1" }) });
    fireEvent.change(screen.getByTestId("composer-textarea"), { target: { value: "你好" } });
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    fireEvent.click(await screen.findByText("继续朗读"));
    fireEvent.click(await screen.findByText("停止朗读"));
    expect(revoke).toHaveBeenCalledOnce();
    expect(api).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(api.mock.calls[0]?.[1]?.body))).toEqual({ kind: "automatic", nodeId: "n_1", sessionId: "s_1" });
  });

  it("朗读完成后原消息的引用仍可打开，局域网环境无 randomUUID 时也能请求", async () => {
    const { api } = player();
    vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    const { props, unmount } = renderChatStage();
    unmount();
    const id = "img_" + "c".repeat(32);
    renderChatStage({ sessionDetail: { ...props.sessionDetail!, ancestry: [
      makeNode({ id: "photo", role: "user", content: "", attachments: [
        { id, mime: "image/png", kind: "image", width: 32, height: 24, bytes: 60 },
      ] }),
      makeNode({ parentId: "photo", content: "海边 [[image:1]]", metadata: { imageSources: [{ id, nodeId: "photo" }] } }),
    ] } });
    fireEvent.click(screen.getByLabelText("朗读消息"));
    fireEvent.click(await screen.findByText("朗读全文"));
    fireEvent.click(await screen.findByText("停止朗读"));
    expect(api).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByLabelText("查看引用图片 1"));
    expect((await screen.findByTestId("doc-image-zoom-overlay")).querySelector("img")?.src).toContain(id);
  });

  it("离开会话时取消仍在合成的朗读任务", async () => {
    const { api } = player();
    api.mockResolvedValueOnce(Response.json({ id: "pending", status: "running", cached: false }));
    const { unmount } = renderChatStage();
    fireEvent.click(screen.getByLabelText("朗读消息"));
    fireEvent.click(await screen.findByText("朗读全文"));
    await screen.findByText("停止朗读");
    unmount();
    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/media/jobs/speech/pending?sessionId=s_1",
      expect.objectContaining({ method: "DELETE" })));
  });

  it("弹窗内按需打开音色设置并保存（默认打开弹窗不额外发请求）", async () => {
    const api = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        return Response.json({ voice: "FunAudioLLM/CosyVoice2-0.5B:anna", speed: 1.2, auto: false, range: "full", version: 1 });
      }
      return Response.json({ voice: "FunAudioLLM/CosyVoice2-0.5B:claire", speed: 1, auto: false, range: "full", version: 0 });
    });
    vi.stubGlobal("fetch", api);
    renderChatStage();
    fireEvent.click(screen.getByLabelText("朗读消息"));
    await screen.findByText("音色设置");
    expect(api).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("音色设置"));
    const voiceInput = await screen.findByLabelText("当前朗读音色");
    expect((voiceInput as HTMLInputElement).value).toBe("FunAudioLLM/CosyVoice2-0.5B:claire");
    fireEvent.change(voiceInput, { target: { value: "FunAudioLLM/CosyVoice2-0.5B:anna" } });
    fireEvent.click(screen.getByText("保存音色"));
    await waitFor(() => expect(api).toHaveBeenCalledWith(
      "/api/characters/char_1/speech",
      expect.objectContaining({ method: "PUT" }),
    ));
    expect(JSON.parse(String(api.mock.calls[1]?.[1]?.body))).toMatchObject({
      voice: "FunAudioLLM/CosyVoice2-0.5B:anna", expectedVersion: 0,
    });
  });
});

describe("ChatStage hero view contracts", () => {
  it("retries a dropped image without losing a text draft or sending failed uploads", async () => {
    const api = vi.fn().mockResolvedValueOnce(Response.json({ error: { code: "IMAGE_INVALID", message: "bad" } }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ id: "img_" + "1".repeat(32), kind: "image", mime: "image/jpeg",
        width: 12, height: 10, bytes: 120 }));
    vi.stubGlobal("fetch", api);
    const { props } = renderChatStage({ chatSupportsImages: true });
    fireEvent.change(screen.getByTestId("composer-textarea"), { target: { value: "看看这张图" } });
    fireEvent.drop(screen.getByTestId("composer-dock"), { dataTransfer: {
      files: [new File(["x"], "1.jpg", { type: "image/jpeg" })],
    } });
    const retry = await screen.findByText("重试");
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    expect(props.onSendTurn).not.toHaveBeenCalled();
    fireEvent.click(retry);
    await screen.findByAltText("待发送图片 1");
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    await waitFor(() => expect(props.onSendTurn).toHaveBeenCalledWith("看看这张图", "", undefined, ["img_" + "1".repeat(32)]));
  });

  it("keeps a pending image on its original branch and displays a text-only model warning", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "img_" + "e".repeat(32),
      kind: "image", mime: "image/png", bytes: 90, width: 8, height: 8 })));
    const { props, rerender } = renderChatStage({ chatSupportsImages: true });
    fireEvent.change(screen.getByLabelText("选择本地附件"), { target: {
      files: [new File(["x"], "a.png", { type: "image/png" })],
    } });
    await screen.findByAltText("待发送图片 1");
    const switchLeaf = (leaf: string) => rerender(
      <AppToastProvider><ActionTooltipProvider><ChatStage {...props} sessionDetail={{
        ...props.sessionDetail!, session: { ...props.sessionDetail!.session, activeLeafId: leaf },
      }} /></ActionTooltipProvider></AppToastProvider>);
    switchLeaf("other");
    expect(screen.queryByAltText("待发送图片 1")).toBeNull();
    switchLeaf("n_1");
    await screen.findByAltText("待发送图片 1");
    fireEvent.click(screen.getByLabelText("移除图片 1"));
  });

  it("orders image-only messages and restores rolled-back attachments in their own session", async () => {
    let seq = 0;
    const fetchImage = vi.fn(async () => Response.json({ id: "img_" + String(++seq).padStart(32, "0"),
      kind: "image", width: 32, height: 24, mime: "image/png", bytes: 60 }, { status: 201 }));
    vi.stubGlobal("fetch", fetchImage);
    const send = vi.fn(async () => ({ ok: true, aborted: true, rolledBack: true }));
    const { props, rerender } = renderChatStage({ sessionId: "image-test", chatSupportsImages: true, onSendTurn: send });
    const file = new File(["content"], "sample.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("选择本地附件"), { target: { files: [file] } });
    fireEvent.paste(screen.getByTestId("composer-textarea"), { clipboardData: { files: [file] } });
    await waitFor(() => expect(screen.getAllByRole("img", { name: /待发送图片/ })).toHaveLength(2));
    fireEvent.click(screen.getByLabelText("前移图片 2"));
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    await waitFor(() => expect(send).toHaveBeenCalledWith("", "", undefined,
      [2, 1].map(n => "img_" + String(n).padStart(32, "0"))));
    const switchTo = (sessionId: string, vision: boolean) => rerender(
      <AppToastProvider><ActionTooltipProvider><ChatStage {...props} sessionId={sessionId}
        chatSupportsImages={vision} /></ActionTooltipProvider></AppToastProvider>);
    switchTo("different", true);
    expect(screen.queryByAltText(/待发送图片/)).toBeNull();
    switchTo("image-test", false);
    expect(await screen.findByText(/切换.*视觉模型/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    expect(send).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByLabelText("移除图片 1"));
    fireEvent.click(screen.getByLabelText("移除图片 1"));
  });

  it("opens only the image actually bound to an assistant reference", async () => {
    const { props, unmount } = renderChatStage();
    unmount();
    const id = "img_" + "a".repeat(32);
    renderChatStage({ sessionDetail: { ...props.sessionDetail!, ancestry: [
      makeNode({ id: "photo", role: "user", content: "", attachments: [
        { id, mime: "image/png", kind: "image", width: 32, height: 24, bytes: 60 },
      ] }),
      makeNode({ parentId: "photo", content: "左边 [[image:1]] 和 [[image:2]]", metadata: { imageSources: [{ id, nodeId: "photo" }] } }),
    ] } });
    expect(screen.getByAltText("消息图片 1").getAttribute("src")).toContain(id);
    expect(screen.queryByLabelText("查看引用图片 2")).toBeNull();
    fireEvent.click(await screen.findByLabelText("查看引用图片 1"));
    const overlay = await screen.findByTestId("doc-image-zoom-overlay");
    expect(screen.queryByTestId("doc-image-zoom-in")).toBeNull();
    const zoomedImg = overlay.querySelector("img");
    expect(zoomedImg?.src).toContain(id);
    fireEvent.click(zoomedImg!);
    expect(screen.getByTestId("doc-image-zoom-overlay")).toBeTruthy();
    fireEvent.click(screen.getByTestId("doc-image-zoom-backdrop"));
    await waitFor(() => expect(screen.queryByTestId("doc-image-zoom-overlay")).toBeNull());
  });

  it("renders optimistic user images immediately while streaming without a placeholder label", () => {
    const id = "img_" + "b".repeat(32);
    renderChatStage({
      streamEntry: {
        sessionId: "s_1",
        kind: "turn",
        status: "streaming",
        turnId: "t_img",
        userNodeId: null,
        assistantNodeId: null,
        targetNodeId: null,
        optimisticUserText: null,
        optimisticUserAttachments: [
          { id, mime: "image/png", kind: "image", width: 320, height: 180, bytes: 2048 },
        ],
        thinking: "",
        content: "",
        sceneBrief: null,
        usedPrewarmedBrief: false,
        activeToolLabel: null,
        startedAtMs: 1_700_000_000_000,
      },
    });
    const optimisticRow = screen.getByTestId("optimistic-user-row");
    const img = optimisticRow.querySelector<HTMLImageElement>('img[alt="消息图片 1"]');
    expect(img?.getAttribute("src")).toContain(id);
    expect(optimisticRow.textContent).not.toContain("图片消息");
  });

  it("keeps stale rows visible but blocks actions during a session switch", () => {
    const { props } = renderChatStage({ sessionId: "s_2" });
    const row = screen.getByTestId("turn-row-n_1");
    expect(row.textContent).toContain("海风真冷");
    fireEvent.click(screen.getByRole("button", { name: "星标" }));
    fireEvent.click(screen.getByRole("button", { name: "重掷" }));
    expect(props.onToggleStar).not.toHaveBeenCalled();
    expect(props.onSwipeNode).not.toHaveBeenCalled();
    expect(row.closest("[inert]")).toBeTruthy();
  });

  it.each([
    ["从此轮轮回", "loop-fork-dialog"],
    ["删除此轮及后续", "delete-subtree-dialog"],
  ] as const)("clears %s when the active session changes", async (action, id) => {
    const { props, rerender } = renderChatStage();
    fireEvent.click(screen.getByRole("button", { name: "更多消息操作" }));
    fireEvent.click(await screen.findByText(action));
    await screen.findByTestId(id);
    const changeSession = (sessionId: string) => rerender(
      <AppToastProvider><ActionTooltipProvider>
        <ChatStage {...props} sessionId={sessionId} />
      </ActionTooltipProvider></AppToastProvider>,
    );
    changeSession("s_2");
    changeSession("s_1");
    await waitFor(() => expect(screen.queryByTestId(id)).toBeNull());
  });

  it("shows only the active reply's latest generation and identifies local estimates", async () => {
    const { props, unmount } = renderChatStage();
    unmount();
    const sessionDetail: SessionDetailDto = { ...props.sessionDetail!, latestUsage: { n_1: {
      turnId: "t", providerId: "p", modelId: "atlas", status: "aborted", mode: "turn",
      input: 120, output: 13, reasoning: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 133,
      estimatedTokens: 133, source: "estimated", steps: 1, createdAtMs: NOW,
    } } };
    renderChatStage({ sessionDetail });
    fireEvent.click(screen.getByRole("button", { name: /↑ ≈120 · ↓ ≈13/ }));
    expect((await screen.findByText(/本地估算：服务商未返回用量/)).textContent).toContain("已中止");
    expect(screen.getByText("≈2")).toBeTruthy();
    cleanup();
    renderChatStage({ sessionDetail, sessionId: "s_2" });
    expect(screen.queryByTitle("查看本次生成用量")).toBeNull();
  });

  it("only offers continuation for the current session's active terminal assistant reply", () => {
    const { props, unmount } = renderChatStage();
    fireEvent.click(screen.getByRole("button", { name: "续写" }));
    expect(props.onContinueNode).toHaveBeenCalledWith("n_1", "");
    unmount();
    const detail = props.sessionDetail!;
    renderChatStage({ sessionDetail: { ...detail, activeLeafHasChildren: true } });
    expect(screen.queryByRole("button", { name: "续写" })).toBeNull();
    cleanup();
    renderChatStage({ sessionId: "s_2", sessionDetail: detail });
    expect(screen.queryByRole("button", { name: "续写" })).toBeNull();
  });

  it("retires dead tension and executionMode toggle, adds fixed-width retrieval arm pill, and keeps margin notes unlocked on classic sessions", async () => {
    const onChangeToolRetrievalArm = vi.fn();
    renderChatStage({
      onChangeToolRetrievalArm,
      sessionDetail: {
        session: {
          id: "s_classic",
          characterId: CHAR.id,
          personaId: PERSONA.id,
          title: "经典存档",
          activeLeafId: null,
          samplingParams: { executionMode: "classic" },
          loopCount: 0,
          messageCount: 0,
          version: 1,
          createdAtMs: NOW,
          updatedAtMs: NOW,
        },
        ancestry: [],
        activeWorldSnapshot: null,
        sleepPending: false,
        serverNowMs: NOW,
      },
    });
    expect(screen.queryByTestId("chat-tension-btn")).toBeNull();
    expect(screen.queryByTestId("mode-classic-tab")).toBeNull();
    expect(screen.queryByTestId("mode-live-tab")).toBeNull();

    const marginBtn = screen.getByTestId("chat-margin-notes-toggle");
    expect(marginBtn.getAttribute("aria-disabled")).not.toBe("true");

    const retrievalPill = screen.getByTestId("chat-retrieval-pill");
    expect(retrievalPill.textContent).toContain("默认检索");
    fireEvent.click(retrievalPill);
    fireEvent.click(await screen.findByTestId("retrieval-option-catalog_plus_search"));
    expect(onChangeToolRetrievalArm).toHaveBeenCalledWith("catalog_plus_search");
  });

  it("expands 1 margin note directly and collapses >=2 notes to top salience + expandable toggle", () => {
    const mLow = makeMemory({ id: "m_low", content: "低权重记忆", salience: 0.3 });
    const mHigh = makeMemory({
      id: "m_high",
      content: "最高权重记忆",
      salience: 0.95,
      epistemicType: "belief",
      holders: ["char"],
    });
    const mMid = makeMemory({ id: "m_mid", content: "中权重记忆", salience: 0.6 });

    const { rerender, props } = renderChatStage({ memories: [mLow] });
    expect(screen.getByTestId("margin-note-m_low")).toBeTruthy();
    expect(screen.queryByTestId("expand-margin-notes-n_1")).toBeNull();

    rerender(
      <AppToastProvider>
        <ActionTooltipProvider>
          <ChatStage {...props} memories={[mLow, mHigh, mMid]} />
        </ActionTooltipProvider>
      </AppToastProvider>,
    );

    expect(screen.getByTestId("margin-note-m_high")).toBeTruthy();
    expect(screen.queryByTestId("margin-note-m_mid")).toBeNull();
    const toggle = screen.getByTestId("expand-margin-notes-n_1");
    expect(toggle.textContent).toContain("+ 另有 2 条视差记忆 ▸");

    fireEvent.click(toggle);
    expect(screen.getByTestId("margin-note-m_mid")).toBeTruthy();
    expect(screen.getByTestId("margin-note-m_low")).toBeTruthy();
  });

  it("collapses >=2 abandoned sibling branches into a single menu trigger", () => {
    renderChatStage({
      sessionDetail: {
        session: {
          id: "s_1",
          characterId: "char_1",
          personaId: "per_1",
          title: "分叉测试",
          activeLeafId: "n_2",
          samplingParams: { executionMode: "classic" },
          loopCount: 0,
          messageCount: 2,
          version: 1,
          createdAtMs: NOW,
          updatedAtMs: NOW,
        },
        ancestry: [
          makeNode({
            id: "n_1",
            siblingIndex: 0,
            siblingCount: 2,
            siblingIds: ["n_1", "n_1b"],
          }),
          makeNode({
            id: "n_2",
            parentId: "n_1",
            siblingIndex: 0,
            siblingCount: 4,
            siblingIds: ["n_2", "n_2b", "n_2c", "n_2d"],
          }),
        ],
        activeWorldSnapshot: null,
        sleepPending: false,
        serverNowMs: NOW,
      },
    });

    expect(screen.getByTestId("single-sibling-fork-n_1")).toBeTruthy();
    const collapsed = screen.getByTestId("collapsed-siblings-n_2");
    expect(collapsed.textContent).toContain("另有 3 条已放弃分支");
  });

  it("wraps/inserts three-voice symbols in ComposerDock and keeps active gold dot on collapsed director note", () => {
    renderChatStage();
    const textarea = screen.getByTestId(
      "composer-textarea",
    ) as HTMLTextAreaElement;

    // Empty insert places pair 「」.
    fireEvent.click(screen.getByTestId("voice-chip-dialogue"));
    expect(textarea.value).toBe("「」");

    // Selection wrap encloses highlighted span.
    fireEvent.change(textarea, { target: { value: "她抬头望向钟楼" } });
    textarea.setSelectionRange(1, 3);
    fireEvent.click(screen.getByTestId("voice-chip-action"));
    expect(textarea.value).toBe("她*抬头*望向钟楼");

    // Director note retains gold dot when collapsed with text.
    fireEvent.click(screen.getByTestId("director-toggle-btn"));
    fireEvent.change(screen.getByTestId("director-note-input"), {
      target: { value: "放慢节奏" },
    });
    fireEvent.click(screen.getByTestId("director-toggle-btn"));
    expect(screen.queryByTestId("director-note-input")).toBeNull();
    expect(screen.getByTestId("director-active-dot")).toBeTruthy();
  });

  it("pauses auto-follow on wheel up and surfaces ↓ 回到底部 pill", () => {
    renderChatStage();
    const scrollEl = screen.getByTestId("chat-scroll-container");
    expect(screen.queryByTestId("scroll-to-bottom-pill")).toBeNull();

    fireEvent.wheel(scrollEl, { deltaY: -120 });
    const pill = screen.getByTestId("scroll-to-bottom-pill");
    expect(pill.textContent).toContain("回到底部");

    fireEvent.click(pill);
    expect(screen.queryByTestId("scroll-to-bottom-pill")).toBeNull();
  });

  it("retains partial prose marked '· 已中止' for aborted streams and persisted aborted nodes", () => {
    const abortedOverlay: SessionStreamEntry = {
      sessionId: "s_1",
      kind: "turn",
      status: "aborted",
      turnId: "t_1",
      userNodeId: null,
      assistantNodeId: "n_pending",
      targetNodeId: null,
      optimisticUserText: "你在等谁？",
      thinking: "",
      content: "她刚想开口，窗外忽然",
      sceneBrief: null,
      usedPrewarmedBrief: false,
      activeToolLabel: null,
      startedAtMs: NOW,
    };

    renderChatStage({ streamEntry: abortedOverlay });
    expect(screen.getByTestId("aborted-stream-row")).toBeTruthy();
    expect(screen.getByTestId("stream-aborted-label").textContent).toContain(
      "· 已中止",
    );
    expect(screen.getByText("她刚想开口，窗外忽然")).toBeTruthy();
  });

  it("renders DiagnosticEmptyCard for finishReason='length' empty prose with context & swipe actions", () => {
    const onOpenContext = vi.fn();
    const onSwipeNode = vi.fn();
    renderChatStage({
      onOpenContext,
      onSwipeNode,
      sessionDetail: {
        session: {
          id: "s_1",
          characterId: "char_1",
          personaId: "per_1",
          title: "诊断测试",
          activeLeafId: "n_empty",
          samplingParams: { executionMode: "singularity" },
          loopCount: 0,
          messageCount: 1,
          version: 1,
          createdAtMs: NOW,
          updatedAtMs: NOW,
        },
        ancestry: [
          makeNode({
            id: "n_empty",
            content: "",
            metadata: {
              finishReason: "length",
              emptyReason: "reasoning_exhausted",
              thinking: "内部推演耗尽了输出配额",
            },
          }),
        ],
        activeWorldSnapshot: null,
        sleepPending: false,
        serverNowMs: NOW,
      },
    });

    const card = screen.getByTestId("diagnostic-empty-card");
    expect(card.textContent).toContain("输出上限");
    fireEvent.click(screen.getByRole("button", { name: "展开思考过程" }));
    expect(screen.getByText("内部推演耗尽了输出配额")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "打开参数调高上限" }));
    expect(onOpenContext).toHaveBeenCalledTimes(1);

    const retryButtons = screen.getAllByRole("button", { name: "重掷" });
    fireEvent.click(retryButtons[0]!);
    expect(onSwipeNode).toHaveBeenCalledWith("n_empty", "");
  });

  it("renders two-step cold-start onboarding when provider or character is missing", () => {
    const onOpenProviders = vi.fn();
    const onOpenCharacters = vi.fn();
    render(
      <ActionTooltipProvider>
        <EmptyChatStage
          mode="cold-start"
          characters={[]}
          personas={[]}
          hasConnectedProvider={false}
          onCreateSession={vi.fn(async () => undefined)}
          onOpenProviders={onOpenProviders}
          onOpenCharacters={onOpenCharacters}
        />
      </ActionTooltipProvider>,
    );

    expect(screen.getByTestId("cold-start-stage")).toBeTruthy();
    fireEvent.click(screen.getByTestId("cold-start-providers-btn"));
    expect(onOpenProviders).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("cold-start-characters-btn"));
    expect(onOpenCharacters).toHaveBeenCalledTimes(1);

    const disabledStart = screen.getByTestId("cold-start-disabled-send");
    expect(disabledStart.getAttribute("aria-disabled")).toBe("true");
    expect(disabledStart.getAttribute("aria-description")).toContain(
      "模型端点",
    );
  });

  it("renders legacy metadata.sceneBrief read-only and uses [自动|深查] mode labels on new-chat stage", () => {
    renderChatStage({
      sessionId: "s_legacy",
      sessionDetail: {
        session: {
          id: "s_legacy",
          characterId: "char_1",
          personaId: "per_1",
          title: "历史会话",
          activeLeafId: "n_legacy",
          samplingParams: { executionMode: "singularity" },
          loopCount: 0,
          messageCount: 1,
          version: 1,
          createdAtMs: NOW,
          updatedAtMs: NOW,
        },
        ancestry: [
          makeNode({
            id: "n_legacy",
            sessionId: "s_legacy",
            content: "旧灯塔的钟声沉沉响起。",
            metadata: {
              sceneBrief: "历史只读简报：海雾刚漫上防波堤。",
              usedPrewarmedBrief: true,
            },
          }),
        ],
        activeWorldSnapshot: null,
        sleepPending: false,
        serverNowMs: NOW,
      },
    });

    const trigger = screen.getByRole("button", { name: /幕后推演/ });
    fireEvent.click(trigger);
    expect(screen.getByText("历史只读简报：海雾刚漫上防波堤。")).toBeTruthy();

    cleanup();
    render(
      <ActionTooltipProvider>
        <EmptyChatStage
          mode="new-chat"
          characters={[CHAR]}
          personas={[PERSONA]}
          hasConnectedProvider
          onCreateSession={vi.fn(async () => undefined)}
          onOpenProviders={vi.fn()}
          onOpenCharacters={vi.fn()}
        />
      </ActionTooltipProvider>,
    );
    expect(screen.queryByRole("tab", { name: "自动" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "深查" })).toBeNull();
  });

  it("renders swipe overlay in place for a middle assistant turn and collapses downstream messages", () => {
    const n1 = makeNode({ id: "n1", role: "assistant", content: "开场白" });
    const n2 = makeNode({ id: "n2", role: "user", content: "第一句" });
    const n3 = makeNode({ id: "n3", role: "assistant", content: "旧回复二" });
    const n4 = makeNode({ id: "n4", role: "user", content: "后续追问" });
    const { props: baseProps } = renderChatStage();
    cleanup();
    renderChatStage({
      sessionDetail: {
        session: baseProps.sessionDetail!.session,
        ancestry: [n1, n2, n3, n4],
        activeWorldSnapshot: null,
        sleepPending: false,
        serverNowMs: NOW,
      },
      streamEntry: {
        sessionId: "s_1",
        kind: "swipe",
        status: "streaming",
        turnId: "t_swipe",
        userNodeId: null,
        assistantNodeId: "pending_swipe",
        targetNodeId: "n3",
        optimisticUserText: null,
        thinking: "",
        content: "新分支正文",
        sceneBrief: null,
        usedPrewarmedBrief: false,
        activeToolLabel: null,
        startedAtMs: NOW,
      },
    });

    expect(screen.getByTestId("turn-row-n1")).toBeTruthy();
    expect(screen.getByTestId("turn-row-n2")).toBeTruthy();
    expect(screen.queryByTestId("turn-row-n3")).toBeNull();
    expect(screen.queryByTestId("turn-row-n4")).toBeNull();
    expect(screen.getByTestId("active-stream-row").textContent).toContain(
      "新分支正文",
    );
    expect(
      screen.getByTestId("swipe-collapsed-downstream").textContent,
    ).toContain("1");
  });

  it("keeps reading scrollTop untouched while streaming grows and disengages tail-follow on upward scroll without recapture", () => {
    const baseStream: SessionStreamEntry = {
      sessionId: "s_1",
      kind: "turn",
      status: "streaming",
      turnId: "t_scroll",
      userNodeId: null,
      assistantNodeId: "pending_scroll",
      targetNodeId: null,
      optimisticUserText: "你好",
      thinking: "",
      content: "第一句",
      sceneBrief: null,
      usedPrewarmedBrief: false,
      activeToolLabel: null,
      startedAtMs: NOW,
    };
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(performance.now());
      return 1;
    });
    const { rerender, props } = renderChatStage({ streamEntry: baseStream });
    const scrollEl = screen.getByTestId("chat-scroll-container");
    let scrollHeightVal = 900;
    Object.defineProperty(scrollEl, "clientHeight", {
      configurable: true,
      value: 400,
    });
    Object.defineProperty(scrollEl, "scrollHeight", {
      configurable: true,
      get: () => scrollHeightVal,
    });
    scrollEl.scrollTo = ((opts: ScrollToOptions | number, y?: number) => {
      scrollEl.scrollTop = typeof opts === "number" ? (y ?? opts) : (opts.top ?? 0);
    }) as typeof scrollEl.scrollTo;
    scrollEl.scrollTop = 100;

    // Appending chunks does NOT yank scrollTop down by default (Option A).
    scrollHeightVal = 1100;
    rerender(
      <AppToastProvider>
        <ActionTooltipProvider>
          <ChatStage
            {...props}
            streamEntry={{ ...baseStream, content: "第一句，继续生长的长文" }}
          />
        </ActionTooltipProvider>
      </AppToastProvider>,
    );
    expect(scrollEl.scrollTop).toBe(100);
    const pill = screen.getByTestId("scroll-to-bottom-pill");
    expect(pill.textContent).toContain("正在生成 · 回到底部");

    // Clicking pill opts into tail-follow; scrolling up even 20px disengages without recapture.
    fireEvent.click(pill);
    expect(scrollEl.scrollTop).toBe(1100);
    scrollEl.scrollTop = 680;
    fireEvent.scroll(scrollEl);
    scrollHeightVal = 1300;
    rerender(
      <AppToastProvider>
        <ActionTooltipProvider>
          <ChatStage
            {...props}
            streamEntry={{ ...baseStream, content: "第一句，继续生长的长文，第三句" }}
          />
        </ActionTooltipProvider>
      </AppToastProvider>,
    );
    expect(scrollEl.scrollTop).toBe(680);
  });

  it("restores draft into ComposerDock when an aborted turn rolls back and preserves directorNote across all aborts", async () => {
    const onSend = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, aborted: true, rolledBack: true })
      .mockResolvedValueOnce({ ok: true, aborted: true, rolledBack: false });

    render(
      <ActionTooltipProvider>
        <ComposerDock
          sessionId="s_abort_dock"
          characterName="林暮零"
          isStreaming={false}
          isAssistStreaming={false}
          canSend
          onSend={onSend}
          onStop={vi.fn()}
          onStartAssist={vi.fn(async () => ({ ok: true }))}
          onStopAssist={vi.fn()}
        />
      </ActionTooltipProvider>,
    );

    const textarea = screen.getByTestId(
      "composer-textarea",
    ) as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole("button", { name: /导演提示/ }));
    const directorInput = screen.getByTestId(
      "director-note-input",
    ) as HTMLInputElement;
    fireEvent.change(directorInput, { target: { value: "保持雨夜氛围" } });
    fireEvent.change(textarea, { target: { value: "轻声推开门" } });
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

    await waitFor(() => {
      expect(textarea.value).toBe("轻声推开门");
    });
    expect(directorInput.value).toBe("保持雨夜氛围");

    // When NOT rolled back on abort, do not re-fill message draft, and still keep directorNote.
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(2);
    });
    expect(textarea.value).toBe("");
    expect(directorInput.value).toBe("保持雨夜氛围");
  });

  it("renders symmetric top fade, conditional 32px header emblem, and compact branch stepper when siblingCount > 7", () => {
    const siblingIds = Array.from({ length: 8 }, (_, i) => `sib_${String(i + 1)}`);
    renderChatStage({
      character: { ...CHAR, hasAvatar: false, avatarUrl: null },
      sessionDetail: {
        session: {
          id: "s_branches",
          characterId: CHAR.id,
          personaId: PERSONA.id,
          title: "多分支测试",
          activeLeafId: "sib_3",
          samplingParams: {},
          loopCount: 0,
          messageCount: 1,
          version: 1,
          createdAtMs: NOW,
          updatedAtMs: NOW,
        },
        ancestry: [
          makeNode({
            id: "sib_3",
            role: "assistant",
            siblingIndex: 2,
            siblingCount: 8,
            siblingIds,
          }),
        ],
        activeWorldSnapshot: null,
        sleepPending: false,
        serverNowMs: NOW,
      },
    });
    expect(screen.getByTestId("chat-top-fade")).toBeTruthy();
    expect(screen.queryByTestId("chat-header-avatar")).toBeNull();
    expect(screen.getByTestId("branch-stepper-sib_3").textContent).toContain(
      "3 / 8",
    );

    cleanup();
    renderChatStage({
      character: {
        ...CHAR,
        hasAvatar: true,
        avatarUrl: "/api/characters/char_1/avatar",
      },
    });
    expect(screen.getByTestId("chat-header-avatar")).toBeTruthy();
  });

  it("uses a two-step new-chat flow with always-visible character search, back-to-mode, preselectedCharacterId skip, and last-persona lock", async () => {
    const twoChars = [
      { ...CHAR, id: "char_1", name: "林雾" },
      { ...CHAR, id: "char_2", name: "苏澄" },
    ];
    const onCreateSession = vi.fn(async () => undefined);
    const { unmount } = render(
      <ActionTooltipProvider>
        <EmptyChatStage
          mode="new-chat"
          characters={twoChars}
          personas={[PERSONA]}
          hasConnectedProvider
          onCreateSession={onCreateSession}
          onOpenProviders={vi.fn()}
          onOpenCharacters={vi.fn()}
        />
      </ActionTooltipProvider>,
    );

    // Step 1: pick mode first
    expect(screen.getByTestId("new-chat-step-mode")).toBeTruthy();
    expect(screen.queryByTestId("new-chat-char-search")).toBeNull();
    fireEvent.click(screen.getByTestId("new-chat-profile-rp"));

    // Step 2: search input is visible and functional even with <= 6 characters
    expect(screen.getByTestId("new-chat-step-config")).toBeTruthy();
    const searchInput = screen.getByTestId("new-chat-char-search");
    expect(searchInput).toBeTruthy();
    fireEvent.change(searchInput, { target: { value: "苏澄" } });
    expect(screen.queryByTestId("new-chat-char-char_1")).toBeNull();
    expect(screen.getByTestId("new-chat-char-char_2")).toBeTruthy();
    fireEvent.change(searchInput, { target: { value: "" } });

    // Back to Step 1 and re-enter
    fireEvent.click(screen.getByTestId("new-chat-back-mode-btn"));
    expect(screen.getByTestId("new-chat-step-mode")).toBeTruthy();
    fireEvent.click(screen.getByTestId("new-chat-profile-rp"));

    fireEvent.change(screen.getByTestId("new-chat-title-input"), {
      target: { value: "雨夜序章" },
    });
    fireEvent.click(screen.getByTestId("start-new-chat-btn"));
    await waitFor(() => {
      expect(onCreateSession).toHaveBeenCalledWith({
        characterId: "char_1",
        title: "雨夜序章",
        greetingIndex: 0,
      });
    });

    unmount();

    // Entering with preselectedCharacterId jumps directly to Step 2 with that character selected
    const onCreatePreselected = vi.fn(async () => undefined);
    render(
      <ActionTooltipProvider>
        <EmptyChatStage
          mode="new-chat"
          characters={twoChars}
          personas={[PERSONA]}
          preselectedCharacterId="char_2"
          hasConnectedProvider
          onCreateSession={onCreatePreselected}
          onOpenProviders={vi.fn()}
          onOpenCharacters={vi.fn()}
        />
      </ActionTooltipProvider>,
    );
    expect(screen.queryByTestId("new-chat-step-mode")).toBeNull();
    expect(screen.getByTestId("new-chat-step-config")).toBeTruthy();
    expect(
      screen.getByTestId("new-chat-char-char_2").getAttribute("aria-pressed"),
    ).toBe("true");
    fireEvent.click(screen.getByTestId("start-new-chat-btn"));
    await waitFor(() => {
      expect(onCreatePreselected).toHaveBeenCalledWith({
        characterId: "char_2",
        greetingIndex: 0,
      });
    });
  });
});
