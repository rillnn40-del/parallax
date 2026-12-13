import {
  ApiErrorEnvelopeSchema, BootstrapResponseSchema, CharacterDtoSchema, MemoryItemDtoSchema,
  PromptInspectorPayloadSchema, SessionDetailDtoSchema, ToolPolicyResponseSchema,
} from "@parallax/shared";
import * as v from "valibot";
import { afterEach, expect, it } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { closeDatabase, openDatabase } from "../../db/database.ts";
import { MIGRATIONS, runMigrations } from "../../db/migrations.ts";
import { extractMemoriesForConfirmedNode, maybeDistillEpisodeSummary } from "../memory/service.ts";
import { bindSlot, createProvider, resolveSlotProvider } from "../providers/service.ts";
import { parseSseTranscript } from "../runtime/sse-test-helpers.ts";
import { appendAssistantNode, appendUserNode, getSessionDetail, updateSession } from "./service.ts";

const runtimes: ReturnType<typeof createServerRuntime>[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.shutdown();
});

async function fixture(wire = false) {
  const requests: string[] = [];
  const lookupFn = async () => [{ address: "93.184.216.34", family: 4 as const }];
  const modelId = "fixture-chat";
  const runtime = createServerRuntime({ devMode: true, fauxChunkDelayMs: 0, lookupFn,
    outboundFetchImpl: async (_url, init) => {
      requests.push(String(init?.body));
      const chunk = { id: "chatcmpl-fixture", object: "chat.completion.chunk", model: modelId,
        created: 1, choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  runtimes.push(runtime);
  const { db, app } = runtime;
  if (wire) {
    const provider = await createProvider({ db, lookupFn }, {
      name: "Fixture", kind: "openai-compatible", baseUrl: "https://fixture.example.test/v1",
      apiKey: "fixture", defaultModel: modelId, useOutboundProxy: false,
    });
    bindSlot(db, "chat", { providerId: provider.id, modelId });
  }
  async function request(path: string, method = "GET", body?: unknown, status = 200): Promise<unknown> {
    const r = await app.request(`/api/${path}`, { method, headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body) });
    const result = await r.json();
    expect(r.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(status);
    if (status >= 400) v.parse(ApiErrorEnvelopeSchema, result);
    return result;
  }
  const card = v.parse(CharacterDtoSchema, await request("characters", "POST", {
    name: "Mira", firstMes: "START_MIRA", personality: "MIRA_PERSONALITY", postHistoryInstructions: "RP_TAIL",
  }, 201));
  const create = async (input: unknown) => v.parse(SessionDetailDtoSchema, await request("sessions", "POST", input, 201));
  const preview = async (id: string) => v.parse(PromptInspectorPayloadSchema,
    await request(`sessions/${id}/prompt-inspector?directorsNote=RP_NOTE`));
  const turn = async (id: string, route = "turns", content = "Question") => {
    const r = await app.request(`/api/sessions/${id}/${route}`, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(route === "turns"
        ? { content, directorsNote: "RP_NOTE" } : {}) });
    const { frames } = parseSseTranscript(await r.text());
    expect(frames.at(-1)?.type).toBe("done");
    return getSessionDetail(db, id);
  };
  return { db, app, request, card, create, preview, turn, requests, lookupFn };
}

it("upgrades populated 0013 with intact branches and policy, defaults to RP and rejects unknown profiles", () => {
  const db = openDatabase(":memory:");
  try {
    runMigrations(db, MIGRATIONS.filter(m => m.version <= 13));
    db.exec(`
      INSERT INTO characters(id,name,raw_card_json,created_at_ms,updated_at_ms) VALUES ('c','Assistant','{}',1,1);
      INSERT INTO sessions(id,character_id,active_leaf_id,created_at_ms,updated_at_ms) VALUES ('s','c','b',1,1);
      INSERT INTO message_nodes(id,session_id,parent_id,role,content,created_at_ms,updated_at_ms)
        VALUES ('a','s',NULL,'user','one',1,1), ('b','s','a','assistant','two',2,2);
      INSERT INTO tool_policies(scope,owner_id,session_id,tool_id,choice,fingerprint,version)
        VALUES ('session','s','s','builtin.datetime','disabled','old',5);
    `);
    runMigrations(db);
    runMigrations(db);
    expect(getSessionDetail(db, "s")).toMatchObject({ session: { assistantProfile: "rp", characterId: "c" },
      ancestry: [{ content: "one" }, { content: "two" }] });
    expect(db.prepare("SELECT version FROM tool_policies").pluck().get()).toBe(5);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(() => db.exec("UPDATE sessions SET assistant_profile = 'future'")).toThrow();
  } finally { closeDatabase(db); }
});

it("requires real cards except for general, never switches profile via PATCH or execution mode", async () => {
  const { request, card, create } = await fixture();
  for (const input of [{}, { assistantProfile: "character_assistant" },
    { characterId: card.id, assistantProfile: "future" }]) await request("sessions", "POST", input, 400);
  await request("sessions", "POST", { characterId: "gone", assistantProfile: "character_assistant" }, 404);
  const { session } = await create({ characterId: card.id, samplingParams: { executionMode: "singularity" } });
  expect(session).toMatchObject({ assistantProfile: "rp", samplingParams: { executionMode: "singularity" } });
  await request(`sessions/${session.id}`, "PATCH", { assistantProfile: "general", title: "Changed" }, 400);
});

it("keeps the neutral role out of assets, grants, import overwrite, persona binding and cascades", async () => {
  const { request, card, create } = await fixture();
  const { session, ancestry } = await create({ assistantProfile: "general", characterId: card.id });
  expect(session).toMatchObject({ assistantProfile: "general", personaId: null, activeLeafId: null,
    samplingParams: { memoryExtractionEnabled: false } });
  expect(ancestry).toEqual([]);
  const id = session.characterId;
  expect(id).not.toBe(card.id);
  const bootstrap = v.parse(BootstrapResponseSchema, await request("bootstrap"));
  expect(bootstrap.characters.map(c => c.id)).toEqual([card.id]);
  expect(bootstrap.sessions[0]).toMatchObject({ assistantProfile: "general", characterId: id });
  const path = `characters/${id}`;
  for (const suffix of ["", "/export?format=json", "/export?format=png", "/tool-policy"]) {
    await request(path + suffix, "GET", undefined, 404);
  }
  await request(path, "PATCH", { name: "hijack" }, 404);
  await request(path, "DELETE", undefined, 404);
  await request("sessions", "POST", { characterId: id }, 404);
  await request(`sessions/${session.id}`, "PATCH", { personaId: bootstrap.personas[0]!.id }, 400);
  await request(`sessions/${session.id}/switch-greeting`, "POST", { greetingIndex: 0 }, 400);
  const imported = v.parse(CharacterDtoSchema, await request("characters/import", "POST", {
    id, name: "Assistant", first_mes: "Injected", description: "Fixture", personality: "", scenario: "", mes_example: "",
    extensions: { is_neutral: 1, assistantProfile: "general" },
  }, 201));
  expect(imported.id).not.toBe(id);
  expect(await request(`sessions/${session.id}`)).toMatchObject({ session: { characterId: id }, ancestry: [] });
});

it.each(["rp", "character_assistant", "general"])("preserves %s across both forks and both exports", async assistantProfile => {
  const { app, request, card, create, turn } = await fixture();
  const { session } = await create({ assistantProfile, characterId: card.id });
  const path = `sessions/${session.id}`;
  const detail = await turn(session.id);
  if (assistantProfile === "general") {
    expect(detail.ancestry.at(-1)?.content).not.toContain("lantern");
    await request(`${path}/memories`, "POST", { content: "PRIVATE_MANUAL", sourceNodeId: null }, 201);
  }
  for (const route of ["fork", "loop-fork"]) {
    const child = v.parse(SessionDetailDtoSchema, await request(`${path}/${route}`, "POST",
      { fromNodeId: detail.session.activeLeafId }, 201));
    expect(child.session).toMatchObject({ assistantProfile, characterId: session.characterId });
    if (assistantProfile === "general") expect(await request(`sessions/${child.session.id}/memories`)).toMatchObject({ memories: [] });
  }
  expect(await request(`${path}/export`)).toMatchObject({ session: { assistantProfile } });
  const exportRes = await app.request(`/api/${path}/export?format=jsonl`);
  expect(JSON.parse((await exportRes.text()).split("\n")[0]!)).toMatchObject({ assistantProfile });
});

it("inherits global time in general sessions but keeps local opt-outs independent", async () => {
  const { request, create } = await fixture();
  const a = (await create({ assistantProfile: "general", samplingParams: { toolRetrievalArm: "catalog_plus_search" } })).session;
  const b = (await create({ assistantProfile: "general" })).session;
  expect(a.characterId).toBe(b.characterId);
  const policy = v.parse(ToolPolicyResponseSchema, await request("tools/policy"));
  const grant = (index: number) => ({ expectedVersion: 0, changes: [{ toolId: policy.tools[index]!.toolId,
    fingerprint: policy.tools[index]!.fingerprint, choice: "enabled" }] });
  await request("tools/policy", "PATCH", grant(0));
  const local = `sessions/${a.id}/tool-policy`;
  const entries = v.parse(ToolPolicyResponseSchema, await request(local)).tools;
  expect(entries[0]).toMatchObject({ choice: "inherit", effective: true, modelAvailable: true });
  expect(entries.slice(1).every(t => !t.effective)).toBe(true);
  await request(local, "PATCH", grant(1), 403);
  await request(`sessions/${a.id}/tools/datetime/test`, "POST", {});
  await request(local, "PATCH", { expectedVersion: 0, changes: [{ toolId: "builtin.datetime", choice: "disabled" }] });
  await request(`sessions/${a.id}/tools/datetime/test`, "POST", {}, 403);
  await request(`sessions/${b.id}/tools/datetime/test`, "POST", {});
});

it("keeps general memory opt-in and session-local, including preview and actual Pi requests", async () => {
  const { request, create, turn, requests, preview } = await fixture(true);
  const a = (await create({ assistantProfile: "general", samplingParams: { directorsNote: "RP_NOTE",
    executionMode: "singularity", toolRetrievalArm: "catalog_plus_search" } })).session;
  const path = `sessions/${a.id}`;
  const b = (await create({ assistantProfile: "general", samplingParams: { memoryExtractionEnabled: true } })).session;
  const privateMemory = v.parse(MemoryItemDtoSchema, await request(`${path}/memories`, "POST",
    { content: "Question PRIVATE_MEMORY", sourceNodeId: null }, 201));
  await request(`${path}/memories`, "POST", { content: "GLOBAL", isGlobal: true }, 400);
  await request(`memories/${privateMemory.id}`, "PATCH", { isGlobal: true }, 400);
  expect(await request(`sessions/${b.id}/memories?includeAllBranches=true`)).toMatchObject({ memories: [] });
  expect(await preview(a.id)).toMatchObject({ antiGodmoddingEnabled: false, injectedMemoryIds: [], triggeredLorebookIds: [] });
  for (const route of ["turns", "swipe", "continue", "impersonate"]) await turn(a.id, route);
  expect(requests).toHaveLength(4);
  for (const body of requests) {
    expect(body).not.toMatch(/roleplaying|RP_NOTE|PRIVATE_MEMORY|Mira|剧情|# Character|# User Persona|read_entry|search_archive/);
    expect(body).toContain("general-purpose assistant");
  }
  await request(path, "PATCH", { samplingParams: { memoryExtractionEnabled: true } });
  expect((await preview(a.id)).injectedMemoryIds).toContain(privateMemory.id);
  expect((await preview(b.id)).injectedMemoryIds).toEqual([]);
  await turn(a.id);
  expect(requests[4]).toContain("PRIVATE_MEMORY");
});

it("keeps character personality, actual results and actor-visible knowledge, never user-only memory", async () => {
  const { request, create, card, turn, requests, preview } = await fixture(true);
  const { session } = await create({ assistantProfile: "character_assistant", characterId: card.id,
    samplingParams: { memoryExtractionEnabled: false } });
  for (const [content, holders] of [["Question HIDDEN", ["user"]], ["Question KNOWN", ["char"]]]) {
    await request(`sessions/${session.id}/memories`, "POST", { content, holders, sourceNodeId: null }, 201);
  }
  expect((await preview(session.id)).injectedMemoryIds).toHaveLength(1);
  await turn(session.id);
  expect(requests[0]).toContain("MIRA_PERSONALITY");
  expect(requests[0]).toContain("KNOWN");
  expect(requests[0]).toContain("verified results");
  expect(requests[0]).not.toMatch(/HIDDEN|roleplaying|RP_TAIL/);
});

it("does not claim disabled general memory jobs or run RP episode distillation for general chat", async () => {
  const { db, create } = await fixture();
  const { session: { id } } = await create({ assistantProfile: "general" });
  const user = appendUserNode(db, id, null, "Remember my preference for short answers.");
  const reply = appendAssistantNode(db, id, user.id, "I will keep this brief.");
  appendUserNode(db, id, reply.id, "Thanks");
  const deps = { db, resolveMemoryProvider: () => null };
  const result = await extractMemoriesForConfirmedNode(deps, id, reply.id);
  expect(result.skipped).toBe(true);
  expect(getSessionDetail(db, id).ancestry[1]?.memoryExtractedAt).toBeNull();
  updateSession(db, id, { samplingParams: { memoryExtractionEnabled: true } });
  expect((await maybeDistillEpisodeSummary(deps, id, { nearHorizonTurns: 1, chunkSize: 2 })).distilled).toBe(false);
});

it("uses neutral extraction instructions and discards results after general memory is switched off", async () => {
  const { db, create, lookupFn, request } = await fixture(true);
  const { session: { id } } = await create({ assistantProfile: "general", samplingParams: { memoryExtractionEnabled: true } });
  const user = appendUserNode(db, id, null, "Remember my preference for short answers.");
  const reply = appendAssistantNode(db, id, user.id, "I will keep this brief.");
  const bodies: string[] = [];
  const extract = () => extractMemoriesForConfirmedNode({
    db, lookupFn, resolveMemoryProvider: () => resolveSlotProvider(db, "chat"), resolveEmbeddingProvider: () => null,
    fetchImpl: async (_url, init) => {
      bodies.push(String(init?.body));
      if (bodies.length === 1) updateSession(db, id, { samplingParams: { memoryExtractionEnabled: false } });
      const content = JSON.stringify({ memories: [{ action: "add", category: "fact", content: "Prefers brief answers" }] });
      const chunk = { id: "chatcmpl-extract", object: "chat.completion.chunk", model: "fixture-chat", created: 1,
        choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  }, id, reply.id);
  expect((await extract()).skipped).toBe(true);
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).not.toMatch(/roleplay|Player Turn|Character Turn/);
  expect(await request(`sessions/${id}/memories`)).toMatchObject({ memories: [] });
  expect(getSessionDetail(db, id).ancestry.at(-1)?.memoryExtractedAt).toBeNull();
  updateSession(db, id, { samplingParams: { memoryExtractionEnabled: true } });
  expect((await extract()).createdCount).toBe(1);
  expect(await request(`sessions/${id}/memories`)).toMatchObject({ memories: [{ sessionId: id, isGlobal: false }] });
});

it("treats card macro examples as literal user text and never injects global lore into general chat", async () => {
  const { request, create, turn, requests, preview } = await fixture(true);
  const { session } = await create({ assistantProfile: "general" });
  const book = v.parse(v.object({ id: v.string() }), await request("lorebooks", "POST", { name: "Global" }, 201));
  await request(`lorebooks/${book.id}/entries`, "POST", { name: "Constant", content: "GLOBAL_LORE", constant: true }, 201);
  const literal = "What do {{user}} and {{char}} mean?";
  await turn(session.id, "turns", literal);
  expect(requests[0]).not.toContain("GLOBAL_LORE");
  expect((await preview(session.id)).triggeredLorebookIds).toEqual([]);
  expect(requests[0]).toContain(literal);
});
