import { randomBytes } from "node:crypto";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";
import {
  PROGRAM_LIMITS,
  type CreateProgramInput,
  type ProgramDto,
  type ProgramLaunchMode,
  type SessionProgramChoice,
  type SessionProgramEntry,
  type SessionProgramReason,
  type SessionProgramsResponse,
  type UpdateProgramInput,
  type UpdateSessionProgramsInput,
} from "@parallax/shared";
import { runImmediateTransaction, type SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { externalActionsOptIn } from "../tools/policy-store.ts";
import { validateWorkspaceRoot } from "../workspace/paths.ts";

interface ProgramRow {
  readonly id: string;
  readonly name: string;
  readonly executable_path: string;
  readonly working_dir: string;
  readonly args_json: string;
  readonly mode: ProgramLaunchMode;
  readonly timeout_ms: number;
  readonly enabled: number;
  readonly trusted: number;
  readonly version: number;
  readonly security_version: number;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

interface SessionProgramGrantRow {
  readonly program_id: string;
  readonly choice: "enabled" | "disabled";
}

export interface ProgramStoreOptions {
  readonly appDataDir?: string;
}

export interface AuthorizedProgramSnapshot {
  readonly id: string;
  readonly name: string;
  readonly executablePath: string;
  readonly workingDir: string;
  readonly args: readonly string[];
  readonly mode: ProgramLaunchMode;
  readonly timeoutMs: number;
  readonly securityVersion: number;
}

function parseArgsJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((v) => typeof v === "string")) {
      return parsed;
    }
  } catch {
    // Fallback to empty array on corrupt row
  }
  return [];
}

function checkExecutableExists(executablePath: string): boolean {
  try {
    const real = realpathSync(executablePath);
    const st = statSync(real);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") {
      accessSync(real, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function checkWorkingDirExists(workingDir: string): boolean {
  try {
    const st = statSync(workingDir);
    return st.isDirectory();
  } catch {
    return false;
  }
}

export function validateExecutablePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > PROGRAM_LIMITS.maxPathLength) {
    throw new AppError(400, "PROGRAM_PATH_INVALID", "请输入有效的本机可执行程序绝对路径。");
  }
  if (/[\0\r\n]/.test(trimmed)) {
    throw new AppError(400, "PROGRAM_PATH_INVALID", "程序路径包含非法控制字符。");
  }
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
    throw new AppError(400, "PROGRAM_PATH_DENIED", "不支持网络共享路径作为可执行程序。");
  }
  if (!isAbsolute(trimmed)) {
    throw new AppError(400, "PROGRAM_PATH_INVALID", "可执行程序必须填写本机绝对路径。");
  }
  let real: string;
  try {
    real = realpathSync(normalize(trimmed));
  } catch {
    throw new AppError(400, "PROGRAM_EXECUTABLE_NOT_FOUND", "本机上找不到指定的可执行程序文件。");
  }
  let st;
  try {
    st = statSync(real);
  } catch {
    throw new AppError(400, "PROGRAM_EXECUTABLE_NOT_FOUND", "无法读取指定可执行程序信息。");
  }
  if (!st.isFile()) {
    throw new AppError(400, "PROGRAM_NOT_FILE", "可执行程序路径必须指向具体文件，不能指向目录。");
  }
  if (process.platform !== "win32") {
    try {
      accessSync(real, constants.X_OK);
    } catch {
      throw new AppError(400, "PROGRAM_NOT_EXECUTABLE", "指定文件缺少可执行权限。");
    }
  }
  return normalize(trimmed);
}

export async function validateProgramWorkingDir(
  rawPath: string,
  options?: ProgramStoreOptions,
): Promise<string> {
  const validated = await validateWorkspaceRoot(
    rawPath,
    options?.appDataDir ? `${options.appDataDir}/parallax.db` : undefined,
  );
  return validated.rootPath;
}

