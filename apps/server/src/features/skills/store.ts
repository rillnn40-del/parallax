import {
  type AssistantProfile,
  SKILL_LIMITS,
  type SessionSkillDto,
  type SessionSkillsResponse,
  type SkillEffectiveReason,
  type SkillListResponse,
  type SkillSessionChoice,
  type SkillSummaryDto,
  type UpdateSessionSkillsInput,
  type UpdateSkillSettingsInput,
} from "@parallax/shared";
import { runImmediateTransaction, type SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { validateWorkspaceRoot } from "../workspace/paths.ts";
import {
  type DiscoveredSkillRecord,
  type SkillScanOutput,
  scanAllSkills,
} from "./scanner.ts";

export interface SkillStoreConfig {
  readonly db: SqliteDb;
  readonly builtinDir: string;
  readonly defaultLocalDir: string;
}

export interface SkillSettingsRecord {
  readonly extraDirs: readonly string[];
  readonly version: number;
  readonly updatedAtMs: number;
}

interface SettingsRow {
  readonly extra_dirs_json: string;
  readonly version: number;
  readonly updated_at_ms: number;
}

interface GlobalOverrideRow {
  readonly skill_id: string;
  readonly enabled: number;
}

interface SessionOverrideRow {
  readonly skill_id: string;
  readonly choice: SkillSessionChoice;
}

interface SessionProfileRow {
  readonly id: string;
  readonly assistant_profile: string;
}

export function readSkillSettings(db: SqliteDb): SkillSettingsRecord {
  const row = db
    .prepare(
      "SELECT extra_dirs_json, version, updated_at_ms FROM skill_settings WHERE id = 1",
    )
    .get() as SettingsRow | undefined;
  if (!row) {
    return { extraDirs: [], version: 1, updatedAtMs: 0 };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.extra_dirs_json);
  } catch {
    parsed = [];
  }
  const extraDirs = Array.isArray(parsed)
    ? parsed
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .slice(0, SKILL_LIMITS.maxExtraDirs)
    : [];
  return {
    extraDirs,
    version: row.version,
    updatedAtMs: row.updated_at_ms,
  };
}

export async function updateSkillSettings(
  db: SqliteDb,
  input: UpdateSkillSettingsInput,
): Promise<SkillSettingsRecord> {
  const validatedDirs: string[] = [];
  const seenKeys = new Set<string>();
  for (const rawDir of input.extraDirs) {
    let check;
    try {
      check = await validateWorkspaceRoot(rawDir);
    } catch (err) {
      const reason = err instanceof Error ? err.message : "目录无效";
      throw new AppError(
        400,
        "SKILL_DIR_INVALID",
        `附加技能目录无效：${reason}`,
      );
    }
    if (seenKeys.has(check.canonicalKey)) {
      continue;
    }
    seenKeys.add(check.canonicalKey);
    validatedDirs.push(check.rootPath);
    if (validatedDirs.length >= SKILL_LIMITS.maxExtraDirs) {
      break;
    }
  }

  const now = Date.now();
  return runImmediateTransaction(db, (conn) => {
    const existing = conn
      .prepare(
        "SELECT version FROM skill_settings WHERE id = 1",
      )
      .get() as { readonly version: number } | undefined;
    const currentVersion = existing?.version ?? 1;
    if (currentVersion !== input.expectedVersion) {
      throw new AppError(
        412,
        "CONFLICT_STALE_VERSION",
        "技能目录配置已更新，请刷新后重试。",
      );
    }
    const nextVersion = currentVersion + 1;
    const json = JSON.stringify(validatedDirs);
    if (existing) {
      conn
        .prepare(
          "UPDATE skill_settings SET extra_dirs_json = ?, version = ?, updated_at_ms = ? WHERE id = 1",
        )
        .run(json, nextVersion, now);
    } else {
      conn
        .prepare(
          "INSERT INTO skill_settings (id, extra_dirs_json, version, updated_at_ms) VALUES (1, ?, ?, ?)",
        )
        .run(json, nextVersion, now);
    }
    return {
      extraDirs: validatedDirs,
      version: nextVersion,
      updatedAtMs: now,
    };
  });
}

