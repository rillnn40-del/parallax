import { createHash } from "node:crypto";
import { MCP_LIMITS, PROGRAM_LIMITS, ToolExecutionSchema, type McpToolDefinition, type ListToolExecutionsQuerySchema, type ResolveToolApprovalInput,
  type SseFrame, type ToolEffect, type ToolExecution, type ToolExecutionPreview, ToolExecutionPreviewSchema } from "@parallax/shared";
import * as v from "valibot";
import { runImmediateTransaction, type SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { createId } from "../../lib/ids.ts";
import type { TaskTracker } from "../../lib/task-tracker.ts";
import { confirmBranchInTx } from "../sessions/branches.ts";
import { imageGrant, imageToolId, manualImageId } from "../media/policy.ts";
import { snapshotAction, type ActionGrant } from "./policy.ts";

const projection = `execution_id executionId, session_id sessionId, turn_id turnId, call_id callId,
  tool_id toolId, tool_display_name toolDisplayName, effects_json effects, target_summary targetSummary,
  approval_mode approvalMode, decision_method decisionMethod, approval_id approvalId, expires_at_ms expiresAtMs,
  status, version, reason, summary, preview_json previewJson, created_at_ms createdAtMs, updated_at_ms updatedAtMs`;
type Projected = Omit<ToolExecution, "effects" | "preview"> & { effects: string; previewJson: string | null };
function parsePreview(raw: string | null): ToolExecutionPreview | null {
  if (!raw) return null;
  try {
    const parsed = v.safeParse(ToolExecutionPreviewSchema, JSON.parse(raw));
    return parsed.success ? parsed.output : null;
  } catch {
    return null;
  }
}
function dto(row: Projected) {
  const { previewJson, ...rest } = row;
  const preview = parsePreview(previewJson);
  return v.parse(ToolExecutionSchema, {
    ...rest,
    effects: JSON.parse(rest.effects),
    ...(preview ? { preview } : {}),
  });
}
export function getToolExecutionById(db: SqliteDb, sessionId: string, executionId: string): ToolExecution | null {
  const row = db.prepare<[string, string], Projected>(`SELECT ${projection} FROM tool_executions WHERE session_id=? AND execution_id=?`).get(sessionId, executionId);
  return row ? dto(row) : null;
}
export function listToolExecutions(db: SqliteDb, sessionId: string, opts: v.InferOutput<typeof ListToolExecutionsQuerySchema>) {
  if (!db.prepare("SELECT 1 FROM sessions WHERE id=?").get(sessionId)) {
    throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
  }
  const pending = opts.pendingOnly === "true" ? "AND status='pending_approval'" : "";
  const rows = db.prepare<[string, string, number], Projected>(`SELECT ${projection} FROM tool_executions
    WHERE session_id=? AND execution_id < ? ${pending} ORDER BY execution_id DESC LIMIT ?`)
    .all(sessionId, opts.cursor ?? "~", opts.limit + 1);
  const items = rows.slice(0, opts.limit).map(dto);
  return { items, nextCursor: rows.length > opts.limit ? items.at(-1)!.executionId : null, serverNowMs: Date.now() };
}

/** Only server adapters construct plans. Never accept effects, targets or result text from the model. */
export type ActionTurn = Pick<ActionPlan, "grant" | "turnId" | "canProceed"> & {
  executions: ExecutionService;
  destination: string;
};
export type ActionOutcome = { status: "succeeded" | "failed" | "unknown"; reason?: string; summary: string };
export interface ActionPlan {
  grant: ActionGrant;
  turnId: string;
  callId: string;
  signal: AbortSignal;
  canProceed: () => boolean;
  emit: (frame: SseFrame) => void;
  deadlineAtMs: number;
  inspect: () => {
    effects: ToolEffect[]; permitted: boolean; trusted: boolean; args: unknown;
    target: string; revision: string; destination: string;
    preview?: ToolExecutionPreview;
  };
  execute: (signal: AbortSignal, executionId: string) => string | Promise<string | ActionOutcome>;
}
type ApprovalPlan = Omit<ActionPlan, "execute">;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const mcpTimeout = MCP_LIMITS.executionMs;
const resultLimit = 256;

function inspect(plan: ApprovalPlan) {
  const action = plan.inspect();
  if (!action.permitted || !action.trusted || !action.effects.length) return null;
  const sideEffect = action.effects.some(effect => effect !== "read");
  const { mode, branchConfirmationRequired } = plan.grant;
  // A local exception changes prompting, not the ledger's actual effects or branch protection.
  const localRead = plan.grant.readOnly && plan.grant.toolId.startsWith("mcp.") &&
    action.effects.every(effect => effect === "read" || effect === "unknown" || effect === "external");
  const reason = sideEffect && branchConfirmationRequired ? "branch_confirmation"
    : mode === "ask" ? "ask" : mode === "smart" && sideEffect && !localRead ? "confirm_effects" : null;
  return { action, reason, localRead, hash: digest([plan.grant, action]) };
}
type Inspection = NonNullable<ReturnType<typeof inspect>>;
type Pending = { plan: ApprovalPlan; row: ToolExecution; hash: string; wake: (row: ToolExecution) => void };

function insert(db: SqliteDb, plan: ApprovalPlan, check: Inspection): ToolExecution | null {
  const { grant, turnId } = plan;
  const now = Date.now();
  const id = createId("exec");
  const approval = check.reason ? createId("approval") : null;
  const expires = approval ? Math.min(plan.deadlineAtMs, now + (grant.toolId.startsWith("mcp.") ? MCP_LIMITS.approvalMs : 60_000)) : null;
  const row = db.prepare<unknown[], Projected>(`INSERT INTO tool_executions
    (execution_id,session_id,turn_id,call_id,tool_id,tool_display_name,fingerprint,grant_version,
     action_digest,leaf_id,branch_revision,effects_json,target_summary,approval_mode,decision_method,
     approval_id,expires_at_ms,status,version,reason,preview_json,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'requested',0,?,?,?,?)
    ON CONFLICT(session_id,turn_id,call_id) DO NOTHING RETURNING ${projection}`)
    .get(id, grant.sessionId, turnId, digest([turnId, plan.callId]), grant.toolId, grant.displayName,
      grant.fingerprint, grant.version, check.hash, grant.leaf, grant.revision, JSON.stringify(check.action.effects),
      check.action.target, grant.mode, approval ? "pending" : grant.mode, approval, expires,
      check.reason ?? (grant.mode === "smart" ? check.localRead ? "local_read_only" : "trusted_read" : "within_grant"),
      check.action.preview ? JSON.stringify(check.action.preview) : null, now, now);
  return row ? dto(row) : null;
}

/** All edges compare both source state and version; only the winning claim can dispatch. */
function move(db: SqliteDb, row: ToolExecution, status: ToolExecution["status"], reason = row.reason,
  summary: string | null = null): ToolExecution {
  const user = row.status === "pending_approval" && (status === "approved" || status === "denied");
  const next = db.prepare<unknown[], Projected>(`UPDATE tool_executions SET status=?,version=version+1,
    decision_method=?, reason=?,summary=?,updated_at_ms=? WHERE execution_id=? AND status=? AND version=?
    RETURNING ${projection}`).get(status, user ? "user" : row.decisionMethod, reason, summary,
      Date.now(), row.executionId, row.status, row.version);
  if (!next) throw new AppError(409, "TOOL_EXECUTION_CONFLICT", "Execution already changed.");
  return dto(next);
}

export class ExecutionService {
  private readonly pending = new Map<string, Pending>();
  private readonly stop = new AbortController();
  private readonly db: SqliteDb;
  private readonly tracker: TaskTracker;
  private readonly draining: () => boolean;

  private readonly external?: (id: string) => readonly McpToolDefinition[];
  private readonly workspaceGrant?: (sessionId: string, toolId: string) => ActionGrant | null;
  private readonly programGrant?: (sessionId: string, toolId: string) => ActionGrant | null;

  constructor(
    db: SqliteDb,
    tracker: TaskTracker,
    draining: () => boolean,
    external?: (id: string) => readonly McpToolDefinition[],
    workspaceGrant?: (sessionId: string, toolId: string) => ActionGrant | null,
    programGrant?: (sessionId: string, toolId: string) => ActionGrant | null,
  ) {
    this.external = external;
    this.workspaceGrant = workspaceGrant;
    this.programGrant = programGrant;
    this.db = db;
    this.tracker = tracker;
    this.draining = draining;
    // The local runtime owns the database. No live grant or executor survives restart.
    db.prepare(`UPDATE tool_executions SET version=version+1, updated_at_ms=?, reason='restart',
      status=CASE WHEN status='running' THEN 'unknown' ELSE 'cancelled' END
      WHERE status IN ('requested','pending_approval','approved','running')`).run(Date.now());
  }

  shutdown() { this.stop.abort(); }

  authorized(grant: ActionGrant) {
    try {
      if (grant.toolId === imageToolId || grant.toolId === manualImageId) {
        const current = imageGrant(this.db, grant.sessionId, grant.toolId === manualImageId);
        return !!current && digest(current) === digest(grant);
      }
      if (grant.toolId.startsWith("workspace.")) {
        const current = this.workspaceGrant?.(grant.sessionId, grant.toolId) ?? null;
        return !!current && digest(current) === digest(grant);
      }
      if (grant.toolId.startsWith("program.")) {
        const current = this.programGrant?.(grant.sessionId, grant.toolId) ?? null;
        return !!current && digest(current) === digest(grant);
      }
      const external = this.external;
      const current = snapshotAction(this.db, grant.sessionId, grant.toolId,
        grant.toolId.startsWith("mcp.") && external ? () => external(grant.toolId) : undefined);
      return !!current && digest(current) === digest(grant);
    } catch {
      return false;
    }
  }

  private valid(plan: ApprovalPlan, hash: string, row?: ToolExecution) {
    if (this.stop.signal.aborted || this.draining() || plan.signal.aborted || !plan.canProceed()
      || Date.now() >= (row?.expiresAtMs ?? plan.deadlineAtMs)) return false;
    try {
      const { grant } = plan;
      if (row && !this.db.prepare(`SELECT 1 FROM tool_executions WHERE execution_id=? AND session_id=?
        AND turn_id=? AND call_id=? AND action_digest=? AND fingerprint=? AND grant_version=?
        AND leaf_id IS ? AND branch_revision=? AND approval_id IS ? AND expires_at_ms IS ?`)
        .get(row.executionId, grant.sessionId, plan.turnId, digest([plan.turnId, plan.callId]), hash,
          grant.fingerprint, grant.version, grant.leaf, grant.revision, row.approvalId, row.expiresAtMs)) return false;
      return this.authorized(grant) && inspect(plan)?.hash === hash;
    } catch {
      return false; // owner deletion or an unreadable target invalidates the request
    }
  }

  recheckPending() {
    for (const { row, plan, hash, wake } of this.pending.values()) {
      if (!this.valid(plan, hash, row)) wake(move(this.db, row, "cancelled", "authorization_changed"));
    }
  }

  resolve(id: string, input: ResolveToolApprovalInput) {
    const entry = this.pending.get(id);
    if (!entry || entry.row.sessionId !== input.sessionId || entry.row.turnId !== input.turnId) {
      throw new AppError(404, "TOOL_APPROVAL_NOT_FOUND", "No matching live approval.");
    }
    const { plan, hash, row, wake } = entry;
    if (input.expectedVersion !== row.version) {
      throw new AppError(412, "TOOL_APPROVAL_VERSION_CONFLICT", "Approval has changed.");
    }
    const next = runImmediateTransaction(this.db, db => {
      if (!this.valid(plan, hash, row)) return move(db, row, "cancelled", "approval_stale");
      return input.decision === "approve" ? move(db, row, "approved") : move(db, row, "denied", "user_denied");
    });
    wake(next);
    if (next.status === "cancelled") throw new AppError(409, "TOOL_APPROVAL_STALE", "Approval is no longer valid.");
    return next;
  }

  private wait(plan: ApprovalPlan, row: ToolExecution, hash: string) {
    const id = row.approvalId!;
    const signal = AbortSignal.any([plan.signal, this.stop.signal]);
    return new Promise<ToolExecution>(resolve => {
      const cancel = () => wake(move(this.db, row, "cancelled", signal.aborted ? "stopped" : "approval_expired"));
      const timer = setTimeout(cancel, Math.max(0, row.expiresAtMs! - Date.now()));
      const wake = (next: ToolExecution) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        this.pending.delete(id);
        resolve(next);
        plan.emit({ type: "tool_approval_resolved", execution: next, serverNowMs: Date.now() });
      };
      this.pending.set(id, { row, plan, hash, wake });
      if (signal.aborted) return cancel();
      signal.addEventListener("abort", cancel, { once: true });
      plan.emit({ type: "tool_approval_required", execution: row, serverNowMs: Date.now() });
    });
  }

  private async claim(plan: ApprovalPlan, launch: (row: ToolExecution) => ToolExecution | Promise<ToolExecution>): Promise<ToolExecution | null> {
    const check = inspect(plan);
    if (!check || !plan.callId) return null;
    const update = (execution: ToolExecution) => plan.emit({ type: "tool_execution_update", execution, serverNowMs: Date.now() });
    const initial = runImmediateTransaction(this.db, db => {
      if (!this.valid(plan, check.hash)) return null;
      const requested = insert(db, plan, check);
      if (requested && plan.grant.toolId === manualImageId) {
        // The validated, single-use request is itself the user's decision.
        return move(db, move(db, requested, "pending_approval"), "approved", "user_confirmed");
      }
      return requested && move(db, requested, check.reason ? "pending_approval" : "approved");
    });
    if (!initial) return null;
    if (!check.reason) update(initial);
    const ready = initial.status === "pending_approval" ? await this.wait(plan, initial, check.hash) : initial;
    if (ready.status !== "approved") return ready;
    const claimed = runImmediateTransaction(this.db, db => {
      if (!this.valid(plan, check.hash, ready)) return move(db, ready, "cancelled", "authorization_changed");
      const running = move(db, ready, "running");
      if (check.reason === "branch_confirmation" && running.decisionMethod === "user") {
        const { sessionId, leaf, revision } = plan.grant;
        confirmBranchInTx(db, sessionId, leaf, revision);
      }
      return running;
    });
    if (claimed.status !== "running") { update(claimed); return claimed; }
    return launch(claimed);
  }

  run(plan: ActionPlan) {
    return this.claim(plan, async claimed => {
      const update = (execution: ToolExecution) => plan.emit({ type: "tool_execution_update", execution, serverNowMs: Date.now() });
      const result = this.dispatch(plan, claimed);
      update(claimed);
      const final = await result;
      update(final);
      return final;
    });
  }

  async startImage(plan: ApprovalPlan, enqueue: (row: ToolExecution) => void) {
    if (plan.grant.toolId !== manualImageId && plan.grant.toolId !== imageToolId) return null;
    return this.claim(plan, claimed => {
      try {
        enqueue(claimed);
      } catch (err) {
        move(this.db, claimed, "failed", "image_enqueue_failed");
        throw err;
      }
      plan.emit({ type: "tool_execution_update", execution: claimed, serverNowMs: Date.now() });
      return claimed;
    });
  }

  finishImage(row: ToolExecution, status: ActionOutcome["status"] | "cancelled", summary: string) {
    if (row.toolId !== imageToolId && row.toolId !== manualImageId) throw new Error("Invalid image execution");
    move(this.db, row, status, status === "unknown" ? "result_unverified" : row.reason, summary);
  }

  private async dispatch(plan: ActionPlan, claimed: ToolExecution) {
    const timeout = new AbortController();
    const signal = AbortSignal.any([plan.signal, this.stop.signal, timeout.signal]);
    const executionTimeout = plan.grant.toolId.startsWith("mcp.")
      ? mcpTimeout
      : plan.grant.toolId.startsWith("program.")
        ? PROGRAM_LIMITS.maxTimeoutMs + 5_000
        : 5_000;
    const deadline = Math.min(Date.now() + executionTimeout, plan.deadlineAtMs);
    const timer = setTimeout(() => timeout.abort(), Math.max(0, deadline - Date.now()));
    let stop!: () => void;
    const interrupted = new Promise<null>(resolve => { stop = () => resolve(null); });
    signal.addEventListener("abort", stop, { once: true });
    try {
      // Invoke synchronously after claim. Collapse adapter errors before TaskTracker can log them.
      const invoke = async () => {
        try { return await plan.execute(signal, claimed.executionId); } catch { return null; }
      };
      const task = this.tracker.track("action", invoke());
      const result = await Promise.race([task, interrupted]);
      if (signal.aborted || Date.now() >= deadline) return move(this.db, claimed, "unknown", "result_unverified");
      if (result === null) {
        return claimed.effects.every(effect => effect === "read")
          ? move(this.db, claimed, "failed", "read_failed") : move(this.db, claimed, "unknown", "result_unverified");
      }
      if (typeof result !== "string") {
        return move(this.db, claimed, result.status, result.reason ?? claimed.reason, result.summary.slice(0, resultLimit));
      }
      return move(this.db, claimed, "succeeded", claimed.reason, result.slice(0, resultLimit));
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }
}
