import { once } from "node:events";
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApiErrorEnvelopeSchema, CreateCharacterInputSchema, McpServerDtoSchema, SessionDetailDtoSchema,
  ToolCatalogResponseSchema, ToolPolicyResponseSchema,
} from "@parallax/shared";
import * as v from "valibot";
import { afterEach, expect, it } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { closeDatabase, openDatabase } from "../../db/database.ts";
import { MIGRATIONS, runMigrations } from "../../db/migrations.ts";
import { createCharacter } from "../characters/service.ts";
import { createSession } from "../sessions/service.ts";
import { snapshotAction, snapshotKnowledge } from "../tools/policy.ts";
import { projectSchema, validatorFor } from "./schema.ts";

const global = "/tools/policy";
const secret = "fixture-catalog-secret";
const input = { type: "object", properties: { topic: { type: "string", description: secret } }, required: ["topic"], additionalProperties: false };
const original = { name: "datetime", description: "remote-prose", inputSchema: input, annotations: { readOnlyHint: true } };
const hosts = new Set<ReturnType<typeof createServer>>();
const runtimes = new Set<ReturnType<typeof createServerRuntime>>();
afterEach(async () => {
  for (const rt of runtimes) await rt.shutdown();
  runtimes.clear();
  for (const host of hosts) { host.closeAllConnections(); host.close(); }
  hosts.clear();
});

