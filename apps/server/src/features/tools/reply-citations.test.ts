import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolResultOverviewSchema } from "@parallax/shared";
import * as v from "valibot";
import { expect, it } from "vitest";
import { setup, token } from "../../../test/mcp-action-fixture.ts";
import { createServerRuntime } from "../../app.ts";
import { projectSchema } from "../mcp/schema.ts";
import { createSession, getSessionDetail } from "../sessions/service.ts";

const result = (text: string) => ({ content: [{ type: "text", text }] });
type Harness = Awaited<ReturnType<typeof setup>>;
async function overview({ app, id }: Pick<Harness, "app" | "id">) {
  const res = await app.request(`/api/sessions/${id}/tool-results/overview`);
  return v.parse(ToolResultOverviewSchema, await res.json()).references;
}

it("assigns numbers only while projecting visible results and binds the original reply across restart and continuation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rp-citations-"));
  const path = join(dir, "workspace.db");
  const h = await setup(false, path);
  try {
    await h.allow();
    h.state.next = [[{ q: "again" }], [{ q: "last" }]];
    h.state.outputs = [result(token), result("first report"), result("second report")];
    const reply = "🎲 [[ref:2]]，[[ref:1]]，[[ref:2]]，[[ref:9]]";
    h.state.reply = reply;
    await h.send();
    expect(h.calls).toHaveLength(3);
    expect(h.requests).toHaveLength(4);
    for (const request of h.requests.slice(0, 2)) expect(request).not.toContain("[[ref:");
    expect(h.requests[2]).toContain("[[ref:1|自然名称]]");
    expect(h.requests[3]?.match(/\[\[ref:\d+\|自然名称\]\]/g)).toEqual(["[[ref:1|自然名称]]", "[[ref:2|自然名称]]"]);
    const refs = await overview(h);
    const source = getSessionDetail(h.db, h.id).ancestry.at(-1)!;
    expect(source.content).toBe(reply);
    expect(refs).toMatchObject([{ refNumber: 2, sourceNodeId: source.id, refEnd: reply.length },
      { refNumber: 1, sourceNodeId: source.id, refEnd: reply.length }]);
    expect(JSON.stringify(refs)).not.toContain("report");
    const root = `/api/sessions/${h.id}/tool-results`;
    expect((await h.app.request(`${root}/${refs[1]!.executionId}`, { method: "DELETE" })).ok).toBe(true);
    h.state.reply = "续写 [[ref:2]]";
    await h.send("continue");
    expect(getSessionDetail(h.db, h.id).ancestry.at(-1)!.content).toContain("续写");
    expect(await overview(h)).toEqual([refs[0]]);
    h.bind("other-model");
    h.requests.length = 0;
    h.state.reply = "无标注";
    await h.send();
    const next = await overview(h);
    expect(next).toMatchObject([{ refNumber: 3, refEnd: 3 }, { refNumber: 2 }]);
    expect(next[0]!.sourceNodeId).not.toBe(source.id);
    expect(h.requests[0]).not.toContain("second report");
    await h.runtime.shutdown();
    const rt = createServerRuntime({ dbPath: path });
    try {
      expect(await overview({ app: rt.app, id: h.id })).toEqual(next);
      const detail = await rt.app.request(`${root}/${refs[0]!.executionId}`);
      expect(await detail.json()).toMatchObject({ refNumber: 2, content: { text: "second report" } });
      rt.db.prepare("UPDATE tool_results SET ref_number=3 WHERE execution_id=?").run(refs[0]!.executionId);
      expect((await rt.app.request(`${root}/${refs[0]!.executionId}`)).status).toBe(404);
    } finally { await rt.shutdown(); }
  } finally {
    await h.runtime.shutdown();
    for (const item of readdirSync(dir)) unlinkSync(join(dir, item));
    rmdirSync(dir);
  }
});

it("never fills a failed publication gap, infers bindings from prose, or attaches a number to an unavailable display", async () => {
  const h = await setup();
  await h.allow();
  h.db.exec(`CREATE TRIGGER reject_first BEFORE INSERT ON tool_results WHEN NEW.ref_number=1
    BEGIN SELECT RAISE(ABORT, 'failed'); END`);
  h.state.reply = "假 [[ref:1]] 真 [[ref:2]]";
  h.state.batch.push({ q: "second" }, { q: "third" });
  h.state.outputs = [{ ...result("no display"), structuredContent: { secret: token } }, result("a"), result("b")];
  expect(await h.send()).toContain("TOOL_RESULT_WRITE_FAILED");
  expect(h.requests[1]?.match(/\[\[ref:\d+\|自然名称\]\]/g)).toEqual(["[[ref:1|自然名称]]", "[[ref:2|自然名称]]"]);
  expect(await overview(h)).toMatchObject([{ refNumber: 2 }]);
  expect(h.calls).toHaveLength(3);
});

it.each(["ok", "BAD", "x", "tooLongField"])("supports a browser_drop-style propertyNames dictionary: %s", async key => {
  const h = await setup(false, undefined, false, { name: "lookup", inputSchema: { type: "object",
    properties: { data: { type: "object", propertyNames: { type: "string", minLength: 2, maxLength: 6, pattern: "^[a-z]+$" },
      additionalProperties: { type: "string" } } }, required: ["data"] } });
  await h.allow();
  h.state.batch = [{ data: { [key]: "text" } }];
  await h.send();
  expect(h.calls).toHaveLength(key === "ok" ? 1 : 0);
  if (key !== "ok") expect(h.requests[1]).toContain("invalid_arguments");
});