export function readGlobalSkillOverrides(db: SqliteDb): ReadonlyMap<string, boolean> {
  const rows = db
    .prepare("SELECT skill_id, enabled FROM skill_global_overrides")
    .all() as GlobalOverrideRow[];
  const map = new Map<string, boolean>();
  for (const row of rows) {
    map.set(row.skill_id, row.enabled === 1);
  }
  return map;
}

export function setGlobalSkillEnabled(
  db: SqliteDb,
  skillId: string,
  enabled: boolean,
): void {
  const now = Date.now();
  runImmediateTransaction(db, (conn) => {
    conn
      .prepare(
        `INSERT INTO skill_global_overrides (skill_id, enabled, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(skill_id) DO UPDATE SET enabled = excluded.enabled, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(skillId, enabled ? 1 : 0, now);
  });
}

export function readSessionSkillOverrides(
  db: SqliteDb,
  sessionId: string,
): ReadonlyMap<string, SkillSessionChoice> {
  const rows = db
    .prepare(
      "SELECT skill_id, choice FROM session_skill_overrides WHERE session_id = ?",
    )
    .all(sessionId) as SessionOverrideRow[];
  const map = new Map<string, SkillSessionChoice>();
  for (const row of rows) {
    map.set(row.skill_id, row.choice);
  }
  return map;
}

export function updateSessionSkillChoices(
  db: SqliteDb,
  sessionId: string,
  input: UpdateSessionSkillsInput,
): void {
  const now = Date.now();
  runImmediateTransaction(db, (conn) => {
    const session = conn
      .prepare("SELECT id, assistant_profile FROM sessions WHERE id = ?")
      .get(sessionId) as SessionProfileRow | undefined;
    if (!session) {
      throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
    }
    if (
      parseAssistantProfile(session.assistant_profile) === "rp" &&
      input.choices.some((item) => item.choice === "enabled")
    ) {
      throw new AppError(403, "TOOL_NOT_ALLOWED", "沉浸式 RP 会话不允许启用技能。");
    }
    const upsertStmt = conn.prepare(
      `INSERT INTO session_skill_overrides (session_id, skill_id, choice, updated_at_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id, skill_id) DO UPDATE SET choice = excluded.choice, updated_at_ms = excluded.updated_at_ms`,
    );
    const deleteStmt = conn.prepare(
      "DELETE FROM session_skill_overrides WHERE session_id = ? AND skill_id = ?",
    );
    for (const item of input.choices) {
      if (item.choice === "inherit") {
        deleteStmt.run(sessionId, item.skillId);
      } else {
        upsertStmt.run(sessionId, item.skillId, item.choice, now);
      }
    }
  });
}

export function resolveSkillEffectiveDecision(
  skill: Pick<DiscoveredSkillRecord, "id" | "source">,
  globalEnabled: boolean,
  choice: SkillSessionChoice,
  assistantProfile: AssistantProfile,
): { readonly effectiveEnabled: boolean; readonly reason: SkillEffectiveReason } {
  if (!globalEnabled) {
    return { effectiveEnabled: false, reason: "global_disabled" };
  }
  if (assistantProfile === "rp") {
    return { effectiveEnabled: false, reason: "profile_default_off" };
  }
  if (choice === "disabled") {
    return { effectiveEnabled: false, reason: "session_disabled" };
  }
  if (choice === "enabled") {
    return { effectiveEnabled: true, reason: "enabled" };
  }
  // General Assistant defaults built-in parallax-guide and user local skills on.
  if (assistantProfile === "general") {
    return { effectiveEnabled: true, reason: "enabled" };
  }
  // Character Assistant defaults user local skills on and built-in guide off (opt-in).
  if (skill.source === "local") {
    return { effectiveEnabled: true, reason: "enabled" };
  }
  return { effectiveEnabled: false, reason: "profile_default_off" };
}

export function scanConfiguredSkills(config: SkillStoreConfig): {
  readonly scan: SkillScanOutput;
  readonly settings: SkillSettingsRecord;
  readonly globalOverrides: ReadonlyMap<string, boolean>;
} {
  const settings = readSkillSettings(config.db);
  const globalOverrides = readGlobalSkillOverrides(config.db);
  const scan = scanAllSkills({
    builtinDir: config.builtinDir,
    defaultLocalDir: config.defaultLocalDir,
    extraDirs: settings.extraDirs,
  });
  return { scan, settings, globalOverrides };
}

export function toSkillSummaryDto(
  record: DiscoveredSkillRecord,
  globalOverrides: ReadonlyMap<string, boolean>,
): SkillSummaryDto {
  const globalEnabled = globalOverrides.get(record.id) ?? true;
  return {
    id: record.id,
    name: record.name,
    title: record.title,
    description: record.description,
    tags: [...record.tags],
    source: record.source,
    sourceLabel: record.sourceLabel,
    ...(record.sourceDir ? { sourceDir: record.sourceDir } : {}),
    readOnly: record.readOnly,
    globalEnabled,
    referenceCount: record.references.length,
    references: [...record.references],
    sizeBytes: record.sizeBytes,
    updatedAtMs: record.updatedAtMs,
  };
}

export function listSkillsResponse(config: SkillStoreConfig): SkillListResponse {
  const { scan, settings, globalOverrides } = scanConfiguredSkills(config);
  return {
    skills: scan.skills.map((record) => toSkillSummaryDto(record, globalOverrides)),
    issues: [...scan.issues],
    defaultLocalDir: config.defaultLocalDir,
    extraDirs: [...settings.extraDirs],
    version: settings.version,
    serverNowMs: Date.now(),
  };
}

function parseAssistantProfile(raw: string | undefined): AssistantProfile {
  if (raw === "general" || raw === "character_assistant") {
    return raw;
  }
  return "rp";
}

export function listSessionSkillsResponse(
  config: SkillStoreConfig,
  sessionId: string,
): SessionSkillsResponse {
  const sessionRow = config.db
    .prepare("SELECT id, assistant_profile FROM sessions WHERE id = ?")
    .get(sessionId) as SessionProfileRow | undefined;
  if (!sessionRow) {
    throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
  }
  const assistantProfile = parseAssistantProfile(sessionRow.assistant_profile);
  if (assistantProfile === "rp") {
    return {
      sessionId,
      assistantProfile,
      skills: [],
      serverNowMs: Date.now(),
    };
  }
  const { scan, globalOverrides } = scanConfiguredSkills(config);
  const sessionOverrides = readSessionSkillOverrides(config.db, sessionId);

  const skills: SessionSkillDto[] = scan.skills.map((record) => {
    const globalEnabled = globalOverrides.get(record.id) ?? true;
    const choice = sessionOverrides.get(record.id) ?? "inherit";
    const decision = resolveSkillEffectiveDecision(
      record,
      globalEnabled,
      choice,
      assistantProfile,
    );
    return {
      id: record.id,
      name: record.name,
      title: record.title,
      description: record.description,
      tags: [...record.tags],
      source: record.source,
      readOnly: record.readOnly,
      globalEnabled,
      choice,
      effectiveEnabled: decision.effectiveEnabled,
      reason: decision.reason,
      referenceCount: record.references.length,
    };
  });

  return {
    sessionId,
    assistantProfile,
    skills,
    serverNowMs: Date.now(),
  };
}

export function resolveEffectiveTurnSkillRecords(
  config: SkillStoreConfig,
  sessionId: string,
  assistantProfile: AssistantProfile,
): readonly DiscoveredSkillRecord[] {
  if (assistantProfile === "rp") {
    return [];
  }
  const { scan, globalOverrides } = scanConfiguredSkills(config);
  const sessionOverrides = readSessionSkillOverrides(config.db, sessionId);
  const active: DiscoveredSkillRecord[] = [];
  for (const record of scan.skills) {
    const globalEnabled = globalOverrides.get(record.id) ?? true;
    const choice = sessionOverrides.get(record.id) ?? "inherit";
    const decision = resolveSkillEffectiveDecision(
      record,
      globalEnabled,
      choice,
      assistantProfile,
    );
    if (decision.effectiveEnabled) {
      active.push(record);
    }
  }
  return active;
}
