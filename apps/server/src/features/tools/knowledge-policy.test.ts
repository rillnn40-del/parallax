import {
  CreateCharacterInputSchema, CreateLorebookEntryInputSchema, CreateLorebookInputSchema,
} from "@parallax/shared";
import * as v from "valibot";
import { afterEach, expect, it } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { createCharacter } from "../characters/service.ts";
import { createLorebook, createLorebookEntry } from "../lorebooks/service.ts";
import { bindSlot, createProvider } from "../providers/service.ts";
import { parseSseTranscript } from "../runtime/sse-test-helpers.ts";
import { buildStaticRetrievalContextForSession, createTurnRetrievalSession } from "../runtime/tool-retrieval.ts";
import { composeTurnTools } from "../runtime/turn-tools.ts";
import { createSession, getSessionDetail } from "../sessions/service.ts";
import { catalog, CLOCK_ID, READ_ID, SEARCH_ID } from "./catalog.ts";
import { updateToolPolicy } from "./policy.ts";

const wireSchema = v.object({
  messages: v.array(v.unknown()),
  tool_choice: v.optional(v.string()),
  tools: v.optional(v.array(v.looseObject({ function: v.looseObject({ name: v.string() }) }))),
});
const runtimes: ReturnType<typeof createServerRuntime>[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.shutdown();
});

