import type { BootstrapResponse, SessionDetailDto } from "@parallax/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "../../../lib/queryKeys.ts";
import { useChatActions } from "../hooks/useChatActions.ts";
import { useSessionPolling } from "../hooks/useSessionPolling.ts";
import { useSessionStreamMap } from "../hooks/useSessionStreamMap.ts";
import { AppToastProvider } from "../shared/AppToastProvider.tsx";

const encoder = new TextEncoder();

function createControlledSseResponse() {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    }),
    pushFrame(frame: unknown) {
      ctrl.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
    },
    close() {
      try {
        ctrl.close();
      } catch {
        // Already closed on abort.
      }
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useSessionStreamMap isolation, rAF batching & 409 lock", () => {
  it("isolates concurrent streams by sessionId and retains aborted partial text independently", async () => {
    const streamA = createControlledSseResponse();
    const streamB = createControlledSseResponse();

    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    const flushRaf = () => {
      while (rafQueue.length > 0) {
        const cb = rafQueue.shift();
        cb?.(performance.now());
      }
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/sessions/sess_a/turns")) {
        return streamA.response;
      }
      if (url.includes("/sessions/sess_b/turns")) {
        return streamB.response;
      }
      if (url.endsWith("/stop")) {
        return Response.json({ stopped: true, serverNowMs: Date.now() });
      }
      return new Response("Not Found", { status: 404 });
    });

    const { result } = renderHook(() => useSessionStreamMap());

    let promiseA!: ReturnType<typeof result.current.startStream>;
    let promiseB!: ReturnType<typeof result.current.startStream>;

    await act(async () => {
      promiseA = result.current.startStream({
        sessionId: "sess_a",
        kind: "turn",
        url: "/api/sessions/sess_a/turns",
        body: { content: "A问" },
      });
      promiseB = result.current.startStream({
        sessionId: "sess_b",
        kind: "turn",
        url: "/api/sessions/sess_b/turns",
        body: { content: "B问" },
      });
      await Promise.resolve();
    });

    // Legacy brief frames update only the owning turn, without waiting for rAF.
    await act(async () => {
      streamA.pushFrame({ type: "scene_brief", brief: "甲的简报", prewarmed: true });
    });
    expect(result.current.streamMap.get("sess_a")).toMatchObject({
      sceneBrief: "甲的简报",
      usedPrewarmedBrief: true,
    });
    expect(result.current.streamMap.get("sess_b")?.sceneBrief).toBeNull();
    expect(rafQueue).toHaveLength(0);

    // Push multiple deltas within one animation frame (coalesced via rAF).
    await act(async () => {
      streamA.pushFrame({ type: "delta", delta: "甲第一段" });
      streamA.pushFrame({ type: "delta", delta: "·第二段" });
      streamB.pushFrame({ type: "delta", delta: "乙回复" });
      await new Promise((r) => setTimeout(r, 10));
    });

    // Pending deltas coalesce into a single scheduled rAF commit.
    expect(rafQueue.length).toBe(1);

    act(() => {
      flushRaf();
    });

    expect(result.current.streamMap.get("sess_a")?.content).toBe(
      "甲第一段·第二段",
    );
    expect(result.current.streamMap.get("sess_b")?.content).toBe("乙回复");

    // Abort sess_a — keeps partial content with status="aborted"; sess_b stays streaming.
    await act(async () => {
      result.current.stopStream("sess_a", true);
      const resA = await promiseA;
      expect(resA.ok).toBe(true);
      if (resA.ok) {
        expect(resA.aborted).toBe(true);
      }
    });

    expect(result.current.streamMap.get("sess_a")?.status).toBe("aborted");
    expect(result.current.streamMap.get("sess_a")?.content).toBe(
      "甲第一段·第二段",
    );
    expect(result.current.streamMap.get("sess_b")?.status).toBe("streaming");

    // Finish sess_b cleanly.
    await act(async () => {
      streamB.pushFrame({
        type: "done",
        assistantNodeId: "b_node",
        promptTokens: 10,
        completionTokens: 5,
        serverNowMs: Date.now(),
      });
      streamB.close();
      const resB = await promiseB;
      expect(resB.ok).toBe(true);
      if (resB.ok) {
        expect(resB.aborted).toBe(false);
      }
    });

    expect(result.current.streamMap.has("sess_b")).toBe(false);
    expect(result.current.streamMap.get("sess_a")?.status).toBe("aborted");
  });

  it("maps HTTP 409 SESSION_STREAM_ACTIVE to friendly lock message without conflating with 412", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json(
        {
          error: {
            code: "SESSION_STREAM_ACTIVE",
            message: "Stream busy",
            requestId: "req_1",
          },
          serverNowMs: Date.now(),
        },
        { status: 409 },
      ),
    );

    const { result } = renderHook(() => useSessionStreamMap());
    let outcome!: Awaited<ReturnType<typeof result.current.startStream>>;

    await act(async () => {
      outcome = await result.current.startStream({
        sessionId: "sess_lock",
        kind: "turn",
        url: "/api/sessions/sess_lock/turns",
        body: { content: "并发" },
      });
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.status).toBe(409);
      expect(outcome.code).toBe("SESSION_STREAM_ACTIVE");
      expect(outcome.message).toContain("正在生成中");
    }
  });

  it("M6-web: clears lingering activeToolLabel and settles pending liveLookupSteps when first delta arrives without tool_result", async () => {
    const controlled = createControlledSseResponse();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(performance.now());
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(controlled.response);

    const { result } = renderHook(() => useSessionStreamMap());

    let streamPromise!: ReturnType<typeof result.current.startStream>;
    await act(async () => {
      streamPromise = result.current.startStream({
        sessionId: "sess_m6",
        kind: "turn",
        url: "/api/sessions/sess_m6/turns",
        body: { content: "翻阅灯塔旧档" },
      });
      await Promise.resolve();
    });

    await act(async () => {
      controlled.pushFrame({
        type: "meta",
        turnId: "t_m6",
        userNodeId: "u_m6",
        assistantNodeId: "pending_t_m6",
        serverNowMs: Date.now(),
      });
      controlled.pushFrame({
        type: "tool_call",
        callId: "call_timed_out_1",
        toolName: "search_lorebook",
        argsJson: JSON.stringify({ query: "灯塔" }),
      });
      await new Promise((r) => setTimeout(r, 15));
    });

    expect(result.current.streamMap.get("sess_m6")?.activeToolLabel).toBe(
      "正在翻阅世界书…",
    );
    expect(
      result.current.streamMap.get("sess_m6")?.liveLookupSteps?.[0]?.done,
    ).toBe(false);

    // Timeout occurs before tool_result -> actor begins streaming prose directly
    await act(async () => {
      controlled.pushFrame({ type: "delta", delta: "海雾漫过青石台阶。" });
      await new Promise((r) => setTimeout(r, 15));
    });

    const entry = result.current.streamMap.get("sess_m6");
    expect(entry?.activeToolLabel).toBeNull();
    expect(entry?.liveLookupSteps?.[0]?.done).toBe(true);
    expect(entry?.liveLookupSteps?.[0]?.summary).toBe("查阅已中断");

    await act(async () => {
      controlled.pushFrame({
        type: "done",
        assistantNodeId: "a_m6",
        promptTokens: 100,
        completionTokens: 10,
        finishReason: "stop",
        serverNowMs: Date.now(),
      });
      controlled.close();
      await streamPromise;
    });
  });

  it("sends turnId on POST /:id/stop after meta arrives and skips untargeted stop before meta", async () => {
    const preMetaStream = createControlledSseResponse();
    const withMetaStream = createControlledSseResponse();
    const stopCalls: Array<{ readonly url: string; readonly body: string | null }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/sessions/sess_pre/turns")) {
        return preMetaStream.response;
      }
      if (url.includes("/sessions/sess_meta/turns")) {
        return withMetaStream.response;
      }
      if (url.endsWith("/stop")) {
        stopCalls.push({
          url,
          body: typeof init?.body === "string" ? init.body : null,
        });
        return Response.json({ stopped: true, serverNowMs: Date.now() });
      }
      return new Response("Not Found", { status: 404 });
    });

    const { result } = renderHook(() => useSessionStreamMap());

    let prePromise!: ReturnType<typeof result.current.startStream>;
    await act(async () => {
      prePromise = result.current.startStream({
        sessionId: "sess_pre",
        kind: "turn",
        url: "/api/sessions/sess_pre/turns",
        body: { content: "尚未收到 meta" },
      });
      await Promise.resolve();
    });

    await act(async () => {
      result.current.stopStream("sess_pre", true);
      const res = await prePromise;
      expect(res.ok).toBe(true);
    });
    expect(stopCalls).toHaveLength(0);

    let metaPromise!: ReturnType<typeof result.current.startStream>;
    await act(async () => {
      metaPromise = result.current.startStream({
        sessionId: "sess_meta",
        kind: "turn",
        url: "/api/sessions/sess_meta/turns",
        body: { content: "已收到 meta" },
      });
      await Promise.resolve();
    });

    await act(async () => {
      withMetaStream.pushFrame({
        type: "meta",
        turnId: "turn_target_42",
        userNodeId: "u_42",
        assistantNodeId: "a_42",
        serverNowMs: Date.now(),
      });
      await new Promise((r) => setTimeout(r, 15));
    });

    await act(async () => {
      result.current.stopStream("sess_meta", true);
      const res = await metaPromise;
      expect(res.ok).toBe(true);
    });
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0]?.url).toContain("/sessions/sess_meta/stop");
    expect(JSON.parse(stopCalls[0]?.body ?? "null")).toEqual({
      turnId: "turn_target_42",
    });
  });

  it("waits briefly for server aborted done frame with userNodeRolledBack, clears thinking-only overlay, and always fires onAborted", async () => {
    const controlled = createControlledSseResponse();
    const onAborted = vi.fn();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(performance.now());
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/turns")) {
        return controlled.response;
      }
      if (url.endsWith("/stop")) {
        queueMicrotask(() => {
          controlled.pushFrame({
            type: "done",
            assistantNodeId: "",
            promptTokens: null,
            completionTokens: null,
            finishReason: "aborted",
            userNodeRolledBack: true,
            serverNowMs: Date.now(),
          });
          controlled.close();
        });
        return Response.json({ stopped: true, serverNowMs: Date.now() });
      }
      return new Response("Not Found", { status: 404 });
    });

    const { result } = renderHook(() => useSessionStreamMap());
    let streamPromise!: ReturnType<typeof result.current.startStream>;
    await act(async () => {
      streamPromise = result.current.startStream({
        sessionId: "sess_think_abort",
        kind: "turn",
        url: "/api/sessions/sess_think_abort/turns",
        body: { content: "试探台词" },
        onAborted,
      });
      await Promise.resolve();
    });

    await act(async () => {
      controlled.pushFrame({
        type: "meta",
        turnId: "turn_think_1",
        userNodeId: "u_think_1",
        assistantNodeId: "pending_1",
        serverNowMs: Date.now(),
      });
      controlled.pushFrame({ type: "thinking_delta", delta: "正在思考…" });
      await new Promise((r) => setTimeout(r, 15));
    });

    let outcome!: Awaited<ReturnType<typeof result.current.startStream>>;
    await act(async () => {
      result.current.stopStream("sess_think_abort", true);
      outcome = await streamPromise;
    });

    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.aborted) {
      expect(outcome.userNodeRolledBack).toBe(true);
    }
    expect(onAborted).toHaveBeenCalledTimes(1);
    expect(onAborted.mock.calls[0]?.[1]).toEqual({ userNodeRolledBack: true });
    // Thinking-only overlay is cleared once rollback is confirmed.
    expect(result.current.streamMap.has("sess_think_abort")).toBe(false);
  });

  it("still invokes onAborted when stopping a 0-chunk stream before meta arrives", async () => {
    const controlled = createControlledSseResponse();
    const onAborted = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(controlled.response);

    const { result } = renderHook(() => useSessionStreamMap());
    let streamPromise!: ReturnType<typeof result.current.startStream>;
    await act(async () => {
      streamPromise = result.current.startStream({
        sessionId: "sess_empty_abort",
        kind: "turn",
        url: "/api/sessions/sess_empty_abort/turns",
        body: { content: "秒停" },
        onAborted,
      });
      await Promise.resolve();
    });

    await act(async () => {
      result.current.stopStream("sess_empty_abort", true);
      const outcome = await streamPromise;
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.aborted).toBe(true);
      }
    });

    expect(onAborted).toHaveBeenCalledTimes(1);
    expect(result.current.streamMap.has("sess_empty_abort")).toBe(false);
  });

  it("aborts immediately when POST /:id/stop reports stopped: false (stale turnId)", async () => {
    vi.useFakeTimers();
    const controlled = createControlledSseResponse();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/turns")) {
        return controlled.response;
      }
      if (url.endsWith("/stop")) {
        return Response.json({ stopped: false, serverNowMs: 1_767_268_800_000 });
      }
      return new Response("Not Found", { status: 404 });
    });

    const { result } = renderHook(() => useSessionStreamMap());
    let streamPromise!: ReturnType<typeof result.current.startStream>;
    await act(async () => {
      streamPromise = result.current.startStream({
        sessionId: "sess_stale_stop",
        kind: "turn",
        url: "/api/sessions/sess_stale_stop/turns",
        body: { content: "hi" },
      });
      await Promise.resolve();
    });

    await act(async () => {
      controlled.pushFrame({
        type: "meta",
        turnId: "turn_stale",
        userNodeId: "u_stale",
        assistantNodeId: "pending_turn_stale",
        serverNowMs: 1_767_268_800_000,
      });
      await vi.advanceTimersByTimeAsync(10);
    });

    let settled = false;
    await act(async () => {
      result.current.stopStream("sess_stale_stop", true);
      const outcome = await streamPromise;
      settled = outcome.ok && outcome.aborted;
    });

    expect(settled).toBe(true);
  });

  it("surfaces post-meta SSE error frame with userNodeRolledBack and clears active stream entry", async () => {
    const controlled = createControlledSseResponse();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(controlled.response);

    const { result } = renderHook(() => useSessionStreamMap());
    let streamPromise!: ReturnType<typeof result.current.startStream>;
    await act(async () => {
      streamPromise = result.current.startStream({
        sessionId: "sess_err_rb",
        kind: "turn",
        url: "/api/sessions/sess_err_rb/turns",
        body: { content: "  Hello.  " },
      });
      await Promise.resolve();
    });

    let outcome!: Awaited<ReturnType<typeof result.current.startStream>>;
    await act(async () => {
      controlled.pushFrame({
        type: "meta",
        turnId: "turn_T",
        userNodeId: "msg_U",
        assistantNodeId: "pending_turn_T",
        serverNowMs: 1_767_268_800_000,
      });
      controlled.pushFrame({
        type: "error",
        code: "UPSTREAM_STREAM_ERROR",
        message: "503 unavailable",
        requestId: "req_X",
        userNodeRolledBack: true,
      });
      controlled.close();
      outcome = await streamPromise;
    });

    expect(outcome).toEqual({
      ok: false,
      code: "UPSTREAM_STREAM_ERROR",
      message: "503 unavailable",
      userNodeRolledBack: true,
    });
    expect(result.current.streamMap.has("sess_err_rb")).toBe(false);
  });

  it("supersedes an in-flight stream on swipe and ignores late frames from the superseded stream", async () => {
    const oldStream = createControlledSseResponse();
    const swipeStream = createControlledSseResponse();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(performance.now());
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/turns")) {
        return oldStream.response;
      }
      if (url.includes("/swipe")) {
        return swipeStream.response;
      }
      return new Response("Not Found", { status: 404 });
    });

    const { result } = renderHook(() => useSessionStreamMap());
    let oldPromise!: ReturnType<typeof result.current.startStream>;
    let swipePromise!: ReturnType<typeof result.current.startStream>;

    await act(async () => {
      oldPromise = result.current.startStream({
        sessionId: "sess_super",
        kind: "turn",
        url: "/api/sessions/sess_super/turns",
        body: { content: "旧请求" },
      });
      await Promise.resolve();
    });

    await act(async () => {
      oldStream.pushFrame({ type: "delta", delta: "旧正文" });
      await new Promise((r) => setTimeout(r, 10));
    });

    await act(async () => {
      swipePromise = result.current.startStream({
        sessionId: "sess_super",
        kind: "swipe",
        url: "/api/sessions/sess_super/swipe",
        body: { targetNodeId: "a_1" },
        targetNodeId: "a_1",
      });
      await oldPromise;
    });

    await act(async () => {
      swipeStream.pushFrame({
        type: "meta",
        turnId: "turn_sw",
        userNodeId: null,
        assistantNodeId: "pending_sw",
        serverNowMs: 1_767_268_800_000,
      });
      swipeStream.pushFrame({ type: "delta", delta: "新重掷正文" });
      await new Promise((r) => setTimeout(r, 10));
    });

    const active = result.current.streamMap.get("sess_super");
    expect(active?.kind).toBe("swipe");
    expect(active?.content).toBe("新重掷正文");

    await act(async () => {
      swipeStream.pushFrame({
        type: "done",
        assistantNodeId: "a_2",
        promptTokens: 30,
        completionTokens: 6,
        finishReason: "stop",
        serverNowMs: 1_767_268_800_000,
      });
      swipeStream.close();
      const swRes = await swipePromise;
      expect(swRes.ok).toBe(true);
    });
    expect(result.current.streamMap.has("sess_super")).toBe(false);
  });

  it("streams impersonate draft via startAssistStream and maps 409 lock cleanly", async () => {
    const assistStream = createControlledSseResponse();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(performance.now());
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(assistStream.response)
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              code: "SESSION_STREAM_ACTIVE",
              message: "busy",
              requestId: "req_409",
            },
            serverNowMs: 1_767_268_800_000,
          },
          { status: 409 },
        ),
      );

    const { result } = renderHook(() => useSessionStreamMap());
    const chunks: string[] = [];
    let assistPromise!: ReturnType<typeof result.current.startAssistStream>;

    await act(async () => {
      assistPromise = result.current.startAssistStream(
        "sess_imp",
        "继续压低声音",
        (acc) => {
          chunks.push(acc);
        },
      );
      await Promise.resolve();
    });

    expect(result.current.assistActiveIds.has("sess_imp")).toBe(true);

    let outcome!: Awaited<ReturnType<typeof result.current.startAssistStream>>;
    await act(async () => {
      assistStream.pushFrame({
        type: "meta",
        turnId: "turn_imp",
        userNodeId: null,
        assistantNodeId: "draft",
        serverNowMs: 1_767_268_800_000,
      });
      assistStream.pushFrame({ type: "delta", delta: "「嘘，" });
      assistStream.pushFrame({ type: "delta", delta: "听潮声。」" });
      assistStream.pushFrame({
        type: "done",
        assistantNodeId: "draft",
        promptTokens: 20,
        completionTokens: 5,
        serverNowMs: 1_767_268_800_000,
      });
      assistStream.close();
      outcome = await assistPromise;
    });

    expect(outcome).toEqual({ ok: true, text: "「嘘，听潮声。」" });
    expect(chunks.at(-1)).toBe("「嘘，听潮声。」");
    expect(result.current.assistActiveIds.has("sess_imp")).toBe(false);

    let lockOutcome!: Awaited<ReturnType<typeof result.current.startAssistStream>>;
    await act(async () => {
      lockOutcome = await result.current.startAssistStream(
        "sess_imp",
        "",
        () => undefined,
      );
    });
    expect(lockOutcome.ok).toBe(false);
    expect(lockOutcome.code).toBe("SESSION_STREAM_ACTIVE");
    expect(lockOutcome.message).toContain("正在生成中");
  });
});