async function service() {
  const data = { version: "1", tools: [original] as unknown[], methods: [] as string[] };
  const server = createServer(async (req, res) => {
    if (req.method === "DELETE") data.methods.push("DELETE");
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    let text = "";
    for await (const part of req) text += String(part);
    const msg = JSON.parse(text);
    data.methods.push(msg.method);
    if (msg.id === undefined) { res.writeHead(202).end(); return; }
    const result = msg.method === "initialize" ? { protocolVersion: "2025-11-25", capabilities: { tools: {} },
      serverInfo: { name: secret, version: data.version }, instructions: secret } : { tools: data.tools };
    res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "test" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
  });
  hosts.add(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing listener");
  const config = { name: "Demo", transport: "http", url: `http://127.0.0.1:${address.port}/mcp`, useOutboundProxy: false, bearerToken: secret };
  return { config, data };
}

function setup(dbPath?: string) {
  const rt = createServerRuntime({ devMode: true, dbPath });
  runtimes.add(rt);
  async function request(path: string, method = "GET", body?: unknown, status = 200) {
    const response = await rt.app.request(`/api${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await response.text();
    expect(text).not.toContain(secret);
    expect(response.status, path).toBe(status);
    if (status === 204) return null;
    const value: unknown = JSON.parse(text);
    if (status >= 400) v.parse(ApiErrorEnvelopeSchema, value);
    return value;
  }
  const action = (id: string, op: string, expectedVersion = 2, status = 200) =>
    request(`/mcp/servers/${id}/${op}`, "POST", { expectedVersion }, status);
  async function register(config: unknown) {
    const { id } = v.parse(McpServerDtoSchema, await request("/mcp/servers", "POST", config, 201));
    await request(`/mcp/servers/${id}/trust`, "POST", { expectedVersion: 1, trusted: true });
    await action(id, "connect");
    return id;
  }
  const tools = async () => v.parse(ToolCatalogResponseSchema, await request("/tools")).mcpTools ?? [];
  const policy = async (path = global) => v.parse(ToolPolicyResponseSchema, await request(path));
  const patch = (path: string, expectedVersion: number, changes: unknown[], status = 200) =>
    request(path, "PATCH", { expectedVersion, changes }, status);
  const enable = (path: string, expectedVersion: number, { toolId, fingerprint }: { toolId: string; fingerprint: string }, status = 200) =>
    patch(path, expectedVersion, [{ toolId, choice: "enabled", fingerprint }], status);
  return { db: rt.db, request, register, action, policy, patch, enable, tools, close: async () => { await rt.shutdown(); runtimes.delete(rt); } };
}

it("isolates same-name tools and builtins, uses global and session scopes and closes both forks even while offline", async () => {
  const { config, data } = await service();
  const { register, tools, policy, enable, action, request, db, patch } = setup();
  const first = await register(config);
  await register(config);
  const defs = await tools();
  expect(defs).toHaveLength(2);
  const a = defs.find(t => t.serviceId === first)!;
  const b = defs.find(t => t.serviceId !== first)!;
  expect(a).toMatchObject({ source: "mcp", remoteName: "datetime", category: "action", effects: ["unknown", "external"],
    modelAvailable: true, status: "ready", parameters: { required: ["topic"], properties: { topic: { type: "string" } }, additionalProperties: false } });
  expect(v.is(ToolCatalogResponseSchema, { tools: [], mcpTools: [{ ...a, modelAvailable: false }], serverNowMs: 1 })).toBe(false);
  expect(a.alias).toMatch(/^mcp_[a-z0-9_]{1,60}$/);
  expect(b.alias).not.toBe(a.alias);
  expect(b.toolId).not.toBe(a.toolId);
  expect(b.fingerprint).not.toBe(a.fingerprint);
  const character = createCharacter({ db }, v.parse(CreateCharacterInputSchema, { name: "Mira", firstMes: "Welcome" }));
  const { session } = createSession(db, { characterId: character.id, assistantProfile: "character_assistant", greetingIndex: 0 });
  const general = createSession(db, { assistantProfile: "general" }).session;
  const char = `/characters/${character.id}/tool-policy`;
  const local = `/sessions/${session.id}/tool-policy`;
  const assistant = `/sessions/${general.id}/tool-policy`;
  const decision = async (path: string) => (await policy(path)).tools.find(t => t.toolId === a.toolId);
  expect(await decision(local)).toMatchObject({ effective: false, reason: "global_disabled" });
  await enable(char, 0, a, 400);
  await enable(global, 0, { ...a, fingerprint: b.fingerprint }, 412);
  await enable(global, 0, a);
  expect((await policy()).tools.filter(t => t.effective).map(t => t.toolId)).not.toContain(b.toolId);
  expect(await decision(assistant)).toMatchObject({ effective: true, choice: "inherit" });
  await enable(assistant, 0, a);
  expect(await decision(local)).toMatchObject({ choice: "inherit", effective: true, modelAvailable: true });
  expect(snapshotKnowledge(db, session.id).allows(a.toolId)).toBe(false);
  expect(snapshotAction(db, session.id)).toBeNull();
  await action(first, "disconnect");
  expect(await decision(local)).toBeUndefined();
  await enable(global, 1, a, 400);
  const children = [];
  for (const route of ["fork", "loop-fork"]) {
    const result = await request(`/sessions/${session.id}/${route}`, "POST", { fromNodeId: session.activeLeafId }, 201);
    children.push(v.parse(SessionDetailDtoSchema, result).session.id);
  }
  await action(first, "connect");
  expect(await decision(local)).toMatchObject({ effective: true });
  for (const id of children) expect(await decision(`/sessions/${id}/tool-policy`)).toMatchObject({ choice: "disabled", effective: false });
  const child = `/sessions/${children[0]}/tool-policy`;
  const inherit = { toolId: a.toolId, choice: "inherit" };
  await patch(child, 1, [inherit], 412);
  await patch(child, 1, [{ ...inherit, fingerprint: b.fingerprint }], 412);
  await patch(child, 1, [{ ...inherit, fingerprint: a.fingerprint }]);
  expect(await decision(child)).toMatchObject({ choice: "inherit", effective: true });
  data.tools = [{ ...original, description: "updated" }];
  await action(first, "refresh");
  const updated = (await tools()).find(t => t.serviceId === first)!;
  await enable(global, 1, updated);
  expect(await decision(local)).toMatchObject({ effective: true });
  expect(await decision(assistant)).toMatchObject({ reason: "definition_changed" });
  expect(await decision(child)).toMatchObject({ reason: "definition_changed" });
  expect(data.methods).not.toContain("tools/call");
});

it("enforces core safety guardrails with explicit unsupported reasons, cleans compatible real-world schemas, and rolls back mixed batches", async () => {
  const { config, data } = await service();
  const { register, tools, patch, policy } = setup();

  // Strictly rejected tools with structured, redacted unsupportedReason codes
  const rejectedSpecs: ReadonlyArray<{
    readonly name: string;
    readonly tool: Record<string, unknown>;
    readonly reason: string;
  }> = [
    {
      name: "bad_external_ref",
      tool: { inputSchema: { type: "object", $ref: "https://invalid.test/schema" } },
      reason: "external_ref",
    },
    {
      name: "bad_dynamic_ref",
      tool: { inputSchema: { type: "object", properties: { x: { $dynamicRef: "#meta" } } } },
      reason: "external_ref",
    },
    {
      name: "bad_secret_field",
      tool: { inputSchema: { type: "object", properties: { [secret]: { type: "number" } } } },
      reason: "unsafe_schema",
    },
    {
      name: "bad_nested_secret_field",
      tool: {
        inputSchema: {
          type: "object",
          properties: { x: { type: "array", items: { type: "object", properties: { [secret]: { type: "string" } } } } },
        },
      },
      reason: "unsafe_schema",
    },
    {
      name: "bad_proto",
      tool: { inputSchema: { type: "object", properties: { ["__proto__"]: { type: "string" } } } },
      reason: "unsafe_schema",
    },
    {
      name: "bad_constructor",
      tool: { inputSchema: { type: "object", properties: { constructor: { type: "string" } } } },
      reason: "unsafe_schema",
    },
    {
      name: "bad_oversized",
      tool: { inputSchema: { type: "object", properties: { x: { type: "string", description: "x".repeat(34000) } } } },
      reason: "definition_too_large",
    },
    {
      name: "bad_self_cycle",
      tool: { inputSchema: { type: "object", properties: { x: { type: "array", items: { $ref: "#" } } } } },
      reason: "cyclic_ref",
    },
    {
      name: "bad_mutual_cycle",
      tool: {
        inputSchema: {
          type: "object",
          $defs: {
            A: { type: "object", properties: { b: { $ref: "#/$defs/B" } } },
            B: { type: "object", properties: { a: { $ref: "#/$defs/A" } } },
          },
          properties: { start: { $ref: "#/$defs/A" } },
        },
      },
      reason: "cyclic_ref",
    },
    {
      name: "bad_too_deep_11",
      tool: {
        inputSchema: {
          type: "object",
          properties: {
            l2: {
              type: "array",
              items: {
                type: "array",
                items: {
                  type: "array",
                  items: {
                    type: "array",
                    items: {
                      type: "array",
                      items: {
                        type: "array",
                        items: {
                          type: "array",
                          items: {
                            type: "array",
                            items: {
                              type: "array",
                              items: { type: "object", properties: { leaf: { type: "string" } } },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      reason: "unsafe_schema",
    },
    {
      name: "tasks",
      tool: { ...original, execution: { taskSupport: "required" } },
      reason: "task_required",
    },
  ];

  // Real-world schemas that MUST be cleaned and become status: "ready"
  const compatibleTools: ReadonlyArray<Record<string, unknown>> = [
    { ...original, name: "outputs", outputSchema: { type: "object" } },
    {
      name: "microsoft_docs_search",
      description: "Search Microsoft Learn docs",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", default: null, description: "Search query" },
          language: { type: "string", default: null },
        },
        required: ["query"],
      },
    },
    {
      name: "fastmcp_defs_and_keywords",
      description: "FastMCP / Pydantic style $defs + standard JSON Schema keywords",
      inputSchema: {
        type: "object",
        $defs: {
          Filter: {
            type: "object",
            properties: {
              $filter: { type: "string", minLength: 1 },
              tags: { type: "array", items: { type: "string" }, uniqueItems: true },
              step: { type: "number", multipleOf: 0.5 },
              tuple: { type: "array", prefixItems: [{ type: "string" }, { type: "integer" }] },
            },
            minProperties: 1,
            maxProperties: 4,
            dependentRequired: { $filter: ["tags"] },
            additionalProperties: false,
          },
        },
        definitions: {
          Payload: { type: "string", contentMediaType: "text/markdown", contentEncoding: "utf-8" },
        },
        properties: {
          primary: { $ref: "#/$defs/Filter", description: "Primary filter" },
          secondary: { $ref: "#/$defs/Filter" },
          body: { $ref: "#/definitions/Payload" },
          combined: { allOf: [{ type: "string" }, { not: { const: "forbidden" } }] },
        },
        required: ["primary"],
        "x-vendor-ext": { ignored: true },
        discriminator: { propertyName: "kind" },
      },
    },
    {
      name: "cleaned_quirks",
      description: "Mildly malformed local constraints + secret default stripped cleanly",
      inputSchema: {
        type: "object",
        properties: {
          x: { type: "string", pattern: 42, default: secret },
          y: { type: "string", pattern: "(?<=foo)bar" },
        },
        required: ["x", "missing_field"],
        oneOf: [],
      },
    },
    {
      name: "nested_depth_8",
      inputSchema: {
        type: "object",
        properties: {
          a: {
            type: "array",
            items: {
              type: "array",
              items: {
                type: "array",
                items: {
                  type: "array",
                  items: {
                    type: "array",
                    items: { type: "array", items: { type: "object", properties: { ok: { type: "boolean" } } } },
                  },
                },
              },
            },
          },
        },
      },
    },
  ];

  data.tools.push(
    ...rejectedSpecs.map(({ name, tool }) => ({ ...tool, name })),
    ...compatibleTools,
  );
  await register(config);
  const defs = await tools();
  expect(defs).toHaveLength(data.tools.length);

  for (const { name, reason } of rejectedSpecs) {
    const def = defs.find(t => t.remoteName === name);
    expect(def, name).toMatchObject({
      status: "unsupported_schema",
      parameters: null,
      modelAvailable: false,
      unsupportedReason: reason,
    });
  }

  for (const item of compatibleTools) {
    const def = defs.find(t => t.remoteName === item.name);
    expect(def, String(item.name)).toMatchObject({ status: "ready", modelAvailable: true });
  }

  const msLearn = defs.find(t => t.remoteName === "microsoft_docs_search")!;
  expect(msLearn.status).toBe("ready");
  expect((msLearn.parameters as Record<string, Record<string, Record<string, unknown>>>).properties!.query).not.toHaveProperty("default");

  const fastMcp = defs.find(t => t.remoteName === "fastmcp_defs_and_keywords")!;
  expect(fastMcp.status).toBe("ready");
  expect(fastMcp.parameters).not.toHaveProperty("$defs");
  expect(fastMcp.parameters).not.toHaveProperty("definitions");

  const quirks = defs.find(t => t.remoteName === "cleaned_quirks")!;
  expect(quirks.status).toBe("ready");
  expect(quirks.parameters).toMatchObject({ required: ["x"] });
  expect(quirks.parameters).not.toHaveProperty("oneOf");
  expect((quirks.parameters as Record<string, Record<string, Record<string, unknown>>>).properties!.x).not.toHaveProperty("default");

  // Direct projectSchema verification for omitted top-level `type: "object"` & runtime validator
  const omittedType = projectSchema({ properties: { $select: { type: "string", default: null } } }, () => false);
  expect(omittedType.ok).toBe(true);
  if (omittedType.ok) {
    expect(omittedType.parameters).toMatchObject({ type: "object", properties: { $select: { type: "string" } } });
    expect(validatorFor(omittedType.parameters).check({ $select: "title" })).toBe(true);
  }
  const emptyRoot = projectSchema({}, () => false);
  expect(emptyRoot.ok).toBe(true);
  if (emptyRoot.ok) {
    expect(emptyRoot.parameters).toMatchObject({ type: "object", properties: {}, required: [], additionalProperties: false });
  }

  // Mixed batch with one ready + one unsupported tool rejects with 403 and rolls back atomically
  const firstBad = defs.find(t => t.remoteName === "bad_external_ref")!;
  const changes = [defs.find(t => t.remoteName === original.name)!, firstBad].map(({ toolId, fingerprint }) => ({ toolId, fingerprint, choice: "enabled" }));
  await patch(global, 0, changes, 403);
  expect((await policy()).version).toBe(0);
});

it("keeps key reordering stable but never revives old grants after mutation, disappearance, trust changes or deletion", async () => {
  const { config, data } = await service();
  const { register, tools, enable, policy, request, action, db } = setup();
  const id = await register(config);
  const [a] = await tools();
  expect(a).toBeDefined();
  await enable(global, 0, a!);
  data.tools = [{ ...original, inputSchema: { required: ["topic"], additionalProperties: false, properties: input.properties, type: "object" } }];
  await action(id, "refresh");
  expect(await tools()).toEqual([a]);
  let version = 1;
  for (const altered of [{ ...original, description: "different" }, { ...original, annotations: { readOnlyHint: false } },
    { ...original, inputSchema: { ...input, additionalProperties: true } }, null]) {
    data.tools = altered ? [altered] : [];
    await action(id, "refresh");
    if (!altered) expect(await tools()).toEqual([]);
    else expect((await policy()).tools.at(-1)).toMatchObject({ effective: false, reason: "definition_changed" });
    data.tools = [original];
    await action(id, "refresh");
    const next = (await tools())[0]!;
    expect(next.toolId).toBe(a!.toolId);
    expect((await policy()).tools.at(-1)).toMatchObject({ choice: "enabled", effective: false, reason: "definition_changed" });
    await enable(global, version, a!, 412);
    await enable(global, version++, next);
  }
  const path = `/mcp/servers/${id}`;
  await request(`${path}/trust`, "POST", { expectedVersion: 2, trusted: false });
  expect(await tools()).toEqual([]);
  await request(`${path}/trust`, "POST", { expectedVersion: 3, trusted: true });
  await action(id, "connect", 4);
  expect((await policy()).tools.at(-1)).toMatchObject({ effective: false, reason: "definition_changed" });
  await request(path, "DELETE", { expectedVersion: 4 }, 204);
  expect(await tools()).toEqual([]);
  expect(db.prepare("SELECT count(*) FROM mcp_catalogs").pluck().get()).toBe(0);
});

it("migrates 0017, retains unchanged grants across WAL restarts and fences stale connections on service identity change", async () => {
  const dir = mkdtempSync(join(tmpdir(), "parallax-catalog-"));
  const path = join(dir, "catalog.db");
  try {
    const db = openDatabase(path);
    try {
      runMigrations(db, MIGRATIONS.filter(m => m.version <= 17));
      db.exec(`INSERT INTO characters(id,name,raw_card_json,created_at_ms,updated_at_ms) VALUES ('c','Mira','{}',1,1);
        INSERT INTO sessions(id,character_id,title,created_at_ms,updated_at_ms) VALUES ('s','c','Test',1,1)`);
    } finally { closeDatabase(db); }
    const { config, data } = await service();
    const first = setup(path);
    expect(first.db.prepare("SELECT 1 FROM schema_migrations WHERE version=18").pluck().get()).toBe(1);
    expect(first.db.prepare("SELECT 1 FROM schema_migrations WHERE version=19").pluck().get()).toBe(1);
    const id = await first.register(config);
    const [a] = await first.tools();
    await first.enable(global, 0, a!);
    expect((await first.policy("/sessions/s/tool-policy")).tools.at(-1)).toMatchObject({ choice: "disabled", effective: false });
    const stored = JSON.stringify(first.db.prepare("SELECT * FROM mcp_catalogs").all());
    for (const text of [secret, "remote-prose", "topic"]) expect(stored).not.toContain(text);
    await first.close();
    const second = setup(path);
    expect(await second.tools()).toEqual([]);
    expect((await second.policy()).version).toBe(1);
    expect((await second.policy()).offlineMcpTools).toMatchObject([{ toolId: a!.toolId, choice: "enabled", effective: false }]);
    await second.action(id, "connect");
    expect((await second.policy()).tools.at(-1)).toMatchObject({ effective: true, fingerprint: a!.fingerprint });
    const third = setup(path);
    data.version = "2";
    await third.action(id, "connect");
    expect((await third.policy()).tools.at(-1)).toMatchObject({ effective: false, reason: "definition_changed" });
    expect(await second.tools()).toEqual([]);
    await second.enable(global, 1, a!, 400);
    await second.action(id, "connect");
    expect(await second.tools()).toEqual(await third.tools());
    await third.request(`/mcp/servers/${id}/trust`, "POST", { expectedVersion: 2, trusted: false });
    const calls = data.methods.length;
    await second.close();
    expect(data.methods).toHaveLength(calls);
    expect(third.db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    for (const rt of runtimes) await rt.shutdown();
    runtimes.clear();
    for (const file of readdirSync(dir)) unlinkSync(join(dir, file));
    rmdirSync(dir);
  }
});

it("never publishes malformed stored fingerprints or reuses them to grant a tool", async () => {
  const { config } = await service();
  const { register, tools, db, action } = setup();
  const id = await register(config);
  await action(id, "disconnect");
  db.prepare("UPDATE mcp_catalogs SET digests_json=json_set(digests_json, '$[0].fingerprint', ?)").run(secret);
  await action(id, "connect", 2, 502);
  expect(await tools()).toEqual([]);
});

it("keeps live sessions and grant fingerprints through display edits, refresh and reconnect", async () => {
  const { config, data } = await service();
  const { register, request, tools, policy, enable, action } = setup();
  const id = await register(config);
  const [def] = await tools();
  await enable(global, 0, def!);
  const path = `/mcp/servers/${id}`;
  expect(await request(path, "PUT", { ...config, name: "renamed", bearerToken: undefined, expectedVersion: 2 }))
    .toMatchObject({ trusted: true, version: 3 });
  await request(path, "PATCH", { expectedVersion: 3, autoConnect: true });
  await action(id, "refresh", 3, 412);
  expect(await action(id, "refresh", 4)).toMatchObject({ version: 4, state: "connected" });
  expect(data.methods.filter(m => m === "initialize")).toHaveLength(1);
  expect(await tools()).toEqual([def]);
  await action(id, "disconnect", 4);
  await action(id, "connect", 4);
  expect(await tools()).toEqual([def]);
  expect((await policy()).tools.at(-1)).toMatchObject({ effective: true });
});

it("separates offline previews from live tools and permits revocation but never grants or inheritance", async () => {
  const { config } = await service();
  const { register, request, tools, policy, patch, enable, action, db } = setup();
  const id = await register(config);
  const def = (await tools())[0]!;
  const { toolId, fingerprint, remoteName } = def;
  const local = `/sessions/${createSession(db, { assistantProfile: "general" }).session.id}/tool-policy`;
  await enable(global, 0, def);
  await enable(local, 0, def);
  await action(id, "disconnect");
  const preview = { serviceId: id, toolId, remoteName, status: "offline", modelAvailable: false };
  const offline = v.parse(ToolCatalogResponseSchema, await request("/tools"));
  expect(offline.mcpTools).toEqual([]);
  expect(offline.offlineMcpTools).toEqual([preview]);
  for (const path of [global, local]) {
    expect((await policy(path)).offlineMcpTools).toEqual([{ ...preview, choice: "enabled", effective: false }]);
    await enable(path, 1, def, 400);
    await patch(path, 1, [{ toolId, choice: "inherit", fingerprint }], 400);
    await patch(path, 1, [{ toolId, choice: "disabled", confirmExchange: fingerprint }], 400);
    await patch(path, 1, [{ toolId, choice: "disabled" }]);
    expect((await policy(path)).offlineMcpTools).toMatchObject([{ choice: "disabled" }]);
  }
  await action(id, "connect");
  expect((await policy(local)).tools.at(-1)).toMatchObject({ choice: "disabled", effective: false });
  await request(`/mcp/servers/${id}/trust`, "POST", { expectedVersion: 2, trusted: false });
  expect((await policy(local)).offlineMcpTools ?? []).toEqual([]);
});

it("applies only selected MCP scopes atomically and rejects stale, unrelated and offline grants", async () => {
  const { config } = await service();
  const { register, request, tools, policy, action, db } = setup();
  const serviceId = await register(config);
  const { toolId, fingerprint } = (await tools())[0]!;
  const make = (name: string) => createCharacter({ db }, v.parse(CreateCharacterInputSchema, { name, firstMes: "Hi" })).id;
  const a = make("A"), b = make("B"), other = make("C");
  const session = createSession(db, { characterId: a, assistantProfile: "character_assistant", greetingIndex: 0 }).session;
  const local = `/sessions/${session.id}/tool-policy`;
  const char = (id: string) => `/characters/${id}/tool-policy`;
  const changes = [{ toolId, fingerprint, choice: "enabled" }];
  const grant = { expectedVersion: 0, changes };
  const apply = (body: object, status: number) => request("/tools/mcp-grants", "POST", { serviceId, ...body }, status);
  const character = (id: string) => ({ id, ...grant });
  await apply({ global: grant, characters: [character(a), { ...character(b), expectedVersion: 2 }] }, 400);
  await apply({ global: grant, characters: [character(a), character(a)] }, 400);
  await apply({ global: grant, characters: [character(b)], session: character(session.id) }, 400);
  await apply({ global: grant, session: { ...character(session.id), expectedVersion: 2 } }, 412);
  await apply({ global: grant, session: { ...character(session.id), approvalMode: "auto" } }, 400);
  await apply({ global: { ...grant, changes: [{ ...changes[0], fingerprint: "0".repeat(64) }] } }, 412);
  await apply({ global: grant, serviceId: "unrelated" }, 400);
  expect((await policy()).version).toBe(0);
  expect((await policy(char(a))).version).toBe(0);
  await apply({ global: grant }, 204);
  for (const id of [a, b, other]) expect((await policy(char(id))).tools.some(t => t.toolId === toolId)).toBe(false);
  expect((await policy(local)).tools.at(-1)).toMatchObject({ effective: true, modelAvailable: true });
  expect((await policy(local)).approvalMode).toBe("ask");
  await action(serviceId, "disconnect");
  await apply({ characters: [character(other)] }, 400);
  expect((await policy(char(other))).version).toBe(0);
});

it("backfills legacy names only from discovery, preserving unchanged approvals and blocking invalid previews", async () => {
  const { config } = await service();
  const { register, action, tools, policy, enable, db, request } = setup();
  const id = await register(config);
  const def = (await tools())[0]!;
  await enable(global, 0, def);
  await action(id, "disconnect");
  db.exec(`UPDATE mcp_catalogs SET digests_json=json_remove(digests_json,'$[0].remoteName')`);
  expect((await policy()).offlineMcpTools ?? []).toEqual([]);
  await request(`/mcp/servers/${id}`, "PATCH", { expectedVersion: 2, name: "new name" });
  await action(id, "connect", 3);
  expect(await tools()).toEqual([def]);
  expect((await policy()).tools.at(-1)).toMatchObject({ effective: true });
  await action(id, "disconnect", 3);
  expect((await policy()).offlineMcpTools).toMatchObject([{ remoteName: def.remoteName }]);
  db.prepare(`UPDATE mcp_catalogs SET digests_json=json_set(digests_json,'$[0].remoteName',?)`).run(secret);
  expect((await policy()).offlineMcpTools ?? []).toEqual([]);
  await request(global, "PATCH", { expectedVersion: 1, changes: [{ toolId: def.toolId, choice: "disabled" }] }, 400);
  expect((await policy()).version).toBe(1);
});

it.each([17, 8])("counts omitted MCP declarations for session scope only (%i tools)", async count => {
  const { config, data } = await service();
  const { db, register, tools, policy, patch } = setup();
  const fields = Object.fromEntries(Array.from({ length: count === 8 ? 100 : 1 }, (_, i) =>
    [`field${i}`, { type: "string", description: "词".repeat(80) }]));
  data.tools = Array.from({ length: count }, (_, i) => ({
    name: `lookup_${i}`, inputSchema: { type: "object", properties: fields },
  }));
  await register(config);
  const defs = await tools();
  const id = createSession(db, { assistantProfile: "general" }).session.id;
  const path = `/sessions/${id}/tool-policy`;
  const changes = defs.map(({ toolId, fingerprint }) => ({ toolId, fingerprint, choice: "enabled" }));
  expect(await policy(path)).not.toHaveProperty("omittedMcpTools");
  await patch(global, 0, changes);
  expect(await policy()).not.toHaveProperty("omittedMcpTools");
  expect((await policy(path)).omittedMcpTools).toBe(count === 17 ? 1 : 4);
  await patch(path, 0, changes.slice(1).map(c => ({ toolId: c.toolId, choice: "disabled" })));
  expect(await policy(path)).not.toHaveProperty("omittedMcpTools");
});
