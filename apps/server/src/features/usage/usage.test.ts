import { ApiErrorEnvelopeSchema, ReplyUsageSchema, SessionDetailDtoSchema, UsageSummarySchema } from "@parallax/shared";
import * as v from "valibot";
import { describe, expect, it } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { closeDatabase, openDatabase } from "../../db/database.ts";
import { MIGRATIONS, runMigrations } from "../../db/migrations.ts";
import { appendAssistantNode, appendUserNode, createSession, getSessionDetail, selectBranch } from "../sessions/service.ts";
import { setup, input, output, token } from "../../../test/mcp-action-fixture.ts";
import { recordUsage, usageSummary } from "./service.ts";

describe("Generation usage", () => {
  it("upgrades a populated 0029 database once without manufacturing usage", () => {
    const db = openDatabase(":memory:");
    try {
      runMigrations(db, MIGRATIONS.filter(m => m.version <= 29));
      const { session } = createSession(db, { assistantProfile: "general" });
      runMigrations(db);
      runMigrations(db);
      expect(db.prepare("SELECT * FROM generation_usage").all()).toEqual([]);
      expect(getSessionDetail(db, session.id).session.id).toBe(session.id);
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally { closeDatabase(db); }
  });

  it("tracks turns, continuations and both swipe targets once, keeps replay read-only and cascades deletion", async () => {
    const runtime = createServerRuntime({ devMode: true, dbPath: ":memory:", fauxChunkDelayMs: 0 });
    const { app, db, turnRunner } = runtime;
    try {
      const { session: { id } } = createSession(db, { assistantProfile: "general", title: "第一段" });
      const base = "/api/sessions/" + id;
      const emit = () => undefined;
      await turnRunner.runTurn(id, { content: "private-sample-body" }, emit);
      const [user, reply] = getSessionDetail(db, id).ancestry;
      expect(reply?.role).toBe("assistant");
      await turnRunner.runContinue(id, { targetNodeId: reply!.id }, emit);
      const url = base + "/messages/" + reply!.id + "/usage";
      const history = await app.request(url);
      expect(history.status).toBe(200);
      expect(await history.json()).toMatchObject({ items: [
        { mode: "continue", status: "completed", source: "reported" }, { mode: "turn" },
      ] });
      await turnRunner.runSwipe(id, { targetNodeId: reply!.id }, emit);
      await turnRunner.runSwipe(id, { targetNodeId: user!.id }, emit);
      expect((await app.request(url)).status).toBe(404);
      selectBranch(db, id, reply!.id);
      const detail = v.parse(SessionDetailDtoSchema, await (await app.request(base)).json());
      expect(detail).toMatchObject({ latestUsage: { [reply!.id]: { mode: "continue" } } });
      expect(Object.keys(detail.latestUsage!)).toEqual([reply!.id]);
      expect(await (await app.request(base + "/export")).text()).not.toContain("latestUsage");
      const invalid = await app.request("/api/usage?range=year");
      expect(invalid.status).toBe(400);
      expect(v.parse(ApiErrorEnvelopeSchema, await invalid.json()).error.code).toBe("VALIDATION_FAILED");
      const stats = v.parse(UsageSummarySchema, await (await app.request("/api/usage?range=7d")).json());
      expect(stats.total.generations).toBe(4);
      expect(stats.sessions).toMatchObject([{ name: "第一段", generations: 4 }]);
      expect(stats.buckets).toHaveLength(7);
      expect(stats.total.totalTokens).toBeGreaterThan(0);
      expect(JSON.stringify(db.prepare("SELECT * FROM generation_usage").all())).not.toContain("private-sample-body");
      expect((await app.request(base, { method: "DELETE" })).status).toBe(204);
      expect(db.prepare("SELECT * FROM generation_usage").all()).toHaveLength(0);
    } finally { await runtime.shutdown(); }
  });

  it("counts a multi-step MCP turn once, estimates missing provider usage and preserves model identity", async () => {
    const { app, db, send, allow, requests, bind, id } = await setup();
    await allow();
    await send();
    expect(requests.length).toBe(2);
    bind("fixture-second");
    await send();
    const stats = v.parse(UsageSummarySchema, await (await app.request("/api/usage?range=today")).json());
    expect(stats.total).toMatchObject({ generations: 2, estimatedTokens: stats.total.totalTokens });
    expect(stats.total.output).toBeGreaterThan(0);
    expect(stats.models).toHaveLength(2);
    expect(stats.buckets).toHaveLength(24);
    const rows = db.prepare("SELECT * FROM generation_usage WHERE session_id=? ORDER BY rowid").all(id);
    expect(rows).toMatchObject([{ steps: 2, source: "estimated" }, { steps: 1 }]);
    for (const secret of [input, output, token]) expect(JSON.stringify(rows)).not.toContain(secret);
  });

  it("paginates only the requested session's active reply and keeps historical costs after pruning", async () => {
    const runtime = createServerRuntime({ dbPath: ":memory:" });
    const { app, db } = runtime;
    try {
      const { session } = createSession(db, { assistantProfile: "general" });
      const other = createSession(db, { assistantProfile: "general" });
      const user = appendUserNode(db, session.id, null, "private question");
      const reply = appendAssistantNode(db, session.id, user.id, "private answer");
      const path = (id: string) => "/api/sessions/" + id + "/messages/" + reply.id + "/usage";
      for (let i = 0; i < 51; i++) {
        recordUsage(db, {
          sessionId: session.id, turnId: "t" + i, nodeId: reply.id, branchNodeId: reply.id,
          providerId: "p", modelId: "m", status: "completed", steps: 1,
          source: "reported", mode: "continue", input: 40, cacheRead: 0, cacheWrite: 0,
          output: 25, reasoning: 5, totalTokens: 65, estimatedTokens: 0, createdAtMs: Date.now(),
        });
      }
      expect((await app.request(path(other.session.id))).status).toBe(404);
      expect((await app.request(path(session.id) + "?cursor=-1")).status).toBe(400);
      const first = v.parse(ReplyUsageSchema, await (await app.request(path(session.id))).json());
      expect(first.items).toHaveLength(50);
      expect(first.items[0]?.turnId).toBe("t50");
      const second = await app.request(path(session.id) + "?cursor=" + first.nextCursor);
      expect(await second.json()).toMatchObject({ items: [{ turnId: "t0" }], nextCursor: null });
      db.prepare("DELETE FROM message_nodes WHERE id=?").run(reply.id);
      expect(db.prepare("SELECT count(node_id) FROM generation_usage").pluck().get()).toBe(0);
      expect(usageSummary(db, "30d").total.generations).toBe(51);
    } finally { await runtime.shutdown(); }
  });

  it("respects local midnight, includes cache once and prevents duplicate turn IDs", () => {
    const db = openDatabase(":memory:");
    try {
      runMigrations(db);
      const { session } = createSession(db, { assistantProfile: "general" });
      const now = new Date(2027, 0, 1, 2, 30);
      const midnight = new Date(2027, 0, 1).getTime();
      const record = {
        sessionId: session.id, turnId: "a", nodeId: null, branchNodeId: null,
        providerId: "removed", modelId: "abc", status: "failed", steps: 1,
        source: "reported", mode: "turn", input: 40, cacheWrite: 10, cacheRead: 50,
        output: 25, reasoning: 5, totalTokens: 125, estimatedTokens: 0, createdAtMs: midnight,
      } as const;
      recordUsage(db, record);
      recordUsage(db, record);
      recordUsage(db, { ...record, turnId: "b", createdAtMs: midnight - 1 });
      recordUsage(db, { ...record, turnId: "c", createdAtMs: new Date(2026, 11, 10).getTime() });
      const day = usageSummary(db, "today", now);
      expect(day.total).toMatchObject({ generations: 1, totalTokens: 125, reasoning: 5 });
      expect(day.buckets[0]?.totalTokens).toBe(125);
      expect(day.buckets[2]?.current).toBe(true);
      expect(day.buckets[3]?.future).toBe(true);
      const week = usageSummary(db, "7d", now);
      expect(week.buckets.slice(-2).map(b => b.label)).toEqual(["12/31", "1/1"]);
      expect(week.total.generations).toBe(2);
      expect(usageSummary(db, "30d", now).total.generations).toBe(3);
    } finally { closeDatabase(db); }
  });

  it("records spent usage on interruption and drafts without adding a reply for the draft", async () => {
    const runtime = createServerRuntime({ devMode: true, dbPath: ":memory:", fauxChunkDelayMs: 1 });
    const { db, turnRunner } = runtime;
    try {
      const { session: { id } } = createSession(db, { assistantProfile: "general" });
      const stop = new AbortController();
      await turnRunner.runTurn(id, { content: "test" }, f => {
        if (f.type === "delta") stop.abort();
      }, stop.signal);
      const node = getSessionDetail(db, id).ancestry.at(-1)!;
      expect(node.role).toBe("assistant");
      await turnRunner.runImpersonate(id, { draftHint: "" }, () => undefined);
      const rows = db.prepare("SELECT * FROM generation_usage ORDER BY seq").all();
      expect(rows).toMatchObject([
        { node_id: node.id, status: "aborted", source: "estimated" },
        { node_id: null, mode: "impersonate", status: "completed" },
      ]);
    } finally { await runtime.shutdown(); }
  });

  it("separates reported usage from the estimated part of one tool loop", async () => {
    const { allow, state, send, db } = await setup();
    await allow();
    state.usage.push({ prompt_tokens: 200, completion_tokens: 30, total_tokens: 230,
      prompt_tokens_details: { cached_tokens: 70 }, completion_tokens_details: { reasoning_tokens: 8 } });
    await send();
    const { total } = usageSummary(db, "30d");
    expect(total).toMatchObject({ generations: 1, cacheRead: 70, reasoning: 8 });
    expect(total.estimatedTokens).toBeGreaterThan(0);
    expect(total.totalTokens - total.estimatedTokens).toBe(230);
  });

  it("retains consumed steps when the next request fails", async () => {
    const { allow, state, send, db } = await setup();
    await allow();
    state.echoFailure = true;
    await send();
    expect(db.prepare("SELECT * FROM generation_usage").all()).toMatchObject([
      { status: "failed", steps: 1, source: "estimated", node_id: null },
    ]);
  });
});
