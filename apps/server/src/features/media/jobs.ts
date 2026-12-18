import { ImagePanelSchema, type ImageJob, type ImageJobInput, type ToolExecution } from "@parallax/shared";
import * as v from "valibot";
import { runImmediateTransaction, type SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import type { TaskTracker } from "../../lib/task-tracker.ts";
import { boundProviderSecretMatcher, type ProviderServiceDeps } from "../providers/service.ts";
import { generateImage, base64Image } from "../runtime/pi-images.ts";
import { ACTIVE_PATH_CTE } from "../sessions/branches.ts";
import { imageNotFound } from "../sessions/attachments.ts";
import type { ActionPlan, ExecutionService } from "../tools/executions.ts";
import type { ActionGrant } from "../tools/policy.ts";
import { imageConflict, imageDestination, imageGrant, manualImageId, settings, unsupported } from "./policy.ts";
import type { ImageStore } from "./store.ts";

type Context = Pick<ActionPlan, "signal" | "emit" | "deadlineAtMs" | "canProceed" | "callId" | "turnId">;
type Pending = {
  row: ToolExecution;
  prompt: string;
  referenceId?: string;
  targetVersion: string;
  controller: AbortController;
  done: Promise<Terminal>;
  resolve: (status: Terminal) => void;
};
export type ImageWaitOutcome =
  | { readonly status: "succeeded"; readonly assetId: string; readonly width: number; readonly height: number }
  | { readonly status: "failed" | "cancelled" | "unknown" | "pending" };
const DEFAULT_INLINE_WAIT_MS = 60_000;
const visible = `${ACTIVE_PATH_CTE} SELECT j.execution_id executionId, COALESCE(j.reply_id,j.source_id) nodeId,
  j.origin,j.status,j.created_at_ms createdAtMs,a.id,a.mime,a.width,a.height,a.bytes
  FROM image_jobs j LEFT JOIN image_assets a ON a.id=j.asset_id
  WHERE j.session_id=? AND COALESCE(j.reply_id,j.source_id) IN (SELECT id FROM path)
  AND EXISTS (SELECT 1 FROM path WHERE parent IS NULL)`;

export function hasImageJobs(db: SqliteDb, sessionId: string) {
  return !!db.prepare(visible + " LIMIT 1").get(sessionId, sessionId, sessionId);
}

export function invalidateEditedImageJobsInTx(db: SqliteDb, sessionId: string, nodeId: string): void {
  db.prepare(`DELETE FROM image_jobs WHERE session_id=? AND (source_id=? OR reply_id=? OR reply_id IN
    (SELECT id FROM message_nodes WHERE session_id=? AND parent_id=? AND role='assistant'))`)
    .run(sessionId, nodeId, nodeId, sessionId, nodeId);
}

function record(db: SqliteDb, session: string, node: string, executionId: string, origin: ImageJob["origin"]) {
  const result = db.prepare(`INSERT INTO image_jobs(execution_id,session_id,source_id,origin,status,created_at_ms)
    SELECT ?,session_id,id,?,?,? FROM message_nodes WHERE session_id=? AND id=?`)
    .run(executionId, origin, origin === "mcp" ? "running" : "queued", Date.now(), session, node);
  if (!result.changes) throw imageNotFound();
}

const summaries = {
  failed: "图片生成失败，请核对服务配置和输入。", cancelled: "已取消，未向图片服务发送请求。",
  unknown: "无法确认图片服务是否完成或扣费，请先核对服务记录。", succeeded: "图片已保存到本机。",
};
type Terminal = keyof typeof summaries;

export function createImageJobs(
  deps: ProviderServiceDeps,
  images: ImageStore,
  executions: ExecutionService,
  tracker: TaskTracker,
  inlineWaitMs = DEFAULT_INLINE_WAIT_MS,
) {
  const { db } = deps;
  const pending = new Map<string, Pending>();
  let running = false;
  let closing = false;
  // Never replay a request on startup, even if a crash interrupted local publication.
  db.prepare(`UPDATE image_jobs SET status=CASE WHEN status='queued' THEN 'cancelled' ELSE 'unknown' END
    WHERE status IN ('queued','running')`).run();

  function list(sessionId: string) {
    const rows = db.prepare(visible + " ORDER BY j.created_at_ms DESC,j.execution_id DESC LIMIT 100")
      .all(sessionId, sessionId, sessionId) as (ImageJob & { id: string | null; mime: string; width: number; height: number; bytes: number })[];
    const items = rows.map(({ id, mime, width, height, bytes, ...job }) =>
      id ? { ...job, image: { kind: "image", id, mime, width, height, bytes } } : job);
    return v.parse(ImagePanelSchema, { ...settings(db, sessionId), items });
  }

  function finish(item: Pending, status: Terminal) {
    const { executionId } = item.row;
    if (!pending.delete(executionId)) return;
    let resolved: Terminal = status;
    runImmediateTransaction(db, conn => {
      const existing = conn.prepare("SELECT status FROM image_jobs WHERE execution_id=?").pluck().get(executionId);
      const actual = existing === "succeeded" ? "succeeded" : status;
      resolved = actual;
      conn.prepare("UPDATE image_jobs SET status=? WHERE execution_id=?").run(actual, executionId);
      executions.finishImage(item.row, actual, summaries[actual]);
    });
    item.resolve(resolved);
  }

  function readOutcome(executionId: string): ImageWaitOutcome {
    const row = db.prepare(`SELECT j.status, a.id AS assetId, a.width, a.height
      FROM image_jobs j LEFT JOIN image_assets a ON a.id=j.asset_id
      WHERE j.execution_id=?`).get(executionId) as
      { status: ImageJob["status"]; assetId: string | null; width: number | null; height: number | null } | undefined;
    if (!row) return { status: "cancelled" };
    if (row.status === "succeeded" && row.assetId) {
      return { status: "succeeded", assetId: row.assetId, width: row.width ?? 0, height: row.height ?? 0 };
    }
    if (row.status === "queued" || row.status === "running") {
      return { status: "pending" };
    }
    return { status: row.status === "succeeded" ? "failed" : row.status };
  }

  async function wait(executionId: string, signal: AbortSignal): Promise<ImageWaitOutcome> {
    const item = pending.get(executionId);
    if (!item) return readOutcome(executionId);
    if (inlineWaitMs <= 0 || signal.aborted) return { status: "pending" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const settled = await Promise.race<boolean>([
        item.done.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), inlineWaitMs);
          onAbort = () => resolve(false);
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      return settled ? readOutcome(executionId) : { status: "pending" };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  async function run(item: Pending): Promise<Terminal> {
    const { row, targetVersion, referenceId, prompt } = item;
    const { sessionId, executionId } = row;
    const signal = AbortSignal.any([item.controller.signal, AbortSignal.timeout(120_000)]);
    let sent = false;
    try {
      const reference = referenceId ? await images.read(sessionId, referenceId) : undefined;
      const slot = imageDestination(db);
      if (closing || signal.aborted || !slot || settings(db, sessionId).targetVersion !== targetVersion) return "cancelled";
      if (!db.prepare(visible + " AND j.execution_id=?").get(sessionId, sessionId, sessionId, executionId)) return "cancelled";
      const changed = db.prepare("UPDATE image_jobs SET status='running' WHERE execution_id=? AND status='queued'").run(executionId);
      if (!changed.changes) return "cancelled";
      sent = true;
      const data = await generateImage(deps, slot, prompt, executionId, signal, reference);
      await images.output(executionId, data.bytes, data.mime, signal);
      return "succeeded";
    } catch (err) {
      if (!sent) return "cancelled";
      if (signal.aborted || !(err instanceof AppError)) return "unknown";
      return "failed";
    }
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      for (const item of pending.values()) {
        if (closing) finish(item, "cancelled");
        else finish(item, await run(item));
      }
    } finally { running = false; }
  }

  async function start(grant: ActionGrant, context: Context, text: string, referenceId?: string) {
    const { sessionId, leaf } = grant;
    const config = settings(db, sessionId);
    if (!leaf || !config.target) throw unsupported();
    if (referenceId) images.assertVisible(sessionId, referenceId);
    const prompt = [text, config.style].filter(Boolean).join("\n");
    if (boundProviderSecretMatcher(db)(prompt)) throw new AppError(400, "IMAGE_PROMPT_INVALID", "请从图片描述中移除凭据。");
    const manual = grant.toolId === manualImageId;
    const row = await executions.startImage({
      ...context, grant, inspect: () => ({
        trusted: true, effects: ["external", "billable"], permitted: !closing && pending.size < 8,
        args: { prompt, referenceId }, destination: config.targetVersion, revision: grant.version,
        target: config.target + " · 生成 1 张图片 · " + (referenceId ? "含参考图，" : "") + prompt.length + " 字描述",
      }),
    }, claimed => {
      record(db, sessionId, leaf, claimed.executionId, manual ? "manual" : "model");
      let resolve!: (status: Terminal) => void;
      const done = new Promise<Terminal>((r) => { resolve = r; });
      pending.set(claimed.executionId, { row: claimed, prompt, referenceId, targetVersion: config.targetVersion, controller: new AbortController(), done, resolve });
      if (!running) void tracker.track("image-jobs", drain());
    });
    if (!row) throw imageConflict();
    return row;
  }

  return {
    list, start, wait,
    async manual(input: ImageJobInput, signal: AbortSignal) {
      const config = settings(db, input.sessionId);
      if (!config.target) throw unsupported();
      const grant = imageGrant(db, input.sessionId, true);
      if (!grant || input.nodeId !== grant.leaf || config.targetVersion !== input.targetVersion) throw imageConflict();
      const row = await start(grant, {
        signal, callId: input.requestId, turnId: "manual_" + input.requestId, deadlineAtMs: Date.now() + 30_000,
        canProceed: () => !signal.aborted, emit: () => undefined,
      }, input.prompt, input.referenceId);
      return { executionId: row.executionId };
    },
    cancel(sessionId: string, executionId: string) {
      if (!db.prepare(visible + " AND j.execution_id=?").get(sessionId, sessionId, sessionId, executionId)) throw imageNotFound();
      const item = pending.get(executionId);
      if (!item) throw imageConflict();
      const status = db.prepare("SELECT status FROM image_jobs WHERE execution_id=?").pluck().get(executionId);
      item.controller.abort();
      finish(item, status === "queued" ? "cancelled" : "unknown");
      return list(sessionId);
    },
    bindReply(sessionId: string, turnId: string, nodeId: string) {
      db.prepare(`UPDATE image_jobs SET reply_id=? WHERE session_id=? AND reply_id IS NULL AND origin<>'manual'
        AND execution_id IN (SELECT execution_id FROM tool_executions WHERE turn_id=? AND session_id=?)
        AND source_id=(SELECT parent_id FROM message_nodes WHERE id=? AND session_id=? AND role='assistant')`)
        .run(nodeId, sessionId, turnId, sessionId, nodeId, sessionId);
    },
    async mcp(sessionId: string, leaf: string, executionId: string, data: string, mime: string, signal: AbortSignal) {
      record(db, sessionId, leaf, executionId, "mcp");
      try {
        await images.output(executionId, base64Image(data), mime, signal);
        return true;
      } catch {
        db.prepare("UPDATE image_jobs SET status='failed' WHERE execution_id=?").run(executionId);
        return false;
      }
    },
    shutdown() {
      closing = true;
      for (const item of pending.values()) item.controller.abort();
    },
  };
}

export type ImageJobs = ReturnType<typeof createImageJobs>;
