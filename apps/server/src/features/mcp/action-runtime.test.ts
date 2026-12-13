import { CreateCharacterInputSchema, ToolPolicyResponseSchema } from "@parallax/shared";
import * as v from "valibot";
import { expect, it, vi } from "vitest";
import { input, output, setup, token } from "../../../test/mcp-action-fixture.ts";
import { createCharacter } from "../characters/service.ts";
import { createSession } from "../sessions/service.ts";

it("inherits global tools without a session signature and refuses the obsolete consent field", async () => {
  const h = await setup();
  expect((await h.policy()).every(t => t.modelAvailable && t.choice === "inherit" && !("exchange" in t))).toBe(true);
  expect((await h.patch(0, { changes: [{ ...h.changes[0], confirmExchange: h.def.fingerprint }] })).status).toBe(400);
  h.bind("changed");
  expect((await h.policy()).every(t => t.modelAvailable)).toBe(true);
  expect(h.calls).toHaveLength(0);
});

it.each([false, true])("smart requires a human despite readOnlyHint; projects only approved data (stdio=%s)", async stdio => {
  const { allow, send, calls, requests, pending, def, other, list, stored } = await setup(stdio);
  await allow("smart");
  const text = send();
  const approve = await pending();
  expect(calls).toHaveLength(0);
  expect(requests).toHaveLength(1);
  expect((await approve()).status).toBe(200);
  expect((await approve()).ok).toBe(false);
  const sse = await text;
  expect(sse).toContain('"done"');
  if (!stdio) expect(calls).toMatchObject([{ name: "lookup", arguments: { q: input } }]);
  expect(await list()).toMatchObject([{ status: "succeeded", decisionMethod: "user", effects: ["unknown", "external"] }]);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toContain(output);
  expect(requests[0]).toContain("untrusted-prompt");
  for (const privateText of [input, output, token, "untrusted-prompt"]) expect(sse + stored()).not.toContain(privateText);
  for (const privateText of [input, token]) expect(requests.join()).not.toContain(privateText);
  await send("continue");
  expect(requests).toHaveLength(3);
  for (const text of [def.alias, other.alias, output]) expect(requests[2]).not.toContain(text);
});

it.each(["deny", "revoke", "disconnect", "refresh", "trust", "model"])("does not dispatch after %s", async op => {
  const { allow, send, calls, pending, patch, changes, service, bind, list } = await setup();
  await allow("ask");
  const text = send();
  const resolve = await pending();
  if (op === "deny") await resolve("deny");
  if (op === "revoke") expect((await patch(0, { changes: changes.map(c => ({ ...c, choice: "disabled" })) })).ok).toBe(true);
  if (op === "disconnect" || op === "refresh") expect((await service(op)).ok).toBe(true);
  if (op === "trust") expect((await service("trust", 2, { trusted: false })).ok).toBe(true);
  if (op === "model") { bind("other"); bind("fixture-chat"); }
  expect((await resolve()).ok).toBe(false);
  await text;
  expect(await list()).toMatchObject([{ status: op === "deny" ? "denied" : "cancelled" }]);
  expect(calls).toHaveLength(0);
});

it.each([
  [{ isError: true, content: [{ type: "text", text: token }] }, "failed", "mcp_tool_error"],
  [{ content: [{ type: "image", mimeType: "image/png", data: "AQID" }] }, "succeeded", "mcp_unsupported_result"],
  [{ content: [{ type: "text", text: "x".repeat(8189) + token }] }, "succeeded", "mcp_result_hidden"],
  [{ content: [{ type: "text", text: token }] }, "succeeded", "mcp_result_hidden"],
  [null, "unknown", "result_unverified"],
] as const)("isolates service errors and suppressed results %#", async (result, status, reason) => {
  const { allow, send, calls, requests, state, list } = await setup();
  await allow();
  state.result = result;
  const sse = await send();
  expect(sse).toContain('"done"');
  expect(await list()).toMatchObject([{ status, reason }]);
  expect(calls).toHaveLength(1);
  expect(requests).toHaveLength(2);
  for (const text of [token, input, output, "AQID"]) expect(sse + requests.join()).not.toContain(text);
});

