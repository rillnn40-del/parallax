import type {
  BootstrapResponse,
  SessionDetailDto,
  SessionMemoriesResponse,
} from "@parallax/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseWorkspaceSearch } from "../navigation.ts";
import { AppToastProvider } from "../shared/AppToastProvider.tsx";
import { workspaceStorage } from "../shared/storage.ts";
import {
  type DirtyGuardHandler,
  WorkspaceShell,
} from "../shell/WorkspaceShell.tsx";

const NOW = 1_760_000_000_000;

function makeFixtures(): {
  bootstrap: BootstrapResponse;
  detail: SessionDetailDto;
  memories: SessionMemoriesResponse;
} {
  const bootstrap: BootstrapResponse = {
    version: "0.1.0",
    devMode: true,
    outboundProxyConfigured: false,
    providers: [
      {
        id: "prov_1",
        name: "Local Faux",
        kind: "faux",
        baseUrl: "http://127.0.0.1:3001",
        apiKeyMask: "••••",
        hasApiKey: true,
        defaultModel: "faux-rp",
        useOutboundProxy: false,
        isBuiltin: true,
        version: 1,
        createdAtMs: NOW,
        updatedAtMs: NOW,
      },
    ],
    slots: [
      {
        slot: "chat",
        providerId: "prov_1",
        modelId: "faux-rp",
        updatedAtMs: NOW,
      },
    ],
    characters: [
      {
        id: "char_1",
        name: "林暮零",
        description: "守望雾港旧天文台的观测员",
        personality: "",
        scenario: "",
        firstMes: "「今晚的潮声比平时更近。」",
        alternateGreetings: [],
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
      },
      {
        id: "char_unused",
        name: "未开聊角色",
        description: "尚未开启过任何对话",
        personality: "",
        scenario: "",
        firstMes: "你好",
        alternateGreetings: [],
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
      },
    ],
    personas: [
      {
        id: "per_1",
        name: "旅人",
        description: "路过雾港的异乡人",
        isDefault: true,
        version: 1,
        createdAtMs: NOW,
        updatedAtMs: NOW,
      },
    ],
    sessions: [
      {
        id: "sess_1",
        characterId: "char_1",
        personaId: "per_1",
        title: "初冬粥铺",
        activeLeafId: "node_1",
        samplingParams: { executionMode: "singularity" },
        loopCount: 2,
        messageCount: 1,
        version: 1,
        createdAtMs: NOW,
        updatedAtMs: NOW,
      },
    ],
    serverNowMs: NOW,
  };

  const detail: SessionDetailDto = {
    session: bootstrap.sessions[0]!,
    ancestry: [
      {
        id: "node_1",
        sessionId: "sess_1",
        parentId: null,
        role: "assistant",
        content: "「今晚的潮声比平时更近。」",
        siblingIndex: 0,
        siblingCount: 1,
        siblingIds: ["node_1"],
        greetingIndex: 0,
        starred: false,
        metadata: {},
        episodeSummary: null,
        memoryExtractedAt: null,
        version: 1,
        createdAtMs: NOW - 30_000,
        updatedAtMs: NOW - 30_000,
      },
    ],
    activeWorldSnapshot: {
      worldTick: "子夜",
      tension: 0.68,
      chekhovGuns: [],
      prewarmedBrief: null,
      updatedAtMs: NOW,
    },
    sleepPending: false,
    serverNowMs: NOW,
  };

  const memories: SessionMemoriesResponse = {
    memories: [],
    pendingExtractionCount: 0,
    serverNowMs: NOW,
  };

  return { bootstrap, detail, memories };
}

function mockWorkspaceFetch() {
  const { bootstrap, detail, memories } = makeFixtures();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (url.endsWith("/api/bootstrap")) {
      return Response.json(bootstrap);
    }
    if (url.includes("/api/usage?range=")) {
      return Response.json({ total: { generations: 0 }, serverNowMs: NOW, nextChangeMs: NOW + 60000 });
    }
    if (url.endsWith("/api/programs")) {
      if (init?.method === "POST") {
        return Response.json({ id: "prog_1", name: "检查版本" }, { status: 201 });
      }
      return Response.json({ programs: [], serverNowMs: NOW });
    }
    if (url.includes("/api/sessions/sess_1/memories")) {
      return Response.json(memories);
    }
    if (url.includes("/api/sessions/sess_1")) {
      return Response.json(detail);
    }
    if (url.endsWith("/api/lorebooks")) {
      return Response.json({ lorebooks: [], serverNowMs: NOW });
    }
    if (url.endsWith("/api/presets")) {
      return Response.json({ presets: [], serverNowMs: NOW });
    }
    return new Response("Not Found", { status: 404 });
  });
}

