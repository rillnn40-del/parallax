import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CreateCharacterInputSchema,
  CreateLorebookEntryInputSchema,
  CreateLorebookInputSchema,
  McpServerDtoSchema,
  SessionDetailDtoSchema,
  SessionSkillsResponseSchema,
  TestDateTimeResponseSchema,
  ToolCatalogResponseSchema,
  ToolExecutionListSchema,
  ToolPolicyResponseSchema,
  ToolResultBindingsSchema,
  ToolResultDetailSchema,
  ToolResultListSchema,
  ToolResultOverviewSchema,
  WorkspaceDtoSchema,
} from "@parallax/shared";
import * as v from "valibot";
import { afterEach, describe, expect, it } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { createCharacter } from "../characters/service.ts";
import { createLorebook, createLorebookEntry } from "../lorebooks/service.ts";
import { bindSlot, createProvider } from "../providers/service.ts";
import { parseSseTranscript } from "../runtime/sse-test-helpers.ts";
import { createSession, getSessionDetail } from "../sessions/service.ts";
import { resolveEffectiveTurnSkillRecords } from "../skills/store.ts";
import { catalog, CLOCK_ID, READ_ID, SEARCH_ID } from "./catalog.ts";
import { snapshotKnowledge, updateToolPolicy } from "./policy.ts";

interface WireRequest {
  readonly messages: ReadonlyArray<{ readonly role: string; readonly content: unknown }>;
  readonly tools?: ReadonlyArray<{ readonly function: { readonly name: string } }>;
}

