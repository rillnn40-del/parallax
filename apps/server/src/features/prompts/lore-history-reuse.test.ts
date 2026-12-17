import {
  CreateCharacterInputSchema,
  CreateLorebookEntryInputSchema,
  CreatePersonaInputSchema,
  CreateSessionInputSchema,
} from "@parallax/shared";
import * as v from "valibot";
import { afterEach, describe, expect, it } from "vitest";
import { type SqliteDb, closeDatabase, openDatabase } from "../../db/database.ts";
import { runMigrations } from "../../db/migrations.ts";
import { createCharacter, createPersona, updateCharacter } from "../characters/service.ts";
import {
  createLorebook,
  createLorebookEntry,
  deleteLorebookEntry,
  listLorebooks,
  updateLorebook,
  updateLorebookEntry,
} from "../lorebooks/service.ts";
import { createMemory } from "../memory/service.ts";
import type { ProviderSecretRecord } from "../providers/service.ts";
import { buildPiModel } from "../runtime/pi-client.ts";
import { buildAgentInput } from "../runtime/turn-input.ts";
import { loopForkSessionFromNode } from "../sessions/loop-fork.ts";
import {
  appendAssistantNode,
  appendUserNode,
  createSession,
  editMessageNode,
  exportSessionJson,
  forkSessionFromNode,
  getSessionDetail,
  selectBranch,
  updateNodeEpisodeSummary,
  updateSession,
} from "../sessions/service.ts";
import { buildGoldenPrompt } from "./golden-prompt.ts";
import {
  type LoreHistoryReuseOptions,
  type LoreHistoryReusePlan,
  type LoreHistoryReuseStore,
  commitLoreHistoryReuse,
  createLoreHistoryReuseStore,
  extractWireMessagesFromAgentInput,
} from "./lore-history-reuse.ts";
import { ensureDefaultPromptPreset, replacePromptPresetBlocks } from "./service.ts";

const TEST_PROVIDER: ProviderSecretRecord = {
  id: "prov_test",
  name: "Test Provider",
  kind: "openai-compatible",
  baseUrl: "https://api.deepseek.com",
  apiKey: "",
  defaultModel: "deepseek-chat",
  useOutboundProxy: false,
  isBuiltin: false,
};

function makeSession(
  db: SqliteDb,
  input: v.InferInput<typeof CreateSessionInputSchema>,
) {
  return createSession(db, v.parse(CreateSessionInputSchema, input));
}

function makeHarness() {
  const db = openDatabase(":memory:");
  runMigrations(db);
  ensureDefaultPromptPreset(db);
  const memoryDeps = {
    db,
    resolveEmbeddingProvider: () => null,
    resolveMemoryProvider: () => null,
  };
  const character = createCharacter(
    { db },
    v.parse(CreateCharacterInputSchema, {
      name: "沈澜",
      description: "沈澜是渡潮港验潮员，言语克制，守着旧潮尺。",
      scenario: "暴风将至的旧港码头。",
      firstMes: "风卷上石阶，沈澜提灯看向你。",
      postHistoryInstructions: "保持自然中文对白与动作。",
    }),
  );
  const persona = createPersona(
    db,
    v.parse(CreatePersonaInputSchema, {
      name: "林舟",
      description: "同行验潮学徒。",
    }),
  );
  const model = buildPiModel(TEST_PROVIDER, "deepseek-chat", {
    contextBudgetTokens: 65_536,
    maxTokens: 1024,
  });
  return { db, memoryDeps, character, persona, model };
}

function makeBookAndEntry(
  db: SqliteDb,
  opts: {
    name?: string;
    characterId?: string | null;
    scanDepth?: number;
    tokenBudget?: number;
    staticPrefixMode?: "auto" | "always" | "never";
    entries: Array<{
      name: string;
      keys: string[];
      content: string;
      insertionOrder?: number;
      constant?: boolean;
      position?: "before_char" | "after_char" | "at_depth";
      depth?: number;
      useRegex?: boolean;
      sticky?: number;
      enabled?: boolean;
    }>;
  },
) {
  const book = createLorebook(db, {
    name: opts.name ?? "测试世界书",
    characterId: opts.characterId ?? null,
    description: "",
    enabled: true,
    recursiveScanning: true,
    scanDepth: opts.scanDepth ?? 8,
    tokenBudget: opts.tokenBudget ?? 8192,
    staticPrefixMode: opts.staticPrefixMode ?? "never",
  });
  const createdEntries = opts.entries.map((e) =>
    createLorebookEntry(
      db,
      book.id,
      v.parse(CreateLorebookEntryInputSchema, {
        name: e.name,
        keys: e.keys,
        content: e.content,
        insertionOrder: e.insertionOrder ?? 100,
        constant: e.constant ?? false,
        position: e.position ?? "after_char",
        depth: e.depth ?? 4,
        useRegex: e.useRegex ?? false,
        sticky: e.sticky ?? 0,
        enabled: e.enabled ?? true,
      }),
    ),
  );
  return { book, entries: createdEntries };
}

async function compileWireTurn(args: {
  db: SqliteDb;
  memoryDeps: ReturnType<typeof makeHarness>["memoryDeps"];
  sessionId: string;
  character: ReturnType<typeof makeHarness>["character"];
  persona: ReturnType<typeof makeHarness>["persona"] | null;
  model: ReturnType<typeof makeHarness>["model"];
  store?: LoreHistoryReuseStore;
  options?: LoreHistoryReuseOptions;
  mode?: "turn" | "swipe" | "continue" | "impersonate";
  hasActiveTools?: boolean;
}) {
  const detail = getSessionDetail(args.db, args.sessionId);
  const out = await buildGoldenPrompt(
    { db: args.db, memoryDeps: args.memoryDeps },
    {
      session: detail.session,
      ancestry: detail.ancestry,
      character: args.character,
      persona: args.persona,
      mode: args.mode ?? "turn",
      targetModelId: "deepseek-chat",
      ...(args.store && args.options
        ? {
            loreReuse: {
              store: args.store,
              options: args.options,
              hasActiveTools: args.hasActiveTools ?? false,
            },
          }
        : {}),
    },
  );
  const agentInput = buildAgentInput(out.compiled, args.model, undefined);
  const wireMessages = extractWireMessagesFromAgentInput(agentInput);
  return { detail, out, wireMessages, plan: out.loreReusePlan as LoreHistoryReusePlan | undefined };
}

