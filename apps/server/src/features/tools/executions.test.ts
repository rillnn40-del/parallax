import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolEffect, ToolExecution } from "@parallax/shared";
import { afterEach, expect, it, vi } from "vitest";
import { closeDatabase, openDatabase, type SqliteDb } from "../../db/database.ts";
import { runMigrations } from "../../db/migrations.ts";
import { TaskTracker } from "../../lib/task-tracker.ts";
import { appendUserNode, createSession, deleteMessageNode, deleteSession, selectBranch } from "../sessions/service.ts";
import { catalog, CLOCK_ID } from "./catalog.ts";
import { ExecutionService, type ActionPlan, listToolExecutions } from "./executions.ts";
import { getToolPolicy, snapshotAction, updateToolPolicy } from "./policy.ts";

const databases: SqliteDb[] = [];
afterEach(() => { vi.useRealTimers(); for (const db of databases.splice(0)) closeDatabase(db); });
function setup(path = ":memory:") {
  const db = openDatabase(path);
  databases.push(db);
  runMigrations(db);
  const { session: { id } } = createSession(db, { assistantProfile: "general" });
  const local = { scope: "session", id } as const;
  const global = { scope: "global" } as const;
  const def = catalog.find(t => t.toolId === CLOCK_ID)!;
  const grant = (choice: "enabled" | "disabled") => ({ toolId: CLOCK_ID, fingerprint: def.fingerprint, choice });
  for (const target of [global, local]) updateToolPolicy(db, target, { expectedVersion: 0, changes: [grant("enabled")] });
  const read = () => getToolPolicy(db, local);
  const mode = (approvalMode: "smart" | "ask" | "auto") => updateToolPolicy(db, local, approvalMode === "auto"
    ? { expectedVersion: read().version, approvalMode, confirmAuto: true } : { expectedVersion: read().version, approvalMode });
  const controller = new AbortController();
  const tracker = new TaskTracker();
  const service = new ExecutionService(db, tracker, () => false);
  const execute = vi.fn(() => { expect(db.inTransaction).toBe(false); return "verified"; });
  const history = () => listToolExecutions(db, id, { limit: 50, pendingOnly: "false" }).items;
  let serial = 0;
  function start(effects: ToolEffect[] = ["read"], patch: Partial<ActionPlan> = {}) {
    const plan: ActionPlan = {
      grant: snapshotAction(db, id)!, turnId: "turn", callId: `secret_${++serial}`,
      signal: controller.signal, canProceed: () => true, emit: () => undefined,
      deadlineAtMs: Date.now() + 90_000, execute,
      inspect: () => ({ effects, permitted: true, trusted: true, args: {}, target: "clock", revision: "1", destination: "chat" }),
      ...patch,
    };
    return service.run(plan);
  }
  const resolve = (row: ToolExecution, decision: "approve" | "deny" = "approve") => service.resolve(row.approvalId!, {
    sessionId: id, turnId: row.turnId, expectedVersion: row.version, decision,
  });
  return { db, id, service, controller, mode, history, start, execute, resolve, read, grant, tracker };
}

it("persists only a digest, deduplicates delivery and consumes an approval once", async () => {
  const { db, start, history, resolve, execute } = setup();
  const first = start(["write"], { callId: "secret_id" });
  const pending = history()[0]!;
  expect(pending).toMatchObject({ status: "pending_approval", approvalMode: "ask" });
  expect(db.inTransaction).toBe(false);
  expect(JSON.stringify(db.prepare("SELECT * FROM tool_executions").all())).not.toContain("secret_id");
  expect(await start(["write"], { callId: "secret_id" })).toBeNull();
  expect(() => resolve({ ...pending, version: 0 })).toThrowError(expect.objectContaining({ status: 412 }));
  expect(resolve(pending).status).toBe("approved");
  expect(() => resolve(pending)).toThrow();
  expect(await first).toMatchObject({ status: "succeeded", decisionMethod: "user" });
  expect(await start(["write"], { callId: "secret_id" })).toBeNull();
  expect(execute).toHaveBeenCalledTimes(1);
  expect(history()).toHaveLength(1);
});

it("smart only exempts a verified read; auto never grants access or trust", async () => {
  const { mode, history, start, resolve, execute } = setup();
  mode("smart");
  expect(await start()).toMatchObject({ status: "succeeded", decisionMethod: "smart" });
  for (const effect of ["write", "execute", "external", "billable", "unknown"] as const) {
    const work = start(["read", effect]);
    resolve(history()[0]!, "deny");
    expect(await work).toMatchObject({ status: "denied" });
  }
  mode("auto");
  for (const permitted of [false, true]) {
    expect(await start([], { inspect: () => ({ effects: ["read"], permitted, trusted: !permitted,
      args: {}, target: "clock", revision: "1", destination: "chat" }) })).toBeNull();
  }
  expect(await start(["write"])).toMatchObject({ decisionMethod: "auto", status: "succeeded" });
  expect(execute).toHaveBeenCalledTimes(2);
});

