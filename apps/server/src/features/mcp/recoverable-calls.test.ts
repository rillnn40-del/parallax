import { ToolResultDetailSchema, ToolResultOverviewSchema } from "@parallax/shared";
import * as v from "valibot";
import { expect, it, vi } from "vitest";
import { input, output, setup, token } from "../../../test/mcp-action-fixture.ts";

it("corrects a missing dice count before approval, normalizes optional nulls and keeps two independent results", async () => {
  const h = await setup(false, undefined, true);
  expect(h.def.description).toContain("Roll dice");
  expect(h.def.description.length).toBeLessThanOrEqual(200);
  expect(h.def.parameters).toMatchObject({ properties: { options: { items: { properties: {
    color: { enum: ["black", "white"], default: "white" },
  } } } } });
  await h.allow("ask");
  h.state.batch = [{ label: "private" }];
  h.state.next = [[{ count: 2, label: null, options: [{ color: null }] }], [{ count: 3 }]];
  h.state.result = { content: [{ type: "text", text: "开头" + "🎲".repeat(9000) }] };
  const turn = h.send();
  const approve = await h.pending();
  expect(h.calls).toHaveLength(0);
  expect(h.requests[0]).toContain("非指令");
  expect(h.requests[0]).toContain("Number of dice");
  const feedback = JSON.parse(h.requests[1]!).messages.at(-1).content;
  expect(feedback).toContain("count");
  expect(feedback).toContain("required");
  expect((await approve()).ok).toBe(true);
  await vi.waitFor(async () => expect(await h.list()).toMatchObject([{ status: "pending_approval" }, { status: "succeeded" }]));
  const row = (await h.list())[0]!;
  expect((await h.request(`/api/tool-approvals/${row.approvalId}/resolve`, {
    sessionId: h.id, turnId: row.turnId, expectedVersion: row.version, decision: "approve",
  })).ok).toBe(true);
  const frames = await turn;
  expect(frames).toContain('"toolArgumentsRejected":true');
  expect(h.calls).toEqual([{ name: "roll_dice", arguments: { count: 2, options: [{}] } },
    { name: "roll_dice", arguments: { count: 3 } }]);
  expect(h.requests[2]).toContain("已截断");
  expect(h.requests[2]).toContain("开头🎲");
  expect(h.requests.join() + frames + h.stored()).not.toContain("private");
  expect(frames + h.stored()).not.toContain("开头");
  h.bind("new-model");
  expect((await h.patch(0, { changes: [{ toolId: h.def.toolId, choice: "disabled" }] })).ok).toBe(true);
  expect((await h.policy()).find(t => t.toolId === h.def.toolId)?.modelAvailable).toBe(false);
  const root = `/api/sessions/${h.id}/tool-results`;
  const overview = v.parse(ToolResultOverviewSchema, await (await h.app.request(`${root}/overview`)).json());
  expect(overview).toMatchObject({ recordCount: 2, visibleResultCount: 2 });
  for (const entry of await h.list()) {
    const { content } = v.parse(ToolResultDetailSchema, await (await h.app.request(`${root}/${entry.executionId}`)).json());
    if (content.kind !== "text") throw new Error("Missing text");
    expect(content.text).toContain("开头🎲");
    expect(content.text).toContain("已截断");
    expect(content.text).not.toContain("�");
    expect(Buffer.byteLength(content.text)).toBeLessThanOrEqual(32768);
  }
});

it.each([{ count: null }, { count: 0 }, { count: 7 }, { count: 1, label: "" },
  { count: 1, options: [{ color: input }] }, { count: 1, options: [{ [token]: input }] }])(
  "stops after one failed correction without dispatch, leaking values or untrusted keys %#", async args => {
    const h = await setup(false, undefined, true);
    await h.allow();
    h.state.batch = [args];
    h.state.next = [[args]];
    const frames = await h.send();
    expect(h.requests).toHaveLength(3);
    expect((JSON.parse(h.requests[2]!).tools ?? []).filter((t: { function?: { name?: string } }) => t.function?.name?.startsWith("mcp_"))).toEqual([]);
    expect(await h.list()).toEqual([]);
    expect(h.calls).toEqual([]);
    for (const text of [token, input]) expect(frames + h.stored() + h.requests.join()).not.toContain(text);
  });

