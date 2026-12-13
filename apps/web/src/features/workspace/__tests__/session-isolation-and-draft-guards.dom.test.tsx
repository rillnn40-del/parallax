import type {
  MemoryGraphPayload,
  MemoryItemDto,
  SessionMemoriesResponse,
} from "@parallax/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerDock } from "../chat/ComposerDock.tsx";
import { useBootstrapData } from "../hooks/useBootstrapData.ts";
import { useChatActions } from "../hooks/useChatActions.ts";
import { useSessionStreamMap } from "../hooks/useSessionStreamMap.ts";
import { MemoryEditView } from "../memory/MemoryEditView.tsx";
import {
  type MemoryMutationResult,
  useMemoryStage,
} from "../memory/useMemoryStage.ts";
import { PersonaEditView } from "../personas/PersonaEditView.tsx";
import type { PersonaMutationResult } from "../personas/usePersonas.ts";
import { ActionTooltipProvider } from "../shared/ActionTooltip.tsx";
import { AppToastProvider } from "../shared/AppToastProvider.tsx";
import { workspaceStorage } from "../shared/storage.ts";
import type { DirtyGuardHandler } from "../shell/WorkspaceShell.tsx";

function createQueryWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
  return function Wrapper({ children }: { readonly children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <AppToastProvider>{children}</AppToastProvider>
      </QueryClientProvider>
    );
  };
}

function makeMemory(overrides: Partial<MemoryItemDto> = {}): MemoryItemDto {
  return {
    id: "mem_1",
    sessionId: "sess_a",
    characterId: "char_1",
    sourceNodeId: "node_1",
    isGlobal: false,
    category: "fact",
    content: "旧线索内容",
    salience: 0.7,
    epistemicType: "fact",
    holders: ["*"],
    isLoopCarryover: false,
    embeddingModel: null,
    embeddingDim: null,
    version: 1,
    createdAtMs: 1_770_000_000_000,
    updatedAtMs: 1_770_000_000_000,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("cross-session query placeholder isolation", () => {
  it("clears memory graph payload while switching to an uncached pending session", async () => {
    const graphA: MemoryGraphPayload = {
      sessionId: "sess_a",
      projectionMode: "topology-3d",
      nodes: [],
      edges: [],
      serverNowMs: 1_770_000_001_000,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/sessions/sess_a/memory-graph")) {
        return Response.json(graphA);
      }
      if (url.includes("/sessions/sess_b/memory-graph")) {
        return new Promise<Response>(() => undefined);
      }
      return new Response("Not Found", { status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ sessionId }: { readonly sessionId: string }) =>
        useMemoryStage({ sessionId, loadGraph: true }),
      {
        initialProps: { sessionId: "sess_a" },
        wrapper: createQueryWrapper(),
      },
    );

    await waitFor(() => {
      expect(result.current.graphPayload?.sessionId).toBe("sess_a");
    });

    rerender({ sessionId: "sess_b" });
    expect(result.current.graphPayload).toBeNull();
  });

  it("hides placeholder memories and pendingExtractionCount when switching sessions", async () => {
    const memoriesA: SessionMemoriesResponse = {
      memories: [makeMemory({ id: "mem_a", sessionId: "sess_a" })],
      pendingExtractionCount: 2,
      serverNowMs: 1_770_000_001_000,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/api/bootstrap")) {
        return Response.json({
          providers: [],
          slotBindings: [],
          characters: [],
          personas: [],
          sessions: [],
          activePresetId: null,
          serverNowMs: 1_770_000_001_000,
        });
      }
      if (url.includes("/sessions/sess_a/memories")) {
        return Response.json(memoriesA);
      }
      if (url.includes("/sessions/sess_a")) {
        return new Promise<Response>(() => undefined);
      }
      if (url.includes("/sessions/sess_b")) {
        return new Promise<Response>(() => undefined);
      }
      return new Response("Not Found", { status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ activeSessionId }: { readonly activeSessionId: string }) =>
        useBootstrapData({ activeSessionId }),
      {
        initialProps: { activeSessionId: "sess_a" },
        wrapper: createQueryWrapper(),
      },
    );

    await waitFor(() => {
      expect(result.current.sessionMemories).toHaveLength(1);
      expect(result.current.pendingExtractionCount).toBe(2);
    });

    rerender({ activeSessionId: "sess_b" });
    expect(result.current.sessionMemories).toEqual([]);
    expect(result.current.pendingExtractionCount).toBe(0);
  });
});