async function setup() {
  const requests: v.InferOutput<typeof wireSchema>[] = [];
  const lookupFn = async () => [{ address: "93.184.216.34", family: 4 as const }];
  const modelId = "fixture-chat";
  let pending: { work: () => void; name: string; count: number; validClock: boolean } | undefined;
  const runtime = createServerRuntime({
    lookupFn,
    outboundFetchImpl: async (_url, init) => {
      requests.push(v.parse(wireSchema, JSON.parse(String(init?.body))));
      const call = pending;
      pending = undefined;
      call?.work();
      const delta = call ? {
        role: "assistant",
        tool_calls: Array.from({ length: call.count }, (_, index) => ({
          index, id: `call_${index}`, type: "function",
          function: { name: call.name, arguments: JSON.stringify(
            call.name === "datetime" && call.validClock ? {} :
            call.name === "read_entry" ? { kind: "lorebook", id: "L01" } :
            call.name === "search_archive" ? { query: "Prism", scope: "lorebook" } : { payload: "UNTRUSTED_ARG" },
          ) },
        })),
      } : { role: "assistant", content: "OK" };
      const chunk = { id: "chatcmpl-fixture", object: "chat.completion.chunk", model: modelId,
        created: 1, choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  runtimes.push(runtime);
  const { db, app } = runtime;
  const provider = await createProvider({ db, lookupFn }, {
    name: "Fixture", kind: "openai-compatible", baseUrl: "https://fixture.example.test/v1",
    apiKey: "fixture", defaultModel: modelId, useOutboundProxy: false,
  });
  bindSlot(db, "chat", { providerId: provider.id, modelId });
  const character = createCharacter({ db }, v.parse(CreateCharacterInputSchema, { name: "Mira", firstMes: "Hi" }));
  const book = createLorebook(db, v.parse(CreateLorebookInputSchema, {
    name: "Archive", characterId: character.id, staticPrefixMode: "never",
  }));
  createLorebookEntry(db, book.id, v.parse(CreateLorebookEntryInputSchema, {
    name: "Prism", keys: ["Prism"], content: `${"Glass prism. ".repeat(20)}UNIQUE_PROSE_8831`,
  }));
  const { session, ancestry } = createSession(db, {
    title: "Test", characterId: character.id, assistantProfile: "character_assistant", greetingIndex: 0,
    samplingParams: { toolRetrievalArm: "catalog_plus_search", memoryExtractionEnabled: false },
  });
  const disable = (toolId: string, expectedVersion = 0) => updateToolPolicy(db,
    { scope: "session", id: session.id }, { expectedVersion, changes: [{ toolId, choice: "disabled" }] });
  const send = async (content = "Hi") => {
    const res = await app.request(`/api/sessions/${session.id}/turns`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content }),
    });
    const { frames } = parseSseTranscript(await res.text());
    expect(frames.at(-1)?.type).toBe("done");
    return frames;
  };
  return { db, app, session, character, ancestry, requests, disable, send,
    onCall: (work: () => void, name = "read_entry", count = 1, validClock = false) => { pending = { work, name, count, validClock }; } };
}

it.each([
  { disabled: [READ_ID], names: ["search_archive"] },
  { disabled: [SEARCH_ID], names: ["read_entry"] },
  { disabled: [READ_ID, SEARCH_ID], names: [] },
])("narrows declarations and instructions: $disabled", async ({ disabled, names }) => {
  const { disable, requests, send, db, app, session, character } = await setup();
  const grant = { toolId: CLOCK_ID, choice: "enabled" as const,
    fingerprint: catalog.find((t) => t.toolId === CLOCK_ID)!.fingerprint };
  updateToolPolicy(db, { scope: "global" }, { expectedVersion: 0, changes: [grant] });
  updateToolPolicy(db, { scope: "character", id: character.id }, { expectedVersion: 0, changes: [grant] });
  disabled.forEach((id, index) => disable(id, index));
  const preview = await app.request(`/api/sessions/${session.id}/prompt-inspector`);
  expect(preview.status).toBe(200);
  const inspected = await preview.text();
  for (const id of disabled) expect(inspected).not.toContain(id.split(".")[1]);
  await send();
  await send("Prism");
  expect(requests).toHaveLength(2);
  for (const req of requests) {
    expect(req.tools?.map((tool) => tool.function.name) ?? []).toEqual(["datetime", ...names]);
    for (const id of disabled) expect(JSON.stringify(req)).not.toContain(id.split(".")[1]);
    expect(JSON.stringify(req.messages).includes("Archive Retrieval Policy")).toBe(names.length > 0);
    for (const name of names) expect(JSON.stringify(req.messages)).toContain(name);
  }
  expect(JSON.stringify(requests[1]!.messages)).toContain("UNIQUE_PROSE_8831");
});

it("blocks a revoked Pi call before the actor can read or persist its result", async () => {
  const { send, requests, disable, onCall, db, session } = await setup();
  onCall(() => disable(READ_ID));
  const frames = await send();
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[1]!.messages)).not.toContain("UNIQUE_PROSE_8831");
  expect(JSON.stringify(getSessionDetail(db, session.id).ancestry)).not.toContain("UNIQUE_PROSE_8831");
  expect(frames.find((f) => f.type === "tool_result")).toMatchObject({ summary: expect.stringContaining("工具权限") });
});

it("pins grants at compilation and rechecks the executor after revoke and re-enable", async () => {
  const { db, character, session, ancestry, disable } = await setup();
  const context = { db, session, character, persona: null };
  const snapshot = buildStaticRetrievalContextForSession(context);
  const build = (fixed = snapshot) => createTurnRetrievalSession({ ...context, snapshot: fixed, ancestry, mode: "turn",
    memoryDeps: { db, resolveMemoryProvider: () => null, resolveEmbeddingProvider: () => null },
    targetModelId: "fixture-chat", outOfWindowNodeIds: [], alreadyInjectedLoreIds: [],
    alreadyInjectedMemoryIds: [], compileFallbackPrompt: async () => null });
  const declared = build()!.tools;
  const tool = declared.find((t) => t.name === "read_entry")!;
  const extra = { ...tool, name: "fixture_tool" };
  expect(composeTurnTools(declared, [extra])?.map((t) => t.name)).toEqual([
    "fixture_tool", "read_entry", "search_archive",
  ]);
  expect(() => composeTurnTools(undefined, [tool])).toThrow("Reserved");
  expect(() => composeTurnTools(declared, [extra, extra])).toThrow("Duplicate");
  await expect(tool.execute("cancelled", { kind: "lorebook", id: "L01" }, AbortSignal.abort()))
    .rejects.toMatchObject({ name: "AbortError" });
  disable(READ_ID);
  updateToolPolicy(db, { scope: "session", id: session.id }, {
    expectedVersion: 1, changes: [{ toolId: READ_ID, choice: "inherit" }],
  });
  await expect(tool.execute("old", { kind: "lorebook", id: "L01" })).rejects.toMatchObject({ code: "TOOL_NOT_ALLOWED" });
  disable(SEARCH_ID, 2);
  const narrowed = buildStaticRetrievalContextForSession(context);
  updateToolPolicy(db, { scope: "session", id: session.id }, {
    expectedVersion: 3, changes: [{ toolId: SEARCH_ID, choice: "inherit" }],
  });
  expect(build(narrowed)?.tools.map((tool) => tool.name)).toEqual(["read_entry"]);
  expect(narrowed?.staticRetrievalBlock).not.toContain("search_archive");
  expect(buildStaticRetrievalContextForSession(context)?.config.usesSearchTool).toBe(true);
  expect(buildStaticRetrievalContextForSession(context)?.staticRetrievalBlock).toBe(snapshot?.staticRetrievalBlock);
});