it("spends no execution slot on invalid arguments and caps a mixed batch at three", async () => {
  const h = await setup();
  await h.allow();
  h.state.batch = [{ q: 42 }];
  h.state.next = [Array.from({ length: 4 }, (_, i) => ({ q: String(i) }))];
  await h.send();
  expect(h.calls).toHaveLength(3);
  expect(await h.list()).toHaveLength(3);
  expect((JSON.parse(h.requests[2]!).tools ?? []).filter((t: { function?: { name?: string } }) => t.function?.name?.startsWith("mcp_"))).toEqual([]);
});

it("allows a slow call and reuses the same connection", async () => {
  const h = await setup();
  await h.allow();
  h.state.stall = true;
  const turn = h.send();
  await vi.waitFor(() => expect(h.calls).toHaveLength(1));
  await new Promise(resolve => setTimeout(resolve, 8100));
  h.state.stall = false;
  h.state.respond();
  await turn;
  expect(await h.list()).toMatchObject([{ status: "succeeded" }]);
  h.requests.length = 0;
  await h.send();
  expect(h.calls).toHaveLength(2);
  expect(h.methods.filter(m => m === "initialize")).toHaveLength(1);
}, 16_000);

it("consumes old-branch confirmation once without invalidating the independent clock grant", async () => {
  const h = await setup();
  await h.allow();
  await h.enableClock();
  h.returnToBranch();
  h.state.batch.push({});
  h.state.clock = true;
  const turn = h.send();
  const decide = await h.pending();
  expect(h.calls).toHaveLength(0);
  expect((await decide()).ok).toBe(true);
  await turn;
  expect(await h.list()).toMatchObject([
    { status: "succeeded", toolId: "builtin.datetime", decisionMethod: "auto" },
    { status: "succeeded", reason: "branch_confirmation", decisionMethod: "user" },
  ]);
});

it.each(["swipe", "continue", "impersonate"])("keeps MCP declarations and prior results out of %s", async entry => {
  const h = await setup();
  await h.allow();
  await h.send();
  expect(h.calls).toHaveLength(1);
  h.requests.length = 0;
  await h.send(entry);
  expect(h.requests).toHaveLength(1);
  expect(h.requests[0]).not.toContain(h.def.alias);
  expect(h.requests[0]).not.toContain(output);
  expect(h.calls).toHaveLength(1);
});

it("continues retaining later results after a failed local write, without replaying either call", async () => {
  const h = await setup();
  await h.allow();
  h.state.batch.push({ q: "second" });
  h.state.second = true;
  h.db.exec(`CREATE TRIGGER reject_first BEFORE INSERT ON tool_results
    WHEN NEW.execution_id=(SELECT min(execution_id) FROM tool_executions)
    BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
  expect(await h.send()).toContain("TOOL_RESULT_WRITE_FAILED");
  expect(h.calls).toHaveLength(2);
  const list = await h.list();
  expect(list).toHaveLength(2);
  expect(h.db.prepare("SELECT execution_id FROM tool_results").pluck().all()).toEqual([list[0]!.executionId]);
});

it("emits toolPolicyChanged on done when approval mode changes mid-turn before dispatch", async () => {
  const h = await setup();
  await h.allow("ask");
  h.state.batch = [{ q: "mid-turn-check" }];
  h.state.onModelRequest = async (count) => {
    if (count !== 1) return;
    const policyRes = await h.app.request(`/api/sessions/${h.id}/tool-policy`);
    const policyJson = (await policyRes.json()) as { version: number };
    const modePatch = await h.patch(policyJson.version, { approvalMode: "smart" });
    expect(modePatch.ok).toBe(true);
  };
  const frames = await h.send();
  expect(h.calls).toHaveLength(0);
  expect(await h.list()).toEqual([]);
  expect(frames).toContain('"toolPolicyChanged":true');
  expect(frames).not.toContain("mid-turn-check");
});