function rowToDto(row: ProgramRow): ProgramDto {
  const args = parseArgsJson(row.args_json);
  const exists =
    checkExecutableExists(row.executable_path) &&
    checkWorkingDirExists(row.working_dir);
  return {
    id: row.id,
    name: row.name,
    executablePath: row.executable_path,
    workingDir: row.working_dir,
    args,
    mode: row.mode,
    timeoutMs: row.timeout_ms,
    enabled: row.enabled === 1,
    trusted: row.trusted === 1,
    exists,
    version: row.version,
    securityVersion: row.security_version,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

export function listPrograms(db: SqliteDb): ProgramDto[] {
  const rows = db
    .prepare<[], ProgramRow>(
      "SELECT * FROM registered_programs ORDER BY created_at_ms ASC, id ASC",
    )
    .all();
  return rows.map(rowToDto);
}

export function getProgram(db: SqliteDb, id: string): ProgramDto {
  const row = db
    .prepare<[string], ProgramRow>("SELECT * FROM registered_programs WHERE id = ?")
    .get(id);
  if (!row) {
    throw new AppError(404, "PROGRAM_NOT_FOUND", "指定的程序配置不存在。");
  }
  return rowToDto(row);
}

export async function createProgram(
  db: SqliteDb,
  input: CreateProgramInput,
  options?: ProgramStoreOptions,
): Promise<ProgramDto> {
  const executablePath = validateExecutablePath(input.executablePath);
  const workingDir = await validateProgramWorkingDir(input.workingDir, options);
  const args = input.args ?? [];
  const mode: ProgramLaunchMode = input.mode ?? "managed";
  const timeoutMs = input.timeoutMs ?? PROGRAM_LIMITS.defaultTimeoutMs;
  const enabled = input.enabled ?? true;
  const now = Date.now();
  const id = `prog_${randomBytes(12).toString("hex")}`;

  const row = runImmediateTransaction(db, (conn) => {
    const countRow = conn
      .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM registered_programs")
      .get();
    if ((countRow?.c ?? 0) >= PROGRAM_LIMITS.maxPrograms) {
      throw new AppError(
        409,
        "PROGRAM_LIMIT",
        `最多只能登记 ${String(PROGRAM_LIMITS.maxPrograms)} 个指定程序。`,
      );
    }
    conn
      .prepare(
        `INSERT INTO registered_programs (
          id, name, executable_path, working_dir, args_json, mode, timeout_ms,
          enabled, trusted, version, security_version, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 1, ?, ?)`,
      )
      .run(
        id,
        input.name.trim(),
        executablePath,
        workingDir,
        JSON.stringify(args),
        mode,
        timeoutMs,
        enabled ? 1 : 0,
        now,
        now,
      );
    return conn
      .prepare<[string], ProgramRow>("SELECT * FROM registered_programs WHERE id = ?")
      .get(id)!;
  });

  return rowToDto(row);
}

export async function updateProgram(
  db: SqliteDb,
  id: string,
  input: UpdateProgramInput,
  options?: ProgramStoreOptions,
): Promise<{ readonly program: ProgramDto; readonly policyChanged: boolean }> {
  const nextExec =
    input.executablePath !== undefined
      ? validateExecutablePath(input.executablePath)
      : undefined;
  const nextCwd =
    input.workingDir !== undefined
      ? await validateProgramWorkingDir(input.workingDir, options)
      : undefined;

  const result = runImmediateTransaction(db, (conn) => {
    const current = conn
      .prepare<[string], ProgramRow>("SELECT * FROM registered_programs WHERE id = ?")
      .get(id);
    if (!current) {
      throw new AppError(404, "PROGRAM_NOT_FOUND", "指定的程序配置不存在。");
    }
    if (current.version !== input.expectedVersion) {
      throw new AppError(
        412,
        "PROGRAM_VERSION_CONFLICT",
        "程序配置已在其他位置更新，请先刷新最新状态。",
      );
    }

    const name = input.name !== undefined ? input.name.trim() : current.name;
    const executablePath = nextExec ?? current.executable_path;
    const workingDir = nextCwd ?? current.working_dir;
    const argsJson =
      input.args !== undefined ? JSON.stringify(input.args) : current.args_json;
    const mode = input.mode ?? current.mode;
    const timeoutMs = input.timeoutMs ?? current.timeout_ms;
    const enabled =
      input.enabled !== undefined ? (input.enabled ? 1 : 0) : current.enabled;

    const securityFieldsChanged =
      executablePath !== current.executable_path ||
      workingDir !== current.working_dir ||
      argsJson !== current.args_json ||
      mode !== current.mode ||
      timeoutMs !== current.timeout_ms;

    // Any change to executable, workingDir, args, mode, or timeout resets trust immediately.
    const trusted = securityFieldsChanged ? 0 : current.trusted;
    const policyChanged = securityFieldsChanged || enabled !== current.enabled;
    const nextVersion = current.version + 1;
    const nextSecurityVersion = policyChanged
      ? current.security_version + 1
      : current.security_version;
    const now = Date.now();

    conn
      .prepare(
        `UPDATE registered_programs
         SET name = ?, executable_path = ?, working_dir = ?, args_json = ?,
             mode = ?, timeout_ms = ?, enabled = ?, trusted = ?,
             version = ?, security_version = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        name,
        executablePath,
        workingDir,
        argsJson,
        mode,
        timeoutMs,
        enabled,
        trusted,
        nextVersion,
        nextSecurityVersion,
        now,
        id,
      );

    const updated = conn
      .prepare<[string], ProgramRow>("SELECT * FROM registered_programs WHERE id = ?")
      .get(id)!;
    return { updated, policyChanged };
  });

  return {
    program: rowToDto(result.updated),
    policyChanged: result.policyChanged,
  };
}

export async function setProgramTrust(
  db: SqliteDb,
  id: string,
  trusted: boolean,
  expectedVersion: number,
  options?: ProgramStoreOptions,
): Promise<ProgramDto> {
  if (trusted) {
    const pre = db
      .prepare<[string], ProgramRow>("SELECT * FROM registered_programs WHERE id = ?")
      .get(id);
    if (!pre) {
      throw new AppError(404, "PROGRAM_NOT_FOUND", "指定的程序配置不存在。");
    }
    validateExecutablePath(pre.executable_path);
    await validateProgramWorkingDir(pre.working_dir, options);
  }
  const row = runImmediateTransaction(db, (conn) => {
    const current = conn
      .prepare<[string], ProgramRow>("SELECT * FROM registered_programs WHERE id = ?")
      .get(id);
    if (!current) {
      throw new AppError(404, "PROGRAM_NOT_FOUND", "指定的程序配置不存在。");
    }
    if (current.version !== expectedVersion) {
      throw new AppError(
        412,
        "PROGRAM_VERSION_CONFLICT",
        "程序配置已在其他位置更新，请先刷新最新状态。",
      );
    }
    const now = Date.now();
    conn
      .prepare(
        `UPDATE registered_programs
         SET trusted = ?, version = ?, security_version = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        trusted ? 1 : 0,
        current.version + 1,
        current.security_version + 1,
        now,
        id,
      );
    return conn
      .prepare<[string], ProgramRow>("SELECT * FROM registered_programs WHERE id = ?")
      .get(id)!;
  });

  return rowToDto(row);
}

export function deleteProgram(db: SqliteDb, id: string): void {
  runImmediateTransaction(db, (conn) => {
    const res = conn
      .prepare("DELETE FROM registered_programs WHERE id = ?")
      .run(id);
    if (res.changes === 0) {
      throw new AppError(404, "PROGRAM_NOT_FOUND", "指定的程序配置不存在。");
    }
  });
}

function resolveSessionProgramState(
  row: ProgramRow,
  grant: SessionProgramGrantRow | undefined,
  forkOptIn: boolean,
): {
  readonly choice: SessionProgramChoice;
  readonly effective: boolean;
  readonly reason: SessionProgramReason | null;
} {
  const choice: SessionProgramChoice = grant?.choice ?? "inherit";
  if (row.enabled !== 1) {
    return { choice, effective: false, reason: "global_disabled" };
  }
  if (row.trusted !== 1) {
    return { choice, effective: false, reason: "untrusted" };
  }
  if (choice === "disabled") {
    return { choice, effective: false, reason: "session_disabled" };
  }
  if (choice === "enabled") {
    return { choice, effective: true, reason: null };
  }
  // choice === "inherit": forked sessions default off!
  if (forkOptIn) {
    return { choice, effective: false, reason: "fork_default_off" };
  }
  return { choice, effective: true, reason: null };
}

export function getSessionPrograms(
  db: SqliteDb,
  sessionId: string,
): SessionProgramsResponse {
  const { forkOptIn, version, rows, grantMap } = db.transaction(() => {
    const sess = db
      .prepare<[string], { version: number }>(
        "SELECT version FROM sessions WHERE id = ?",
      )
      .get(sessionId);
    if (!sess) {
      throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
    }
    const forkOptIn = externalActionsOptIn(db, sessionId);
    const rows = db
      .prepare<[], ProgramRow>(
        "SELECT * FROM registered_programs ORDER BY created_at_ms ASC, id ASC",
      )
      .all();
    const grants = db
      .prepare<[string], SessionProgramGrantRow>(
        "SELECT program_id, choice FROM session_program_grants WHERE session_id = ?",
      )
      .all(sessionId);
    const grantMap = new Map(grants.map((g) => [g.program_id, g]));
    return { forkOptIn, version: sess.version, rows, grantMap };
  })();

  const programs: SessionProgramEntry[] = rows.map((row) => {
    const args = parseArgsJson(row.args_json);
    const exists =
      checkExecutableExists(row.executable_path) &&
      checkWorkingDirExists(row.working_dir);
    const state = resolveSessionProgramState(row, grantMap.get(row.id), forkOptIn);
    return {
      programId: row.id,
      name: row.name,
      mode: row.mode,
      argsCount: args.length,
      timeoutMs: row.timeout_ms,
      globalEnabled: row.enabled === 1,
      trusted: row.trusted === 1,
      exists,
      choice: state.choice,
      effective: state.effective,
      reason: state.reason,
    };
  });

  return {
    sessionId,
    version,
    forkOptIn,
    programs,
    serverNowMs: Date.now(),
  };
}

export function updateSessionPrograms(
  db: SqliteDb,
  sessionId: string,
  input: UpdateSessionProgramsInput,
): SessionProgramsResponse {
  runImmediateTransaction(db, (conn) => {
    const sess = conn
      .prepare<[string], { version: number }>(
        "SELECT version FROM sessions WHERE id = ?",
      )
      .get(sessionId);
    if (!sess) {
      throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
    }
    if (sess.version !== input.expectedVersion) {
      throw new AppError(
        412,
        "PROGRAM_POLICY_CONFLICT",
        "本会话程序授权已在其他位置更新，请刷新后重试。",
      );
    }

    const now = Date.now();
    const existsStmt = conn.prepare<[string], { id: string }>(
      "SELECT id FROM registered_programs WHERE id = ?",
    );
    const deleteStmt = conn.prepare(
      "DELETE FROM session_program_grants WHERE session_id = ? AND program_id = ?",
    );
    const upsertStmt = conn.prepare(
      `INSERT INTO session_program_grants (session_id, program_id, choice, updated_at_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id, program_id) DO UPDATE SET
         choice = excluded.choice,
         updated_at_ms = excluded.updated_at_ms`,
    );

    for (const change of input.changes) {
      if (!existsStmt.get(change.programId)) {
        throw new AppError(404, "PROGRAM_NOT_FOUND", "指定的程序配置不存在。");
      }
      if (change.choice === "inherit") {
        deleteStmt.run(sessionId, change.programId);
      } else {
        upsertStmt.run(sessionId, change.programId, change.choice, now);
      }
    }

    conn
      .prepare("UPDATE sessions SET version = version + 1, updated_at_ms = ? WHERE id = ?")
      .run(now, sessionId);
  });

  return getSessionPrograms(db, sessionId);
}

/**
 * Returns the live authorized programs for a session.
 * Pure RP sessions (`assistant_profile = 'rp'`) are strictly isolated and
 * always receive an empty list.
 */
export function resolveSessionAuthorizedPrograms(
  db: SqliteDb,
  sessionId: string,
): AuthorizedProgramSnapshot[] {
  const session = db
    .prepare<[string], { assistant_profile: string }>(
      "SELECT assistant_profile FROM sessions WHERE id = ?",
    )
    .get(sessionId);
  if (!session || session.assistant_profile === "rp") {
    return [];
  }

  const forkOptIn = externalActionsOptIn(db, sessionId);
  const rows = db
    .prepare<[], ProgramRow>(
      "SELECT * FROM registered_programs WHERE enabled = 1 AND trusted = 1 ORDER BY created_at_ms ASC, id ASC",
    )
    .all();
  if (rows.length === 0) return [];

  const grants = db
    .prepare<[string], SessionProgramGrantRow>(
      "SELECT program_id, choice FROM session_program_grants WHERE session_id = ?",
    )
    .all(sessionId);
  const grantMap = new Map(grants.map((g) => [g.program_id, g]));

  const authorized: AuthorizedProgramSnapshot[] = [];
  for (const row of rows) {
    const state = resolveSessionProgramState(row, grantMap.get(row.id), forkOptIn);
    if (!state.effective) continue;
    if (
      !checkExecutableExists(row.executable_path) ||
      !checkWorkingDirExists(row.working_dir)
    ) {
      continue;
    }
    authorized.push({
      id: row.id,
      name: row.name,
      executablePath: row.executable_path,
      workingDir: row.working_dir,
      args: parseArgsJson(row.args_json),
      mode: row.mode,
      timeoutMs: row.timeout_ms,
      securityVersion: row.security_version,
    });
  }
  return authorized;
}
