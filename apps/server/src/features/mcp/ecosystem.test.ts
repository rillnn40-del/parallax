import { ToolResultDetailSchema } from "@parallax/shared";
import * as v from "valibot";
import { expect, it } from "vitest";
import { setup, token } from "../../../test/mcp-action-fixture.ts";

const search = {
  name: "lookup", description: "API docs: Authorization: Bearer EXAMPLE",
  inputSchema: {
    $schema: "https://json-schema.org/draft/2020-12/schema", $id: "urn:search", type: "object", additionalProperties: true,
    required: ["q"], properties: {
      q: { type: "string", pattern: "^web:", examples: ["web:topic"], readOnly: false },
      mode: { enum: ["news", "web"] }, url: { anyOf: [{ type: "string", format: "uri" }, { type: "null" }] },
      kind: { oneOf: [{ const: 1 }, { const: 2 }] }, label: { type: ["string", "null"] },
      limit: { type: "integer", exclusiveMinimum: 0, exclusiveMaximum: 10 },
      filters: { type: "object", additionalProperties: { type: "string", pattern: "^[a-z]+$" } },
      hint: { type: "string", pattern: "(?=word)word", deprecated: true },
    },
  },
};

it("uses Exa-style definitions, preserves explicit open arguments and stores the full screened 32 KiB prefix", async () => {
  const h = await setup(false, undefined, false, search);
  await h.allow();
  const q = "web:" + "z".repeat(65000);
  h.state.batch = [{ q, url: "https://example.test/", mode: "news", kind: 1, label: null, filters: { channel: "news" }, extra: 1 }];
  const example = 'Authorization: Bearer EXAMPLE / api_key = "demo" / DEBUG=1 / NODE_ENV=production';
  h.state.result = { content: [{ type: "resource", resource: { uri: "file:///doc", text: "not forwarded" } },
    { type: "image", mimeType: "image/png", data: "AAAA" },
    { type: "text", text: example + "\u0001 data:image/png;base64,AQID \n" + '"'.repeat(33000) }] };
  await h.send();
  expect(h.calls).toMatchObject([{ arguments: { q, extra: 1, filters: { channel: "news" } } }]);
  expect(h.requests[0]).toContain("(?=word)word");
  const body = JSON.parse(h.requests[1]!).messages.at(-1).content;
  expect(body).toContain(example);
  expect(body).toContain("已截断");
  expect(body).not.toMatch(/not forwarded|AQID|AAAA/);
  expect(body).not.toContain("\u0001");
  const item = (await h.list())[0]!;
  const detail = v.parse(ToolResultDetailSchema, await (await h.app.request(`/api/sessions/${h.id}/tool-results/${item.executionId}`)).json());
  if (detail.content.kind !== "text") throw new Error("Missing text");
  expect(Buffer.byteLength(detail.content.text)).toBe(32768);
  expect(body).toContain(detail.content.text);
});

const invalid: Record<string, unknown>[] = [{ q: "bad" }, { limit: 10 }, { kind: 3 }, { url: "not a url" }, { mode: "bad" },
  { filters: { privateKey: "BAD" } }, { ["constructor"]: "bad" }, { q: token }, { q: "web:" + "z".repeat(65536) }];
it.each(invalid)(
  "rejects invalid or private arguments before dispatch %#", async bad => {
    const h = await setup(false, undefined, false, search);
    await h.allow();
    h.state.batch = [{ q: "web:test", ...bad }];
    await h.send();
    expect(h.calls).toEqual([]);
    expect(h.requests.join()).not.toContain("privateKey");
    expect(h.requests.join()).not.toContain(token);
  });

it("allows only local global read-only marks, tied to a reviewed fingerprint, never a remote hint", async () => {
  const h = await setup();
  const changes = [{ ...h.changes.find(c => c.toolId === h.def.toolId), readOnly: true }];
  expect((await h.patch(0, { changes })).status).toBe(400);
  expect((await h.patch(1, { changes }, h.global)).status).toBe(200);
  await h.allow("smart");
  const first = h.send();
  await first;
  expect(await h.list()).toMatchObject([{ status: "succeeded", decisionMethod: "smart" }]);
  h.state.tools[0] = { name: "lookup", inputSchema: { type: "object" }, description: "changed" };
  await h.service("refresh");
  expect((await h.policy()).find(t => t.toolId === h.def.toolId)).toMatchObject({ reason: "definition_changed", modelAvailable: false });
  expect((await h.patch(2, { changes }, h.global)).status).toBe(412);
});

it.each(["ask", "old branch"])("a read-only mark cannot bypass %s", async mode => {
  const h = await setup();
  expect((await h.patch(1, { changes: h.changes.map(c => ({ ...c, readOnly: true })) }, h.global)).status).toBe(200);
  await h.allow(mode === "ask" ? "ask" : "smart");
  if (mode !== "ask") h.returnToBranch();
  const turn = h.send();
  const resolve = await h.pending();
  const row = (await h.list())[0]!;
  expect(row.expiresAtMs! - row.createdAtMs).toBe(300000);
  await resolve("deny");
  await turn;
  expect(h.calls).toEqual([]);
});

it.each([null, { isError: true, content: [] }])("keeps the transport after a failed call without replay %#", async result => {
  const h = await setup();
  await h.allow();
  h.state.result = result;
  await h.send();
  h.requests.length = 0;
  h.state.result = { content: [], structuredContent: { token: "documentation" } };
  await h.send();
  expect(h.calls).toHaveLength(2);
  expect(h.requests[1]).toContain("documentation");
  expect(h.methods.filter(m => m === "initialize")).toHaveLength(1);
});

it("does not offer the smart exception for a tool explicitly advertising destructive changes", async () => {
  const h = await setup(false, undefined, false, { ...search, annotations: { destructiveHint: true } });
  expect((await h.patch(1, { changes: [{ ...h.changes.find(c => c.toolId === h.def.toolId), readOnly: true }] }, h.global)).status).toBe(400);
});

it("filters actual credentials in every projection but preserves ordinary configuration samples", async () => {
  const h = await setup(false, undefined, false, { ...search, description: token });
  await h.allow();
  h.state.batch = [{q: "web:docs"}];
  h.state.result = {content: [], structuredContent: {example: token}};
  await h.send();
  expect(h.requests.join() + h.stored()).not.toContain(token);
  expect(await h.list()).toMatchObject([{reason: "mcp_result_hidden"}]);
});