describe("useChatActions turn, session, and branch contracts", () => {
  const BASE_NOW = 1_767_268_800_000;

  function makeSessionDetailFixture(
    sessionId: string,
    overrides?: Partial<SessionDetailDto>,
  ): SessionDetailDto {
    const base: SessionDetailDto = {
      session: {
        id: sessionId,
        characterId: "char_1",
        personaId: "per_1",
        title: "初冬粥铺",
        activeLeafId: "a_1",
        samplingParams: {},
        loopCount: 0,
        messageCount: 2,
        version: 1,
        createdAtMs: BASE_NOW,
        updatedAtMs: BASE_NOW,
      },
      ancestry: [
        {
          id: "u_1",
          sessionId,
          parentId: null,
          role: "user",
          content: "你好",
          siblingIndex: 0,
          siblingCount: 1,
          siblingIds: ["u_1"],
          greetingIndex: null,
          starred: false,
          metadata: {},
          episodeSummary: null,
          memoryExtractedAt: null,
          version: 1,
          createdAtMs: BASE_NOW - 2_000,
          updatedAtMs: BASE_NOW - 2_000,
        },
        {
          id: "a_1",
          sessionId,
          parentId: "u_1",
          role: "assistant",
          content: "旧回复",
          siblingIndex: 0,
          siblingCount: 1,
          siblingIds: ["a_1"],
          greetingIndex: null,
          starred: false,
          metadata: {},
          episodeSummary: null,
          memoryExtractedAt: null,
          version: 1,
          createdAtMs: BASE_NOW - 1_000,
          updatedAtMs: BASE_NOW - 1_000,
        },
      ],
      activeWorldSnapshot: null,
      sleepPending: false,
      serverNowMs: BASE_NOW,
    };
    return { ...base, ...overrides };
  }

  function createActionsHarness(options?: {
    readonly onSessionSelected?: (sessionId: string, characterId?: string) => void;
    readonly onSessionDeleted?: (deletedId: string) => void;
  }) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { readonly children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <AppToastProvider>{children}</AppToastProvider>
      </QueryClientProvider>
    );
    const rendered = renderHook(
      () => {
        const stream = useSessionStreamMap();
        const actions = useChatActions({
          stream,
          onSessionSelected: options?.onSessionSelected,
          onSessionDeleted: options?.onSessionDeleted,
        });
        return { stream, actions };
      },
      { wrapper },
    );
    return { ...rendered, queryClient };
  }

  it("reconciles continueTurn abort against target version and clears aborted overlay on selectBranch", async () => {
    const controlled = createControlledSseResponse();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(performance.now());
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    const detailV1 = makeSessionDetailFixture("sess_act");
    const detailSwitched = makeSessionDetailFixture("sess_act", {
      session: { ...detailV1.session, activeLeafId: "a_1b", version: 2 },
      ancestry: [
        detailV1.ancestry[0]!,
        {
          ...detailV1.ancestry[1]!,
          id: "a_1b",
          content: "另一分支回复",
          siblingIndex: 1,
          siblingCount: 2,
          siblingIds: ["a_1", "a_1b"],
        },
      ],
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/sessions/sess_act/continue") && method === "POST") {
        return controlled.response;
      }
      if (url.includes("/sessions/sess_act/stop") && method === "POST") {
        return Response.json({ stopped: false, serverNowMs: BASE_NOW });
      }
      if (url.includes("/sessions/sess_act/select-branch") && method === "POST") {
        return Response.json(detailSwitched);
      }
      if (url.endsWith("/sessions/sess_act") && method === "GET") {
        return Response.json(detailV1);
      }
      return Response.json({ memories: [], pendingExtractionCount: 0, serverNowMs: BASE_NOW });
    });

    const { result, queryClient } = createActionsHarness();
    queryClient.setQueryData(queryKeys.sessionDetail("sess_act"), detailV1);

    let contPromise!: ReturnType<typeof result.current.actions.continueTurn>;
    await act(async () => {
      contPromise = result.current.actions.continueTurn({
        sessionId: "sess_act",
        targetNodeId: "a_1",
      });
      await Promise.resolve();
    });

    await act(async () => {
      controlled.pushFrame({
        type: "meta",
        turnId: "t_cont",
        userNodeId: null,
        assistantNodeId: "a_1",
        serverNowMs: BASE_NOW,
      });
      controlled.pushFrame({ type: "delta", delta: "未落库续写片段" });
      await new Promise((r) => setTimeout(r, 15));
    });

    await act(async () => {
      result.current.actions.stopTurn("sess_act");
      const contRes = await contPromise;
      expect(contRes.ok).toBe(true);
    });

    // Version did not advance on server -> aborted partial text remains visible.
    expect(result.current.stream.streamMap.get("sess_act")?.status).toBe("aborted");
    expect(result.current.stream.streamMap.get("sess_act")?.content).toBe(
      "未落库续写片段",
    );

    // Selecting another branch clears lingering aborted overlay and updates cache.
    await act(async () => {
      const ok = await result.current.actions.selectBranch("sess_act", "a_1b");
      expect(ok).toBe(true);
    });
    expect(result.current.stream.streamMap.has("sess_act")).toBe(false);
    expect(
      queryClient.getQueryData<SessionDetailDto>(queryKeys.sessionDetail("sess_act"))
        ?.session.activeLeafId,
    ).toBe("a_1b");
  });

  it("writes sessionDetail and bootstrap caches synchronously before calling onSessionSelected on forkFromNode", async () => {
    const parentDetail = makeSessionDetailFixture("sess_parent");
    const forkedDetail = makeSessionDetailFixture("sess_fork_1", {
      session: {
        ...parentDetail.session,
        id: "sess_fork_1",
        title: "初冬粥铺 (分支)",
        updatedAtMs: BASE_NOW + 500,
      },
    });
    const bootstrap: BootstrapResponse = {
      version: "0.1.0",
      devMode: true,
      outboundProxyConfigured: false,
      providers: [],
      slots: [],
      characters: [],
      personas: [],
      sessions: [parentDetail.session],
      serverNowMs: BASE_NOW,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/sessions/sess_parent/fork") && method === "POST") {
        return Response.json(forkedDetail, { status: 201 });
      }
      if (url.endsWith("/api/bootstrap")) {
        return new Promise<Response>(() => undefined);
      }
      return new Response("Not Found", { status: 404 });
    });

    let cacheReadyAtSelection = false;
    let bootstrapHasForkAtSelection = false;
    let clientRef!: QueryClient;

    const { result, queryClient } = createActionsHarness({
      onSessionSelected: (sessionId) => {
        cacheReadyAtSelection = Boolean(
          clientRef.getQueryData(queryKeys.sessionDetail(sessionId)),
        );
        const boot = clientRef.getQueryData<BootstrapResponse>(queryKeys.bootstrap());
        bootstrapHasForkAtSelection = Boolean(
          boot?.sessions.some((s) => s.id === sessionId),
        );
      },
    });
    clientRef = queryClient;
    queryClient.setQueryData(queryKeys.bootstrap(), bootstrap);
    queryClient.setQueryData(queryKeys.sessionDetail("sess_parent"), parentDetail);

    await act(async () => {
      const ok = await result.current.actions.forkFromNode("sess_parent", "a_1");
      expect(ok).toBe(true);
    });

    expect(cacheReadyAtSelection).toBe(true);
    expect(bootstrapHasForkAtSelection).toBe(true);
  });
});