it.each(["revision", "destination", "args", "mode", "regrant", "generation", "branch", "expiry", "abort", "shutdown"])("fences stale approval: %s", async reason => {
  const { db, id, start, execute, history, mode, grant, resolve, controller, service } = setup();
  let changed = false;
  const work = start([], { canProceed: () => !(changed && reason === "generation"),
    inspect: () => ({ permitted: true, trusted: true, effects: ["write"], target: "clock",
      revision: changed && reason === "revision" ? "2" : "1", destination: changed && reason === "destination" ? "other" : "chat",
      args: changed && reason === "args" ? { secret: "raw" } : {} }) });
  const row = history()[0]!;
  changed = true;
  if (reason === "mode") { mode("auto"); mode("ask"); }
  if (reason === "regrant") {
    updateToolPolicy(db, { scope: "global" }, { expectedVersion: 1, changes: [grant("disabled")] });
    updateToolPolicy(db, { scope: "global" }, { expectedVersion: 2, changes: [grant("enabled")] });
  }
  if (reason === "branch") appendUserNode(db, id, null, "changed");
  if (reason === "expiry") { vi.useFakeTimers(); vi.setSystemTime(row.expiresAtMs!); }
  if (reason === "abort") controller.abort();
  if (reason === "shutdown") service.shutdown();
  expect(() => resolve(row)).toThrow();
  expect(await work).toMatchObject({ status: "cancelled" });
  expect(execute).not.toHaveBeenCalled();
});

it("old paths require a human claim, even in auto; denial, reads and abort after approval preserve the latch", async () => {
  const { db, id, start, mode, history, read, resolve, execute } = setup();
  const a = appendUserNode(db, id, null, "a");
  appendUserNode(db, id, null, "b");
  mode("auto");
  await start();
  const denied = start(["unknown"]);
  resolve(history()[0]!, "deny");
  await denied;
  const stop = new AbortController();
  const interrupted = start(["billable"], { signal: stop.signal });
  resolve(history()[0]!);
  stop.abort();
  expect(await interrupted).toMatchObject({ status: "cancelled" });
  expect(read().branchConfirmationRequired).toBe(true);
  const approved = start(["execute"]);
  resolve(history()[0]!);
  await approved;
  expect(read().branchConfirmationRequired).toBe(false);
  expect(execute).toHaveBeenCalledTimes(2);
  selectBranch(db, id, a.id);
  expect(read().branchConfirmationRequired).toBe(true);
  deleteMessageNode(db, id, a.id);
  expect(history()).toHaveLength(4);
  deleteSession(db, id);
  expect(() => history()).toThrow();
  expect(db.prepare("SELECT COUNT(*) FROM tool_executions").pluck().get()).toBe(4);
});

it("expires within the remaining turn budget and bounds running work without retrying", async () => {
  vi.useFakeTimers();
  const { start, history, mode, tracker } = setup();
  const work = start(["write"], { deadlineAtMs: Date.now() + 20 });
  expect(history()[0]!.expiresAtMs).toBe(Date.now() + 20);
  await vi.advanceTimersByTimeAsync(20);
  expect(await work).toMatchObject({ status: "cancelled" });
  mode("auto");
  const running = start(["write"], { execute: signal => new Promise(resolve => signal.addEventListener("abort", () => resolve("late"))) });
  await vi.advanceTimersByTimeAsync(5000);
  expect(await running).toMatchObject({ status: "unknown", summary: null });
  expect(tracker.inFlightCount()).toBe(0);
});

it("recovers a WAL database without re-running interrupted operations", async () => {
  const dir = mkdtempSync(join(tmpdir(), "parallax-ledger-"));
  const path = join(dir, "actions.db");
  try {
    const { db, id, mode, start, execute } = setup(path);
    mode("auto");
    for (const state of ["requested", "pending_approval", "approved", "running"]) {
      const row = await start();
      db.prepare("UPDATE tool_executions SET status=? WHERE execution_id=?").run(state, row!.executionId);
    }
    closeDatabase(db);
    const reopened = openDatabase(path);
    databases.push(reopened);
    runMigrations(reopened);
    new ExecutionService(reopened, new TaskTracker(), () => false);
    expect(listToolExecutions(reopened, id, { limit: 10, pendingOnly: "false" }).items.map(r => r.status))
      .toEqual(["unknown", "cancelled", "cancelled", "cancelled"]);
    expect(execute).toHaveBeenCalledTimes(4);
    closeDatabase(reopened);
  } finally {
    for (const db of databases) closeDatabase(db);
    for (const file of readdirSync(dir)) unlinkSync(join(dir, file));
    rmdirSync(dir);
  }
});

it("does not claim a changed persisted action binding, even after a valid user decision", async () => {
  const { db, start, history, resolve, execute } = setup();
  const work = start(["write"]);
  const row = history()[0]!;
  resolve(row);
  db.prepare("UPDATE tool_executions SET action_digest='different' WHERE execution_id=?").run(row.executionId);
  expect(await work).toMatchObject({ status: "cancelled" });
  expect(execute).not.toHaveBeenCalled();
});

it("records a failed read without publishing adapter errors; unverified writes remain unknown", async () => {
  const { mode, start, history } = setup();
  mode("auto");
  const execute = () => { throw new Error("UNSAFE_RAW_CONTENT"); };
  expect(await start(["read"], { execute })).toMatchObject({ status: "failed", summary: null });
  expect(await start(["write"], { execute })).toMatchObject({ status: "unknown", summary: null });
  expect(JSON.stringify(history())).not.toContain("UNSAFE_RAW_CONTENT");
});
