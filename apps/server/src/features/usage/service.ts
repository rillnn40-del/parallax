import * as v from "valibot";
import { GenerationUsageSchema } from "@parallax/shared";
import type { GenerationUsage, ReplyUsage, SessionDetailDto, UsageRange, UsageSummary, UsageTotals } from "@parallax/shared";
import type { SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import type { UsageRecord } from "../runtime/generation-usage.ts";
import { ACTIVE_PATH_CTE } from "../sessions/branches.ts";

export function recordUsage(db: SqliteDb, row: UsageRecord) {
  // A late completion cannot recreate a deleted session or replace another turn.
  db.prepare(`INSERT INTO generation_usage
    (turn_id, session_id, node_id, branch_node_id, provider_id, model_id, mode, status, source, steps,
     input, cache_read, cache_write, output, reasoning, total_tokens, estimated_tokens, created_at_ms)
    SELECT @turnId, @sessionId, @nodeId, @branchNodeId, @providerId, @modelId, @mode, @status, @source, @steps,
      @input, @cacheRead, @cacheWrite, @output, @reasoning, @totalTokens, @estimatedTokens, @createdAtMs
    FROM sessions WHERE id=@sessionId AND (@nodeId IS NULL OR EXISTS (
      SELECT 1 FROM message_nodes WHERE id=@nodeId AND session_id=@sessionId AND role='assistant'))
    ON CONFLICT(turn_id) DO NOTHING`).run(row);
}

const fields = `turn_id AS turnId, model_id AS modelId, provider_id AS providerId, mode, status, source, steps,
  input, cache_read AS cacheRead, cache_write AS cacheWrite, output, reasoning,
  total_tokens AS totalTokens, estimated_tokens AS estimatedTokens, created_at_ms AS createdAtMs`;

export function withLatestUsage(db: SqliteDb, detail: SessionDetailDto): SessionDetailDto {
  const ids = detail.ancestry.filter(n => n.role === "assistant").map(n => n.id);
  if (!ids.length) return detail;
  const rows = db.prepare<[string, string], GenerationUsage & { nodeId: string }>(`
    SELECT node_id AS nodeId, ${fields} FROM json_each(?) j
    JOIN generation_usage g ON g.seq = (
      SELECT seq FROM generation_usage WHERE session_id=? AND node_id=j.value ORDER BY seq DESC LIMIT 1
    )`).all(JSON.stringify(ids), detail.session.id);
  if (!rows.length) return detail;
  return { ...detail, latestUsage: Object.fromEntries(rows.map(({ nodeId, ...item }) => [nodeId, item])) };
}

export function replyUsage(db: SqliteDb, sessionId: string, nodeId: string, cursor: number): ReplyUsage {
  const owned = db.prepare(`${ACTIVE_PATH_CTE} SELECT 1 FROM path WHERE id=? AND role='assistant'
    AND EXISTS (SELECT 1 FROM path WHERE parent IS NULL)`).get(sessionId, sessionId, nodeId);
  if (!owned) throw new AppError(404, "MESSAGE_NODE_NOT_FOUND", "当前分支中找不到这条回复。");
  const rows = db.prepare<[string, string, number], GenerationUsage & { seq: number }>(
    `SELECT seq, ${fields} FROM generation_usage WHERE session_id=? AND node_id=? AND seq<?
     ORDER BY seq DESC LIMIT 51`,
  ).all(sessionId, nodeId, cursor);
  const nextCursor = rows.length > 50 ? rows[49]!.seq : null;
  return { items: rows.slice(0, 50).map(row => v.parse(GenerationUsageSchema, row)), nextCursor };
}

function zero(): UsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    totalTokens: 0, estimatedTokens: 0, generations: 0 };
}
const keys = Object.keys(zero()) as (keyof UsageTotals)[];
function add(to: UsageTotals, from: UsageTotals) {
  for (const key of keys) to[key] += from[key];
}

type UsageRow = UsageTotals & {
  createdAtMs: number; modelId: string; providerId: string; providerName: string | null;
  sessionId: string; title: string;
};

export function usageSummary(db: SqliteDb, range: UsageRange, now = new Date()): UsageSummary {
  const hourly = range === "today";
  const size = hourly ? 24 : range === "7d" ? 7 : 30;
  const day = (offset: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  const dates = Array.from({ length: size }, (_, i) => day(hourly ? 0 : i + 1 - size));
  const pad = (n: number) => String(n).padStart(2, "0");
  const buckets = dates.map((date, i) => ({
    ...zero(),
    label: hourly ? pad(i) + ":00" : (date.getMonth() + 1) + "/" + date.getDate(),
    current: hourly ? i === now.getHours() : i === size - 1,
    future: hourly && i > now.getHours(),
  }));
  // Use local calendar boundaries. Repeated fall-back hours share one of the 24 slots.
  const bucketOf = new Map(dates.map((date, i) => [date.getTime(), i]));
  const rows = db.prepare<[number, number], UsageRow>(`
    SELECT g.session_id AS sessionId, s.title, g.provider_id AS providerId,
      p.name AS providerName, g.model_id AS modelId, g.created_at_ms AS createdAtMs,
      input, output, cache_read AS cacheRead, cache_write AS cacheWrite, reasoning,
      total_tokens AS totalTokens, estimated_tokens AS estimatedTokens, 1 AS generations
    FROM generation_usage g JOIN sessions s ON s.id=g.session_id
    LEFT JOIN provider_profiles p ON p.id=g.provider_id
    WHERE g.created_at_ms BETWEEN ? AND ?`).iterate(dates[0]!.getTime(), now.getTime());
  const total = zero();
  const models = new Map<string, UsageSummary["models"][number]>();
  const sessions = new Map<string, UsageSummary["sessions"][number]>();
  for (const row of rows) {
    const time = new Date(row.createdAtMs);
    const index = hourly ? time.getHours() : bucketOf.get(time.setHours(0, 0, 0, 0));
    if (index === undefined) continue;
    add(buckets[index]!, row);
    add(total, row);
    const key = JSON.stringify([row.providerId, row.modelId]);
    const model = models.get(key) ?? { ...zero(), id: key, name: row.modelId,
      providerId: row.providerId, providerName: row.providerName };
    add(model, row);
    models.set(key, model);
    const session = sessions.get(row.sessionId) ?? {
      ...zero(), id: row.sessionId, name: row.title || "未命名会话", models: [] as string[],
    };
    add(session, row);
    if (!session.models.includes(row.modelId)) session.models.push(row.modelId);
    sessions.set(row.sessionId, session);
  }
  const next = hourly ? new Date(now.getTime()) : day(1);
  if (hourly) next.setMinutes(60, 0, 0);
  const speech = db.prepare<[number, number], UsageSummary["speech"]>(`
    SELECT count(*) AS jobs, COALESCE(sum(duration_ms), 0) / 1000.0 AS seconds
    FROM speech_usage WHERE created_at_ms BETWEEN ? AND ?`).get(dates[0]!.getTime(), now.getTime())!;
  return { total, speech, range, serverNowMs: now.getTime(), nextChangeMs: next.getTime(),
    buckets, models: [...models.values()], sessions: [...sessions.values()] };
}