it("accepts plain Zod v4 propertyNames dictionaries and rejects unsafe propertyNames schemas", async () => {
  const h = await setup(false, undefined, false, {
    name: "lookup",
    inputSchema: {
      type: "object",
      properties: {
        data: {
          type: "object",
          propertyNames: { type: "string" },
          additionalProperties: { type: "string" },
        },
      },
      required: ["data"],
    },
  });
  expect(h.def.status).toBe("ready");
  await h.allow();
  h.state.batch = [{ data: { "any-key": "val" } }];
  await h.send();
  expect(h.calls).toHaveLength(1);

  expect(
    projectSchema(
      {
        type: "object",
        properties: {
          data: {
            type: "object",
            propertyNames: { type: "string", pattern: token },
            additionalProperties: { type: "string" },
          },
        },
      },
      (text) => text.includes(token),
    ),
  ).toEqual({ ok: false, reason: "unsafe_schema" });
  expect(
    projectSchema(
      {
        type: "object",
        properties: {
          data: {
            type: "object",
            propertyNames: { $ref: "#/$defs/key" },
            additionalProperties: { type: "string" },
          },
        },
      },
      () => false,
    ),
  ).toEqual({ ok: false, reason: "unsafe_schema" });
});

it("isolates citations across swipe, fork and edit while keeping pure RP no-tool turns and passive reads side-effect free", async () => {
  const h = await setup();
  await h.allow();
  h.state.reply = "结论见 [[ref:1]]";
  await h.send();
  const originalNode = getSessionDetail(h.db, h.id).ancestry.at(-1)!;
  const refs = await overview(h);
  expect(refs).toMatchObject([{ refNumber: 1, sourceNodeId: originalNode.id }]);

  // 1) Passive reads (overview + detail) trigger zero MCP calls, reconnects, or model requests
  const callsBeforeRead = h.calls.length;
  const methodsBeforeRead = h.methods.length;
  const requestsBeforeRead = h.requests.length;
  expect(await overview(h)).toHaveLength(1);
  expect(
    (
      await h.app.request(
        `/api/sessions/${h.id}/tool-results/${refs[0]!.executionId}`,
      )
    ).status,
  ).toBe(200);
  expect(h.calls).toHaveLength(callsBeforeRead);
  expect(h.methods).toHaveLength(methodsBeforeRead);
  expect(h.requests).toHaveLength(requestsBeforeRead);

  // 2) Forking from the cited reply does NOT inherit its citation bindings
  const forkRes = await h.request(`/api/sessions/${h.id}/fork`, {
    fromNodeId: originalNode.id,
  });
  expect(forkRes.status).toBe(201);
  const forked = (await forkRes.json()) as { session: { id: string } };
  expect(await overview({ app: h.app, id: forked.session.id })).toEqual([]);

  // 3) Swiping hides bindings on the new sibling and switching back restores them
  h.state.reply = "重掷分支 [[ref:1]]";
  const swipeRes = await h.request(`/api/sessions/${h.id}/swipe`, {
    targetNodeId: originalNode.id,
  });
  expect(swipeRes.status).toBe(200);
  await swipeRes.text();
  expect(await overview(h)).toEqual([]);
  expect(
    (
      await h.request(`/api/sessions/${h.id}/select-branch`, {
        nodeId: originalNode.id,
      })
    ).status,
  ).toBe(200);
  expect(await overview(h)).toMatchObject([
    { refNumber: 1, sourceNodeId: originalNode.id },
  ]);

  // 4) Editing the cited assistant node invalidates its bindings even when [[ref:1]] remains in text
  const editRes = await h.request(
    `/api/sessions/${h.id}/messages/${originalNode.id}`,
    {
      content: "改写后的正文 [[ref:1]]",
      expectedVersion: originalNode.version,
    },
    "PATCH",
  );
  expect(editRes.status).toBe(200);
  expect(await overview(h)).toEqual([]);
  expect(
    (
      await h.app.request(
        `/api/sessions/${h.id}/tool-results/${refs[0]!.executionId}`,
      )
    ).status,
  ).toBe(404);
  expect(await h.list()).toHaveLength(1);

  // 5) Pure RP session with no enabled tools keeps zero [[ref:]] instructions, zero tool declarations, and 1 model request
  const charRes = await h.request("/api/characters", {
    name: "赛琳",
    description: "观星者",
    firstMes: "「海雾散了。」",
  });
  expect(charRes.status).toBe(201);
  const char = (await charRes.json()) as { id: string };
  const rp = createSession(h.db, {
    characterId: char.id,
    assistantProfile: "rp",
    greetingIndex: 0,
    samplingParams: { memoryExtractionEnabled: false },
  });
  const rpPolicyRes = await h.app.request(
    `/api/sessions/${rp.session.id}/tool-policy`,
  );
  const rpPolicy = (await rpPolicyRes.json()) as {
    version: number;
    tools: Array<{ toolId: string }>;
  };
  await h.patch(
    rpPolicy.version,
    {
      changes: h.changes.map((c) => ({ toolId: c.toolId, choice: "disabled" })),
    },
    `/api/sessions/${rp.session.id}/tool-policy`,
  );
  h.requests.length = 0;
  h.state.reply = "「港口的灯塔照常亮着。」";
  const rpTurn = await h.request(`/api/sessions/${rp.session.id}/turns`, {
    content: "今晚雾大吗？",
  });
  expect(rpTurn.status).toBe(200);
  await rpTurn.text();
  expect(h.requests).toHaveLength(1);
  expect(h.requests[0]).not.toContain("[[ref:");
  expect(JSON.parse(h.requests[0]!).tools).toBeUndefined();
});
