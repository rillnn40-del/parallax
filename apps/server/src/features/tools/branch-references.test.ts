import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  McpServerDtoSchema,
  ToolCatalogResponseSchema,
  ToolResultBindingsSchema,
  ToolResultOverviewSchema,
  WorkspaceDtoSchema,
} from "@parallax/shared";
import * as v from "valibot";
import { afterEach, expect, it } from "vitest";
import { setup } from "../../../test/mcp-action-fixture.ts";
import { createServerRuntime } from "../../app.ts";
import { createId } from "../../lib/ids.ts";
import { bindSlot, createProvider } from "../providers/service.ts";
import { appendAssistantNode, appendUserNode, createSession, getSessionDetail } from "../sessions/service.ts";
import { ModelResults } from "./action-projection.ts";
import { branchReferenceBase, commitReplyScope } from "./branch-references.ts";
import { publicationAccess } from "./policy.ts";
import { publishResult } from "./results.ts";

const extraCleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of extraCleanups.splice(0).reverse()) await fn();
});

const result = (text: string) => ({ content: [{ type: "text", text }] });
type Fixture = Awaited<ReturnType<typeof setup>>;
function last(h: Fixture) {
  return getSessionDetail(h.db, h.id).ancestry.at(-1)!;
}
async function overview(h: Fixture) {
  const res = await h.app.request(`/api/sessions/${h.id}/tool-results/overview`);
  return v.parse(ToolResultOverviewSchema, await res.json()).references;
}
async function bindings(h: Fixture, ...nodeIds: string[]) {
  const res = await h.request(`/api/sessions/${h.id}/tool-results/bindings`, {
    messages: nodeIds.map(nodeId => ({ nodeId, refNumbers: [1, 2, 3, 99] })),
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toContain("no-store");
  return v.parse(ToolResultBindingsSchema, await res.json()).bindings;
}

it("binds a committed follow-up without new tool calls, not code, links, edits, continuations, users or future sources", async () => {
  const h = await setup();
  await h.allow();
  h.state.reply = "first [[ref:1]] [[ref:2]]";
  await h.send();
  const first = last(h);
  const [ref] = await overview(h);
  h.state.reply = "second [[ref:2|本次检索]]";
  h.state.batch = [{ q: "城市历史" }];
  h.requests.length = 0;
  await h.send();
  const second = last(h);
  const [newest] = await overview(h);
  expect(newest).toMatchObject({ refNumber: 2, title: "城市历史", toolDisplayName: h.def.displayName });
  expect(h.requests.at(-1)).toContain("[[ref:2|");
  h.state.reply = "参照 [[ref:1|旧资料]] 和 [[ref:1]]，假 [[ref:99]]。\n\n`[[ref:2]]` [资料 [[ref:2|链接]]](https://example.org)\n\n~~~\n[[ref:2]]\n~~~";
  await h.send();
  const follow = last(h);
  const calls = h.calls.length;
  expect(calls).toBe(2);
  const matched = await bindings(h, first.id, second.id, follow.id, follow.parentId!, "missing");
  expect(matched).toMatchObject([
    { nodeId: first.id, source: { executionId: ref!.executionId } },
    { nodeId: second.id, source: { executionId: newest!.executionId } },
    { nodeId: follow.id, refEnd: follow.content.length, source: { executionId: ref!.executionId, sourceNodeId: first.id } },
  ]);
  expect(JSON.stringify(matched)).not.toContain("private-result");
  h.state.reply = "追加 [[ref:2]]";
  await h.send("continue");
  expect(await bindings(h, follow.id)).toMatchObject([{ refEnd: follow.content.length, source: { refNumber: 1 } }]);
  expect((await h.request(`/api/sessions/${h.id}/messages/${follow.id}`, { content: "改写 [[ref:1]]" }, "PATCH")).ok).toBe(true);
  expect(await bindings(h, follow.id)).toEqual([]);
  expect(h.calls).toHaveLength(calls);
});

it("does not recycle deleted high numbers, and never resolves an older branch from its sibling", async () => {
  const h = await setup();
  await h.allow();
  h.state.reply = "[[ref:1]]";
  await h.send();
  const a = last(h);
  const [ref] = await overview(h);
  expect((await h.app.request(`/api/sessions/${h.id}/tool-results/${ref!.executionId}`, { method: "DELETE" })).ok).toBe(true);
  h.requests.length = 0;
  h.state.reply = "[[ref:1]] [[ref:2]]";
  await h.send();
  const b = last(h);
  expect(await overview(h)).toMatchObject([{ refNumber: 2 }]);
  expect(await bindings(h, a.id, b.id)).toMatchObject([{ nodeId: b.id, source: { refNumber: 2 } }]);
  await (await h.request(`/api/sessions/${h.id}/swipe`, { targetNodeId: b.id })).text();
  expect(await bindings(h, a.id, b.id, last(h).id)).toEqual([]);
  h.requests.length = 0;
  await h.send();
  expect(await overview(h)).toMatchObject([{ refNumber: 2, sourceNodeId: last(h).id }]);
});

it("allocates a shared per-reply budget even when the next branch number is above twelve", () => {
  const results = new ModelResults(41);
  const projected = Array.from({length: 13}, () => {
    const obj = {};
    results.registerCited(obj, {}, "test", "note", () => true);
    const text = results.project(obj);
    expect(results.project(obj)).toBe(text);
    return text;
  });
  expect(projected[0]).toContain("[[ref:42|自然名称]]");
  expect(projected[11]).toContain("[[ref:53|自然名称]]");
  expect(projected[12]).not.toContain("[[ref:");
});

it("rejects malformed batches and resolves no bindings for a user message", async () => {
  const h = await setup();
  await h.allow();
  await h.send();
  const path = `/api/sessions/${h.id}/tool-results/bindings`;
  for (const messages of [[], [{ nodeId: last(h).id, refNumbers: [0] }], [{ nodeId: last(h).id, refNumbers: [1, 1] }]]) {
    expect((await h.request(path, { messages })).status).toBe(400);
  }
  expect(await bindings(h, last(h).parentId!)).toEqual([]);
});

it("keeps deterministic titles separate from tool identities, dropping credentials and URL query data", async () => {
  const h = await setup();
  await h.allow();
  h.state.batch = [{ q: "https://news.example/story?id=private#fragment" }, { q: "Authorization: Bearer private" }, { q: "x" }];
  h.state.outputs = [result("text"), result("# 观测记录\n\n正文"), result('{"label":"站点状态"}')];
  await h.send();
  const refs = await overview(h);
  expect(refs.map(item => item.title)).toEqual(["站点状态", "观测记录", "news.example/story"]);
  expect(JSON.stringify(refs)).not.toContain("private");
  expect(h.stored()).not.toContain("news.example");
  const target = refs[2]!;
  const url = `/api/sessions/${h.id}/tool-results/${target.executionId}`;
  expect(await (await h.app.request(url)).json()).toMatchObject({ title: target.title });
  h.db.prepare("UPDATE tool_results SET title='modified' WHERE execution_id=?").run(target.executionId);
  expect((await h.app.request(url)).status).toBe(404);
});

it("uses a returned dice expression rather than guessing a throw", async () => {
  const h = await setup(false, undefined, true);
  await h.allow();
  h.state.batch = [{ count: 1 }];
  h.state.result = result('{"type":"dice","expression":"1d40","rolls":[10]}');
  await h.send();
  expect(await overview(h)).toMatchObject([{ title: "1d40 掷骰", kind: "dice" }]);
});

it("extracts wrapped JSON headings and titles cleanly while enforcing cross-session and 404 isolation", async () => {
  const h = await setup();
  await h.allow();
  h.state.batch = [
    { q: "Authorization: Bearer p1" },
    { q: "C:\\Users\\secret\\notes.txt" },
    { q: "token=p3" },
  ];
  h.state.outputs = [
    result(JSON.stringify({ output: { markdown: "## 黄仁勋复职调研 ##\n\n详细正文" } })),
    result(JSON.stringify({ data: { title: "站内简报" } })),
    result(JSON.stringify({ result: { answer: "# 汇总结论\n要点" } })),
  ];
  await h.send();
  h.requests.length = 0;
  h.state.batch = [{ q: "C:\\Users\\secret\\plain.txt" }];
  h.state.outputs = [result("plain text")];
  await h.send();
  const refs = await overview(h);
  expect(refs.map(item => item.title)).toEqual([
    "lookup",
    "汇总结论",
    "站内简报",
    "黄仁勋复职调研",
  ]);
  const reply = last(h);
  const other = createSession(h.db, { assistantProfile: "general" }).session;
  const cross = await h.request(`/api/sessions/${other.id}/tool-results/bindings`, {
    messages: [{ nodeId: reply.id, refNumbers: [1, 2, 3, 4] }],
  });
  expect(cross.status).toBe(200);
  expect(v.parse(ToolResultBindingsSchema, await cross.json()).bindings).toEqual([]);
  const missing = await h.request("/api/sessions/missing-session/tool-results/bindings", {
    messages: [{ nodeId: reply.id, refNumbers: [1] }],
  });
  expect(missing.status).toBe(404);
});

it("fails closed on colliding pre-0026 legacy numbers while keeping each legacy reply self-bound", async () => {
  const h = await setup();
  await h.allow();
  h.state.batch = [{ q: "旧报告甲" }];
  h.state.reply = "甲：[[ref:1]]";
  await h.send();
  const first = last(h);
  const [firstRef] = await overview(h);
  const access = publicationAccess(h.db, h.id, h.def.toolId, h.def.fingerprint)!;

  // Seed a second pre-0026 reply on the same active path that ALSO owned reply-local ref_number = 1.
  const user2 = appendUserNode(h.db, h.id, first.id, "第二次旧查询");
  const secondExecId = createId("exec");
  const secondTurnId = createId("turn");
  h.db.prepare(`INSERT INTO tool_executions
    (execution_id,session_id,turn_id,call_id,tool_id,tool_display_name,fingerprint,grant_version,action_digest,
      leaf_id,branch_revision,effects_json,target_summary,approval_mode,decision_method,status,version,reason,summary,created_at_ms,updated_at_ms)
    SELECT ?,session_id,?,call_id,tool_id,tool_display_name,fingerprint,grant_version,action_digest,
      ?,(SELECT branch_revision FROM sessions WHERE id=session_id),effects_json,target_summary,approval_mode,decision_method,'succeeded',version,reason,summary,created_at_ms,updated_at_ms
    FROM tool_executions WHERE execution_id=?`).run(secondExecId, secondTurnId, user2.id, firstRef!.executionId);
  const secondText = "乙：[[ref:1]]";
  const second = appendAssistantNode(h.db, h.id, user2.id, secondText);
  publishResult(h.db, {
    sessionId: h.id, executionId: secondExecId, turnId: secondTurnId, serviceId: h.serverId, access,
    title: "旧报告乙", refNumber: 1, refEnd: secondText.length, content: { kind: "text", text: "report-b" },
  }, second.id);
  commitReplyScope(h.db, h.id, user2.id, second.id, secondText.length, 0, 1);
  h.db.prepare("UPDATE reply_reference_scopes SET legacy=1 WHERE node_id IN (?, ?)").run(first.id, second.id);

  // Post-0026 follow-up citing colliding [[ref:1]] must fail closed.
  const userFollow = appendUserNode(h.db, h.id, second.id, "追问");
  const follow = appendAssistantNode(h.db, h.id, userFollow.id, "再看 [[ref:1|旧报告]]");
  commitReplyScope(h.db, h.id, userFollow.id, follow.id, follow.content.length, 1, 1);

  const matched = await bindings(h, first.id, second.id, follow.id);
  expect(matched).toMatchObject([
    { nodeId: first.id, source: { executionId: firstRef!.executionId, refNumber: 1 } },
    { nodeId: second.id, source: { executionId: secondExecId, refNumber: 1, title: "旧报告乙" } },
  ]);
  expect(matched.some(b => b.nodeId === follow.id)).toBe(false);

  // Deleting Report B must NOT silently unmask Report A for the post-0026 follow-up.
  expect((await h.app.request(`/api/sessions/${h.id}/tool-results/${secondExecId}`, { method: "DELETE" })).status).toBe(204);
  const afterDelete = await bindings(h, first.id, second.id, follow.id);
  expect(afterDelete).toMatchObject([
    { nodeId: first.id, source: { executionId: firstRef!.executionId, refNumber: 1 } },
  ]);
  expect(afterDelete.some(b => b.nodeId === second.id || b.nodeId === follow.id)).toBe(false);
  expect(branchReferenceBase(h.db, h.id, follow.id)).toBe(1);
});

it("handles a 4-turn mixed MCP search, dice, workspace file and zero-tool follow-up flow with full negative boundaries", async () => {
  const wsDir = realpathSync.native(mkdtempSync(join(tmpdir(), "parallax-p51-e2e-")));
  extraCleanups.push(() => rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }));
  writeFileSync(join(wsDir, "PLANS.md"), "# 阶段计划\n\n第 3 行：统一行内引用。\n", "utf8");

  const handshake = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "exa", version: "1" } };
  const mcpTools = [
    {
      name: "search",
      annotations: { readOnlyHint: true },
      description: "Web search",
      inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
    },
    {
      name: "roll_dice",
      annotations: { readOnlyHint: true },
      description: "Roll dice",
      inputSchema: { type: "object", properties: { count: { type: "integer", minimum: 1, maximum: 6 } }, required: ["count"] },
    },
  ];
  let mcpCalls = 0;
  const mcpServer = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const { id, method, params } = JSON.parse(body) as { id?: number; method: string; params?: { name?: string } };
    if (id === undefined) { res.writeHead(202).end(); return; }
    let payload: unknown;
    if (method === "initialize") payload = handshake;
    else if (method === "tools/list") payload = { tools: mcpTools };
    else {
      mcpCalls++;
      payload = params?.name === "roll_dice"
        ? result(JSON.stringify({ type: "dice", expression: "1d40", rolls: [6], total: 6 }))
        : result("# 检索摘要\n\nExa 返回结果。");
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: payload }));
  });
  mcpServer.listen(0, "127.0.0.1");
  extraCleanups.push(() => { mcpServer.closeAllConnections(); mcpServer.close(); });
  await once(mcpServer, "listening");
  const addr = mcpServer.address();
  if (!addr || typeof addr === "string") throw new Error("Missing listener");

  const queue: Array<{ toolCalls?: Array<{ name: string; args: Record<string, unknown> }>; reply?: string }> = [];
  const llmRequests: string[] = [];
  const modelId = "p51-chat";
  const lookupFn = async () => [{ address: "93.184.216.34", family: 4 as const }];
  const runtime = createServerRuntime({
    lookupFn,
    outboundFetchImpl: async (_url, init) => {
      llmRequests.push(String(init?.body));
      const next = queue.shift() ?? { reply: "OK" };
      const delta = next.toolCalls?.length
        ? {
            role: "assistant",
            tool_calls: next.toolCalls.map((call, index) => ({
              index,
              id: `call_${llmRequests.length}_${index}`,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.args) },
            })),
          }
        : { role: "assistant", content: next.reply ?? "OK" };
      const chunk = {
        id: "chatcmpl-p51",
        object: "chat.completion.chunk",
        model: modelId,
        created: 1,
        choices: [{ index: 0, delta, finish_reason: next.toolCalls?.length ? "tool_calls" : "stop" }],
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  extraCleanups.push(() => runtime.shutdown());

  const { db, app } = runtime;
  const req = (url: string, body: unknown, method = "POST") =>
    app.request(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  const provider = await createProvider({ db, lookupFn }, {
    name: "Fixture", kind: "openai-compatible", baseUrl: "https://fixture.example.test/v1",
    apiKey: "fixture-key", defaultModel: modelId, useOutboundProxy: false,
  });
  bindSlot(db, "chat", { providerId: provider.id, modelId });

  const serverDto = v.parse(McpServerDtoSchema, await (await req("/api/mcp/servers", {
    name: "Exa", transport: "http", url: `http://127.0.0.1:${addr.port}/mcp`, useOutboundProxy: false,
  })).json());
  expect((await req(`/api/mcp/servers/${serverDto.id}/trust`, { expectedVersion: 1, trusted: true })).status).toBe(200);
  expect((await req(`/api/mcp/servers/${serverDto.id}/connect`, { expectedVersion: 2 })).status).toBe(200);

  const catalog = v.parse(ToolCatalogResponseSchema, await (await app.request("/api/tools")).json());
  const searchTool = catalog.mcpTools!.find(t => t.remoteName === "search")!;
  const diceTool = catalog.mcpTools!.find(t => t.remoteName === "roll_dice")!;
  expect((await req("/api/tools/policy", {
    expectedVersion: 0,
    changes: [
      { toolId: searchTool.toolId, fingerprint: searchTool.fingerprint, choice: "enabled" },
      { toolId: diceTool.toolId, fingerprint: diceTool.fingerprint, choice: "enabled" },
    ],
  }, "PATCH")).status).toBe(200);

  const ws = v.parse(WorkspaceDtoSchema, await (await req("/api/workspaces", {
    alias: "项目文档", path: wsDir, enabled: true, confirmDataDisclosure: true,
  })).json());

  const { session } = createSession(db, {
    assistantProfile: "general",
    samplingParams: { memoryExtractionEnabled: false },
  });
  const base = `/api/sessions/${session.id}`;
  expect((await req(`${base}/tool-policy`, { expectedVersion: 0, approvalMode: "auto", confirmAuto: true }, "PATCH")).status).toBe(200);

  const sendTurn = async (content: string) => {
    const res = await req(`${base}/turns`, { content });
    expect(res.status).toBe(200);
    await res.text();
    return getSessionDetail(db, session.id).ancestry.at(-1)!;
  };
  const readOverview = async () =>
    v.parse(ToolResultOverviewSchema, await (await app.request(`${base}/tool-results/overview`)).json());
  const readBindings = async (nodeIds: string[], refNumbers = [1, 2, 3, 4, 99]) => {
    const res = await req(`${base}/tool-results/bindings`, {
      messages: nodeIds.map(nodeId => ({ nodeId, refNumbers })),
    });
    expect(res.status).toBe(200);
    return v.parse(ToolResultBindingsSchema, await res.json()).bindings;
  };

  // Turn 1: MCP search -> ref:1
  queue.push(
    { toolCalls: [{ name: searchTool.alias, args: { q: "黄仁勋复职调研" } }] },
    { reply: "我刚用 [[ref:1|Exa 检索]] 查了一下最新消息。" },
  );
  const turn1 = await sendTurn("帮我搜一下黄仁勋复职调研");
  expect(llmRequests.at(-1)).toContain("[[ref:1|");

  // Turn 2: MCP dice -> ref:2
  queue.push(
    { toolCalls: [{ name: diceTool.alias, args: { count: 1 } }] },
    { reply: "刚才那次 [[ref:2|1d40 掷骰]] 出了 6 点。" },
  );
  const turn2 = await sendTurn("掷一个 1d40");
  expect(llmRequests.at(-1)).toContain("[[ref:2|");

  // Turn 3: Local workspace file -> ref:3
  queue.push(
    { toolCalls: [{ name: "workspace_read_file", args: { workspaceId: ws.id, path: "PLANS.md" } }] },
    { reply: "在 [[ref:3|PLANS.md]] 中提到统一行内引用。" },
  );
  const turn3 = await sendTurn("读取 PLANS.md");
  expect(llmRequests.at(-1)).toContain("[[ref:3|");

  // Turn 4: Pure follow-up (zero new tool calls!) re-citing ref:2 and ref:3 + negative markers
  const longAnchor = "超长锚文本".repeat(12);
  const turn4Text = `对比 [[ref:2|刚才那次掷骰]] 和 [[ref:3|PLANS.md]]，再看 [[ref:2|${longAnchor}]]，忽略 [[ref:99|伪造来源]] 与 \`[[ref:2|代码]]\`。`;
  const callsBeforeTurn4 = mcpCalls;
  queue.push({ reply: turn4Text });
  const turn4 = await sendTurn("把刚才那次骰子和文档再对比一下");
  expect(mcpCalls).toBe(callsBeforeTurn4);

  const ov = await readOverview();
  expect(ov.visibleResultCount).toBe(3);
  const byRef = new Map(ov.references.map(r => [r.refNumber, r]));
  expect(byRef.get(1)).toMatchObject({ title: "黄仁勋复职调研", sourceNodeId: turn1.id });
  expect(byRef.get(2)).toMatchObject({ title: "1d40 掷骰", kind: "dice", sourceNodeId: turn2.id });
  expect(byRef.get(3)).toMatchObject({ title: "PLANS.md", kind: "workspace_file", sourceNodeId: turn3.id });

  const bound4 = await readBindings([turn1.id, turn2.id, turn3.id, turn4.id]);
  const turn4Dice = bound4.find(b => b.nodeId === turn4.id && b.source.refNumber === 2);
  const turn4File = bound4.find(b => b.nodeId === turn4.id && b.source.refNumber === 3);
  expect(turn4Dice).toMatchObject({
    nodeId: turn4.id,
    refEnd: turn4Text.length,
    offsets: [turn4Text.indexOf("[[ref:2|刚才那次掷骰]]"), turn4Text.indexOf(`[[ref:2|${longAnchor}]]`)],
    source: { executionId: byRef.get(2)!.executionId, title: "1d40 掷骰", sourceNodeId: turn2.id },
  });
  expect(turn4File).toMatchObject({
    nodeId: turn4.id,
    refEnd: turn4Text.length,
    offsets: [turn4Text.indexOf("[[ref:3|PLANS.md]]")],
    source: { executionId: byRef.get(3)!.executionId, title: "PLANS.md", sourceNodeId: turn3.id },
  });
  expect(bound4.some(b => b.source.refNumber === 99)).toBe(false);

  // Negative 1: Delete Turn 1 MCP result -> Turn 1 drops ref:1, Turn 4 keeps ref:2 and ref:3
  expect((await app.request(`${base}/tool-results/${byRef.get(1)!.executionId}`, { method: "DELETE" })).status).toBe(204);
  const afterDel = await readBindings([turn1.id, turn4.id]);
  expect(afterDel.filter(b => b.nodeId === turn1.id)).toEqual([]);
  expect(afterDel.filter(b => b.nodeId === turn4.id).map(b => b.source.refNumber).sort()).toEqual([2, 3]);

  // Negative 2: Revoke session workspace -> Turn 3 & Turn 4 drop ref:3 while keeping ref:2
  expect((await req(`${base}/workspaces`, {
    expectedVersion: 0,
    changes: [{ workspaceId: ws.id, choice: "disabled" }],
  }, "PATCH")).status).toBe(200);
  const afterRevoke = await readBindings([turn2.id, turn3.id, turn4.id]);
  expect(afterRevoke.filter(b => b.nodeId === turn3.id)).toEqual([]);
  expect(afterRevoke.filter(b => b.nodeId === turn4.id).map(b => b.source.refNumber)).toEqual([2]);

  // Negative 3: Edit Turn 2 user parent -> Turn 2 & Turn 4 drop ref:2, and next turn allocates ref:4 (never recycling 1..3)
  expect((await req(`${base}/messages/${turn2.parentId!}`, { content: "修改后的掷骰指令" }, "PATCH")).status).toBe(200);
  expect(await readBindings([turn2.id, turn4.id])).toEqual([]);

  queue.push(
    { toolCalls: [{ name: searchTool.alias, args: { q: "后续检索" } }] },
    { reply: "新结果 [[ref:4|后续检索]]。" },
  );
  const turn5 = await sendTurn("继续检索");
  const ov5 = await readOverview();
  expect(ov5.references).toMatchObject([{ refNumber: 4, title: "后续检索", sourceNodeId: turn5.id }]);

  // Negative 4: Swipe Turn 5 onto a sibling branch -> Turn 5 loses bindings
  queue.push({ reply: "兄弟分支回复 [[ref:4|后续检索]]" });
  await (await req(`${base}/swipe`, { targetNodeId: turn5.id })).text();
  const sibling = getSessionDetail(db, session.id).ancestry.at(-1)!;
  expect(await readBindings([turn5.id, sibling.id])).toEqual([]);
});
