import { ApiErrorEnvelopeSchema, ToolExecutionListSchema, ToolExecutionSchema } from "@parallax/shared";
import * as v from "valibot";
import { afterEach, expect, it, vi } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { bindSlot, createProvider } from "../providers/service.ts";
import { parseSseTranscript } from "../runtime/sse-test-helpers.ts";
import { createSession, getSessionDetail } from "../sessions/service.ts";
import { catalog, CLOCK_ID } from "./catalog.ts";
import { updateToolPolicy } from "./policy.ts";

const runtimes: ReturnType<typeof createServerRuntime>[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.shutdown();
});
async function setup(mode: "ask" | "smart" | "auto" | "off" = "ask") {
  const requests: string[] = [];
  let calls: string[] = ["{}"];
  let ending = "stop";
  const lookupFn = async () => [{ address: "93.184.216.34", family: 4 as const }];
  const modelId = "fixture-chat";
  const runtime = createServerRuntime({ lookupFn, outboundFetchImpl: async (_url, init) => {
    requests.push(String(init?.body));
    const batch = calls;
    calls = [];
    const delta = batch.length ? { role: "assistant", tool_calls: batch.map((args, index) => ({
      index, id: `call_${index}`, type: "function", function: { name: "datetime", arguments: args },
    })) } : { role: "assistant", content: ending === "length" ? "" : "OK" };
    const chunk = { id: "chatcmpl-test", object: "chat.completion.chunk", model: modelId, created: 1,
      choices: [{ index: 0, delta, finish_reason: batch.length ? "tool_calls" : ending }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  } });
  runtimes.push(runtime);
  const { db, app } = runtime;
  const provider = await createProvider({ db, lookupFn }, { name: "Fixture", kind: "openai-compatible",
    baseUrl: "https://fixture.example.test/v1", apiKey: "fixture", defaultModel: modelId, useOutboundProxy: false });
  bindSlot(db, "chat", { providerId: provider.id, modelId });
  const { session: { id } } = createSession(db, { assistantProfile: "general", samplingParams: { memoryExtractionEnabled: false } });
  const local = { scope: "session", id } as const;
  if (mode !== "off") {
    for (const target of [{ scope: "global" } as const, local]) updateToolPolicy(db, target, { expectedVersion: 0,
      changes: [{ toolId: CLOCK_ID, fingerprint: catalog.find(t => t.toolId === CLOCK_ID)!.fingerprint, choice: "enabled" }] });
    if (mode === "smart") updateToolPolicy(db, local, { approvalMode: mode, expectedVersion: 1 });
    if (mode === "auto") updateToolPolicy(db, local, { approvalMode: mode, expectedVersion: 1, confirmAuto: true });
  }
  const path = `/api/sessions/${id}`;
  const request = (url: string, body: unknown, method = "POST") => app.request(url, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const send = () => request(`${path}/turns`, { content: "Hi" });
  const list = async (query = "") => v.parse(ToolExecutionListSchema, await (await app.request(`${path}/tool-executions${query}`)).json());
  async function pending() {
    await vi.waitFor(async () => expect((await list("?pendingOnly=true")).items).toHaveLength(1));
    const row = (await list("?pendingOnly=true")).items[0]!;
    const resolve = (patch = {}) => request(`/api/tool-approvals/${row.approvalId}/resolve`, {
      sessionId: id, turnId: row.turnId, expectedVersion: row.version, decision: "approve", ...patch,
    });
    return { resolve, row };
  }
  return { ...runtime, path, id, send, requests, request, pending, list,
    queue: (batch: string[], finish = "stop") => { calls = batch; ending = finish; } };
}

it("ask keeps the live stream locked; approval resumes exactly once with no extra model calls or replay", async () => {
  const { id, db, send, pending, requests, list, path, app } = await setup();
  const text = (await send()).text();
  const { resolve, row } = await pending();
  expect(requests).toHaveLength(1);
  expect((await send()).status).toBe(409);
  for (const [response, status] of [[await resolve({ args: {} }), 400], [await resolve({ turnId: "old" }), 404],
    [await resolve({ sessionId: "other" }), 404], [await resolve({ expectedVersion: 0 }), 412],
    [await app.request(`${path}/tool-executions?limit=101`), 400]] as const) {
    expect(response.status).toBe(status);
    v.parse(ApiErrorEnvelopeSchema, await response.json());
  }
  const attempts = await Promise.all([resolve(), resolve()]);
  expect(attempts.map(r => r.status).sort()).toEqual([200, 404]);
  expect(v.parse(ToolExecutionSchema, await attempts.find(r => r.ok)!.json()).status).toBe("approved");
  const frames = parseSseTranscript(await text).frames;
  expect(frames.flatMap(f => "execution" in f ? [[f.type, f.execution.status]] : [])).toEqual([
    ["tool_approval_required", "pending_approval"], ["tool_approval_resolved", "approved"],
    ["tool_execution_update", "running"], ["tool_execution_update", "succeeded"],
  ]);
  expect(frames.some(f => f.type === "tool_call" || f.type === "tool_result")).toBe(false);
  expect(frames.at(-1)?.type).toBe("done");
  const final = (await list()).items[0]!;
  expect(final.executionId).toBe(row.executionId);
  expect(final.summary).toMatch(/^\d{4}-.*Z$/);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toContain(final.summary);
  expect(JSON.stringify(getSessionDetail(db, id).ancestry)).not.toContain(final.summary);
  await (await send()).text();
  expect(requests[2]).not.toContain(final.summary);
});

it.each(["deny", "stop", "disconnect", "mode", "revoke"])("does not dispatch after %s", async action => {
  const { send, pending, path, request, list, turnRunner, id } = await setup();
  const res = await send();
  const { row, resolve } = await pending();
  if (action === "deny") expect((await resolve({ decision: "deny" })).status).toBe(200);
  if (action === "disconnect") await res.body!.cancel();
  if (action === "stop") {
    expect((await request(`${path}/stop`, {})).status).toBe(400);
    expect(await (await request(`${path}/stop`, { turnId: "old" })).json()).toMatchObject({ stopped: false });
    expect(await (await request(`${path}/stop`, { turnId: row.turnId })).json()).toMatchObject({ stopped: true });
  }
  if (action === "mode") expect((await request(`${path}/tool-policy`, { expectedVersion: 1, approvalMode: "auto", confirmAuto: true }, "PATCH")).status).toBe(200);
  if (action === "revoke") expect((await request("/api/tools/policy", { expectedVersion: 1,
    changes: [{ toolId: CLOCK_ID, choice: "disabled" }] }, "PATCH")).status).toBe(200);
  await vi.waitFor(() => expect(turnRunner.isSessionActive(id)).toBe(false));
  if (action !== "disconnect") await res.text();
  expect((await list()).items).toMatchObject([{ status: action === "deny" ? "denied" : "cancelled", summary: null }]);
  expect((await resolve()).ok).toBe(false);
});

it.each(["smart", "auto"] as const)("%s: one read per send, no empty-prose retry, no raw invalid parameters", async mode => {
  const { send, requests, queue, list } = await setup(mode);
  queue(["{}", "{}"], "length");
  await (await send()).text();
  expect(requests).toHaveLength(2);
  expect((await list()).items).toMatchObject([{ status: "succeeded", decisionMethod: mode }]);
  queue(['{"data":"RAW_INPUT_SECRET"}']);
  expect(await (await send()).text()).not.toContain("RAW_INPUT_SECRET");
  expect(JSON.stringify(requests)).not.toContain("RAW_INPUT_SECRET");
  expect((await list()).items).toHaveLength(1);
  queue(["{}"]);
  await (await send()).text();
  const page = await list("?limit=1");
  expect(page.nextCursor).toBeTruthy();
  const next = await list(`?limit=1&cursor=${page.nextCursor}`);
  expect(next.items[0]?.executionId).not.toBe(page.items[0]?.executionId);
  expect(next.nextCursor).toBeNull();
});

it("disabled actions cannot run even if the model invents a call", async () => {
  const { send, list, requests } = await setup("off");
  await (await send()).text();
  expect(requests[0]).not.toContain("datetime");
  expect((await list()).items).toEqual([]);
});

it.each(["swipe", "continue", "impersonate"])("never declares or dispatches datetime on %s", async entry => {
  const { send, queue, request, requests, path, list } = await setup("smart");
  queue([]);
  await (await send()).text();
  queue(["{}"]);
  const response = await request(`${path}/${entry}`, {});
  expect(response.status).toBe(200);
  await response.text();
  expect(requests[1]).toBeDefined();
  expect(requests[1]).not.toContain("datetime");
  expect((await list()).items).toEqual([]);
});

it("invalidates an approval if the chat destination changes before the decision", async () => {
  const { db, send, pending, list } = await setup();
  const text = (await send()).text();
  const { resolve } = await pending();
  const providerId = db.prepare("SELECT provider_id FROM model_slot_bindings WHERE slot='chat'").pluck().get() as string;
  bindSlot(db, "chat", { providerId, modelId: "different-model" });
  expect((await resolve()).status).toBe(409);
  await text;
  expect((await list()).items[0]?.status).toBe("cancelled");
});