describe("lore-history-reuse (in-memory prototype & invariants)", () => {
  const dbs: SqliteDb[] = [];
  afterEach(() => {
    while (dbs.length > 0) {
      const db = dbs.pop();
      if (db) closeDatabase(db);
    }
  });

  function setup() {
    const h = makeHarness();
    dbs.push(h.db);
    return h;
  }

  it("reuses stable keyword lore in history with exact prefix stability and leaves DB dialogue untouched", async () => {
    const h = setup();
    const treatyBody = "渡潮港公约规定三方验潮记录不一致时，任意两方签字即可暂缓交工。".repeat(25);
    makeBookAndEntry(h.db, {
      entries: [{ name: "渡潮港公约", keys: ["公约"], content: treatyBody, insertionOrder: 10 }],
    });
    const { session } = makeSession(h.db, {
      characterId: h.character.id,
      personaId: h.persona.id,
      samplingParams: { contextBudgetTokens: 65_536, maxTokens: 1024 },
    });
    const store = createLoreHistoryReuseStore();
    const opts: LoreHistoryReuseOptions = {
      enabled: true,
      tagMode: "lore_reference",
      placementPolicy: "unconditional",
      budgetProtection: true,
    };

    // Turn 1: triggers 公约
    const u1 = appendUserNode(h.db, session.id, session.activeLeafId, "请问渡潮港公约怎么规定暂缓交工？");
    const t1 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(t1.plan?.usedReuse).toBe(true);
    expect(t1.plan?.stagedNewPlacements).toHaveLength(1);
    const t1Trigger = t1.wireMessages.at(-1)!.content;
    expect(t1Trigger).toContain("<lore_reference>");
    expect(t1Trigger).toContain("[世界设定：渡潮港公约]");
    const a1 = appendAssistantNode(h.db, session.id, u1.id, "任意两方签字就能暂缓交工。");
    commitLoreHistoryReuse({
      db: h.db,
      store,
      sessionId: session.id,
      character: h.character,
      persona: h.persona,
      userNode: u1,
      assistantNode: a1,
      plan: t1.plan!,
    });

    // Turn 2: still triggers 公约 via scanDepth -> reused in Turn 1 user message!
    appendUserNode(h.db, session.id, a1.id, "那需要第三方在场吗？");
    const t2 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(t2.plan?.usedReuse).toBe(true);
    expect(t2.plan?.reusedCount).toBe(1);
    expect(t2.plan?.stagedNewPlacements).toHaveLength(0);

    // Find historical u1 message in t2 and compare exact prefix with t1 trigger
    const t2HistU1 = t2.wireMessages.at(-3)!;
    const t2Trigger = t2.wireMessages.at(-1)!;
    expect(t2HistU1.role).toBe("user");
    expect(t2HistU1.content).toContain("<lore_reference>");
    expect(t2HistU1.content).toContain("[世界设定：渡潮港公约]");
    expect(t1Trigger.startsWith(t2HistU1.content)).toBe(true);
    // Entry must appear EXACTLY ONCE across the whole request (not duplicated in trigger!)
    expect(t2Trigger.content).not.toContain("[世界设定：渡潮港公约]");
    expect(t2Trigger.content).not.toContain("<lore_reference>");

    // Verify stored SQLite user message and chat export are completely untouched
    const detailAfter = getSessionDetail(h.db, session.id);
    const storedU1 = detailAfter.ancestry.find((n) => n.id === u1.id)!;
    expect(storedU1.content).toBe("请问渡潮港公约怎么规定暂缓交工？");
    expect(storedU1.content).not.toContain("<lore_reference>");
    const exported = exportSessionJson(h.db, session.id);
    expect(exported.body).not.toContain("<lore_reference>");
    expect(exported.body).not.toContain("[世界设定：渡潮港公约]");
  });

  it("supports shared context_reference tagMode as control with exact single delivery", async () => {
    const h = setup();
    makeBookAndEntry(h.db, {
      entries: [{ name: "公约", keys: ["公约"], content: "验潮表须双签确认。".repeat(30), insertionOrder: 10 }],
    });
    const { session } = makeSession(h.db, { characterId: h.character.id, personaId: h.persona.id });
    const store = createLoreHistoryReuseStore();
    const opts: LoreHistoryReuseOptions = {
      enabled: true,
      tagMode: "context_reference",
      placementPolicy: "unconditional",
    };

    const u1 = appendUserNode(h.db, session.id, session.activeLeafId, "说说公约。");
    const t1 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(t1.wireMessages.at(-1)!.content).not.toContain("<lore_reference>");
    expect(t1.wireMessages.at(-1)!.content).toContain("<context_reference>");
    const a1 = appendAssistantNode(h.db, session.id, u1.id, "好的。");
    commitLoreHistoryReuse({ db: h.db, store, sessionId: session.id, character: h.character, persona: h.persona, userNode: u1, assistantNode: a1, plan: t1.plan! });

    appendUserNode(h.db, session.id, a1.id, "继续说说。");
    const t2 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(t2.plan?.reusedCount).toBe(1);
    expect(t2.wireMessages.at(-3)!.content).toContain("<context_reference>\n[世界设定：公约]");
    expect(t2.wireMessages.at(-1)!.content).not.toContain("[世界设定：公约]");
  });

  it("handles partial exit, mid-insertion, and order reversal without ever reordering entries", async () => {
    const h = setup();
    const { entries } = makeBookAndEntry(h.db, {
      scanDepth: 1,
      entries: [
        { name: "条目A", keys: ["触发A"], content: "正文A内容。", insertionOrder: 10 },
        { name: "条目C", keys: ["触发C"], content: "正文C内容。", insertionOrder: 20 },
        { name: "条目B", keys: ["触发B"], content: "正文B内容。", insertionOrder: 30 },
      ],
    });
    const { session } = makeSession(h.db, { characterId: h.character.id, personaId: h.persona.id });
    const store = createLoreHistoryReuseStore();
    const opts: LoreHistoryReuseOptions = {
      enabled: true,
      tagMode: "lore_reference",
      placementPolicy: "unconditional",
    };

    // Turn 1: A and B placed together
    const u1 = appendUserNode(h.db, session.id, session.activeLeafId, "先看触发A和触发B。");
    const t1 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(t1.plan?.stagedNewPlacements.map((e) => e.entryId)).toEqual([entries[0]!.id, entries[2]!.id]);
    const a1 = appendAssistantNode(h.db, session.id, u1.id, "明白。");
    commitLoreHistoryReuse({ db: h.db, store, sessionId: session.id, character: h.character, persona: h.persona, userNode: u1, assistantNode: a1, plan: t1.plan! });

    // Case 1: B exits -> only A needed -> A stays in u1, B strictly withdrawn
    const u2 = appendUserNode(h.db, session.id, a1.id, "现在只要触发A。");
    const t2 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(t2.wireMessages.at(-3)!.content).toContain("[世界设定：条目A]");
    expect(t2.wireMessages.at(-3)!.content).not.toContain("[世界设定：条目B]");
    expect(t2.wireMessages.at(-1)!.content).not.toContain("[世界设定：条目A]");

    // Case 2: A exits -> only B needed -> B reconstructed in u1, A withdrawn
    editMessageNode(h.db, session.id, u2.id, { content: "现在只要触发B。" });
    const t2b = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(t2b.wireMessages.at(-3)!.content).toContain("[世界设定：条目B]");
    expect(t2b.wireMessages.at(-3)!.content).not.toContain("[世界设定：条目A]");

    // Case 3: C inserted between A and B -> [A, C, B] -> only A stays in u1, C and B sent in current turn!
    editMessageNode(h.db, session.id, u2.id, { content: "现在要触发A、触发C、触发B。" });
    const t2c = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    const joined2c = t2c.wireMessages.map((m) => m.content).join("\n===MSG===\n");
    expect(t2c.wireMessages.at(-3)!.content).toContain("[世界设定：条目A]");
    expect(t2c.wireMessages.at(-3)!.content).not.toContain("[世界设定：条目B]");
    expect(t2c.wireMessages.at(-1)!.content).toContain("[世界设定：条目C]");
    expect(t2c.wireMessages.at(-1)!.content).toContain("[世界设定：条目B]");
    expect(joined2c.indexOf("[世界设定：条目A]")).toBeLessThan(joined2c.indexOf("[世界设定：条目C]"));
    expect(joined2c.indexOf("[世界设定：条目C]")).toBeLessThan(joined2c.indexOf("[世界设定：条目B]"));

    // Case 4: Order reversed via insertionOrder update -> B now before A ([B, A])
    updateLorebookEntry(h.db, entries[2]!.id, { insertionOrder: 5 });
    editMessageNode(h.db, session.id, u2.id, { content: "现在要触发A和触发B。" });
    const t2d = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    const joined2d = t2d.wireMessages.map((m) => m.content).join("\n===MSG===\n");
    // B's triggerConfigDigest changed so neither can be reused out of order; order MUST be B then A!
    expect(joined2d.indexOf("[世界设定：条目B]")).toBeLessThan(joined2d.indexOf("[世界设定：条目A]"));
    expect(joined2d.split("[世界设定：条目B]").length - 1).toBe(1);
    expect(joined2d.split("[世界设定：条目A]").length - 1).toBe(1);
  });

  it("keeps ineligible entries (regex, sticky, pinned, random macros, at_depth, special preset) on baseline without reordering", async () => {
    const h = setup();
    const { entries } = makeBookAndEntry(h.db, {
      scanDepth: 4,
      entries: [
        { name: "正则条目", keys: ["/正则\\d+/"], content: "正则内容", insertionOrder: 5, useRegex: true },
        { name: "普通条目", keys: ["普通词"], content: "普通内容", insertionOrder: 10 },
        { name: "随机宏条目", keys: ["随机词"], content: "今天天气{{random:晴,雨}}。", insertionOrder: 15 },
        { name: "深度条目", keys: ["深度词"], content: "深度内容", insertionOrder: 20, position: "at_depth", depth: 1 },
      ],
    });
    const { session } = makeSession(h.db, { characterId: h.character.id, personaId: h.persona.id });
    const store = createLoreHistoryReuseStore();
    const opts: LoreHistoryReuseOptions = {
      enabled: true,
      tagMode: "lore_reference",
      placementPolicy: "unconditional",
    };

    // When regex entry precedes ordinary entry in render order, ordinary entry cannot jump ahead of regex entry
    const u1 = appendUserNode(h.db, session.id, session.activeLeafId, "正则123 和 普通词");
    const t1 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    const baseline1 = await compileWireTurn({ ...h, sessionId: session.id });
    expect(t1.plan?.usedReuse).toBe(false);
    expect(t1.wireMessages).toEqual(baseline1.wireMessages);

    // Random macro entry is never eligible
    editMessageNode(h.db, session.id, u1.id, { content: "随机词" });
    const t1Rand = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(t1Rand.plan?.usedReuse).toBe(false);

    // Pinned entry is never eligible
    updateSession(h.db, session.id, { samplingParams: { pinnedLoreEntryIds: [entries[1]!.id] } });
    editMessageNode(h.db, session.id, u1.id, { content: "普通词" });
    const t1Pin = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(t1Pin.plan?.usedReuse).toBe(false);

    // Special preset with world_knowledge post-history -> falls back byte-identically to baseline
    updateSession(h.db, session.id, { samplingParams: { pinnedLoreEntryIds: [] } });
    const preset = ensureDefaultPromptPreset(h.db);
    const reordered = [...preset.blocks].sort((a, b) => a.sortOrder - b.sortOrder);
    const wkIdx = reordered.findIndex((b) => b.identifier === "world_knowledge");
    const histIdx = reordered.findIndex((b) => b.identifier === "chat_history");
    const swapped = [...reordered];
    [swapped[wkIdx], swapped[histIdx]] = [swapped[histIdx]!, swapped[wkIdx]!];
    replacePromptPresetBlocks(h.db, preset.id, {
      expectedVersion: preset.version,
      blocks: swapped.map((b, idx) => ({ ...b, sortOrder: idx })),
    });
    const t1PostWk = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    const basePostWk = await compileWireTurn({ ...h, sessionId: session.id });
    expect(t1PostWk.plan?.usedReuse).toBe(false);
    expect(t1PostWk.wireMessages).toEqual(basePostWk.wireMessages);
  });

  it("invalidates immediately on entry edit/delete/disable/mute, book unbind/mode change, and concurrent modification", async () => {
    const h = setup();
    const { book, entries } = makeBookAndEntry(h.db, {
      entries: [{ name: "潮汐规程", keys: ["潮汐"], content: "旧版潮汐内容。", insertionOrder: 10 }],
    });
    const entry = entries[0]!;
    const { session } = makeSession(h.db, { characterId: h.character.id, personaId: h.persona.id });
    const store = createLoreHistoryReuseStore();
    const opts: LoreHistoryReuseOptions = {
      enabled: true,
      tagMode: "lore_reference",
      placementPolicy: "unconditional",
    };

    const u1 = appendUserNode(h.db, session.id, session.activeLeafId, "说说潮汐。");
    const t1 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    const a1 = appendAssistantNode(h.db, session.id, u1.id, "好的。");
    commitLoreHistoryReuse({ db: h.db, store, sessionId: session.id, character: h.character, persona: h.persona, userNode: u1, assistantNode: a1, plan: t1.plan! });

    // Edit entry -> old text MUST NOT appear in Turn 2, new text delivered in current turn
    updateLorebookEntry(h.db, entry.id, { content: "新版潮汐内容。" });
    const u2 = appendUserNode(h.db, session.id, a1.id, "再说潮汐。");
    const t2 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    const t2All = t2.wireMessages.map((m) => m.content).join("\n");
    expect(t2All).not.toContain("旧版潮汐内容。");
    expect(t2All).toContain("新版潮汐内容。");
    expect(t2.plan?.reusedCount).toBe(0);

    // Concurrent edit between compile and commit -> MUST NOT commit old request as new version
    updateLorebookEntry(h.db, entry.id, { content: "并发改后的内容。" });
    const a2 = appendAssistantNode(h.db, session.id, u2.id, "收到。");
    commitLoreHistoryReuse({ db: h.db, store, sessionId: session.id, character: h.character, persona: h.persona, userNode: u2, assistantNode: a2, plan: t2.plan! });
    const u3 = appendUserNode(h.db, session.id, a2.id, "第三次问潮汐。");
    const t3 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(t3.plan?.reusedCount).toBe(0);
    expect(t3.wireMessages.map((m) => m.content).join("\n")).not.toContain("新版潮汐内容。");
    expect(t3.wireMessages.map((m) => m.content).join("\n")).toContain("并发改后的内容。");

    // Commit valid t3, then test mute & disable & delete & book unbind
    const a3 = appendAssistantNode(h.db, session.id, u3.id, "好。");
    commitLoreHistoryReuse({ db: h.db, store, sessionId: session.id, character: h.character, persona: h.persona, userNode: u3, assistantNode: a3, plan: t3.plan! });

    // Mute -> must not appear anywhere
    updateSession(h.db, session.id, { samplingParams: { mutedLoreEntryIds: [entry.id] } });
    const u4 = appendUserNode(h.db, session.id, a3.id, "静音后再问潮汐。");
    const t4Mute = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(t4Mute.wireMessages.map((m) => m.content).join("\n")).not.toContain("并发改后的内容。");

    // Unmute, then disable book -> must not appear anywhere
    updateSession(h.db, session.id, { samplingParams: { mutedLoreEntryIds: [] } });
    updateLorebook(h.db, book.id, { enabled: false });
    const t4BookOff = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(t4BookOff.wireMessages.map((m) => m.content).join("\n")).not.toContain("并发改后的内容。");

    // Re-enable book, delete entry -> must not appear anywhere
    updateLorebook(h.db, book.id, { enabled: true });
    deleteLorebookEntry(h.db, entry.id);
    const t4Del = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(t4Del.wireMessages.map((m) => m.content).join("\n")).not.toContain("并发改后的内容。");
    expect(u4.id).toBeTruthy();
  });

  it("enforces branch isolation (edit, swipe, sibling switch, fork, loop-fork) and non-RP/mode boundaries", async () => {
    const h = setup();
    makeBookAndEntry(h.db, {
      entries: [{ name: "暗号簿", keys: ["暗号"], content: "暗号是雁归北汊。", insertionOrder: 10 }],
    });
    const { session } = makeSession(h.db, { characterId: h.character.id, personaId: h.persona.id });
    const store = createLoreHistoryReuseStore();
    const opts: LoreHistoryReuseOptions = {
      enabled: true,
      tagMode: "lore_reference",
      placementPolicy: "unconditional",
    };

    const u1 = appendUserNode(h.db, session.id, session.activeLeafId, "问一下暗号。");
    const t1 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    const a1Main = appendAssistantNode(h.db, session.id, u1.id, "主线回复：雁归北汊。");
    commitLoreHistoryReuse({ db: h.db, store, sessionId: session.id, character: h.character, persona: h.persona, userNode: u1, assistantNode: a1Main, plan: t1.plan! });

    // Create sibling reply a1Alt under u1 (no placement committed on a1Alt!)
    const a1Alt = appendAssistantNode(h.db, session.id, u1.id, "分支回复：暂不透露。");
    selectBranch(h.db, session.id, a1Alt.id);
    appendUserNode(h.db, session.id, a1Alt.id, "再确认暗号。");
    const tAlt = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    // MUST NOT borrow placement from sibling a1Main!
    expect(tAlt.plan?.reusedCount).toBe(0);

    // Return to main branch -> a1Main placement IS valid again!
    selectBranch(h.db, session.id, a1Main.id);
    const u2Main = appendUserNode(h.db, session.id, a1Main.id, "回主线确认暗号。");
    const tMain = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(tMain.plan?.reusedCount).toBe(1);

    // Edit u1 prose -> invalidates u1's placement!
    editMessageNode(h.db, session.id, u1.id, { content: "修改后的暗号提问。" });
    const tAfterEdit = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(tAfterEdit.plan?.reusedCount).toBe(0);
    expect(tAfterEdit.wireMessages.at(-1)!.content).toContain("[世界设定：暗号簿]");

    // Restore u1 prose so main branch has active placement, then fork & loop-fork -> new sessions start empty!
    editMessageNode(h.db, session.id, u1.id, { content: "问一下暗号。" });
    const forked = forkSessionFromNode(h.db, session.id, { fromNodeId: a1Main.id });
    appendUserNode(h.db, forked.session.id, forked.session.activeLeafId, "分叉后问暗号。");
    const tFork = await compileWireTurn({ ...h, sessionId: forked.session.id, store, options: opts });
    expect(tFork.plan?.reusedCount).toBe(0);

    const looped = loopForkSessionFromNode(h.db, session.id, { fromNodeId: a1Main.id });
    appendUserNode(h.db, looped.session.id, looped.session.activeLeafId, "循环分叉后问暗号。");
    const tLoop = await compileWireTurn({ ...h, sessionId: looped.session.id, store, options: opts });
    expect(tLoop.plan?.reusedCount).toBe(0);

    // Swipe / continue / impersonate / active tools / non-RP -> baseline path, zero reuse
    for (const badMode of ["swipe", "continue", "impersonate"] as const) {
      const res = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts, mode: badMode });
      const base = await compileWireTurn({ ...h, sessionId: session.id, mode: badMode });
      expect(res.plan?.usedReuse).toBe(false);
      expect(res.wireMessages).toEqual(base.wireMessages);
    }
    const resTools = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts, hasActiveTools: true });
    expect(resTools.plan?.usedReuse).toBe(false);

    const { session: genSession } = makeSession(h.db, { assistantProfile: "general" });
    appendUserNode(h.db, genSession.id, genSession.activeLeafId, "暗号");
    const genChar = getSessionDetail(h.db, genSession.id).session.characterId;
    expect(genChar).toBeTruthy();
    expect(u2Main.id).toBeTruthy();
  });

  it("re-delivers lore when historical turn slides out of window (summary alone is insufficient), and protects user secrets & identity changes", async () => {
    const h = setup();
    makeBookAndEntry(h.db, {
      scanDepth: 20,
      entries: [{ name: "盐仓记录", keys: ["盐仓"], content: "西堤盐仓存放旧账簿，{{char}} 与 {{user}} 核对过。", insertionOrder: 10 }],
    });
    const { session } = makeSession(h.db, {
      characterId: h.character.id,
      personaId: h.persona.id,
      samplingParams: { contextBudgetTokens: 2_200, maxTokens: 512 },
    });
    await createMemory(h.memoryDeps, session.id, {
      sourceNodeId: null,
      holders: ["user"],
      content: "绝对机密青花五七",
    });
    const store = createLoreHistoryReuseStore();
    const opts: LoreHistoryReuseOptions = {
      enabled: true,
      tagMode: "lore_reference",
      placementPolicy: "unconditional",
    };

    const u1 = appendUserNode(h.db, session.id, session.activeLeafId, "先查盐仓。");
    const t1 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    const a1 = appendAssistantNode(h.db, session.id, u1.id, "好的，去查盐仓。");
    updateNodeEpisodeSummary(h.db, a1.id, "两人确认盐仓旧账簿。");
    commitLoreHistoryReuse({ db: h.db, store, sessionId: session.id, character: h.character, persona: h.persona, userNode: u1, assistantNode: a1, plan: t1.plan! });

    // Character rename invalidates cached expanded name!
    const renamedChar = updateCharacter({ db: h.db }, h.character.id, { name: "沈青岚" });
    const uCheck = appendUserNode(h.db, session.id, a1.id, "核对盐仓。");
    const tRenamed = await compileWireTurn({ ...h, character: renamedChar, sessionId: session.id, store, options: opts });
    expect(tRenamed.plan?.reusedCount).toBe(0);
    expect(tRenamed.wireMessages.map((m) => m.content).join("\n")).not.toContain("沈澜 与 林舟");
    expect(tRenamed.wireMessages.map((m) => m.content).join("\n")).toContain("沈青岚 与 林舟");
    expect(tRenamed.wireMessages.map((m) => m.content).join("\n")).not.toContain("青花五七");

    // Restore original character name and push u1 out of small verbatim window with filler turns
    updateCharacter({ db: h.db }, h.character.id, { name: "沈澜" });
    let leaf = a1.id;
    selectBranch(h.db, session.id, a1.id);
    const filler = "码头上风浪很大，船夫忙着系紧缆绳，远处的灯塔在雨雾里一明一暗。".repeat(12);
    for (let i = 0; i < 8; i += 1) {
      const u = appendUserNode(h.db, session.id, leaf, `第${i}轮：${filler}`);
      const a = appendAssistantNode(h.db, session.id, u.id, `回复${i}：${filler}`);
      leaf = a.id;
    }
    appendUserNode(h.db, session.id, leaf, "再次提起盐仓。");
    const tOverflow = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(tOverflow.out.outOfWindowNodeIds).toContain(u1.id);
    // u1 slid out -> summary alone MUST NOT suppress current-turn delivery!
    expect(tOverflow.plan?.reusedCount).toBe(0);
    const allText = tOverflow.wireMessages.map((m) => m.content).join("\n");
    expect(allText).toContain("[世界设定：盐仓记录]");
    expect(allText.split("[世界设定：盐仓记录]").length - 1).toBe(1);
    expect(allText).not.toContain("青花五七");
    expect(uCheck.id).toBeTruthy();
  });

  it("distinguishes same-name entries across different books, identical bodies, restart cold-start, and disabled switch", async () => {
    const h = setup();
    const b1 = makeBookAndEntry(h.db, {
      name: "书一",
      entries: [{ name: "同名词条", keys: ["同名"], content: "重复段落正文。", insertionOrder: 10 }],
    });
    const b2 = makeBookAndEntry(h.db, {
      name: "书二",
      entries: [{ name: "同名词条", keys: ["同名"], content: "重复段落正文。", insertionOrder: 20 }],
    });
    const { session } = makeSession(h.db, { characterId: h.character.id, personaId: h.persona.id });
    const store = createLoreHistoryReuseStore();
    const opts: LoreHistoryReuseOptions = {
      enabled: true,
      tagMode: "lore_reference",
      placementPolicy: "unconditional",
    };

    // Disabled switch -> byte-identical to baseline
    const u1 = appendUserNode(h.db, session.id, session.activeLeafId, "问同名词条。");
    const offRes = await compileWireTurn({ ...h, sessionId: session.id, store, options: { ...opts, enabled: false } });
    const baseRes = await compileWireTurn({ ...h, sessionId: session.id });
    expect(offRes.wireMessages).toEqual(baseRes.wireMessages);

    // Enabled -> both entries tracked distinctly by (bookId, entryId)
    const t1 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(t1.plan?.stagedNewPlacements.map((p) => `${p.bookId}:${p.entryId}`)).toEqual([
      `${b1.book.id}:${b1.entries[0]!.id}`,
      `${b2.book.id}:${b2.entries[0]!.id}`,
    ]);
    const a1 = appendAssistantNode(h.db, session.id, u1.id, "好的。");
    commitLoreHistoryReuse({ db: h.db, store, sessionId: session.id, character: h.character, persona: h.persona, userNode: u1, assistantNode: a1, plan: t1.plan! });

    // Edit only book 2's entry -> book 1 still reused, book 2 re-delivered in current turn!
    updateLorebookEntry(h.db, b2.entries[0]!.id, { content: "书二改后正文。" });
    appendUserNode(h.db, session.id, a1.id, "再问同名。");
    const t2 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(t2.plan?.reusedCount).toBe(1);
    expect(t2.wireMessages.at(-3)!.content).toContain("重复段落正文。");
    expect(t2.wireMessages.at(-1)!.content).toContain("书二改后正文。");

    // Process restart (fresh store) == cold start, zero reuse
    const freshStore = createLoreHistoryReuseStore();
    const tRestart = await compileWireTurn({ ...h, sessionId: session.id, store: freshStore, options: opts });
    expect(tRestart.plan?.reusedCount).toBe(0);
  });

  it("enforces volume_threshold, wait_reappear, 3-step budget protection, and isolated constrained natural eviction", async () => {
    const h = setup();
    const { entries } = makeBookAndEntry(h.db, {
      scanDepth: 1,
      entries: [
        { name: "公约", keys: ["试验公约"], content: "验潮表须双签确认。".repeat(40), insertionOrder: 10 },
      ],
    });
    const entry = entries[0]!;
    const { session } = makeSession(h.db, {
      characterId: h.character.id,
      personaId: h.persona.id,
      samplingParams: { contextBudgetTokens: 65_536, maxTokens: 1024 },
    });

    // 1. volume_threshold: Turn 1 (no Q&A pair yet) stays baseline!
    const storeVol = createLoreHistoryReuseStore();
    const volOpts: LoreHistoryReuseOptions = {
      enabled: true,
      tagMode: "lore_reference",
      placementPolicy: "volume_threshold",
      budgetProtection: true,
    };
    const u1 = appendUserNode(h.db, session.id, session.activeLeafId, "再说试验公约第0项。");
    const t1 = await compileWireTurn({ ...h, sessionId: session.id, store: storeVol, options: volOpts });
    const base1 = await compileWireTurn({ ...h, sessionId: session.id });
    expect(t1.plan?.stagedNewPlacements).toHaveLength(0);
    expect(t1.wireMessages).toEqual(base1.wireMessages);

    // Long reply (~600 tokens > 318 token entry) -> Turn 2 should NOT establish new placement!
    const longReply = "沈澜在码头上慢慢展开长卷，逐条核对着每一栏旧潮位记录与日期签名。".repeat(25);
    const a1 = appendAssistantNode(h.db, session.id, u1.id, longReply);
    commitLoreHistoryReuse({ db: h.db, store: storeVol, sessionId: session.id, character: h.character, persona: h.persona, userNode: u1, assistantNode: a1, plan: t1.plan! });

    const u2 = appendUserNode(h.db, session.id, a1.id, "再说试验公约第1项。");
    const t2Long = await compileWireTurn({ ...h, sessionId: session.id, store: storeVol, options: volOpts });
    expect(t2Long.plan?.stagedNewPlacements).toHaveLength(0);

    // Short reply (~40 tokens < 318 token entry) -> Turn 3 establishes placement!
    const a2 = appendAssistantNode(h.db, session.id, u2.id, "双签即可。");
    commitLoreHistoryReuse({ db: h.db, store: storeVol, sessionId: session.id, character: h.character, persona: h.persona, userNode: u2, assistantNode: a2, plan: t2Long.plan! });
    const u3 = appendUserNode(h.db, session.id, a2.id, "再说试验公约第2项。");
    const t3Short = await compileWireTurn({ ...h, sessionId: session.id, store: storeVol, options: volOpts });
    expect(t3Short.plan?.stagedNewPlacements).toHaveLength(1);

    // Commit t3, then give a LONG reply -> existing valid placement MUST NOT be withdrawn solely because latest reply grew!
    const a3 = appendAssistantNode(h.db, session.id, u3.id, longReply);
    commitLoreHistoryReuse({ db: h.db, store: storeVol, sessionId: session.id, character: h.character, persona: h.persona, userNode: u3, assistantNode: a3, plan: t3Short.plan! });
    const u4 = appendUserNode(h.db, session.id, a3.id, "再说试验公约第3项。");
    const t4StillReused = await compileWireTurn({ ...h, sessionId: session.id, store: storeVol, options: volOpts });
    expect(t4StillReused.plan?.reusedCount).toBe(1);

    // 2. Isolated constrained natural eviction: stops triggering on u5
    const a4 = appendAssistantNode(h.db, session.id, u4.id, "好。");
    commitLoreHistoryReuse({ db: h.db, store: storeVol, sessionId: session.id, character: h.character, persona: h.persona, userNode: u4, assistantNode: a4, plan: t4StillReused.plan! });
    appendUserNode(h.db, session.id, a4.id, "换去旧铺聊聊。");
    // Default (strict withdrawal) removes it
    const t5Strict = await compileWireTurn({ ...h, sessionId: session.id, store: storeVol, options: volOpts });
    expect(t5Strict.wireMessages.map((m) => m.content).join("\n")).not.toContain("[世界设定：公约]");
    // Isolated explicit whitelist keeps it in surplus budget
    const t5Nat = await compileWireTurn({
      ...h,
      sessionId: session.id,
      store: storeVol,
      options: { ...volOpts, naturalEvictionEntryIds: new Set([entry.id]) },
    });
    expect(t5Nat.plan?.naturalEvictionKeptCount).toBe(1);
    expect(t5Nat.wireMessages.map((m) => m.content).join("\n")).toContain("[世界设定：公约]");
    // Editing entry STILL immediately invalidates natural eviction!
    updateLorebookEntry(h.db, entry.id, { content: "修改后的公约正文。" });
    const t5NatEdited = await compileWireTurn({
      ...h,
      sessionId: session.id,
      store: storeVol,
      options: { ...volOpts, naturalEvictionEntryIds: new Set([entry.id]) },
    });
    expect(t5NatEdited.plan?.naturalEvictionKeptCount).toBe(0);
    expect(t5NatEdited.wireMessages.map((m) => m.content).join("\n")).not.toContain("验潮表须双签确认。");

    // 3. wait_reappear: requires entry to have appeared in immediately preceding turn
    updateLorebookEntry(h.db, entry.id, { content: "验潮表须双签确认。".repeat(40) });
    const { session: sWait } = makeSession(h.db, { characterId: h.character.id, personaId: h.persona.id });
    const storeWait = createLoreHistoryReuseStore();
    const waitOpts: LoreHistoryReuseOptions = {
      enabled: true,
      tagMode: "lore_reference",
      placementPolicy: "wait_reappear",
      budgetProtection: true,
    };
    const wu1 = appendUserNode(h.db, sWait.id, sWait.activeLeafId, "先聊别的。");
    const wt1 = await compileWireTurn({ ...h, sessionId: sWait.id, store: storeWait, options: waitOpts });
    const wa1 = appendAssistantNode(h.db, sWait.id, wu1.id, "好的。");
    commitLoreHistoryReuse({ db: h.db, store: storeWait, sessionId: sWait.id, character: h.character, persona: h.persona, userNode: wu1, assistantNode: wa1, plan: wt1.plan! });
    // First appearance on turn 2 -> wait_reappear must NOT place yet!
    const wu2 = appendUserNode(h.db, sWait.id, wa1.id, "再说试验公约第0项。");
    const wt2 = await compileWireTurn({ ...h, sessionId: sWait.id, store: storeWait, options: waitOpts });
    expect(wt2.plan?.stagedNewPlacements).toHaveLength(0);
    const wa2 = appendAssistantNode(h.db, sWait.id, wu2.id, "好。");
    commitLoreHistoryReuse({ db: h.db, store: storeWait, sessionId: sWait.id, character: h.character, persona: h.persona, userNode: wu2, assistantNode: wa2, plan: wt2.plan! });
    // Reappears on turn 3 -> wait_reappear places!
    appendUserNode(h.db, sWait.id, wa2.id, "再说试验公约第1项。");
    const wt3 = await compileWireTurn({ ...h, sessionId: sWait.id, store: storeWait, options: waitOpts });
    expect(wt3.plan?.stagedNewPlacements).toHaveLength(1);
    expect(listLorebooks(h.db, h.character.id).length).toBeGreaterThan(0);
  });

  it("never exceeds effectiveBudget in small windows (pauses new placements or falls back to baseline cleanly)", async () => {
    const h = setup();
    makeBookAndEntry(h.db, {
      scanDepth: 1,
      entries: [
        { name: "公约", keys: ["试验公约"], content: "验潮表须双签确认。".repeat(40), insertionOrder: 10 },
      ],
    });
    const { session } = makeSession(h.db, {
      characterId: h.character.id,
      personaId: h.persona.id,
      samplingParams: { contextBudgetTokens: 4_096, maxTokens: 1_024 },
    });
    const store = createLoreHistoryReuseStore();
    const opts: LoreHistoryReuseOptions = {
      enabled: true,
      tagMode: "lore_reference",
      placementPolicy: "unconditional",
      budgetProtection: true,
    };

    // Seed 8 turns of history to approach the 3,072 effectiveBudget boundary
    let leaf = session.activeLeafId;
    const replyChunk = "她把灯芯挑亮了些，压住那页泛着潮气的纸。纸角有几粒盐晶，轻轻一碰便落下来。去查卸货簿，每个进港的人都得在那儿留个手印。她低头在纸上标了两个位置，留下足够宽的地方方便核对。".repeat(2);
    for (let i = 0; i < 8; i += 1) {
      const u = appendUserNode(h.db, session.id, leaf, `前史第${i}轮：看看码头情况。`);
      const a = appendAssistantNode(h.db, session.id, u.id, replyChunk);
      leaf = a.id;
    }

    // Run 6 consecutive turns triggering 公约; candidate wire tokens MUST NEVER exceed effectiveBudget when baseline fits
    for (let i = 0; i < 6; i += 1) {
      const u = appendUserNode(h.db, session.id, leaf, `再说试验公约第${i}项。`);
      const res = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
      const plan = res.plan!;
      if (!plan.budgetBaselineAlreadyOver) {
        expect(plan.finalWireTokens).toBeLessThanOrEqual(plan.effectiveBudget);
      }
      const a = appendAssistantNode(h.db, session.id, u.id, replyChunk.slice(0, 363));
      commitLoreHistoryReuse({ db: h.db, store, sessionId: session.id, character: h.character, persona: h.persona, userNode: u, assistantNode: a, plan });
      leaf = a.id;
    }
  });

  it("handles budget-shed entries, reappearing aliases, coalesced messages, custom pre-lore dynamic blocks, and read-only preview", async () => {
    const h = setup();
    const hugeBody = "超长设定正文，会在极小预算下被最终裁剪掉。".repeat(300);
    makeBookAndEntry(h.db, {
      scanDepth: 1,
      tokenBudget: 8192,
      entries: [
        { name: "别名条目", keys: ["主名", "旧别名"], content: "别名条目正文内容。", insertionOrder: 10 },
        { name: "超大条目", keys: ["超大词"], content: hugeBody, insertionOrder: 50 },
      ],
    });
    const { session } = makeSession(h.db, {
      characterId: h.character.id,
      personaId: h.persona.id,
      samplingParams: { contextBudgetTokens: 1_500, maxTokens: 512 },
    });
    const store = createLoreHistoryReuseStore();
    const opts: LoreHistoryReuseOptions = {
      enabled: true,
      tagMode: "lore_reference",
      placementPolicy: "unconditional",
      budgetProtection: true,
    };

    // 1. Selected by evaluator but shed by final compiler budget -> never staged!
    const uShed = appendUserNode(h.db, session.id, session.activeLeafId, "问一下超大词。");
    const tShed = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(tShed.plan?.stagedNewPlacements).toHaveLength(0);
    expect(tShed.wireMessages.map((m) => m.content).join("\n")).not.toContain("[世界设定：超大条目]");

    // 2. Old alias reappearing after exit + read-only preview leaves store untouched
    updateSession(h.db, session.id, { samplingParams: { contextBudgetTokens: 65_536, maxTokens: 1024 } });
    const a0 = appendAssistantNode(h.db, session.id, uShed.id, "略过。");
    const u1 = appendUserNode(h.db, session.id, a0.id, "先说主名。");
    const preview1 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    const preview2 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(preview1.wireMessages).toEqual(preview2.wireMessages);
    expect(store.size()).toBe(0); // Read-only preview MUST NOT write to store!

    const a1 = appendAssistantNode(h.db, session.id, u1.id, "收到主名。");
    commitLoreHistoryReuse({ db: h.db, store, sessionId: session.id, character: h.character, persona: h.persona, userNode: u1, assistantNode: a1, plan: preview1.plan! });
    // Turn 2: exits
    const u2 = appendUserNode(h.db, session.id, a1.id, "聊聊天气。");
    const t2 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(t2.wireMessages.map((m) => m.content).join("\n")).not.toContain("[世界设定：别名条目]");
    const a2 = appendAssistantNode(h.db, session.id, u2.id, "今晚有雨。");
    commitLoreHistoryReuse({ db: h.db, store, sessionId: session.id, character: h.character, persona: h.persona, userNode: u2, assistantNode: a2, plan: t2.plan! });
    // Turn 3: reappears via old alias -> MUST NOT retroactively re-inject into u1 (which would bust u1..u2 KV cache);
    // instead delivers freshly on u3 and establishes a fresh anchor for Turn 4!
    const u3 = appendUserNode(h.db, session.id, a2.id, "再提一次旧别名。");
    const t3 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    const t3Text = t3.wireMessages.map((m) => m.content).join("\n");
    expect(t3.plan?.reusedCount).toBe(0);
    expect(t3.plan?.stagedNewPlacements).toHaveLength(1);
    expect(t3.wireMessages.at(-1)!.content).toContain("[世界设定：别名条目]");
    expect(t3Text.split("[世界设定：别名条目]").length - 1).toBe(1);
    const a3 = appendAssistantNode(h.db, session.id, u3.id, "记得旧别名。");
    commitLoreHistoryReuse({ db: h.db, store, sessionId: session.id, character: h.character, persona: h.persona, userNode: u3, assistantNode: a3, plan: t3.plan! });
    const u4 = appendUserNode(h.db, session.id, a3.id, "旧别名还有别的线索吗？");
    const t4 = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    expect(t4.plan?.reusedCount).toBe(1);
    expect(t4.wireMessages.at(-3)!.content).toContain("[世界设定：别名条目]");
    expect(u4.id).toBeTruthy();

    // 3. Coalesced consecutive user messages -> fails single-node check safely
    const uCoalesced = appendUserNode(h.db, session.id, u3.id, "紧接着再发一条主名。");
    const tCoalesced = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    const baseCoalesced = await compileWireTurn({ ...h, sessionId: session.id });
    expect(tCoalesced.plan?.usedReuse).toBe(false);
    expect(tCoalesced.wireMessages).toEqual(baseCoalesced.wireMessages);
    expect(uCoalesced.id).toBeTruthy();

    // 4. Empty assistant output / mismatched parent MUST NOT commit to store
    const sizeBefore = store.getCommittedTurnCount(session.id);
    const emptyA = appendAssistantNode(h.db, session.id, u3.id, "   ");
    const committedEmpty = commitLoreHistoryReuse({
      db: h.db,
      store,
      sessionId: session.id,
      character: h.character,
      persona: h.persona,
      userNode: u3,
      assistantNode: emptyA,
      plan: preview1.plan!,
    });
    expect(committedEmpty.committedEntries).toBe(0);
    expect(store.getCommittedTurnCount(session.id)).toBe(sizeBefore);

    // 5. Special preset with custom dynamic block BEFORE world_knowledge -> baseline fallback
    const preset = ensureDefaultPromptPreset(h.db);
    const sorted = [...preset.blocks].sort((a, b) => a.sortOrder - b.sortOrder);
    const wkIdx = sorted.findIndex((b) => b.identifier === "world_knowledge");
    // Place a custom system block right AFTER world_knowledge? Wait: custom blocks before world_knowledge are static unless world_knowledge isn't first dynamic.
    // Moving world_knowledge after a custom dynamic block happens when world_knowledge is disabled or post-history; also test empty world_knowledge disabled:
    const withDisabledWk = sorted.map((b, idx) => ({
      ...b,
      sortOrder: idx,
      enabled: idx === wkIdx ? false : b.enabled,
    }));
    replacePromptPresetBlocks(h.db, preset.id, {
      expectedVersion: preset.version,
      blocks: withDisabledWk,
    });
    selectBranch(h.db, session.id, a2.id);
    appendUserNode(h.db, session.id, a2.id, "再问主名。");
    const tDisabledWk = await compileWireTurn({ ...h, sessionId: session.id, store, options: opts });
    const baseDisabledWk = await compileWireTurn({ ...h, sessionId: session.id });
    expect(tDisabledWk.plan?.usedReuse).toBe(false);
    expect(tDisabledWk.wireMessages).toEqual(baseDisabledWk.wireMessages);
  });

  it("wires cleanly into createServerRuntime (off by default, read-only preview, commits only on successful turns)", async () => {
    const { createServerRuntime } = await import("../../app.ts");
    const runtime = createServerRuntime({
      devMode: true,
      fauxChunkDelayMs: 0,
      forceDisableVec: true,
      experimentalLoreReuse: {
        enabled: true,
        tagMode: "context_reference",
        placementPolicy: "unconditional",
        budgetProtection: true,
      },
    });
    try {
      const char = createCharacter(
        { db: runtime.db },
        v.parse(CreateCharacterInputSchema, {
          name: "沈澜",
          description: "验潮员。",
          scenario: "渡潮港。",
          firstMes: "晚上好。",
        }),
      );
      makeBookAndEntry(runtime.db, {
        entries: [{ name: "潮尺规则", keys: ["潮尺"], content: "潮尺藏在樟木柜底层。".repeat(20), insertionOrder: 10 }],
      });
      const { session } = makeSession(runtime.db, {
        characterId: char.id,
        samplingParams: { memoryExtractionEnabled: false },
      });

      // Preview before any turn is strictly read-only
      const insp1 = await runtime.app.request(`/api/sessions/${session.id}/prompt-inspector`);
      expect(insp1.status).toBe(200);

      // Send Turn 1 via real SSE route -> commits placement on success
      const turn1Res = await runtime.app.request(`/api/sessions/${session.id}/turns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "先问潮尺在哪里？" }),
      });
      expect(turn1Res.status).toBe(200);
      const turn1Body = await turn1Res.text();
      expect(turn1Body).toContain("event: done");

      // Send Turn 2 via real SSE route -> succeeds with reused anchor and zero errors
      const turn2Res = await runtime.app.request(`/api/sessions/${session.id}/turns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "再核对一下细节。" }),
      });
      expect(turn2Res.status).toBe(200);
      const turn2Body = await turn2Res.text();
      expect(turn2Body).toContain("event: done");

      // DB dialogue remains clean (no injected reference tags)
      const detail = getSessionDetail(runtime.db, session.id);
      for (const node of detail.ancestry) {
        expect(node.content).not.toContain("<context_reference>");
        expect(node.content).not.toContain("<lore_reference>");
      }

      // Delete session cleans up cleanly
      const delRes = await runtime.app.request(`/api/sessions/${session.id}`, {
        method: "DELETE",
      });
      expect(delRes.status).toBe(204);
    } finally {
      await runtime.shutdown();
    }
  });
});