interface MockStep {
  readonly reply?: string;
  readonly toolCalls?: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  }>;
  readonly onRequest?: () => void;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function buildSse(step: MockStep): Response {
  const chunks: string[] = [];
  if (step.toolCalls && step.toolCalls.length > 0) {
    step.toolCalls.forEach((call, index) => {
      chunks.push(
        `data: ${JSON.stringify({
          id: `chatcmpl_${String(index)}`,
          object: "chat.completion.chunk",
          created: 1,
          model: "fixture-chat",
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index,
                    id: call.id,
                    type: "function",
                    function: {
                      name: call.name,
                      arguments: JSON.stringify(call.arguments),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
    });
    chunks.push(
      `data: ${JSON.stringify({
        id: "chatcmpl_tc_end",
        object: "chat.completion.chunk",
        created: 1,
        model: "fixture-chat",
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      })}\n\n`,
    );
  } else {
    chunks.push(
      `data: ${JSON.stringify({
        id: "chatcmpl_text",
        object: "chat.completion.chunk",
        created: 1,
        model: "fixture-chat",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: step.reply ?? "已完成回复。" },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
    chunks.push(
      `data: ${JSON.stringify({
        id: "chatcmpl_end",
        object: "chat.completion.chunk",
        created: 1,
        model: "fixture-chat",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      })}\n\n`,
    );
  }
  chunks.push("data: [DONE]\n\n");
  return new Response(chunks.join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

async function startLoopbackMcp() {
  const calls: unknown[] = [];
  const handshake = {
    protocolVersion: "2025-11-25",
    capabilities: { tools: {} },
    serverInfo: { name: "p57-fixture", version: "1" },
  };
  const tools = [
    {
      name: "lookup_fact",
      description: "Lookup fact from test MCP.",
      inputSchema: {
        type: "object",
        properties: { q: { type: "string" } },
        required: ["q"],
      },
    },
  ];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const { id, method, params } = JSON.parse(body) as {
      id?: string | number;
      method: string;
      params?: unknown;
    };
    if (id === undefined) {
      res.writeHead(202).end();
      return;
    }
    if (method === "tools/call") calls.push(params);
    const result =
      method === "initialize"
        ? handshake
        : method === "tools/list"
          ? { tools }
          : { content: [{ type: "text", text: "MCP_HISTORICAL_PAYLOAD_771" }] };
    res
      .writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  const loopbackHost = ["127", "0", "0", "1"].join(".");
  server.listen(0, loopbackHost);
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing listener");
  return { url: `http://${loopbackHost}:${String(addr.port)}/mcp`, calls };
}

async function createHarness() {
  const userSkillsDir = makeTempDir("parallax-p57-skills-");
  const wsDir = makeTempDir("parallax-p57-ws-");
  writeFileSync(join(wsDir, "chapter1.md"), "# 第一章\n雾港钟声在午夜敲响。\n", "utf8");

  const skillFolder = join(userSkillsDir, "rp-forbidden-skill");
  mkdirSync(skillFolder, { recursive: true });
  writeFileSync(
    join(skillFolder, "SKILL.md"),
    "---\nname: rp-forbidden-skill\ntitle: 测试专用技能\ndescription: 仅供助手模式使用的技能说明。\n---\n\n# 技能正文\nSECRET_SKILL_BODY_991\n",
    "utf8",
  );

  const requests: WireRequest[] = [];
  const queue: MockStep[] = [];
  const lookupFn = async () => [{ address: "93.184.216.34", family: 4 as const }];
  const runtime = createServerRuntime({
    devMode: false,
    userSkillsDir,
    lookupFn,
    outboundFetchImpl: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body ?? "{}")) as WireRequest);
      const next = queue.shift() ?? { reply: "OK" };
      next.onRequest?.();
      return buildSse(next);
    },
  });
  cleanups.push(() => runtime.shutdown());

  const { db, app } = runtime;
  const provider = await createProvider(
    { db, lookupFn },
    {
      name: "Fixture",
      kind: "openai-compatible",
      baseUrl: "https://fixture.example.test/v1",
      apiKey: "fixture-key",
      defaultModel: "fixture-chat",
      useOutboundProxy: false,
    },
  );
  bindSlot(db, "chat", { providerId: provider.id, modelId: "fixture-chat" });

  const character = createCharacter(
    { db },
    v.parse(CreateCharacterInputSchema, { name: "林暮零", firstMes: "雾色渐浓。" }),
  );
  const book = createLorebook(
    db,
    v.parse(CreateLorebookInputSchema, {
      name: "雾港档案",
      characterId: character.id,
      staticPrefixMode: "never",
    }),
  );
  createLorebookEntry(
    db,
    book.id,
    v.parse(CreateLorebookEntryInputSchema, {
      name: "灯塔秘闻",
      keys: ["灯塔"],
      content: `${"古老灯塔的记录。".repeat(20)}LORE_SECRET_4412`,
    }),
  );

  const jsonReq = (path: string, body?: unknown, method = "POST") =>
    app.request(path, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  return { db, app, runtime, character, wsDir, userSkillsDir, requests, queue, jsonReq };
}

describe("P5.7 · Immersive RP and assistant capability separation", () => {
  it("drives pure RP knowledge tools strictly from armAllows, ignores session switches/version, and keeps global/character ceilings", async () => {
    const h = await createHarness();
    const cases: readonly {
      readonly arm?: "st_keyword" | "catalog_read" | "rewritten_hybrid" | "catalog_plus_search";
      readonly expected: readonly string[];
    }[] = [
      { arm: undefined, expected: [] },
      { arm: "st_keyword", expected: [] },
      { arm: "catalog_read", expected: ["read_entry"] },
      { arm: "rewritten_hybrid", expected: ["read_entry", "search_archive"] },
      { arm: "catalog_plus_search", expected: ["read_entry", "search_archive"] },
    ];

    const readFp = catalog.find((t) => t.toolId === READ_ID)!.fingerprint;
    const searchFp = catalog.find((t) => t.toolId === SEARCH_ID)!.fingerprint;

    for (const { arm, expected } of cases) {
      const { session } = createSession(h.db, {
        title: `RP-${arm ?? "default"}`,
        characterId: h.character.id,
        assistantProfile: "rp",
        greetingIndex: 0,
        samplingParams: {
          ...(arm ? { toolRetrievalArm: arm } : {}),
          memoryExtractionEnabled: false,
        },
      });

      // Seed legacy session-level disables + stale fingerprint directly in SQLite (simulating pre-P5.7 DB)
      h.db
        .prepare(
          `INSERT INTO tool_policies (scope, owner_id, session_id, tool_id, choice, fingerprint, version, local_read_only)
           VALUES ('session', ?, ?, ?, 'disabled', ?, 1, 0), ('session', ?, ?, ?, 'enabled', ?, 1, 0)`,
        )
        .run(session.id, session.id, READ_ID, "0".repeat(64), session.id, session.id, SEARCH_ID, "f".repeat(64));

      const policy = v.parse(
        ToolPolicyResponseSchema,
        await (await h.app.request(`/api/sessions/${session.id}/tool-policy`)).json(),
      );
      const readEntry = policy.tools.find((t) => t.toolId === READ_ID)!;
      const searchEntry = policy.tools.find((t) => t.toolId === SEARCH_ID)!;
      expect(readEntry.effective).toBe(expected.includes("read_entry"));
      expect(readEntry.modelAvailable).toBe(expected.includes("read_entry"));
      expect(searchEntry.effective).toBe(expected.includes("search_archive"));
      expect(searchEntry.modelAvailable).toBe(expected.includes("search_archive"));

      const previewRes = await h.app.request(`/api/sessions/${session.id}/prompt-inspector`);
      expect(previewRes.status).toBe(200);
      const previewText = await previewRes.text();
      expect(previewText.includes("Archive Retrieval Policy")).toBe(expected.length > 0);
      if (arm === "catalog_read" || arm === "catalog_plus_search") expect(previewText).toContain("read_entry");
      if (arm === "rewritten_hybrid") expect(previewText).toContain("search_archive");
      if (!expected.includes("search_archive")) expect(previewText).not.toContain("search_archive");

      h.requests.length = 0;
      h.queue.push({ reply: "雾色平息。" });
      const turnRes = await h.jsonReq(`/api/sessions/${session.id}/turns`, { content: "今晚海面如何？" });
      expect(turnRes.status).toBe(200);
      await turnRes.text();
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0]!.tools?.map((t) => t.function.name) ?? []).toEqual(expected);

      // Stored legacy rows remain unmodified (no migration / no silent rewrite).
      const storedRows = h.db
        .prepare("SELECT tool_id, choice, fingerprint FROM tool_policies WHERE scope = 'session' AND owner_id = ? ORDER BY tool_id")
        .all(session.id) as Array<{ tool_id: string; choice: string; fingerprint: string }>;
      expect(storedRows).toEqual([
        { tool_id: READ_ID, choice: "disabled", fingerprint: "0".repeat(64) },
        { tool_id: SEARCH_ID, choice: "enabled", fingerprint: "f".repeat(64) },
      ]);
    }

    // Verify session-level version bumps do NOT block pure RP knowledge execution,
    // while character/global disable and upper-scope fingerprint mismatches DO block it.
    const { session: rpSess } = createSession(h.db, {
      title: "RP-Upper-Ceilings",
      characterId: h.character.id,
      assistantProfile: "rp",
      greetingIndex: 0,
      samplingParams: { toolRetrievalArm: "catalog_plus_search", memoryExtractionEnabled: false },
    });
    const snap = snapshotKnowledge(h.db, rpSess.id);
    expect(snap.allows(READ_ID)).toBe(true);
    expect(snap.allows(SEARCH_ID)).toBe(true);

    // Mutate session-level knowledge row & version mid-turn -> pure RP ignores it!
    h.db
      .prepare(
        `INSERT INTO tool_policies (scope, owner_id, session_id, tool_id, choice, fingerprint, version, local_read_only)
         VALUES ('session', ?, ?, ?, 'disabled', ?, 7, 0)`,
      )
      .run(rpSess.id, rpSess.id, READ_ID, readFp);
    expect(snap.canExecute("read_entry")).toBe(true);

    // Character disable blocks mid-turn execution & policy/preview/declarations
    updateToolPolicy(
      h.db,
      { scope: "character", id: h.character.id },
      { expectedVersion: 0, changes: [{ toolId: READ_ID, choice: "disabled" }] },
    );
    expect(snap.canExecute("read_entry")).toBe(false);
    const afterCharDisable = v.parse(
      ToolPolicyResponseSchema,
      await (await h.app.request(`/api/sessions/${rpSess.id}/tool-policy`)).json(),
    );
    expect(afterCharDisable.tools.find((t) => t.toolId === READ_ID)).toMatchObject({
      effective: false,
      modelAvailable: false,
      reason: "character_disabled",
    });

    // Character stale fingerprint blocks pure RP knowledge tool
    updateToolPolicy(
      h.db,
      { scope: "character", id: h.character.id },
      { expectedVersion: 1, changes: [{ toolId: READ_ID, choice: "enabled", fingerprint: readFp }] },
    );
    h.db
      .prepare("UPDATE tool_policies SET fingerprint = ? WHERE scope = 'character' AND owner_id = ? AND tool_id = ?")
      .run("a".repeat(64), h.character.id, READ_ID);
    const afterStaleCharFp = v.parse(
      ToolPolicyResponseSchema,
      await (await h.app.request(`/api/sessions/${rpSess.id}/tool-policy`)).json(),
    );
    expect(afterStaleCharFp.tools.find((t) => t.toolId === READ_ID)).toMatchObject({
      effective: false,
      modelAvailable: false,
      reason: "definition_changed",
    });

    // Restore character, test global disable
    updateToolPolicy(
      h.db,
      { scope: "character", id: h.character.id },
      { expectedVersion: 2, changes: [{ toolId: READ_ID, choice: "inherit" }] },
    );
    updateToolPolicy(
      h.db,
      { scope: "global" },
      { expectedVersion: 0, changes: [{ toolId: SEARCH_ID, choice: "disabled" }] },
    );
    h.requests.length = 0;
    h.queue.push({ reply: "只剩精读。" });
    await (await h.jsonReq(`/api/sessions/${rpSess.id}/turns`, { content: "查一下灯塔" })).text();
    expect(h.requests[0]!.tools?.map((t) => t.function.name)).toEqual(["read_entry"]);
    updateToolPolicy(
      h.db,
      { scope: "global" },
      { expectedVersion: 1, changes: [{ toolId: SEARCH_ID, choice: "enabled", fingerprint: searchFp }] },
    );

    // Character Assistant STILL honors session-level knowledge disable (orthogonal to RP!)
    const { session: caSess } = createSession(h.db, {
      title: "CA-Knowledge",
      characterId: h.character.id,
      assistantProfile: "character_assistant",
      greetingIndex: 0,
      samplingParams: { toolRetrievalArm: "catalog_plus_search", memoryExtractionEnabled: false },
    });
    updateToolPolicy(
      h.db,
      { scope: "session", id: caSess.id },
      { expectedVersion: 0, changes: [{ toolId: SEARCH_ID, choice: "disabled" }] },
    );
    h.requests.length = 0;
    h.queue.push({ reply: "助手只精读。" });
    await (await h.jsonReq(`/api/sessions/${caSess.id}/turns`, { content: "查一下灯塔" })).text();
    expect(h.requests[0]!.tools?.map((t) => t.function.name)).toEqual(["read_entry", "read_skill"]);

    // assistantProfile stays orthogonal to executionMode: singularity still disables action/skill turns on character_assistant
    const { session: singCa } = createSession(h.db, {
      title: "CA-Singularity",
      characterId: h.character.id,
      assistantProfile: "character_assistant",
      greetingIndex: 0,
      samplingParams: { executionMode: "singularity", toolRetrievalArm: "st_keyword", memoryExtractionEnabled: false },
    });
    h.requests.length = 0;
    h.queue.push({ reply: "奇点模式。" });
    await (await h.jsonReq(`/api/sessions/${singCa.id}/turns`, { content: "测试正交" })).text();
    expect(h.requests[0]!.tools).toBeUndefined();
  });

  it("blocks clock, datetime test, MCP, workspace and skills in pure RP even with historical explicit grants, auto approval and forged skillIds", async () => {
    const h = await createHarness();
    const mcpServer = await startLoopbackMcp();

    // Register & connect MCP, enable globally
    const srv = v.parse(
      McpServerDtoSchema,
      await (
        await h.jsonReq("/api/mcp/servers", {
          name: "P57-MCP",
          transport: "http",
          url: mcpServer.url,
          useOutboundProxy: false,
        })
      ).json(),
    );
    expect((await h.jsonReq(`/api/mcp/servers/${srv.id}/trust`, { expectedVersion: 1, trusted: true })).status).toBe(200);
    expect((await h.jsonReq(`/api/mcp/servers/${srv.id}/connect`, { expectedVersion: 2 })).status).toBe(200);
    const cat = v.parse(ToolCatalogResponseSchema, await (await h.app.request("/api/tools")).json());
    const mcpTool = cat.mcpTools![0]!;
    const clockDef = cat.tools.find((t) => t.toolId === CLOCK_ID)!;

    // Enable clock globally + on character, enable MCP globally
    expect(
      (
        await h.jsonReq(
          "/api/tools/policy",
          {
            expectedVersion: 0,
            changes: [
              { toolId: CLOCK_ID, choice: "enabled", fingerprint: clockDef.fingerprint },
              { toolId: mcpTool.toolId, choice: "enabled", fingerprint: mcpTool.fingerprint },
            ],
          },
          "PATCH",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await h.jsonReq(
          `/api/characters/${h.character.id}/tool-policy`,
          {
            expectedVersion: 0,
            changes: [{ toolId: CLOCK_ID, choice: "enabled", fingerprint: clockDef.fingerprint }],
          },
          "PATCH",
        )
      ).status,
    ).toBe(200);

    // Register enabled workspace
    const ws = v.parse(
      WorkspaceDtoSchema,
      await (
        await h.jsonReq("/api/workspaces", {
          alias: "小说稿",
          path: h.wsDir,
          enabled: true,
          confirmDataDisclosure: true,
        })
      ).json(),
    );

    // Create pure RP session and seed historical explicit enables + auto approval directly in SQLite
    const { session: rpSess } = createSession(h.db, {
      title: "Legacy-RP",
      characterId: h.character.id,
      assistantProfile: "rp",
      greetingIndex: 0,
      samplingParams: { toolRetrievalArm: "st_keyword", memoryExtractionEnabled: false },
    });
    h.db
      .prepare(
        `INSERT INTO tool_policies (scope, owner_id, session_id, tool_id, choice, fingerprint, version, local_read_only)
         VALUES ('session', ?, ?, ?, 'enabled', ?, 1, 0), ('session', ?, ?, ?, 'enabled', ?, 1, 0)`,
      )
      .run(rpSess.id, rpSess.id, CLOCK_ID, clockDef.fingerprint, rpSess.id, rpSess.id, mcpTool.toolId, mcpTool.fingerprint);
    h.db
      .prepare(
        `INSERT INTO session_approval_modes (session_id, mode, version)
         VALUES (?, 'auto', 2)
         ON CONFLICT(session_id) DO UPDATE SET mode = 'auto', version = 2`,
      )
      .run(rpSess.id);
    h.db
      .prepare(
        `INSERT INTO session_workspace_grants (session_id, workspace_id, choice, version, updated_at_ms)
         VALUES (?, ?, 'enabled', 1, 1)`,
      )
      .run(rpSess.id, ws.id);
    h.db
      .prepare(
        `INSERT INTO session_skill_overrides (session_id, skill_id, choice, updated_at_ms)
         VALUES (?, 'builtin:parallax-guide', 'enabled', 1), (?, 'local:rp-forbidden-skill', 'enabled', 1)`,
      )
      .run(rpSess.id, rpSess.id);

    // 1. Session tool policy blocks clock & MCP despite historical enabled rows
    const rpPolicy = v.parse(
      ToolPolicyResponseSchema,
      await (await h.app.request(`/api/sessions/${rpSess.id}/tool-policy`)).json(),
    );
    expect(rpPolicy.tools.find((t) => t.toolId === CLOCK_ID)).toMatchObject({
      effective: false,
      modelAvailable: false,
    });
    expect(rpPolicy.tools.find((t) => t.toolId === mcpTool.toolId)).toMatchObject({
      effective: false,
      modelAvailable: false,
    });
    expect(rpPolicy.omittedMcpTools).toBeUndefined();

    // 2. Manual datetime test & explicit policy/mcp-grants/skill enable cannot bypass RP profile
    expect((await h.jsonReq(`/api/sessions/${rpSess.id}/tools/datetime/test`, {})).status).toBe(403);
    expect(
      (
        await h.jsonReq(
          `/api/sessions/${rpSess.id}/tool-policy`,
          {
            expectedVersion: rpPolicy.version,
            changes: [{ toolId: CLOCK_ID, choice: "enabled", fingerprint: clockDef.fingerprint }],
          },
          "PATCH",
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await h.jsonReq("/api/tools/mcp-grants", {
          serviceId: srv.id,
          session: {
            id: rpSess.id,
            expectedVersion: rpPolicy.version,
            changes: [{ toolId: mcpTool.toolId, choice: "enabled", fingerprint: mcpTool.fingerprint }],
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await h.jsonReq(
          `/api/sessions/${rpSess.id}/skills`,
          { choices: [{ skillId: "local:rp-forbidden-skill", choice: "enabled" }] },
          "PATCH",
        )
      ).status,
    ).toBe(403);

    // 3. Skills do not scan or expose items in RP (even with historical session_skill_overrides)
    const rpSkills = v.parse(
      SessionSkillsResponseSchema,
      await (await h.app.request(`/api/sessions/${rpSess.id}/skills`)).json(),
    );
    expect(rpSkills.assistantProfile).toBe("rp");
    expect(rpSkills.skills).toEqual([]);
    expect(
      resolveEffectiveTurnSkillRecords(
        { db: h.db, builtinDir: "/nonexistent/must-not-scan", defaultLocalDir: "/nonexistent/must-not-scan" },
        rpSess.id,
        "rp",
      ),
    ).toEqual([]);

    // 4. Prompt inspector does not inject skills
    const inspectorText = await (await h.app.request(`/api/sessions/${rpSess.id}/prompt-inspector`)).text();
    expect(inspectorText).not.toContain("<available_skills>");
    expect(inspectorText).not.toContain("rp-forbidden-skill");

    // 5. Turn with forged skillIds and invented tool calls never declares or executes any action/skill
    h.requests.length = 0;
    h.queue.push(
      {
        toolCalls: [
          { id: "c1", name: "datetime", arguments: {} },
          { id: "c2", name: mcpTool.alias, arguments: { q: "secret" } },
          { id: "c3", name: "workspace_read_file", arguments: { workspaceId: ws.id, path: "chapter1.md" } },
          { id: "c4", name: "read_skill", arguments: { name: "rp-forbidden-skill" } },
        ],
      },
      { reply: "雨声滴答。" },
    );
    const turnRes = await h.jsonReq(`/api/sessions/${rpSess.id}/turns`, {
      content: "现在几点？帮我读一下文件并套用技能。",
      skillIds: ["builtin:parallax-guide", "local:rp-forbidden-skill"],
    });
    expect(turnRes.status).toBe(200);
    const { frames } = parseSseTranscript(await turnRes.text());
    expect(frames.at(-1)?.type).toBe("done");
    expect(h.requests[0]!.tools).toBeUndefined();
    const wireAll = JSON.stringify(h.requests);
    expect(wireAll).not.toContain("<available_skills>");
    expect(wireAll).not.toContain("<attached_skill");
    expect(wireAll).not.toContain("SECRET_SKILL_BODY_991");
    expect(wireAll).not.toContain("MCP_HISTORICAL_PAYLOAD_771");
    expect(wireAll).not.toContain("雾港钟声在午夜敲响");
    expect(mcpServer.calls).toHaveLength(0);
    const execs = v.parse(
      ToolExecutionListSchema,
      await (await h.app.request(`/api/sessions/${rpSess.id}/tool-executions`)).json(),
    );
    expect(execs.items).toEqual([]);
    const leaf = getSessionDetail(h.db, rpSess.id).ancestry.at(-1)!;
    expect(leaf.metadata.skillTrace).toBeUndefined();

    // Historical stored grants remain untouched
    expect(
      h.db.prepare("SELECT count(*) FROM tool_policies WHERE scope='session' AND owner_id=?").pluck().get(rpSess.id),
    ).toBe(2);
    expect(
      h.db.prepare("SELECT mode FROM session_approval_modes WHERE session_id=?").pluck().get(rpSess.id),
    ).toBe("auto");
    expect(
      h.db.prepare("SELECT choice FROM session_workspace_grants WHERE session_id=? AND workspace_id=?").pluck().get(rpSess.id, ws.id),
    ).toBe("enabled");
    expect(
      h.db.prepare("SELECT count(*) FROM session_skill_overrides WHERE session_id=?").pluck().get(rpSess.id),
    ).toBe(2);
  });

  it("preserves historical executions, MCP results, workspace file details and citations on RP sessions while honoring live revocation", async () => {
    const h = await createHarness();
    const mcpServer = await startLoopbackMcp();

    const srv = v.parse(
      McpServerDtoSchema,
      await (
        await h.jsonReq("/api/mcp/servers", {
          name: "Hist-MCP",
          transport: "http",
          url: mcpServer.url,
          useOutboundProxy: false,
        })
      ).json(),
    );
    await h.jsonReq(`/api/mcp/servers/${srv.id}/trust`, { expectedVersion: 1, trusted: true });
    await h.jsonReq(`/api/mcp/servers/${srv.id}/connect`, { expectedVersion: 2 });
    const cat = v.parse(ToolCatalogResponseSchema, await (await h.app.request("/api/tools")).json());
    const mcpTool = cat.mcpTools![0]!;
    await h.jsonReq(
      "/api/tools/policy",
      { expectedVersion: 0, changes: [{ toolId: mcpTool.toolId, choice: "enabled", fingerprint: mcpTool.fingerprint }] },
      "PATCH",
    );
    const ws = v.parse(
      WorkspaceDtoSchema,
      await (
        await h.jsonReq("/api/workspaces", {
          alias: "历史稿件",
          path: h.wsDir,
          enabled: true,
          confirmDataDisclosure: true,
        })
      ).json(),
    );

    // Produce authentic historical MCP + workspace records + signed citations, then switch row to 'rp' (simulating pre-P5.7 RP session)
    const { session } = createSession(h.db, {
      title: "Historical-RP",
      characterId: h.character.id,
      assistantProfile: "character_assistant",
      greetingIndex: 0,
      samplingParams: { memoryExtractionEnabled: false },
    });
    expect(
      (
        await h.jsonReq(
          `/api/sessions/${session.id}/tool-policy`,
          { expectedVersion: 0, approvalMode: "auto", confirmAuto: true },
          "PATCH",
        )
      ).status,
    ).toBe(200);

    h.queue.push(
      {
        toolCalls: [
          { id: "h1", name: mcpTool.alias, arguments: { q: "雾港" } },
          { id: "h2", name: "workspace_read_file", arguments: { workspaceId: ws.id, path: "chapter1.md" } },
        ],
      },
      { reply: "根据 [[ref:1|历史检索]] 与 [[ref:2|第一章]]，午夜钟声已响。" },
    );
    const histTurn = await h.jsonReq(`/api/sessions/${session.id}/turns`, { content: "核对第一章" });
    expect(histTurn.status).toBe(200);
    await histTurn.text();
    const firstAssistant = getSessionDetail(h.db, session.id).ancestry.at(-1)!;
    expect(mcpServer.calls).toHaveLength(1);

    // Simulate pre-P5.7 RP session in SQLite
    h.db.prepare("UPDATE sessions SET assistant_profile = 'rp' WHERE id = ?").run(session.id);

    // Historical records, overview, details, and bindings remain readable
    const execs = v.parse(
      ToolExecutionListSchema,
      await (await h.app.request(`/api/sessions/${session.id}/tool-executions`)).json(),
    );
    expect(execs.items).toHaveLength(2);

    const overview = v.parse(
      ToolResultOverviewSchema,
      await (await h.app.request(`/api/sessions/${session.id}/tool-results/overview`)).json(),
    );
    expect(overview.recordCount).toBe(2);
    expect(overview.visibleResultCount).toBe(2);
    const mcpRef = overview.references.find((r) => r.kind !== "workspace_file")!;
    const wsRef = overview.references.find((r) => r.kind === "workspace_file")!;
    expect(mcpRef).toBeDefined();
    expect(wsRef).toBeDefined();

    const list = v.parse(
      ToolResultListSchema,
      await (await h.app.request(`/api/sessions/${session.id}/tool-results`)).json(),
    );
    expect(list.items).toHaveLength(2);

    const mcpDetail = v.parse(
      ToolResultDetailSchema,
      await (await h.app.request(`/api/sessions/${session.id}/tool-results/${mcpRef.executionId}`)).json(),
    );
    expect(JSON.stringify(mcpDetail.content)).toContain("MCP_HISTORICAL_PAYLOAD_771");

    const wsDetail = v.parse(
      ToolResultDetailSchema,
      await (await h.app.request(`/api/sessions/${session.id}/tool-results/${wsRef.executionId}`)).json(),
    );
    expect(wsDetail.content.kind).toBe("workspace_file");
    expect(JSON.stringify(wsDetail.content)).toContain("雾港钟声在午夜敲响");

    const bindings = v.parse(
      ToolResultBindingsSchema,
      await (
        await h.jsonReq(`/api/sessions/${session.id}/tool-results/bindings`, {
          messages: [{ nodeId: firstAssistant.id, refNumbers: [1, 2] }],
        })
      ).json(),
    );
    expect(bindings.bindings).toHaveLength(2);

    // New turn on this RP session declares zero action tools
    h.requests.length = 0;
    h.queue.push({ reply: "继续故事。" });
    await (await h.jsonReq(`/api/sessions/${session.id}/turns`, { content: "然后呢？" })).text();
    expect(h.requests[0]!.tools).toBeUndefined();
    expect(mcpServer.calls).toHaveLength(1);

    // Revoking workspace grant immediately hides the historical workspace file citation & returns 404
    const wsPolicyBefore = (await (
      await h.app.request(`/api/sessions/${session.id}/workspaces`)
    ).json()) as { version: number };
    expect(
      (
        await h.jsonReq(
          `/api/sessions/${session.id}/workspaces`,
          {
            expectedVersion: wsPolicyBefore.version,
            changes: [{ workspaceId: ws.id, choice: "disabled" }],
          },
          "PATCH",
        )
      ).status,
    ).toBe(200);
    expect(
      (await h.app.request(`/api/sessions/${session.id}/tool-results/${wsRef.executionId}`)).status,
    ).toBe(404);
    const bindingsAfterRevoke = v.parse(
      ToolResultBindingsSchema,
      await (
        await h.jsonReq(`/api/sessions/${session.id}/tool-results/bindings`, {
          messages: [{ nodeId: firstAssistant.id, refNumbers: [1, 2] }],
        })
      ).json(),
    );
    expect(bindingsAfterRevoke.bindings.map((b) => b.source.executionId)).toEqual([mcpRef.executionId]);
  });

  it("keeps character_assistant and general workflows intact along with Swipe/Continue/Fork isolation", async () => {
    const h = await createHarness();
    const cat = v.parse(ToolCatalogResponseSchema, await (await h.app.request("/api/tools")).json());
    const clockDef = cat.tools.find((t) => t.toolId === CLOCK_ID)!;
    await h.jsonReq(
      "/api/tools/policy",
      { expectedVersion: 0, changes: [{ toolId: CLOCK_ID, choice: "enabled", fingerprint: clockDef.fingerprint }] },
      "PATCH",
    );
    await h.jsonReq(
      `/api/characters/${h.character.id}/tool-policy`,
      { expectedVersion: 0, changes: [{ toolId: CLOCK_ID, choice: "enabled", fingerprint: clockDef.fingerprint }] },
      "PATCH",
    );

    const { session: ca } = createSession(h.db, {
      title: "CA",
      characterId: h.character.id,
      assistantProfile: "character_assistant",
      greetingIndex: 0,
      samplingParams: { memoryExtractionEnabled: false },
    });
    const { session: gen } = createSession(h.db, {
      title: "GEN",
      assistantProfile: "general",
      samplingParams: { memoryExtractionEnabled: false },
    });

    for (const sess of [ca, gen]) {
      const dt = v.parse(
        TestDateTimeResponseSchema,
        await (await h.jsonReq(`/api/sessions/${sess.id}/tools/datetime/test`, {})).json(),
      );
      expect(Date.parse(dt.iso)).toBe(dt.serverNowMs);

      h.requests.length = 0;
      h.queue.push({ reply: "助手可用。" });
      await (
        await h.jsonReq(`/api/sessions/${sess.id}/turns`, {
          content: "帮我看一下",
          skillIds: ["local:rp-forbidden-skill"],
        })
      ).text();
      expect(h.requests[0]!.tools?.map((t) => t.function.name)).toEqual(["datetime", "read_skill"]);
      const lastUser = h.requests[0]!.messages.filter((m) => m.role === "user").at(-1);
      expect(String(lastUser?.content ?? "")).toContain('<attached_skill name="rp-forbidden-skill"');
    }

    // Swipe & Continue on character_assistant never declare actions or skills; Fork resets action grants
    const caLeaf = getSessionDetail(h.db, ca.id).ancestry.at(-1)!;
    h.requests.length = 0;
    h.queue.push({ reply: "重掷回复。" });
    await (await h.jsonReq(`/api/sessions/${ca.id}/swipe`, { targetNodeId: caLeaf.id })).text();
    expect(h.requests[0]!.tools).toBeUndefined();

    const caSwipedLeaf = getSessionDetail(h.db, ca.id).ancestry.at(-1)!;
    h.requests.length = 0;
    h.queue.push({ reply: "续写回复。" });
    await (await h.jsonReq(`/api/sessions/${ca.id}/continue`, { targetNodeId: caSwipedLeaf.id })).text();
    expect(h.requests[0]!.tools).toBeUndefined();

    const forked = v.parse(
      SessionDetailDtoSchema,
      await (await h.jsonReq(`/api/sessions/${ca.id}/fork`, { fromNodeId: caLeaf.id })).json(),
    );
    expect(forked.session.assistantProfile).toBe("character_assistant");
    const forkPolicy = v.parse(
      ToolPolicyResponseSchema,
      await (await h.app.request(`/api/sessions/${forked.session.id}/tool-policy`)).json(),
    );
    expect(forkPolicy.tools.find((t) => t.toolId === CLOCK_ID)).toMatchObject({
      choice: "disabled",
      effective: false,
    });
  });
});