it.each([
  { name: "read_entry", max: 6, disabled: SEARCH_ID },
  { name: "search_archive", max: 4, disabled: READ_ID },
])("limits parallel $name requests even when the other tool is off", async ({ name, max, disabled }) => {
  const { send, requests, disable, onCall } = await setup();
  disable(disabled);
  onCall(() => undefined, name, max + 1);
  const frames = await send();
  const results = frames.filter((frame) => frame.type === "tool_result");
  expect(results).toHaveLength(max + 1);
  expect(results.filter((frame) => frame.summary.includes("上限"))).toHaveLength(1);
  expect(requests[1]?.tool_choice).toBe("none");
  expect(requests[1]?.tools).toEqual(requests[0]?.tools);
});

it("never forwards or persists arguments of undeclared actions", async () => {
  const { send, onCall, db, session, requests } = await setup();
  onCall(() => undefined, "datetime");
  const frames = await send();
  expect(JSON.stringify(frames)).not.toContain("UNTRUSTED_ARG");
  expect(JSON.stringify(getSessionDetail(db, session.id).ancestry)).not.toContain("UNTRUSTED_ARG");
  expect(JSON.stringify(requests[1]?.messages)).toContain("not found");
  expect(JSON.stringify(requests[1]?.messages)).not.toContain("UNTRUSTED_ARG");
});

it("keeps archive calls available after consuming the clock, and vice versa", async () => {
  const { send, onCall, db, session, character, requests } = await setup();
  const grant = { toolId: CLOCK_ID, choice: "enabled" as const, fingerprint: catalog.find(t => t.toolId === CLOCK_ID)!.fingerprint };
  updateToolPolicy(db, { scope: "global" }, { expectedVersion: 0, changes: [grant] });
  updateToolPolicy(db, { scope: "character", id: character.id }, { expectedVersion: 0, changes: [grant] });
  updateToolPolicy(db, { scope: "session", id: session.id }, { expectedVersion: 0, approvalMode: "smart" });
  onCall(() => onCall(() => undefined, "read_entry"), "datetime", 2, true);
  const frames = await send();
  expect(requests[1]?.tools?.map(t => t.function.name)).toEqual(["read_entry", "search_archive"]);
  expect(frames.filter(f => f.type === "tool_execution_update" && f.execution.status === "succeeded")).toHaveLength(1);
  expect(frames.some(f => f.type === "tool_result" && f.toolName === "read_entry")).toBe(true);
  expect(JSON.stringify(getSessionDetail(db, session.id).ancestry)).not.toContain("datetime");
  onCall(() => onCall(() => undefined, "datetime", 2, true), "read_entry");
  const second = await send();
  expect(second.some(f => f.type === "tool_execution_update" && f.execution.status === "succeeded")).toBe(true);
});