function renderShell(options?: {
  initialUrl?: string;
  dirtyGuard?: DirtyGuardHandler | null;
  skipFetchMock?: boolean;
}) {
  if (!options?.skipFetchMock) {
    mockWorkspaceFetch();
  }
  const root = createRootRoute({ component: () => <Outlet /> });
  const landing = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <div data-testid="landing-stub">Landing</div>,
  });
  const app = createRoute({
    getParentRoute: () => root,
    path: "/app",
    validateSearch: (raw: Record<string, unknown>) => parseWorkspaceSearch(raw),
    component: () => (
      <WorkspaceShell dirtyGuardOverride={options?.dirtyGuard ?? null} />
    ),
  });
  const testRouter = createRouter({
    routeTree: root.addChildren([landing, app]),
    history: createMemoryHistory({
      initialEntries: [options?.initialUrl ?? "/app?view=chat&session=sess_1"],
    }),
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  const view = render(
    <QueryClientProvider client={queryClient}>
      <AppToastProvider>
        <RouterProvider router={testRouter} />
      </AppToastProvider>
    </QueryClientProvider>,
  );

  return { ...view, router: testRouter, queryClient };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("WorkspaceShell dual-tab rail, Option C footer, Ctrl+K & dirty guard", () => {
  it("opens provider usage from the URL and switches ranges without showing empty charts", async () => {
    const { router } = renderShell({ initialUrl: "/app?view=providers&tab=usage" });
    await screen.findByText("这段时间还没有生成记录");
    expect(screen.getByTestId("providers-tab-usage").getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("slider")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "今天" }));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) =>
      String(url).includes("/api/usage?range=today"))).toBe(true));
    fireEvent.click(screen.getByTestId("providers-tab-endpoints"));
    await waitFor(() => expect(router.state.location.searchStr).toContain("tab=endpoints"));
    fireEvent.click(screen.getByTestId("providers-tab-usage"));
    await waitFor(() => expect(router.state.location.searchStr).toContain("tab=usage"));
  });

  it("opens programs from the URL and guards a program draft on tab switch, Ctrl+S and page exit", async () => {
    const { router } = renderShell({ initialUrl: "/app?view=tools&tab=programs" });
    await screen.findByTestId("tools-tab-programs");
    expect(screen.getByTestId("tools-tab-programs").getAttribute("aria-selected")).toBe("true");
    fireEvent.click(await screen.findByTestId("program-empty-create-btn"));
    const name = screen.getByTestId<HTMLInputElement>("program-name-input");
    fireEvent.change(name, { target: { value: "检查版本" } });
    fireEvent.click(screen.getByTestId("tools-tab-catalog"));
    const dialog = await screen.findByTestId("dirty-leave-dialog");
    expect(dialog.textContent).toContain("登记指定程序");
    fireEvent.click(within(dialog).getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.queryByTestId("dirty-leave-dialog")).toBeNull());
    expect(router.state.location.searchStr).toContain("tab=programs");
    expect(name.value).toBe("检查版本");
    fireEvent.change(screen.getByTestId("program-exec-input"), { target: { value: "/bin/node" } });
    fireEvent.change(screen.getByTestId("program-cwd-input"), { target: { value: "/tmp" } });
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    await screen.findByTestId("program-list-pane");
    expect(vi.mocked(fetch).mock.calls.filter(([url, init]) =>
      url === "/api/programs" && init?.method === "POST")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("program-create-btn"));
    fireEvent.click(screen.getByTestId("program-mode-launch"));
    fireEvent.click(screen.getByTestId("program-form-back-btn"));
    const back = await screen.findByTestId("dirty-leave-dialog");
    fireEvent.click(within(back).getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.queryByTestId("dirty-leave-dialog")).toBeNull());
    expect(screen.getByTestId("program-mode-launch").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByTestId("studio-nav-providers"));
    const leave = await screen.findByTestId("dirty-leave-dialog");
    expect(leave.textContent).toContain("登记指定程序");
    fireEvent.click(within(leave).getByRole("button", { name: "放弃改动" }));
    await waitFor(() => expect(router.state.location.searchStr).toContain("view=providers"));
  });

  it("switches left rail [对话 | 工坊] without interrupting right chat stage and keeps single aria-current='page'", async () => {
    const { container } = renderShell();

    await screen.findByTestId("chat-stage");
    await screen.findByTestId("session-item-sess_1");

    // Only previously chatted characters appear in Tab A tree.
    const chatsPane = screen.getByTestId("rail-pane-chats");
    expect(within(chatsPane).getByText("林暮零")).toBeTruthy();
    expect(within(chatsPane).queryByText("未开聊角色")).toBeNull();

    // Exactly one aria-current="page" on active session.
    const initialCurrent = container.querySelectorAll('[aria-current="page"]');
    expect(initialCurrent.length).toBe(1);
    expect(initialCurrent[0]?.getAttribute("data-testid")).toBe(
      "session-item-sess_1",
    );

    // Bottom anchor Option C: search pill + landing link (no persona switcher button/modal).
    expect(screen.getByTestId("rail-command-palette-btn")).toBeTruthy();
    const landingLink = screen.getByTestId("rail-landing-link");
    expect(landingLink.getAttribute("aria-label")).toBe("返回星域展示页");
    expect(landingLink.getAttribute("href")).toBe("/");

    // Clicking [工坊] switches left rail ONLY — right chat stage stays mounted.
    fireEvent.click(screen.getByTestId("rail-tab-studio"));
    expect(screen.getByTestId("rail-pane-studio")).toBeTruthy();
    expect(screen.getByTestId("chat-stage")).toBeTruthy();
    expect(container.querySelectorAll('[aria-current="page"]').length).toBe(0);

    // Navigating into 角色卡 moves aria-current="page" to studio-nav-characters & reveals back-to-chat row.
    fireEvent.click(screen.getByTestId("studio-nav-characters"));
    await screen.findByTestId("character-gallery-view");
    const backBanner = screen.getByTestId("back-to-chat-banner");
    expect(backBanner.textContent).toContain("回到对话 · 初冬粥铺");

    const studioCurrent = container.querySelectorAll('[aria-current="page"]');
    expect(studioCurrent.length).toBe(1);
    expect(studioCurrent[0]?.getAttribute("data-testid")).toBe(
      "studio-nav-characters",
    );

    // Switching back to Tab A while staying on 角色卡 never double-highlights background session.
    fireEvent.click(screen.getByTestId("rail-tab-chats"));
    expect(container.querySelectorAll('[aria-current="page"]').length).toBe(0);

    // Returning via back-to-chat row switches back to chat stage.
    fireEvent.click(screen.getByTestId("rail-tab-studio"));
    fireEvent.click(screen.getByTestId("back-to-chat-banner"));
    await screen.findByTestId("chat-stage");
  });

  it("reverse-links rail tab to studio when jumping from chat header context button or persona subtitle", async () => {
    const { router } = renderShell();
    await screen.findByTestId("chat-context-btn");

    fireEvent.click(screen.getByTestId("chat-context-btn"));
    await waitFor(() => {
      expect(router.state.location.searchStr).toContain("view=context");
      expect(router.state.location.searchStr).toContain("tab=params");
    });
    expect(screen.getByTestId("rail-pane-studio")).toBeTruthy();

    // Return to chat and jump via persona subtitle (?view=personas&pick=1).
    fireEvent.click(screen.getByTestId("back-to-chat-banner"));
    await screen.findByTestId("chat-persona-trigger");
    fireEvent.click(screen.getByTestId("chat-persona-trigger"));
    await waitFor(() => {
      expect(router.state.location.search).toMatchObject({
        view: "personas",
        pick: "1",
      });
    });
    expect(screen.getByTestId("rail-pane-studio")).toBeTruthy();

    // Return to chat and jump directly to current character settings from the left header identity
    // (title or avatar), keeping the right control bar at its 4 controls, then return straight back to chat.
    fireEvent.click(screen.getByTestId("back-to-chat-banner"));
    const charSettingsBtn = await screen.findByTestId(
      "chat-character-settings-btn",
    );
    expect(
      within(screen.getByTestId("chat-header-controls")).queryByTestId(
        "chat-character-settings-btn",
      ),
    ).toBeNull();
    fireEvent.click(charSettingsBtn);
    await waitFor(() => {
      expect(router.state.location.search).toMatchObject({
        view: "character-edit",
        id: "char_1",
        session: "sess_1",
      });
    });
    expect(screen.getByTestId("rail-pane-studio")).toBeTruthy();
    const editBackBtn = await screen.findByTestId("char-edit-back-btn");
    expect(editBackBtn.textContent).toContain("返回对话");

    fireEvent.click(editBackBtn);
    await screen.findByTestId("chat-stage");
    expect(router.state.location.search).toMatchObject({
      view: "chat",
      session: "sess_1",
    });

    // Clicking the left header avatar also jumps straight to character settings.
    fireEvent.click(screen.getByTestId("chat-character-avatar-btn"));
    await waitFor(() => {
      expect(router.state.location.search).toMatchObject({
        view: "character-edit",
        id: "char_1",
        session: "sess_1",
      });
    });
    fireEvent.click(await screen.findByTestId("char-edit-back-btn"));
    await screen.findByTestId("chat-stage");

    // Narrow-screen overflow menu also exposes the character settings shortcut.
    fireEvent.click(screen.getByTestId("chat-header-overflow-btn"));
    fireEvent.click(
      await screen.findByTestId("overflow-character-settings-btn"),
    );
    await waitFor(() => {
      expect(router.state.location.search).toMatchObject({
        view: "character-edit",
        id: "char_1",
        session: "sess_1",
      });
    });
  });

  it("opens top-anchored Ctrl+K command palette and lets IME Escape pass through before closing", async () => {
    renderShell();
    await screen.findByTestId("chat-stage");

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const palette = await screen.findByTestId("command-palette");
    expect(palette.className).toContain("top-[14vh]");

    const input = screen.getByTestId("command-palette-input");
    // Simulate CJK IME composition session — Escape must not close palette.
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Escape", isComposing: true, keyCode: 229 });
    expect(screen.getByTestId("command-palette")).toBeTruthy();

    fireEvent.compositionEnd(input, { target: { value: "角色" } });
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("command-palette")).toBeNull();
    });
  });

  it("intercepts navigation with a three-way AlertDialog when dirtyGuard reports unsaved changes", async () => {
    let dirty = true;
    const discard = vi.fn(() => {
      dirty = false;
    });
    const save = vi.fn(async () => {
      dirty = false;
      return true;
    });

    const { router } = renderShell({
      initialUrl: "/app?view=character-edit&id=char_1&session=sess_1",
      dirtyGuard: {
        isDirty: () => dirty,
        discard,
        save,
        label: "林暮零",
      },
    });

    await screen.findByTestId("character-edit-view");
    fireEvent.click(screen.getByTestId("studio-nav-providers"));

    const dialog = await screen.findByTestId("dirty-leave-dialog");
    expect(dialog.textContent).toContain("林暮零");
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(screen.queryByTestId("command-palette")).toBeNull();
    expect(screen.getByRole("button", { name: "继续编辑" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "放弃改动" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "保存并离开" })).toBeTruthy();

    // Cancel keeps current route.
    fireEvent.click(screen.getByRole("button", { name: "继续编辑" }));
    await waitFor(() => {
      expect(screen.queryByTestId("dirty-leave-dialog")).toBeNull();
    });
    expect(router.state.location.searchStr).toContain("view=character-edit");

    // Save & leave calls save() and completes navigation.
    fireEvent.click(screen.getByTestId("studio-nav-providers"));
    await screen.findByTestId("dirty-leave-dialog");
    fireEvent.click(screen.getByRole("button", { name: "保存并离开" }));
    await waitFor(() => {
      expect(save).toHaveBeenCalledTimes(1);
      expect(router.state.location.searchStr).toContain("view=providers");
    });
    expect(discard).not.toHaveBeenCalled();
  });

  it("keeps newly loop-forked session URL stable while bootstrap refetch is pending, expands its collapsed character group, and awaits loop confirmation", async () => {
    const { bootstrap, detail, memories } = makeFixtures();
    const loopSession = {
      ...bootstrap.sessions[0]!,
      id: "sess_loop_2",
      title: "初冬粥铺 · 轮回 3",
      loopCount: 3,
      updatedAtMs: NOW + 1_000,
    };
    const loopDetail: SessionDetailDto = {
      ...detail,
      session: loopSession,
    };

    workspaceStorage.writeCollapsedChars(["char_1"]);

    let bootstrapCalls = 0;
    let resolveLoopFork!: (res: Response) => void;
    const neverEndingBootstrap = new Promise<Response>(() => undefined);

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/bootstrap")) {
        bootstrapCalls += 1;
        return bootstrapCalls === 1
          ? Promise.resolve(Response.json(bootstrap))
          : neverEndingBootstrap;
      }
      if (url.includes("/api/sessions/sess_1/loop-fork") && method === "POST") {
        return new Promise<Response>((resolve) => {
          resolveLoopFork = resolve;
        });
      }
      if (url.includes("/api/sessions/sess_1/memories")) {
        return Promise.resolve(Response.json(memories));
      }
      if (url.includes("/api/sessions/sess_loop_2/memories")) {
        return Promise.resolve(Response.json(memories));
      }
      if (url.includes("/api/sessions/sess_1")) {
        return Promise.resolve(Response.json(detail));
      }
      if (url.includes("/api/sessions/sess_loop_2")) {
        return Promise.resolve(Response.json(loopDetail));
      }
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    });

    const { router } = renderShell({
      initialUrl: "/app?view=chat&session=sess_1",
      skipFetchMock: true,
    });

    await screen.findByTestId("turn-row-node_1");
    expect(screen.queryByTestId("session-item-sess_1")).toBeNull();

    // Trigger loop-fork from turn overflow menu.
    const row = screen.getByTestId("turn-row-node_1");
    fireEvent.click(within(row).getByRole("button", { name: "更多消息操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /从此轮轮回/ }));
    const dialog = await screen.findByTestId("loop-fork-dialog");
    const confirmBtn = within(dialog).getByRole("button", { name: "开启轮回" });
    fireEvent.click(confirmBtn);

    // Dialog must remain open and busy while the POST is still pending.
    expect(screen.getByTestId("loop-fork-dialog")).toBeTruthy();
    expect(confirmBtn.hasAttribute("disabled")).toBe(true);

    resolveLoopFork(Response.json(loopDetail, { status: 201 }));

    await waitFor(() => {
      expect(screen.queryByTestId("loop-fork-dialog")).toBeNull();
      expect(router.state.location.searchStr).toContain("session=sess_loop_2");
    });
    // Character group automatically expands to reveal the newly forked session even while bootstrap hangs.
    expect(await screen.findByTestId("session-item-sess_loop_2")).toBeTruthy();
  });

  it("does not override a ?session= URL when its sessionDetail cache exists while bootstrap is stale", async () => {
    const { bootstrap, detail, memories } = makeFixtures();
    const freshDetail: SessionDetailDto = {
      ...detail,
      session: {
        ...bootstrap.sessions[0]!,
        id: "sess_cached_new",
        title: "刚创建的对话",
        updatedAtMs: NOW + 2_000,
      },
    };
    const emptyBootstrap: BootstrapResponse = { ...bootstrap, sessions: [] };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.endsWith("/api/bootstrap")) {
        return Response.json(emptyBootstrap);
      }
      if (url.includes("/api/sessions/sess_cached_new/memories")) {
        return Response.json(memories);
      }
      if (url.includes("/api/sessions/sess_cached_new")) {
        return Response.json(freshDetail);
      }
      return new Response("Not Found", { status: 404 });
    });

    const { router, queryClient } = renderShell({
      initialUrl: "/app?view=chat&session=sess_cached_new",
      skipFetchMock: true,
    });
    queryClient.setQueryData(["session-detail", "sess_cached_new"], freshDetail);

    await screen.findByTestId("turn-row-node_1");
    expect(router.state.location.searchStr).toContain("session=sess_cached_new");
  });

  it("mounts exactly one expand-rail-btn outside <header> when collapsed, including empty memory and error views", async () => {
    workspaceStorage.writeRailCollapsed(true);

    // 1. Normal chat & providers views
    renderShell({ initialUrl: "/app?view=chat&session=sess_1" });
    await screen.findByTestId("turn-row-node_1");
    let buttons = screen.getAllByTestId("expand-rail-btn");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.closest("header")).toBeNull();
    expect(buttons[0]?.closest("main")).not.toBeNull();

    cleanup();
    renderShell({ initialUrl: "/app?view=providers&session=sess_1" });
    await screen.findByTestId("provider-overview-view");
    buttons = screen.getAllByTestId("expand-rail-btn");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.closest("header")).toBeNull();

    // 2. Empty memory view (no session)
    cleanup();
    const { bootstrap } = makeFixtures();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ ...bootstrap, sessions: [] }),
    );
    renderShell({ initialUrl: "/app?view=memory", skipFetchMock: true });
    await waitFor(() => {
      expect(screen.getAllByTestId("expand-rail-btn")).toHaveLength(1);
    });
    expect(screen.getByTestId("expand-rail-btn").closest("header")).toBeNull();

    // 3. Bootstrap connection error page
    cleanup();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("Server error", { status: 500 }),
    );
    renderShell({ initialUrl: "/app?view=chat", skipFetchMock: true });
    await waitFor(() => {
      expect(screen.getAllByTestId("expand-rail-btn")).toHaveLength(1);
    });
    expect(screen.getByTestId("expand-rail-btn").closest("header")).toBeNull();
  });

  it("isolates active SSE stream across session switches, shows sidebar streaming dot, and recovers draft + directorNote on stop rollback", async () => {
    const encoder = new TextEncoder();
    let streamCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const liveStream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamCtrl = controller;
      },
    });
    const pushFrame = (frame: unknown) => {
      streamCtrl.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
    };

    const { bootstrap, detail, memories } = makeFixtures();
    const sess2Summary = {
      ...bootstrap.sessions[0]!,
      id: "sess_2",
      title: "旧灯塔守夜",
      activeLeafId: "node_s2_1",
      updatedAtMs: NOW - 5_000,
    };
    const multiBootstrap: BootstrapResponse = {
      ...bootstrap,
      sessions: [bootstrap.sessions[0]!, sess2Summary],
    };
    const detail2: SessionDetailDto = {
      ...detail,
      session: sess2Summary,
      ancestry: [
        {
          ...detail.ancestry[0]!,
          id: "node_s2_1",
          sessionId: "sess_2",
          content: "「灯塔今夜雾浓。」",
          siblingIds: ["node_s2_1"],
        },
      ],
    };

    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(performance.now());
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    const stopPayloads: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/bootstrap")) {
        return Response.json(multiBootstrap);
      }
      if (url.includes("/api/sessions/sess_1/turns") && method === "POST") {
        return new Response(liveStream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        });
      }
      if (url.includes("/api/sessions/sess_1/stop") && method === "POST") {
        stopPayloads.push(JSON.parse(String(init?.body ?? "null")));
        queueMicrotask(() => {
          pushFrame({
            type: "done",
            assistantNodeId: "",
            promptTokens: null,
            completionTokens: null,
            finishReason: "aborted",
            userNodeRolledBack: true,
            serverNowMs: NOW,
          });
          streamCtrl.close();
        });
        return Response.json({ stopped: true, serverNowMs: NOW });
      }
      if (url.includes("/api/sessions/sess_1/memories")) {
        return Response.json(memories);
      }
      if (url.includes("/api/sessions/sess_2/memories")) {
        return Response.json(memories);
      }
      if (url.includes("/api/sessions/sess_1")) {
        return Response.json(detail);
      }
      if (url.includes("/api/sessions/sess_2")) {
        return Response.json(detail2);
      }
      return new Response("Not Found", { status: 404 });
    });

    const { router } = renderShell({
      initialUrl: "/app?view=chat&session=sess_1",
      skipFetchMock: true,
    });

    await screen.findByTestId("turn-row-node_1");

    // Set director note + draft on sess_1 and submit.
    fireEvent.click(screen.getByTestId("director-toggle-btn"));
    fireEvent.change(screen.getByTestId("director-note-input"), {
      target: { value: "保留潮声细节" },
    });
    const textarea = screen.getByTestId(
      "composer-textarea",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "推开观星台木门" } });
    fireEvent.click(screen.getByTestId("composer-send-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("composer-stop-btn")).toBeTruthy();
    });

    pushFrame({
      type: "meta",
      turnId: "turn_cross_1",
      userNodeId: "u_cross_1",
      assistantNodeId: "pending_turn_cross_1",
      serverNowMs: NOW,
    });
    pushFrame({ type: "delta", delta: "海风吹动了星历纸页。" });

    await waitFor(() => {
      expect(screen.getByTestId("active-stream-row").textContent).toContain(
        "海风吹动了星历纸页。",
      );
    });

    // Switch to sess_2 mid-stream: sess_1 dot appears in sidebar, sess_2 stays completely isolated.
    fireEvent.click(screen.getByTestId("session-item-sess_2"));
    await screen.findByTestId("turn-row-node_s2_1");
    expect(router.state.location.searchStr).toContain("session=sess_2");
    expect(screen.queryByTestId("active-stream-row")).toBeNull();
    expect(screen.getByTestId("stream-dot-sess_1")).toBeTruthy();

    // Return to sess_1: active stream overlay is still rendered; stop triggers rollback & restores draft + directorNote.
    fireEvent.click(screen.getByTestId("session-item-sess_1"));
    await waitFor(() => {
      expect(screen.getByTestId("active-stream-row").textContent).toContain(
        "海风吹动了星历纸页。",
      );
    });

    fireEvent.click(screen.getByTestId("composer-stop-btn"));
    await waitFor(() => {
      expect(stopPayloads).toEqual([{ turnId: "turn_cross_1" }]);
      expect(screen.queryByTestId("active-stream-row")).toBeNull();
      expect(
        (screen.getByTestId("composer-textarea") as HTMLTextAreaElement).value,
      ).toBe("推开观星台木门");
    });
    expect(
      (screen.getByTestId("director-note-input") as HTMLInputElement).value,
    ).toBe("保留潮声细节");
  });

  it("replaces assistant node in place on swipe without duplicate rows and switches sibling branches via ArrowRight outside inputs", async () => {
    const encoder = new TextEncoder();
    let swipeCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const swipeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        swipeCtrl = controller;
      },
    });
    const pushFrame = (frame: unknown) => {
      swipeCtrl.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
    };

    const { bootstrap, detail, memories } = makeFixtures();
    const userNode = {
      ...detail.ancestry[0]!,
      id: "node_u1",
      role: "user" as const,
      content: "今晚潮位如何？",
      siblingIds: ["node_u1"],
      greetingIndex: null,
    };
    const assistA = {
      ...detail.ancestry[0]!,
      id: "node_a1",
      parentId: "node_u1",
      role: "assistant" as const,
      content: "旧回复版本甲",
      siblingIndex: 0,
      siblingCount: 1,
      siblingIds: ["node_a1"],
      greetingIndex: null,
    };
    const assistB = {
      ...assistA,
      id: "node_a2",
      content: "重掷新版本乙",
      siblingIndex: 1,
      siblingCount: 2,
      siblingIds: ["node_a1", "node_a2"],
    };

    let currentDetail: SessionDetailDto = {
      ...detail,
      session: { ...detail.session, activeLeafId: "node_a1", messageCount: 2 },
      ancestry: [userNode, assistA],
    };

    const selectBranchCalls: string[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(performance.now());
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/bootstrap")) {
        return Response.json(bootstrap);
      }
      if (url.includes("/api/sessions/sess_1/swipe") && method === "POST") {
        return new Response(swipeStream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        });
      }
      if (
        url.includes("/api/sessions/sess_1/select-branch") &&
        method === "POST"
      ) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          nodeId: string;
        };
        selectBranchCalls.push(body.nodeId);
        currentDetail = {
          ...currentDetail,
          session: { ...currentDetail.session, activeLeafId: body.nodeId },
          ancestry: [
            userNode,
            body.nodeId === "node_a1"
              ? { ...assistA, siblingCount: 2, siblingIds: ["node_a1", "node_a2"] }
              : assistB,
          ],
        };
        return Response.json(currentDetail);
      }
      if (url.includes("/api/sessions/sess_1/memories")) {
        return Response.json(memories);
      }
      if (url.includes("/api/sessions/sess_1")) {
        return Response.json(currentDetail);
      }
      return new Response("Not Found", { status: 404 });
    });

    renderShell({
      initialUrl: "/app?view=chat&session=sess_1",
      skipFetchMock: true,
    });

    const oldRow = await screen.findByTestId("turn-row-node_a1");
    fireEvent.click(within(oldRow).getByRole("button", { name: "重掷" }));

    await waitFor(() => {
      expect(screen.queryByTestId("turn-row-node_a1")).toBeNull();
      expect(screen.getByTestId("active-stream-row")).toBeTruthy();
    });

    pushFrame({
      type: "meta",
      turnId: "turn_sw_1",
      userNodeId: null,
      assistantNodeId: "pending_sw_1",
      serverNowMs: NOW,
    });
    pushFrame({ type: "delta", delta: "重掷新版本乙" });
    await waitFor(() => {
      expect(screen.getByTestId("active-stream-row").textContent).toContain(
        "重掷新版本乙",
      );
    });

    // Server persists node_a2 and finishes stream -> single deduplicated node_a2 row.
    currentDetail = {
      ...currentDetail,
      session: { ...currentDetail.session, activeLeafId: "node_a2" },
      ancestry: [userNode, assistB],
    };
    pushFrame({
      type: "done",
      assistantNodeId: "node_a2",
      promptTokens: 32,
      completionTokens: 8,
      finishReason: "stop",
      serverNowMs: NOW,
    });
    swipeCtrl.close();

    await waitFor(() => {
      expect(screen.queryByTestId("active-stream-row")).toBeNull();
      expect(screen.getByTestId("turn-row-node_a2")).toBeTruthy();
    });
    expect(screen.getAllByText("重掷新版本乙")).toHaveLength(1);

    // ArrowRight inside editable textarea must NOT switch branch.
    const textarea = screen.getByTestId("composer-textarea");
    fireEvent.keyDown(textarea, { key: "ArrowRight" });
    expect(selectBranchCalls).toHaveLength(0);

    // ArrowRight on non-editable window switches to sibling node_a1.
    fireEvent.keyDown(window, { key: "ArrowRight" });
    await waitFor(() => {
      expect(selectBranchCalls).toEqual(["node_a1"]);
      expect(screen.getByTestId("turn-row-node_a1")).toBeTruthy();
    });
  });

  it("supports dirty discard, character-edit start-chat dirty save intercept, and active session delete fallback", async () => {
    const { bootstrap, detail, memories } = makeFixtures();
    const sess2 = {
      ...bootstrap.sessions[0]!,
      id: "sess_2",
      title: "备用存档",
      updatedAtMs: NOW - 10_000,
    };
    const createdDetail: SessionDetailDto = {
      ...detail,
      session: {
        ...bootstrap.sessions[0]!,
        id: "sess_from_char",
        title: "林暮零的新对话",
        updatedAtMs: NOW + 5_000,
      },
    };
    const sessionsState = [bootstrap.sessions[0]!, sess2];

    let dirty = true;
    const discard = vi.fn(() => {
      dirty = false;
    });
    const save = vi.fn(async () => {
      dirty = false;
      return true;
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/bootstrap")) {
        return Response.json({ ...bootstrap, sessions: [...sessionsState] });
      }
      if (url.endsWith("/api/sessions") && method === "POST") {
        sessionsState.unshift(createdDetail.session);
        return Response.json(createdDetail, { status: 201 });
      }
      if (url.endsWith("/api/sessions/sess_from_char") && method === "DELETE") {
        const idx = sessionsState.findIndex((s) => s.id === "sess_from_char");
        if (idx >= 0) {
          sessionsState.splice(idx, 1);
        }
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/api/lorebooks")) {
        return Response.json({ lorebooks: [], serverNowMs: NOW });
      }
      if (url.endsWith("/api/presets")) {
        return Response.json({ presets: [], serverNowMs: NOW });
      }
      if (url.includes("/memories")) {
        return Response.json(memories);
      }
      if (url.includes("/api/sessions/sess_from_char")) {
        return Response.json(createdDetail);
      }
      if (url.includes("/api/sessions/sess_1")) {
        return Response.json(detail);
      }
      if (url.includes("/api/sessions/sess_2")) {
        return Response.json({ ...detail, session: sess2 });
      }
      return new Response("Not Found", { status: 404 });
    });

    const { router } = renderShell({
      initialUrl: "/app?view=character-edit&id=char_1&session=sess_1",
      dirtyGuard: {
        isDirty: () => dirty,
        discard,
        save,
        label: "林暮零",
      },
      skipFetchMock: true,
    });

    await screen.findByTestId("character-edit-view");

    // 1. Dirty discard navigates without calling save.
    fireEvent.click(screen.getByTestId("studio-nav-providers"));
    await screen.findByTestId("dirty-leave-dialog");
    fireEvent.click(screen.getByRole("button", { name: "放弃改动" }));
    await waitFor(() => {
      expect(discard).toHaveBeenCalledTimes(1);
      expect(save).not.toHaveBeenCalled();
      expect(router.state.location.searchStr).toContain("view=providers");
    });

    // 2. Return to character-edit, mark dirty, then click 发起对话 -> 保存并离开 creates & switches session.
    fireEvent.click(screen.getByTestId("studio-nav-characters"));
    await screen.findByTestId("character-gallery-view");
    fireEvent.click(screen.getByTestId("char-card-char_1"));
    await screen.findByTestId("character-edit-view");

    dirty = true;
    fireEvent.click(screen.getByTestId("char-start-chat-btn"));
    await screen.findByTestId("dirty-leave-dialog");
    fireEvent.click(screen.getByRole("button", { name: "保存并离开" }));
    await waitFor(() => {
      expect(save).toHaveBeenCalledTimes(1);
      expect(router.state.location.searchStr).toContain("view=chat");
      expect(router.state.location.searchStr).toContain("session=sess_from_char");
    });

    // 3. Delete active session via sidebar menu -> falls back to remaining most recent session (sess_1).
    fireEvent.click(screen.getByTestId("session-menu-sess_from_char"));
    fireEvent.click(await screen.findByRole("menuitem", { name: /删除/ }));
    const deleteDialog = await screen.findByTestId("delete-session-dialog");
    fireEvent.click(within(deleteDialog).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(screen.queryByTestId("delete-session-dialog")).toBeNull();
      expect(router.state.location.searchStr).toContain("session=sess_1");
    });
  });
});