it.each(["disconnect", "timeout", "revoke"])("never retries a stalled call after %s or forwards a stale result", async op => {
  const { allow, send, calls, requests, service, state, list, patch, changes } = await setup();
  await allow();
  state.stall = true;
  const text = send();
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  expect((await service("refresh")).status).toBe(409);
  if (op === "disconnect") await service("disconnect");
  if (op === "revoke") {
    expect((await patch(1, { changes: changes.map(c => ({ ...c, choice: "disabled" })) })).ok).toBe(true);
    expect((await patch(2, { changes })).ok).toBe(true);
    state.respond();
  }
  await text;
  expect((await list())[0]?.status).toBe(op === "revoke" ? "succeeded" : "unknown");
  expect(requests.join()).not.toContain(output);
  expect(calls).toHaveLength(1);
}, 30_000);

it.each([{ q: 42 }, { q: input, extra: token }, { q: input.repeat(5000) }])("rejects coercion, undeclared and oversized arguments %#", async args => {
  const { allow, send, calls, requests, state } = await setup();
  await allow();
  state.batch = [args];
  expect(await send()).not.toContain(input);
  expect(requests.join()).not.toContain(input);
  expect(calls).toHaveLength(0);
});

it("does not leak a provider error echoing a private result or retry the action", async () => {
  const { allow, send, calls, requests, state, stored } = await setup();
  await allow();
  state.echoFailure = true;
  const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  let sse: string;
  try {
    sse = await send();
    const record = spy.mock.calls.map(([text]) => String(text)).find(line => line.includes('"operation":"stream_outcome"'));
    expect(record).toContain('"httpStatus":422');
    expect(record).toMatch(/unsupported tools/i);
    for (const text of [output, input, token, "private-request", "untrusted-prompt", '"messages"']) expect(record).not.toContain(text);
  } finally { spy.mockRestore(); }
  expect(sse).not.toContain("Unsupported tools");
  expect(requests).toHaveLength(2);
  expect(requests[1]).toContain(output);
  expect(calls).toHaveLength(1);
  expect(sse).toContain("UPSTREAM_STREAM_ERROR");
  expect(sse + stored()).not.toContain(output);
});

it("auto still requires a fresh branch decision and projects only after its claim", async () => {
  const { allow, send, calls, requests, pending, list, returnToBranch } = await setup();
  await allow();
  returnToBranch();
  const text = send();
  const approve = await pending();
  expect(await list()).toMatchObject([{ reason: "branch_confirmation" }]);
  expect(calls).toHaveLength(0);
  expect((await approve()).ok).toBe(true);
  await text;
  expect(calls).toHaveLength(1);
  expect(requests[1]).toContain(output);
});

it("a running call interrupted by trust revocation never sends credentials again", async () => {
  const { allow, send, calls, methods, service, state, list } = await setup();
  await allow();
  state.stall = true;
  const text = send();
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  expect((await service("trust", 2, { trusted: false })).ok).toBe(true);
  await text;
  expect(await list()).toMatchObject([{ status: "unknown" }]);
  expect(methods.at(-1)).toBe("tools/call");
});

it("keeps the clock budget independent of the MCP budget in one Pi batch", async () => {
  const { allow, enableClock, send, calls, requests, state, list } = await setup();
  await allow();
  await enableClock();
  state.batch.push({});
  state.clock = true;
  await send();
  expect(calls).toHaveLength(1);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toContain(output);
  const items = await list();
  expect(items).toMatchObject([{ status: "succeeded" }, { status: "succeeded" }]);
  expect(requests[1]).toContain(items.find(t => t.toolId === "builtin.datetime")!.summary);
});

it("rechecks the selected definitions inside a shortcut, rolls back global changes, and never approves for the user", async () => {
  const { request, policy, changes, serverId, id, patch, global, send, pending, calls, service, requests, def } = await setup();
  const confirmed = changes;
  expect((await patch(1, { changes: changes.map(c => ({ ...c, choice: "disabled" })) }, global)).ok).toBe(true);
  const apply = (grants: unknown[]) => request("/api/tools/mcp-grants", { serviceId: serverId, global: { expectedVersion: 2, changes },
    session: { id, expectedVersion: 0, changes: grants } });
  expect((await apply([confirmed[0]])).status).toBe(403);
  expect((await apply([{ ...confirmed[0], fingerprint: confirmed[1]!.fingerprint }, confirmed[1]])).status).toBe(412);
  expect((await policy()).every(t => !t.effective)).toBe(true);
  expect((await apply(confirmed)).status).toBe(204);
  expect((await policy()).every(t => t.modelAvailable)).toBe(true);
  const turn = send();
  const decide = await pending();
  expect(calls).toHaveLength(0);
  await decide("deny");
  await turn;
  await service("disconnect");
  requests.length = 0;
  await send();
  expect(requests[0]).not.toContain(def.alias);
  expect(calls).toHaveLength(0);
});