describe("versioned draft resync and synchronous save lock", () => {
  it("resyncs clean MemoryEditView fields when latestVersion advances, while protecting dirty drafts", async () => {
    const v1 = makeMemory({
      content: "旧线索内容",
      category: "fact",
      salience: 0.7,
      version: 1,
    });
    const v2 = makeMemory({
      content: "远端更新后的新线索",
      category: "world_state",
      salience: 0.7,
      version: 2,
    });

    const onUpdate = vi.fn(
      async (): Promise<MemoryMutationResult> => ({ ok: true, item: v2 }),
    );
    let guard: DirtyGuardHandler | null = null;
    const baseProps = {
      isCreate: false,
      isMissing: false,
      onBack: vi.fn(),
      onCreate: vi.fn(
        async (): Promise<MemoryMutationResult> => ({ ok: true, item: v1 }),
      ),
      onUpdate,
      onDelete: vi.fn(async () => true),
      onReloadLatest: vi.fn(async () => undefined),
      onJumpToSourceNode: vi.fn(),
      onRegisterDirtyGuard: (next: DirtyGuardHandler | null) => {
        guard = next;
      },
    };

    const { rerender } = render(<MemoryEditView {...baseProps} memory={v1} />);

    // Background polling delivers v2 while the form is still clean.
    rerender(<MemoryEditView {...baseProps} memory={v2} />);
    await waitFor(() => {
      expect(
        (screen.getByTestId("memory-edit-content") as HTMLTextAreaElement).value,
      ).toBe("远端更新后的新线索");
    });

    fireEvent.change(screen.getByTestId("memory-edit-salience"), {
      target: { value: "0.90" },
    });
    await act(async () => {
      await guard?.save();
    });
    expect(onUpdate).toHaveBeenCalledWith(
      "mem_1",
      expect.objectContaining({
        content: "远端更新后的新线索",
        category: "world_state",
        salience: 0.9,
        expectedVersion: 2,
      }),
    );

    // Dirty draft stays untouched and submits its original expectedVersion=1.
    cleanup();
    onUpdate.mockClear();
    guard = null;
    const dirtyRender = render(<MemoryEditView {...baseProps} memory={v1} />);
    fireEvent.change(screen.getByTestId("memory-edit-content"), {
      target: { value: "本地未保存草稿" },
    });
    dirtyRender.rerender(<MemoryEditView {...baseProps} memory={v2} />);
    await act(async () => {
      await guard?.save();
    });
    expect(onUpdate).toHaveBeenCalledWith(
      "mem_1",
      expect.objectContaining({
        content: "本地未保存草稿",
        expectedVersion: 1,
      }),
    );
  });

  it("never submits discarded stale memory fields with the latest version", async () => {
    const v1 = makeMemory();
    const v2 = makeMemory({ version: 2, content: "更新后的内容", category: "world_state", holders: ["user"] });
    const onUpdate = vi.fn(async (): Promise<MemoryMutationResult> => ({ ok: true, item: v2 }));
    const editor = (memory: MemoryItemDto) => <MemoryEditView
      memory={memory} isCreate={false} isMissing={false} onUpdate={onUpdate}
      onCreate={vi.fn()} onDelete={vi.fn()} onBack={vi.fn()} onReloadLatest={vi.fn()}
      onJumpToSourceNode={vi.fn()} onRegisterDirtyGuard={vi.fn()} />;
    const { rerender } = render(editor(v1));
    fireEvent.change(screen.getByTestId("memory-edit-content"), { target: { value: "草稿" } });
    rerender(editor(v2));
    fireEvent.click(screen.getByText("放弃"));
    fireEvent.change(screen.getByTestId("memory-edit-salience"), { target: { value: "0.90" } });
    fireEvent.click(screen.getByText("保存改动"));
    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith(v1.id, expect.objectContaining({
      expectedVersion: 2, salience: 0.9, category: v2.category, content: v2.content, holders: ["user"],
    })));
  });

  it("blocks duplicate concurrent saves triggered synchronously via DirtyGuardHandler", async () => {
    let resolveCreate!: (value: PersonaMutationResult) => void;
    const onCreate = vi.fn(
      () =>
        new Promise<PersonaMutationResult>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    let guard: DirtyGuardHandler | null = null;

    render(
      <PersonaEditView
        persona={null}
        isCreate={true}
        isMissing={false}
        activeSessionId={null}
        activeSessionTitle={null}
        isBoundToActiveSession={false}
        onBack={vi.fn()}
        onCreate={onCreate}
        onUpdate={vi.fn(async () => ({
          ok: false as const,
          message: "unused",
          isConflict: false,
        }))}
        onDelete={vi.fn(async () => true)}
        onBindToActiveSession={vi.fn(async () => true)}
        onReloadLatest={vi.fn(async () => undefined)}
        onRegisterDirtyGuard={(next) => {
          guard = next;
        }}
      />,
    );

    fireEvent.change(screen.getByTestId("persona-edit-name"), {
      target: { value: "守夜旅人" },
    });

    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => {
      first = guard!.save({ leaveAfter: true });
      second = guard!.save({ leaveAfter: true });
    });

    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(await second).toBe(false);

    await act(async () => {
      resolveCreate({
        ok: true,
        persona: {
          id: "per_1",
          name: "守夜旅人",
          description: "",
          isDefault: false,
          version: 1,
          createdAtMs: 1,
          updatedAtMs: 1,
        },
      });
      expect(await first).toBe(true);
    });
  });

  it("recovers rolled-back sendTurn SSE error draft into the originating session without overwriting the active session composer", async () => {
    const encoder = new TextEncoder();
    let streamCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const sseStream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamCtrl = controller;
      },
    });
    const pushFrame = (frame: unknown) => {
      streamCtrl.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/api/sessions/sess_a/turns")) {
        return new Response(sseStream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    workspaceStorage.writeSessionDraft("sess_b", "会话B未发草稿");
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function DraftHarness({ sessionId }: { readonly sessionId: string }) {
      const stream = useSessionStreamMap();
      const actions = useChatActions({ stream });
      return (
        <ActionTooltipProvider>
          <ComposerDock
            sessionId={sessionId}
            characterName="林暮零"
            isStreaming={stream.isSessionStreaming(sessionId)}
            isAssistStreaming={stream.assistActiveIds.has(sessionId)}
            canSend
            onSend={(content, directorsNote) =>
              actions.sendTurn({ sessionId, content, directorsNote })
            }
            onStop={() => actions.stopTurn(sessionId)}
            onStartAssist={async () => ({ ok: true })}
            onStopAssist={() => undefined}
          />
        </ActionTooltipProvider>
      );
    }

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <AppToastProvider>
          <DraftHarness sessionId="sess_a" />
        </AppToastProvider>
      </QueryClientProvider>,
    );

    const textarea = screen.getByTestId(
      "composer-textarea",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "会话A发送的句子" } });
    fireEvent.click(screen.getByTestId("composer-send-btn"));

    // Switch to sess_b while sess_a is awaiting upstream response.
    rerender(
      <QueryClientProvider client={queryClient}>
        <AppToastProvider>
          <DraftHarness sessionId="sess_b" />
        </AppToastProvider>
      </QueryClientProvider>,
    );
    expect(textarea.value).toBe("会话B未发草稿");

    // Backend emits meta + 503 error with userNodeRolledBack: true for sess_a.
    await act(async () => {
      pushFrame({
        type: "meta",
        turnId: "turn_T",
        userNodeId: "msg_U",
        assistantNodeId: "pending_turn_T",
        serverNowMs: 1_767_268_800_000,
      });
      pushFrame({
        type: "error",
        code: "UPSTREAM_STREAM_ERROR",
        message: "503 unavailable",
        requestId: "req_X",
        userNodeRolledBack: true,
      });
      streamCtrl.close();
      await new Promise((r) => setTimeout(r, 20));
    });

    // sess_b composer stays untouched, while sess_a draft is recovered in storage.
    expect(textarea.value).toBe("会话B未发草稿");
    expect(workspaceStorage.readSessionDraft("sess_a")).toBe("会话A发送的句子");
  });
});