describe("useSessionPolling conditional visibility & pending guard", () => {
  it("polls every 2s strictly when visible and pendingExtractionCount > 0 or sleepPending", () => {
    vi.useFakeTimers();
    let visState: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visState,
    });

    const onPollMemories = vi.fn();
    const onPollSession = vi.fn();

    const { result, rerender } = renderHook(
      (props: { pending: number; sleep: boolean }) =>
        useSessionPolling({
          sessionId: "s_1",
          pendingExtractionCount: props.pending,
          sleepPending: props.sleep,
          intervalMs: 2000,
          onPollMemories,
          onPollSession,
        }),
      { initialProps: { pending: 0, sleep: false } },
    );

    expect(result.current.isPolling).toBe(false);
    vi.advanceTimersByTime(6000);
    expect(onPollMemories).not.toHaveBeenCalled();
    expect(onPollSession).not.toHaveBeenCalled();

    // Activate memory extraction polling.
    rerender({ pending: 2, sleep: false });
    expect(result.current.isPolling).toBe(true);
    vi.advanceTimersByTime(4000);
    expect(onPollMemories).toHaveBeenCalledTimes(2);
    expect(onPollSession).not.toHaveBeenCalled();

    // Hide document -> polling stops immediately.
    act(() => {
      visState = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(result.current.isPolling).toBe(false);
    vi.advanceTimersByTime(6000);
    expect(onPollMemories).toHaveBeenCalledTimes(2);

    // Return visible + sleepPending active -> polls both until cleared.
    act(() => {
      visState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    });
    rerender({ pending: 1, sleep: true });
    vi.advanceTimersByTime(2000);
    expect(onPollMemories).toHaveBeenCalledTimes(3);
    expect(onPollSession).toHaveBeenCalledTimes(1);

    // Count drops to 0 -> stops cleanly.
    rerender({ pending: 0, sleep: false });
    expect(result.current.isPolling).toBe(false);
    vi.advanceTimersByTime(6000);
    expect(onPollMemories).toHaveBeenCalledTimes(3);
    expect(onPollSession).toHaveBeenCalledTimes(1);
  });

  it("pauses polling while paused=true (active stream) and resumes afterward", () => {
    vi.useFakeTimers();
    const onPollMemories = vi.fn();
    const onPollSession = vi.fn();
    const { result, rerender } = renderHook(
      ({ paused }: { paused: boolean }) =>
        useSessionPolling({
          sessionId: "sess_1",
          pendingExtractionCount: 2,
          sleepPending: true,
          paused,
          onPollMemories,
          onPollSession,
        }),
      { initialProps: { paused: true } },
    );

    expect(result.current.isPolling).toBe(false);
    vi.advanceTimersByTime(6000);
    expect(onPollMemories).not.toHaveBeenCalled();
    expect(onPollSession).not.toHaveBeenCalled();

    rerender({ paused: false });
    expect(result.current.isPolling).toBe(true);
    vi.advanceTimersByTime(2000);
    expect(onPollMemories).toHaveBeenCalledTimes(1);
    expect(onPollSession).toHaveBeenCalledTimes(1);
  });
});