it("global activation reaches new character sessions but session opt-outs remain private", async () => {
  const { request, serverId, app, db, changes, patch, global, def } = await setup();
  const character = createCharacter({ db }, v.parse(CreateCharacterInputSchema, { name: "Mira", firstMes: "Hi" }));
  const create = () => createSession(db, { characterId: character.id, assistantProfile: "character_assistant", greetingIndex: 0 }).session.id;
  const id = create(), other = create();
  const read = async (owner: string) => v.parse(ToolPolicyResponseSchema,
    await (await app.request(`/api/sessions/${owner}/tool-policy`)).json()).tools.find(t => t.toolId === def.toolId)!;
  const change = changes.find(c => c.toolId === def.toolId)!;
  expect((await patch(1, { changes: [{ ...change, choice: "disabled" }] }, global)).ok).toBe(true);
  const body = { serviceId: serverId, global: { expectedVersion: 2, changes: [change] },
    session: { id, expectedVersion: 0, changes: [{ ...change, choice: "disabled" }] } };
  expect((await request("/api/tools/mcp-grants", body)).status).toBe(204);
  expect((await request("/api/tools/mcp-grants", body)).status).toBe(412);
  expect(await read(id)).toMatchObject({ effective: false, modelAvailable: false, choice: "disabled" });
  for (const owner of [other, create(), createSession(db, { assistantProfile: "general" }).session.id]) {
    expect(await read(owner)).toMatchObject({ effective: true, modelAvailable: true, choice: "inherit" });
  }
});

it("continues to a separate approval after the first MCP call is denied", async () => {
  const h = await setup();
  await h.allow("ask");
  h.state.batch.push({ q: "independent" });
  h.state.second = true;
  const turn = h.send();
  const deny = await h.pending();
  expect((await deny("deny")).ok).toBe(true);
  await vi.waitFor(async () => expect(await h.list()).toMatchObject([{ status: "pending_approval" }, { status: "denied" }]));
  expect(h.calls).toEqual([]);
  const row = (await h.list())[0]!;
  expect((await h.request(`/api/tool-approvals/${row.approvalId}/resolve`, {
    sessionId: h.id, turnId: row.turnId, expectedVersion: row.version, decision: "approve",
  })).ok).toBe(true);
  await turn;
  expect(h.calls).toEqual([{ name: "other", arguments: { q: "independent" } }]);
  expect(await h.list()).toMatchObject([{ status: "succeeded" }, { status: "denied" }]);
});

it("keeps the latest Swipe unlatched but protects a two-turn rewind through the real routes", async () => {
  const h = await setup();
  await h.allow("auto");
  h.state.batch = [];
  const path = `/api/sessions/${h.id}`;
  const policy = async () => v.parse(ToolPolicyResponseSchema, await (await h.app.request(`${path}/tool-policy`)).json());
  const first = await h.send();
  expect(first).toContain('"done"');
  const original = h.db.prepare("SELECT active_leaf_id FROM sessions WHERE id=?").pluck().get(h.id);
  expect(await h.send("swipe")).toContain('"done"');
  expect((await policy()).branchConfirmationRequired).toBe(false);
  await h.send();
  await h.send();
  const response = await h.request(`${path}/select-branch`, { nodeId: original });
  expect(response.status).toBe(200);
  expect((await policy()).branchConfirmationRequired).toBe(true);
  expect(h.calls).toEqual([]);
});

it("stops the remaining batch when an earlier MCP outcome is unknown", async () => {
  const h = await setup();
  await h.allow("auto");
  h.state.batch.push({ q: "independent" });
  h.state.second = true;
  h.state.result = null;
  await h.send();
  expect(h.calls).toHaveLength(1);
  expect(await h.list()).toMatchObject([{ status: "unknown" }]);
});
