import {
  WORKSPACE_LIMITS,
  type CreateWorkspaceInput,
  type SessionWorkspaceChoice,
  type SessionWorkspaceEntry,
  type SessionWorkspaceReason,
  type SessionWorkspacesResponse,
  type UpdateSessionWorkspacesInput,
  type UpdateWorkspaceInput,
  type ValidateWorkspacePathResponse,
  type WorkspaceDto,
  type WorkspacePreviewResponse,
} from "@parallax/shared";
import { runImmediateTransaction, type SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { createId } from "../../lib/ids.ts";
import { externalActionsOptIn } from "../tools/policy-store.ts";
import {
  listContainedDirectory,
  validateWorkspaceRoot,
  workspaceRootExists,
} from "./paths.ts";

interface WorkspaceRow {
  readonly id: string;
  readonly alias: string;
  readonly root_path: string;
  readonly canonical_key: string;
  readonly enabled: number;
  readonly allow_write: number;
  readonly version: number;
  readonly security_version: number;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

interface SessionGrantRow {
  readonly workspace_id: string;
  readonly choice: SessionWorkspaceChoice;
  readonly write_choice: SessionWorkspaceChoice;
  readonly version: number;
}

export interface AuthorizedWorkspaceSnapshot {
  readonly workspaceId: string;
  readonly alias: string;
  readonly rootPath: string;
  readonly canonicalKey: string;
  readonly allowWrite: boolean;
  readonly securityVersion: number;
  readonly grantVersion: string;
}

function toDto(row: WorkspaceRow, exists: boolean): WorkspaceDto {
  return {
    id: row.id,
    alias: row.alias,
    rootPath: row.root_path,
    enabled: row.enabled === 1,
    allowWrite: row.allow_write === 1,
    exists,
    version: row.version,
    securityVersion: row.security_version,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

async function probeDto(row: WorkspaceRow): Promise<WorkspaceDto> {
  return toDto(row, await workspaceRootExists(row.root_path, row.canonical_key));
}

function requireWorkspaceRow(
  db: SqliteDb,
  id: string,
  expectedVersion?: number,
): WorkspaceRow {
  const row = db
    .prepare<[string], WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?")
    .get(id);
  if (!row) {
    throw new AppError(404, "WORKSPACE_NOT_FOUND", "工作区不存在或已移除。");
  }
  if (expectedVersion !== undefined && row.version !== expectedVersion) {
    throw new AppError(
      412,
      "WORKSPACE_VERSION_CONFLICT",
      "工作区配置已在别处更新，请刷新后再保存。",
    );
  }
  return row;
}

function assertSessionExists(db: SqliteDb, sessionId: string): void {
  const ok = db
    .prepare<[string], { ok: number }>("SELECT 1 AS ok FROM sessions WHERE id = ?")
    .get(sessionId);
  if (!ok) {
    throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
  }
}

export async function validateWorkspacePathOnHost(
  rawPath: string,
  protectedDbPath?: string,
): Promise<ValidateWorkspacePathResponse> {
  const checked = await validateWorkspaceRoot(rawPath, protectedDbPath);
  return {
    valid: true,
    normalizedPath: checked.rootPath,
    suggestedAlias: checked.suggestedAlias,
    entryCountPreview: checked.entryCountPreview,
    truncated: checked.truncated,
    serverNowMs: Date.now(),
  };
}

export async function listWorkspaces(db: SqliteDb): Promise<WorkspaceDto[]> {
  const rows = db
    .prepare<[], WorkspaceRow>("SELECT * FROM workspaces ORDER BY id ASC")
    .all();
  return Promise.all(rows.map(probeDto));
}

export async function createWorkspace(
  db: SqliteDb,
  input: CreateWorkspaceInput,
  protectedDbPath: string | undefined,
  onCommitted: () => void,
): Promise<WorkspaceDto> {
  const checked = await validateWorkspaceRoot(input.path, protectedDbPath);
  const now = Date.now();
  const id = createId("ws");
  const enabledInt = input.enabled ? 1 : 0;
  const allowWriteInt = input.allowWrite ? 1 : 0;

  const row = runImmediateTransaction(db, (conn) => {
    const total = Number(
      conn.prepare("SELECT count(*) FROM workspaces").pluck().get() ?? 0,
    );
    if (total >= WORKSPACE_LIMITS.maxWorkspaces) {
      throw new AppError(
        409,
        "WORKSPACE_LIMIT",
        `已达到工作区登记上限（最多 ${String(WORKSPACE_LIMITS.maxWorkspaces)} 个）。`,
      );
    }
    const dup = conn
      .prepare<[string], { id: string }>(
        "SELECT id FROM workspaces WHERE canonical_key = ?",
      )
      .get(checked.canonicalKey);
    if (dup) {
      throw new AppError(
        409,
        "WORKSPACE_DUPLICATE_PATH",
        "该目录已登记为授权工作区，无需重复添加。",
      );
    }
    return conn
      .prepare<[string, string, string, string, number, number, number, number], WorkspaceRow>(
        `INSERT INTO workspaces
          (id, alias, root_path, canonical_key, enabled, allow_write, version, security_version, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
         RETURNING *`,
      )
      .get(id, input.alias, checked.rootPath, checked.canonicalKey, enabledInt, allowWriteInt, now, now);
  });

  onCommitted();
  return probeDto(row!);
}

export async function updateWorkspace(
  db: SqliteDb,
  id: string,
  input: UpdateWorkspaceInput,
  protectedDbPath: string | undefined,
  onCommitted: () => void,
): Promise<WorkspaceDto> {
  const before = requireWorkspaceRow(db, id, input.expectedVersion);
  const validatedPath =
    input.path !== undefined
      ? await validateWorkspaceRoot(input.path, protectedDbPath)
      : null;

  const nextAlias = input.alias ?? before.alias;
  const nextRootPath = validatedPath ? validatedPath.rootPath : before.root_path;
  const nextCanonicalKey = validatedPath
    ? validatedPath.canonicalKey
    : before.canonical_key;
  const nextEnabled =
    input.enabled !== undefined ? (input.enabled ? 1 : 0) : before.enabled;
  const nextAllowWrite =
    input.allowWrite !== undefined ? (input.allowWrite ? 1 : 0) : before.allow_write;
  const pathChanged = nextCanonicalKey !== before.canonical_key;
  const enabledChanged = nextEnabled !== before.enabled;
  const allowWriteChanged = nextAllowWrite !== before.allow_write;
  const nextVersion = input.expectedVersion + 1;
  const nextSecurityVersion =
    pathChanged || enabledChanged || allowWriteChanged ? nextVersion : before.security_version;
  const now = Date.now();

  const row = runImmediateTransaction(db, (conn) => {
    requireWorkspaceRow(conn, id, input.expectedVersion);
    if (pathChanged) {
      const dup = conn
        .prepare<[string, string], { id: string }>(
          "SELECT id FROM workspaces WHERE canonical_key = ? AND id != ?",
        )
        .get(nextCanonicalKey, id);
      if (dup) {
        throw new AppError(
          409,
          "WORKSPACE_DUPLICATE_PATH",
          "目标目录已被其他工作区登记。",
        );
      }
    }
    return conn
      .prepare<
        [string, string, string, number, number, number, number, number, string, number],
        WorkspaceRow
      >(
        `UPDATE workspaces
         SET alias = ?, root_path = ?, canonical_key = ?, enabled = ?, allow_write = ?,
             version = ?, security_version = ?, updated_at_ms = ?
         WHERE id = ? AND version = ?
         RETURNING *`,
      )
      .get(
        nextAlias,
        nextRootPath,
        nextCanonicalKey,
        nextEnabled,
        nextAllowWrite,
        nextVersion,
        nextSecurityVersion,
        now,
        id,
        input.expectedVersion,
      );
  });

  if (!row) {
    throw new AppError(
      412,
      "WORKSPACE_VERSION_CONFLICT",
      "工作区配置已在别处更新，请刷新后再保存。",
    );
  }
  onCommitted();
  return probeDto(row);
}

export function deleteWorkspace(db: SqliteDb, id: string): void {
  runImmediateTransaction(db, (conn) => {
    const res = conn
      .prepare("DELETE FROM workspaces WHERE id = ?")
      .run(id);
    if (res.changes === 0) {
      throw new AppError(404, "WORKSPACE_NOT_FOUND", "工作区不存在或已移除。");
    }
  });
}

export async function previewWorkspaceDirectory(
  db: SqliteDb,
  id: string,
  relativePath = "",
): Promise<WorkspacePreviewResponse> {
  const row = requireWorkspaceRow(db, id);
  const listed = await listContainedDirectory(
    row.root_path,
    row.canonical_key,
    relativePath,
    WORKSPACE_LIMITS.maxListEntries,
  );
  requireWorkspaceRow(db, id, row.version);
  return {
    workspaceId: row.id,
    alias: row.alias,
    relativePath: listed.relativePath,
    entries: listed.entries,
    truncated: listed.truncated,
    serverNowMs: Date.now(),
  };
}

function resolveSessionGrantState(
  row: WorkspaceRow,
  grant: SessionGrantRow | undefined,
  forkOptIn: boolean,
): {
  readonly choice: SessionWorkspaceChoice;
  readonly effective: boolean;
  readonly reason: SessionWorkspaceReason | null;
  readonly writeChoice: SessionWorkspaceChoice;
  readonly effectiveWrite: boolean;
  readonly writeReason: SessionWorkspaceReason | null;
} {
  const defaultOff = forkOptIn && !grant;
  const choice: SessionWorkspaceChoice =
    grant?.choice ?? (defaultOff ? "disabled" : "inherit");
  const writeChoice: SessionWorkspaceChoice =
    grant?.write_choice ?? (defaultOff ? "disabled" : "inherit");
  const resolveWrite = (readEffective: boolean, readReason: SessionWorkspaceReason | null) => {
    if (row.enabled !== 1 || row.allow_write !== 1) {
      return { effectiveWrite: false, writeReason: "global_disabled" as const };
    }
    if (!readEffective) {
      return { effectiveWrite: false, writeReason: readReason };
    }
    if (writeChoice === "disabled") {
      return {
        effectiveWrite: false,
        writeReason: defaultOff ? ("fork_default_off" as const) : ("session_disabled" as const),
      };
    }
    if (forkOptIn && writeChoice !== "enabled") {
      return { effectiveWrite: false, writeReason: "fork_default_off" as const };
    }
    return { effectiveWrite: true, writeReason: null };
  };
  if (row.enabled !== 1) {
    return { choice, effective: false, reason: "global_disabled", writeChoice, ...resolveWrite(false, "global_disabled") };
  }
  if (choice === "disabled") {
    const r = defaultOff ? "fork_default_off" : "session_disabled";
    return { choice, effective: false, reason: r, writeChoice, ...resolveWrite(false, r) };
  }
  return { choice, effective: true, reason: null, writeChoice, ...resolveWrite(true, null) };
}

function readSessionWorkspaceVersion(db: SqliteDb, sessionId: string): number {
  const row = db
    .prepare<[string], { version: number }>(
      "SELECT coalesce(max(version), 0) AS version FROM session_workspace_grants WHERE session_id = ?",
    )
    .get(sessionId);
  return row?.version ?? 0;
}

export async function getSessionWorkspaces(
  db: SqliteDb,
  sessionId: string,
): Promise<SessionWorkspacesResponse> {
  const { forkOptIn, version, wsRows, grantMap } = db.transaction(() => {
    assertSessionExists(db, sessionId);
    const forkOptIn = externalActionsOptIn(db, sessionId);
    const version = readSessionWorkspaceVersion(db, sessionId);
    const wsRows = db
      .prepare<[], WorkspaceRow>("SELECT * FROM workspaces ORDER BY id ASC")
      .all();
    const grantRows = db
      .prepare<[string], SessionGrantRow>(
        "SELECT workspace_id, choice, write_choice, version FROM session_workspace_grants WHERE session_id = ?",
      )
      .all(sessionId);
    const grantMap = new Map(grantRows.map((g) => [g.workspace_id, g]));

    return { forkOptIn, version, wsRows, grantMap };
  })();

  const workspaces: SessionWorkspaceEntry[] = await Promise.all(wsRows.map(async (row) => {
    const state = resolveSessionGrantState(
      row,
      grantMap.get(row.id),
      forkOptIn,
    );
    return {
      workspaceId: row.id,
      alias: row.alias,
      globalEnabled: row.enabled === 1,
      globalAllowWrite: row.allow_write === 1,
      exists: await workspaceRootExists(row.root_path, row.canonical_key),
      choice: state.choice,
      effective: state.effective,
      reason: state.reason,
      writeChoice: state.writeChoice,
      effectiveWrite: state.effectiveWrite,
      writeReason: state.writeReason,
    };
  }));

  return {
    sessionId,
    version,
    forkOptIn,
    workspaces,
    serverNowMs: Date.now(),
  };
}

export function updateSessionWorkspaces(
  db: SqliteDb,
  sessionId: string,
  input: UpdateSessionWorkspacesInput,
): void {
  runImmediateTransaction(db, (conn) => {
    assertSessionExists(conn, sessionId);
    const currentVersion = readSessionWorkspaceVersion(conn, sessionId);
    if (currentVersion !== input.expectedVersion) {
      throw new AppError(
        412,
        "WORKSPACE_POLICY_CONFLICT",
        "会话工作区权限已变更，请刷新后重试。",
      );
    }
    const nextVersion = currentVersion + 1;
    const now = Date.now();
    const existingStmt = conn.prepare<[string, string], { write_choice: SessionWorkspaceChoice }>(
      "SELECT write_choice FROM session_workspace_grants WHERE session_id = ? AND workspace_id = ?",
    );
    const forkOptIn = externalActionsOptIn(conn, sessionId);
    const upsert = conn.prepare(
      `INSERT INTO session_workspace_grants (session_id, workspace_id, choice, write_choice, version, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id, workspace_id) DO UPDATE SET
         choice = excluded.choice,
         write_choice = excluded.write_choice,
         version = excluded.version,
         updated_at_ms = excluded.updated_at_ms`,
    );

    for (const change of input.changes) {
      const ws = requireWorkspaceRow(conn, change.workspaceId);
      if (change.choice === "enabled" && ws.enabled !== 1) {
        throw new AppError(
          403,
          "WORKSPACE_NOT_ALLOWED",
          "该工作区在全局设置中已停用，请先在工具设置中开启。",
        );
      }
      const prevWrite = existingStmt.get(sessionId, change.workspaceId)?.write_choice ?? (forkOptIn ? "disabled" : "inherit");
      const nextWrite: SessionWorkspaceChoice =
        change.choice === "disabled"
          ? (change.writeChoice === "enabled" ? "enabled" : "disabled")
          : (change.writeChoice ?? prevWrite);
      if (nextWrite === "enabled" && (ws.enabled !== 1 || ws.allow_write !== 1 || change.choice === "disabled")) {
        throw new AppError(
          403,
          "WORKSPACE_WRITE_NOT_ALLOWED",
          "该工作区未在全局工具设置中开启受控文本写入，或当前会话已停用该工作区。",
        );
      }
      upsert.run(sessionId, change.workspaceId, change.choice, nextWrite, nextVersion, now);
    }
  });
}

/**
 * Returns deterministically sorted authorized workspaces for a session.
 * Called inside a read snapshot before prompt compilation and re-checked
 * before tool execution or file citation reads.
 */
export function snapshotSessionWorkspaces(
  db: SqliteDb,
  sessionId: string,
): AuthorizedWorkspaceSnapshot[] {
  return db.transaction(() => {
    const exists = db
      .prepare<[string], { ok: number }>(
        "SELECT 1 AS ok FROM sessions WHERE id = ?",
      )
      .get(sessionId);
    if (!exists) return [];
    const forkOptIn = externalActionsOptIn(db, sessionId);
    const wsRows = db
      .prepare<[], WorkspaceRow>(
        "SELECT * FROM workspaces WHERE enabled = 1 ORDER BY id ASC",
      )
      .all();
    if (wsRows.length === 0) return [];
    const grantRows = db
      .prepare<[string], SessionGrantRow>(
        "SELECT workspace_id, choice, write_choice, version FROM session_workspace_grants WHERE session_id = ?",
      )
      .all(sessionId);
    const grantMap = new Map(grantRows.map((g) => [g.workspace_id, g]));

    const result: AuthorizedWorkspaceSnapshot[] = [];
    for (const row of wsRows) {
      const grant = grantMap.get(row.id);
      const state = resolveSessionGrantState(row, grant, forkOptIn);
      if (!state.effective) continue;
      result.push({
        workspaceId: row.id,
        alias: row.alias,
        rootPath: row.root_path,
        canonicalKey: row.canonical_key,
        allowWrite: state.effectiveWrite,
        securityVersion: row.security_version,
        grantVersion: `${String(row.security_version)}:${String(grant?.version ?? 0)}:${state.choice}:${state.writeChoice}:${state.effectiveWrite ? "w1" : "w0"}`,
      });
    }
    return result;
  })();
}

export function getAuthorizedWorkspaceForSession(
  db: SqliteDb,
  sessionId: string,
  workspaceId: string,
  expectedSecurityVersion?: number,
): AuthorizedWorkspaceSnapshot | null {
  const all = snapshotSessionWorkspaces(db, sessionId);
  const hit = all.find((item) => item.workspaceId === workspaceId) ?? null;
  if (!hit) return null;
  if (
    expectedSecurityVersion !== undefined &&
    hit.securityVersion !== expectedSecurityVersion
  ) {
    return null;
  }
  return hit;
}
