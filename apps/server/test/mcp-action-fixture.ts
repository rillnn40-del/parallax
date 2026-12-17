import { once } from "node:events";
import { createServer } from "node:http";
import { McpServerDtoSchema, ToolCatalogResponseSchema, ToolExecutionListSchema, ToolPolicyResponseSchema } from "@parallax/shared";
import * as v from "valibot";
import { afterEach, expect, vi } from "vitest";
import { createServerRuntime } from "../src/app.ts";
import { bindSlot, createProvider } from "../src/features/providers/service.ts";
import { appendUserNode, createSession, getSessionDetail } from "../src/features/sessions/service.ts";

export const token = "fixture-credential-do-not-echo";
export const input = "private-argument";
export const output = "private-result";
const handshake = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } };
const defaultTools = ["lookup", "other"].map(name => ({ name, annotations: { readOnlyHint: true }, description: "untrusted-prompt",
  inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }));
const success = { content: [{ type: "text", text: output }] };
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const stop of cleanup.splice(0).reverse()) await stop(); });

export async function setup(stdio = false, dbPath?: string, dice = false, customTool?: object) {
  const tools = customTool ? [customTool, defaultTools[1]] : dice ? [{ name: "roll_dice", description: "Roll dice. " + "长".repeat(240),
    outputSchema: { type: "object" }, inputSchema: { type: "object", required: ["count"], properties: {
      count: { type: "integer", minimum: 1, maximum: 6, description: "Number of dice" },
      label: { type: "string", minLength: 1, maxLength: 12 },
      options: { type: "array", items: { type: "object", properties: {
        color: { type: "string", enum: ["black", "white"], default: "white" },
      } } },
    } } }, defaultTools[1]] : [...defaultTools];
  const calls: unknown[] = [];
  const methods: string[] = [];
  const requests: string[] = [];
  const state = { usage: [] as object[], tools, reply: "OK", outputs: [] as unknown[], result: success as unknown, echoFailure: false, stall: false, respond: () => {}, batch: [{ q: input }] as unknown[], next: [] as unknown[][], second: false, clock: false, onModelRequest: undefined as undefined | ((count: number) => Promise<void> | void) };
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const { id, method, params } = JSON.parse(body);
    methods.push(method);
    if (id === undefined) { res.writeHead(202).end(); return; }
    if (method === "tools/call") calls.push(params);
    const respond = () => {
      if (method === "tools/call" && state.result === null) { res.writeHead(422).end(token); return; }
      const result = method === "initialize" ? handshake : method === "tools/list" ? { tools } : state.outputs.shift() ?? state.result;
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    };
    if (state.stall && method === "tools/call") state.respond = respond;
    else respond();
  });
  server.listen(0, "127.0.0.1");
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing listener");
  const script = `require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {method,id,params}=JSON.parse(line); if(id===undefined)return;
    const result=method==='initialize'?${JSON.stringify(handshake)}:method==='tools/list'?${JSON.stringify({ tools })}:
    {content:[{type:'text',text:params.name==='lookup'&&params.arguments.q==='${input}'?'${output}':'bad'}]};
    console.log(JSON.stringify({jsonrpc:'2.0',id,result}));});`.replaceAll("\n", " ");
  const config = stdio ? { name: "Demo", transport: "stdio", command: process.execPath, cwd: process.cwd(), args: ["-e", script], env: {} }
    : { name: "Demo", transport: "http", url: `http://127.0.0.1:${addr.port}/mcp`, useOutboundProxy: false, bearerToken: token };
  const modelId = "fixture-chat";
  const lookupFn = async () => [{ address: "93.184.216.34", family: 4 as const }];
  const runtime = createServerRuntime({ dbPath, lookupFn, outboundFetchImpl: async (_url, init) => {
    requests.push(String(init?.body));
    await state.onModelRequest?.(requests.length);
    if (state.echoFailure && requests.length === 2) {
      return Response.json({ error: { message: `Unsupported tools: ${output} ${token} private-request ${requests[1]}` } }, { status: 422 });
    }
    const batch = requests.length === 1 && requests[0]!.includes(def.alias) ? state.batch : state.next.shift() ?? [];
    const delta = batch.length ? { role: "assistant", tool_calls: batch.map((args, index) => ({
      index, id: `call_${requests.length}_${index}`, type: "function", function: { name: index && state.clock ? "datetime" : index && state.second ? other.alias : def.alias, arguments: JSON.stringify(args) },
    })) } : { role: "assistant", content: state.reply };
    const chunk = { usage: state.usage.shift(), id: "chatcmpl-test", object: "chat.completion.chunk", model: modelId, created: 1,
      choices: [{ index: 0, delta, finish_reason: batch.length ? "tool_calls" : "stop" }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  } });
  cleanup.push(() => runtime.shutdown());
  const { db, app } = runtime;
  const provider = await createProvider({ db, lookupFn }, { name: "Fixture", kind: "openai-compatible",
    baseUrl: "https://fixture.example.test/v1", apiKey: "fixture", defaultModel: modelId, useOutboundProxy: false });
  const bind = (model: string) => bindSlot(db, "chat", { providerId: provider.id, modelId: model });
  bind(modelId);
  const { session: { id } } = createSession(db, { assistantProfile: "general", samplingParams: { memoryExtractionEnabled: false } });
  const path = `/api/sessions/${id}`;
  const request = (url: string, body: unknown, method = "POST") => app.request(url, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const { id: serverId } = v.parse(McpServerDtoSchema, await (await request("/api/mcp/servers", config)).json());
  const service = (op: string, expectedVersion = 2, extra = {}) => request(`/api/mcp/servers/${serverId}/${op}`, { expectedVersion, ...extra });
  expect((await service("trust", 1, { trusted: true })).status).toBe(200);
  expect((await service("connect")).status).toBe(200);
  const catalog = v.parse(ToolCatalogResponseSchema, await (await app.request("/api/tools")).json());
  const defs = catalog.mcpTools!;
  const def = defs.find(t => t.remoteName === (dice ? "roll_dice" : "lookup"))!;
  const other = defs.find(t => t !== def)!;
  const local = `${path}/tool-policy`;
  const global = "/api/tools/policy";
  const changes = defs.map(({ toolId, fingerprint }) => ({ toolId, fingerprint, choice: "enabled" }));
  const patch = (expectedVersion: number, fields: object, url = local) => request(url, { expectedVersion, ...fields }, "PATCH");
  expect((await patch(0, { changes }, global)).status).toBe(200);
  const policy = async () => v.parse(ToolPolicyResponseSchema, await (await app.request(local)).json()).tools.filter(t => t.toolId.startsWith("mcp."));
  async function allow(mode = "auto") {
    expect((await policy()).every(t => t.modelAvailable && t.choice === "inherit")).toBe(true);
    if (mode !== "ask") expect((await patch(0, { approvalMode: mode, ...(mode === "auto" ? { confirmAuto: true } : {}) })).status).toBe(200);
  }
  const send = async (op = "turns") => (await request(`${path}/${op}`, op === "turns" ? { content: "Hi" } : {})).text();
  const list = async () => v.parse(ToolExecutionListSchema, await (await app.request(`${path}/tool-executions`)).json()).items;
  async function pending() {
    await vi.waitFor(async () => expect(await list()).toMatchObject([{ status: "pending_approval" }]));
    const row = (await list())[0]!;
    return (decision = "approve") => request(`/api/tool-approvals/${row.approvalId}/resolve`, {
      sessionId: id, turnId: row.turnId, expectedVersion: row.version, decision,
    });
  }
  const stored = () => JSON.stringify([getSessionDetail(db, id).ancestry, db.prepare("SELECT * FROM tool_executions").all()]);
  const returnToBranch = () => {
    appendUserNode(db, id, null, "old");
    appendUserNode(db, id, null, "alternative");
  };
  const clock = catalog.tools.find(t => t.alias === "datetime")!;
  const enableClock = async () => {
    const fields = { changes: [{ toolId: clock.toolId, fingerprint: clock.fingerprint, choice: "enabled" }] };
    expect((await patch(1, fields, global)).ok).toBe(true);
    expect((await patch(1, fields)).ok).toBe(true);
  };
  return { calls, methods, requests, state, send, list, changes, patch, pending, global, service, def, other, allow, bind,
    request, id, serverId, policy, db, app, runtime,
    stored, returnToBranch, enableClock };
}
