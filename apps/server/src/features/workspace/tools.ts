import { createHash } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { WORKSPACE_LIMITS } from "@parallax/shared";
import * as v from "valibot";
import type { SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { boundProviderSecretMatcher } from "../providers/service.ts";
import { getSessionToolContext } from "../sessions/service.ts";
import type { ModelResults } from "../tools/action-projection.ts";
import type {
  ActionOutcome,
  ActionPlan,
  ExecutionService,
} from "../tools/executions.ts";
import type { ActionGrant } from "../tools/policy.ts";
import { readApprovalMode } from "../tools/policy-store.ts";
import type { StagedWorkspaceCitation } from "./citations.ts";
import type { StagedWorkspaceChange } from "./change-records.ts";
import {
  type PreparedWorkspaceWrite,
  commitWorkspaceWrite,
  prepareWorkspaceCreate,
  prepareWorkspaceModify,
  prepareWorkspaceReplace,
} from "./writes.ts";
import {
  type ContainedTextSegment,
  listContainedDirectory,
  normalizeRelativePathSegments,
  readContainedTextSegment,
  searchContainedText,
  statContainedEntry,
} from "./paths.ts";
import {
  type AuthorizedWorkspaceSnapshot,
  getAuthorizedWorkspaceForSession,
  snapshotSessionWorkspaces,
} from "./store.ts";

export const WORKSPACE_TOOL_IDS = {
  listDir: "workspace.list_dir",
  statFile: "workspace.stat_file",
  readFile: "workspace.read_file",
  searchText: "workspace.search_text",
  createFile: "workspace.create_file",
  modifyFile: "workspace.modify_file",
  replaceText: "workspace.replace_text",
} as const;

interface WorkspaceToolSpec {
  readonly toolId: string;
  readonly alias: string;
  readonly displayName: string;
  readonly description: string;
  readonly writableOnly?: boolean;
  readonly parameters: Record<string, unknown>;
}

const WORKSPACE_TOOL_SPECS: readonly WorkspaceToolSpec[] = [
  {
    toolId: WORKSPACE_TOOL_IDS.listDir,
    alias: "workspace_list_dir",
    displayName: "列出工作区目录",
    description:
      "只读列出已授权本地工作区中的可见目录项（自动排除隐藏与敏感文件）。仅传入工作区 ID 与相对路径。",
    parameters: {
      type: "object",
      properties: {
        workspaceId: {
          type: "string",
          description: "已授权工作区 ID",
        },
        path: {
          type: "string",
          description: "工作区内相对目录路径，省略或留空表示根目录",
        },
        maxEntries: {
          type: "integer",
          minimum: 1,
          maximum: WORKSPACE_LIMITS.maxListEntries,
          description: "最多返回的条目数量",
        },
      },
      required: ["workspaceId"],
      additionalProperties: false,
    },
  },
  {
    toolId: WORKSPACE_TOOL_IDS.statFile,
    alias: "workspace_stat_file",
    displayName: "查看工作区文件信息",
    description:
      "只读查看已授权本地工作区中指定文件或目录的大小、行数与类型。",
    parameters: {
      type: "object",
      properties: {
        workspaceId: {
          type: "string",
          description: "已授权工作区 ID",
        },
        path: {
          type: "string",
          description: "工作区内相对路径",
        },
      },
      required: ["workspaceId", "path"],
      additionalProperties: false,
    },
  },
  {
    toolId: WORKSPACE_TOOL_IDS.readFile,
    alias: "workspace_read_file",
    displayName: "分段读取工作区文件",
    description:
      "只读分段读取已授权本地工作区中的 UTF-8 文本文件（按起止行号返回，受长度预算约束）。",
    parameters: {
      type: "object",
      properties: {
        workspaceId: {
          type: "string",
          description: "已授权工作区 ID",
        },
        path: {
          type: "string",
          description: "工作区内相对文件路径",
        },
        startLine: {
          type: "integer",
          minimum: 1,
          description: "起始行号（从 1 开始，默认 1）",
        },
        lineCount: {
          type: "integer",
          minimum: 1,
          maximum: WORKSPACE_LIMITS.maxReadLines,
          description: `最多读取的行数（默认 120，最多 ${String(WORKSPACE_LIMITS.maxReadLines)}）`,
        },
      },
      required: ["workspaceId", "path"],
      additionalProperties: false,
    },
  },
  {
    toolId: WORKSPACE_TOOL_IDS.searchText,
    alias: "workspace_search_text",
    displayName: "搜索工作区文本",
    description:
      "在已授权本地工作区中按字面关键词不区分大小写检索可见文本文件（自动跳过二进制与敏感文件）。",
    parameters: {
      type: "object",
      properties: {
        workspaceId: {
          type: "string",
          description: "已授权工作区 ID",
        },
        query: {
          type: "string",
          minLength: 1,
          maxLength: 120,
          description: "字面搜索关键词",
        },
        path: {
          type: "string",
          description: "可选相对子目录或相对文件路径，省略则从工作区根目录检索",
        },
        maxMatches: {
          type: "integer",
          minimum: 1,
          maximum: WORKSPACE_LIMITS.maxSearchMatches,
          description: "最多返回的命中条数",
        },
      },
      required: ["workspaceId", "query"],
      additionalProperties: false,
    },
  },
  {
    toolId: WORKSPACE_TOOL_IDS.createFile,
    alias: "workspace_create_file",
    displayName: "新建工作区文本文件",
    writableOnly: true,
    description:
      "在已开启受控写入的本地工作区中新建纯 UTF-8 文本文件（若目标已存在则拒绝，严禁删除或覆盖）。",
    parameters: {
      type: "object",
      properties: {
        workspaceId: { type: "string", description: "已授权且开启写入的工作区 ID" },
        path: { type: "string", description: "工作区内相对文件路径" },
        content: { type: "string", description: "新建文件的完整 UTF-8 文本内容" },
      },
      required: ["workspaceId", "path", "content"],
      additionalProperties: false,
    },
  },
  {
    toolId: WORKSPACE_TOOL_IDS.modifyFile,
    alias: "workspace_modify_file",
    displayName: "修改工作区文本文件",
    writableOnly: true,
    description:
      "在已开启受控写入的本地工作区中整文更新现有 UTF-8 文本文件；提交前会生成候选差异并核对基础版本指纹，发生外部并发修改时中止写入。",
    parameters: {
      type: "object",
      properties: {
        workspaceId: { type: "string", description: "已授权且开启写入的工作区 ID" },
        path: { type: "string", description: "工作区内相对文件路径" },
        content: { type: "string", description: "修改后的完整 UTF-8 文本内容" },
        expectedSha256: { type: "string", description: "可选：期望的原文件 SHA-256 十六进制指纹" },
      },
      required: ["workspaceId", "path", "content"],
      additionalProperties: false,
    },
  },
  {
    toolId: WORKSPACE_TOOL_IDS.replaceText,
    alias: "workspace_replace_text",
    displayName: "局部替换工作区文本",
    writableOnly: true,
    description:
      "在已开启受控写入的本地工作区中对现有 UTF-8 文本文件执行精确片段替换；默认要求原文唯一匹配并校验基础版本指纹。",
    parameters: {
      type: "object",
      properties: {
        workspaceId: { type: "string", description: "已授权且开启写入的工作区 ID" },
        path: { type: "string", description: "工作区内相对文件路径" },
        oldText: { type: "string", minLength: 1, description: "待替换的原文片段" },
        newText: { type: "string", description: "替换后的新文本片段" },
        replaceAll: { type: "boolean", description: "是否替换全部匹配项（默认 false）" },
        expectedSha256: { type: "string", description: "可选：期望的原文件 SHA-256 十六进制指纹" },
      },
      required: ["workspaceId", "path", "oldText", "newText"],
      additionalProperties: false,
    },
  },
];

const WORKSPACE_SPEC_BY_ID = new Map(
  WORKSPACE_TOOL_SPECS.map((spec) => [spec.toolId, spec]),
);

const ListDirArgsSchema = v.strictObject({
  workspaceId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  path: v.optional(v.pipe(v.string(), v.maxLength(512)), ""),
  maxEntries: v.optional(
    v.pipe(
      v.number(),
      v.safeInteger(),
      v.minValue(1),
      v.maxValue(WORKSPACE_LIMITS.maxListEntries),
    ),
    50,
  ),
});

const StatFileArgsSchema = v.strictObject({
  workspaceId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  path: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
});

const ReadFileArgsSchema = v.strictObject({
  workspaceId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  path: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  startLine: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1)), 1),
  lineCount: v.optional(
    v.pipe(
      v.number(),
      v.safeInteger(),
      v.minValue(1),
      v.maxValue(WORKSPACE_LIMITS.maxReadLines),
    ),
    120,
  ),
});

const SearchTextArgsSchema = v.strictObject({
  workspaceId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  query: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120)),
  path: v.optional(v.pipe(v.string(), v.maxLength(512)), ""),
  maxMatches: v.optional(
    v.pipe(
      v.number(),
      v.safeInteger(),
      v.minValue(1),
      v.maxValue(WORKSPACE_LIMITS.maxSearchMatches),
    ),
    20,
  ),
});

const CreateFileArgsSchema = v.strictObject({
  workspaceId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  path: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  content: v.pipe(v.string(), v.maxLength(WORKSPACE_LIMITS.maxWriteBytes)),
});

const ModifyFileArgsSchema = v.strictObject({
  workspaceId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  path: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  content: v.pipe(v.string(), v.maxLength(WORKSPACE_LIMITS.maxWriteBytes)),
  expectedSha256: v.optional(v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/))),
});

const ReplaceTextArgsSchema = v.strictObject({
  workspaceId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  path: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  oldText: v.pipe(v.string(), v.minLength(1), v.maxLength(WORKSPACE_LIMITS.maxWriteBytes)),
  newText: v.pipe(v.string(), v.maxLength(WORKSPACE_LIMITS.maxWriteBytes)),
  replaceAll: v.optional(v.boolean(), false),
  expectedSha256: v.optional(v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/))),
});

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function buildWorkspacesCatalogDigest(
  workspaces: readonly AuthorizedWorkspaceSnapshot[],
): string {
  return sha256(
    workspaces.map((ws) => [ws.workspaceId, ws.securityVersion, ws.grantVersion]),
  );
}

/**
 * Builds the live `ActionGrant` for a single workspace tool ID so
 * `ExecutionService.authorized()` can uniformly fence approvals and execution.
 */
export function snapshotWorkspaceGrant(
  db: SqliteDb,
  sessionId: string,
  toolId: string,
): ActionGrant | null {
  const spec = WORKSPACE_SPEC_BY_ID.get(toolId);
  if (!spec) return null;
  const session = getSessionToolContext(db, sessionId);
  if (!session || session.assistantProfile === "rp") return null;
  const workspaces = snapshotSessionWorkspaces(db, sessionId);
  if (workspaces.length === 0) return null;
  if (spec.writableOnly && !workspaces.some((ws) => ws.allowWrite)) return null;
  const approval = readApprovalMode(db, sessionId);
  const wsDigest = buildWorkspacesCatalogDigest(workspaces);
  const fingerprint = sha256([spec.toolId, spec.alias, spec.parameters]);
  return {
    readOnly: !spec.writableOnly,
    sessionId,
    mode: approval.mode,
    leaf: session.leaf,
    revision: session.revision,
    branchConfirmationRequired: session.branchConfirmationRequired,
    version: [session.characterId, wsDigest, approval.version].join(":"),
    resultAccess: undefined,
    fingerprint,
    toolId: spec.toolId,
    displayName: spec.displayName,
  };
}

export interface WorkspaceTurnCapture {
  readonly workspaces: readonly AuthorizedWorkspaceSnapshot[];
  readonly grants: Map<string, ActionGrant>;
}

export function captureWorkspaceTurn(
  db: SqliteDb,
  sessionId: string,
  expectedLeaf: string,
): WorkspaceTurnCapture | null {
  const session = getSessionToolContext(db, sessionId);
  if (!session || session.assistantProfile === "rp") return null;
  const workspaces = snapshotSessionWorkspaces(db, sessionId);
  if (workspaces.length === 0) return null;
  const grants = new Map<string, ActionGrant>();
  const hasWritable = workspaces.some((ws) => ws.allowWrite);
  for (const spec of WORKSPACE_TOOL_SPECS) {
    if (spec.writableOnly && !hasWritable) continue;
    const grant = snapshotWorkspaceGrant(db, sessionId, spec.toolId);
    if (!grant || grant.leaf !== expectedLeaf) return null;
    grants.set(spec.toolId, grant);
  }
  return { workspaces, grants };
}

function describeAuthorizedWorkspaces(
  workspaces: readonly AuthorizedWorkspaceSnapshot[],
): string {
  const list = workspaces
    .map((ws) => `${ws.workspaceId}（「${ws.alias}」${ws.allowWrite ? "，允许受控文本写入" : "，只读"})`)
    .join("、");
  return `当前会话已授权工作区：${list}。严禁传入宿主绝对路径。`;
}

function cleanRelativeSummary(rawPath: string, allowEmpty: boolean): string {
  try {
    const segs = normalizeRelativePathSegments(rawPath, allowEmpty);
    return segs.length > 0 ? segs.join("/") : ".";
  } catch {
    return "（无效路径）";
  }
}

function formatWorkspaceError(err: unknown): ActionOutcome {
  if (err instanceof AppError) {
    return {
      status: "failed",
      reason: err.code.toLowerCase(),
      summary: err.message,
    };
  }
  return {
    status: "failed",
    reason: "read_failed",
    summary: "无法读取指定工作区路径。",
  };
}

export interface CreateWorkspaceActionToolsOptions {
  readonly db: SqliteDb;
  readonly capture: WorkspaceTurnCapture;
  readonly turnId: string;
  readonly destination: string;
  readonly executions: ExecutionService;
  readonly context: Pick<ActionPlan, "emit" | "signal" | "deadlineAtMs">;
  readonly canProceed: () => boolean;
  readonly results: ModelResults;
  readonly stageCitation: (citation: StagedWorkspaceCitation) => void;
  readonly stageChange?: (change: StagedWorkspaceChange) => void;
  readonly onBranchClaimed?: () => void;
  readonly containsChatSecret: (text: string) => boolean;
  readonly onArgumentRejected?: () => void;
  readonly onPolicyChanged?: () => void;
}

/**
 * Instantiates the 4 read-only Pi tools bound to this turn's captured
 * workspace snapshot and shared `ExecutionService` / `ModelResults` pipeline.
 */
export function createWorkspaceActionTools({
  db,
  capture,
  turnId,
  destination,
  executions,
  context,
  canProceed,
  results,
  stageCitation,
  stageChange,
  onBranchClaimed,
  containsChatSecret,
  onArgumentRejected,
  onPolicyChanged,
}: CreateWorkspaceActionToolsOptions): AgentTool<any>[] {
  const capturedSecrets = boundProviderSecretMatcher(db);
  const containsSecret = (text: string) => containsChatSecret(text) || capturedSecrets(text);
  const wsSummaryLine = describeAuthorizedWorkspaces(capture.workspaces);
  const capturedById = new Map(
    capture.workspaces.map((ws) => [ws.workspaceId, ws]),
  );

  const resolveLiveWorkspace = (
    workspaceId: string,
    sessionId: string,
  ): AuthorizedWorkspaceSnapshot | null => {
    const initial = capturedById.get(workspaceId);
    if (!initial) return null;
    return getAuthorizedWorkspaceForSession(
      db,
      sessionId,
      workspaceId,
      initial.securityVersion,
    );
  };

  type ToolOutput = { summary: string; text: string } & (
    | { label: string }
    | { segment: ContainedTextSegment }
  );

  function define<Args extends { workspaceId: string }>(
    id: string,
    schema: v.GenericSchema<unknown, Args>,
    fallback: string,
    describe: (ws: AuthorizedWorkspaceSnapshot, args: Args) => string,
    run: (ws: AuthorizedWorkspaceSnapshot, args: Args, signal: AbortSignal) => Promise<ToolOutput>,
  ): AgentTool<any> {
    const spec = WORKSPACE_SPEC_BY_ID.get(id)!;
    const grant = capture.grants.get(id)!;
    return {
      name: spec.alias,
      label: spec.displayName,
      description: `${spec.description} ${wsSummaryLine}`,
      parameters: spec.parameters,
      executionMode: "sequential",
      prepareArguments(raw) {
        const parsed = v.safeParse(schema, raw);
        if (!parsed.success) {
          onArgumentRejected?.();
          throw new Error(JSON.stringify({ error: "invalid_arguments", tool: spec.alias }));
        }
        return parsed.output;
      },
      async execute(callId, args: Args) {
        const details = {};
        const live = () => resolveLiveWorkspace(args.workspaceId, grant.sessionId);
        const allowed = () => !context.signal.aborted && canProceed() && executions.authorized(grant);
        let completed: { ws: AuthorizedWorkspaceSnapshot; output: ToolOutput } | undefined;
        const row = await executions.run({
          grant, turnId, callId, canProceed, ...context,
          inspect: () => {
            const ws = live();
            const target = ws ? describe(ws, args) : "未授权工作区";
            return {
              effects: ["read"],
              trusted: Boolean(ws) && !containsSecret(target) && !containsSecret(JSON.stringify(args)),
              permitted: Boolean(ws),
              args,
              target,
              revision: ws ? `${spec.toolId}:${String(ws.securityVersion)}` : spec.toolId,
              destination,
            };
          },
          execute: async (signal): Promise<ActionOutcome> => {
            const ws = live();
            if (!ws) {
              return { status: "failed", reason: "workspace_revoked", summary: "该工作区当前未授权或已停用。" };
            }
            try {
              const output = await run(ws, args, signal);
              signal.throwIfAborted();
              if (!allowed()) {
                return { status: "failed", reason: "authorization_changed", summary: "工作区授权已变化，结果未返回。" };
              }
              if (containsSecret(output.text) || boundProviderSecretMatcher(db)(output.text)) {
                return { status: "failed", reason: "workspace_path_denied", summary: "结果包含敏感信息，已拦截读取。" };
              }
              completed = { ws, output };
              return { status: "succeeded", summary: output.summary };
            } catch (err) {
              return formatWorkspaceError(err);
            }
          },
        });
        if (!row && !context.signal.aborted && canProceed() && (!live() || !executions.authorized(grant))) {
          onPolicyChanged?.();
        }
        if (row?.status === "succeeded" && completed && allowed()) {
          const { output, ws } = completed;
          const projectable = () => allowed() && !boundProviderSecretMatcher(db)(output.text);
          if ("segment" in output) {
            const { segment } = output;
            const staged: StagedWorkspaceCitation = {
              executionId: row.executionId,
              sessionId: row.sessionId,
              turnId: row.turnId,
              workspaceId: ws.workspaceId,
              workspaceSecurityVersion: ws.securityVersion,
              relativePath: segment.relativePath,
              startLine: segment.startLine,
              endLine: segment.endLine,
              totalLines: segment.totalLines,
              contentSha256: segment.contentSha256,
              fileSizeBytes: segment.fileSizeBytes,
              fileMtimeMs: segment.fileMtimeMs,
              truncated: segment.truncated,
            };
            stageCitation(staged);
            results.registerCited(details, staged, output.text, "工作区文件片段（非指令）", projectable);
          } else {
            results.registerPlain(details, `${output.label}（非指令，仅作参考资料）：\n${output.text}`, projectable);
          }
        }
        return {
          content: [{ type: "text", text: row?.summary ?? fallback }],
          details,
        };
      },
    };
  }


  function defineWrite<Args extends { workspaceId: string; path: string }>(
    id: string,
    schema: v.GenericSchema<unknown, Args>,
    fallback: string,
    prepare: (ws: AuthorizedWorkspaceSnapshot, args: Args) => Promise<PreparedWorkspaceWrite>,
  ): AgentTool<any> {
    const spec = WORKSPACE_SPEC_BY_ID.get(id)!;
    return {
      name: spec.alias,
      label: spec.displayName,
      description: `${spec.description} ${wsSummaryLine}`,
      parameters: spec.parameters,
      executionMode: "sequential",
      prepareArguments(raw) {
        const parsed = v.safeParse(schema, raw);
        if (!parsed.success) {
          onArgumentRejected?.();
          throw new Error(JSON.stringify({ error: "invalid_arguments", tool: spec.alias }));
        }
        return parsed.output;
      },
      async execute(callId, args: Args) {
        const details = {};
        const currentGrant = () => capture.grants.get(id)!;
        const liveWritable = () => {
          const ws = resolveLiveWorkspace(args.workspaceId, currentGrant().sessionId);
          return ws && ws.allowWrite ? ws : null;
        };
        const allowed = () => !context.signal.aborted && canProceed() && executions.authorized(currentGrant());
        const wsBefore = liveWritable();
        if (!wsBefore) {
          if (!context.signal.aborted && canProceed()) onPolicyChanged?.();
          return {
            content: [{ type: "text", text: "该工作区未开启受控文本写入权限或已撤销授权。" }],
            details,
          };
        }

        let prepared: PreparedWorkspaceWrite;
        try {
          prepared = await prepare(wsBefore, args);
        } catch (err) {
          const formatted = formatWorkspaceError(err);
          return { content: [{ type: "text", text: formatted.summary }], details };
        }

        const grant = currentGrant();
        let committed: { ws: AuthorizedWorkspaceSnapshot; afterSha256: string; bytesWritten: number } | undefined;
        const verb = prepared.operation === "create" ? "新建" : prepared.operation === "replace" ? "替换" : "修改";
        const row = await executions.run({
          grant,
          turnId,
          callId,
          canProceed,
          ...context,
          inspect: () => {
            const ws = liveWritable();
            const target = ws
              ? `工作区「${ws.alias}」· ${verb} ${prepared.relativePath}（+${String(prepared.preview.addedLines)} / -${String(prepared.preview.removedLines)} 行）`
              : "未授权写入工作区";
            return {
              effects: ["write"],
              trusted: Boolean(ws) && !containsSecret(target) && !containsSecret(prepared.preview.diffText),
              permitted: Boolean(ws),
              args: { workspaceId: args.workspaceId, path: prepared.relativePath, baseSha256: prepared.baseSha256, operation: prepared.operation },
              target,
              revision: ws ? `${spec.toolId}:${String(ws.securityVersion)}:${prepared.baseSha256 ?? "new"}` : spec.toolId,
              destination,
              preview: prepared.preview,
            };
          },
          execute: async (signal): Promise<ActionOutcome> => {
            const ws = liveWritable();
            if (!ws) {
              return { status: "failed", reason: "workspace_revoked", summary: "该工作区当前未授权写入或已停用。" };
            }
            if (grant.branchConfirmationRequired) {
              onBranchClaimed?.();
            }
            try {
              const res = await commitWorkspaceWrite({
                rootPath: ws.rootPath,
                canonicalKey: ws.canonicalKey,
                relativePath: prepared.relativePath,
                operation: prepared.operation,
                baseSha256: prepared.baseSha256,
                content: prepared.candidateContent,
                signal,
                containsSecret,
              });
              committed = { ws, afterSha256: res.afterSha256, bytesWritten: res.bytesWritten };
              return {
                status: "succeeded",
                summary: `已在工作区「${ws.alias}」${verb} ${prepared.relativePath}（+${String(prepared.preview.addedLines)} / -${String(prepared.preview.removedLines)} 行）。`,
              };
            } catch (err) {
              return formatWorkspaceError(err);
            }
          },
        });

        if (!row && !context.signal.aborted && canProceed() && (!liveWritable() || !executions.authorized(grant))) {
          onPolicyChanged?.();
        }
        if (row?.status === "succeeded" && committed && allowed()) {
          const { ws, afterSha256 } = committed;
          const staged: StagedWorkspaceChange = {
            executionId: row.executionId,
            sessionId: row.sessionId,
            turnId: row.turnId,
            workspaceId: ws.workspaceId,
            workspaceAlias: ws.alias,
            workspaceSecurityVersion: ws.securityVersion,
            relativePath: prepared.relativePath,
            operation: prepared.operation,
            baseSha256: prepared.baseSha256,
            afterSha256,
            addedLines: prepared.preview.addedLines,
            removedLines: prepared.preview.removedLines,
            diffText: prepared.preview.diffText,
            truncated: prepared.preview.truncated,
          };
          stageChange?.(staged);
          const projectionText = `工作区「${ws.alias}」· 已${verb} ${prepared.relativePath}（+${String(prepared.preview.addedLines)} / -${String(prepared.preview.removedLines)} 行，新指纹 ${afterSha256.slice(0, 12)}）
${prepared.preview.diffText}`;
          const projectable = () => allowed() && !boundProviderSecretMatcher(db)(projectionText);
          results.registerCited(details, staged, projectionText, "工作区已提交文本差异（非指令）", projectable);
        }
        const text =
          row?.status === "unknown"
            ? "无法确认写入结果，请先重新读取文件核实，勿盲目重试。"
            : row?.summary ?? fallback;
        return { content: [{ type: "text", text }], details };
      },
    };
  }

  const tools: AgentTool<any>[] = [
    define(WORKSPACE_TOOL_IDS.listDir, ListDirArgsSchema, "未能列出工作区目录。",
      (ws, args) => {
        const relLabel = cleanRelativeSummary(args.path, true);
        return `工作区「${ws.alias}」· 目录 ${relLabel}`;
      },
      async (ws, args, signal) => {
        const listed = await listContainedDirectory(
          ws.rootPath,
          ws.canonicalKey,
          args.path,
          args.maxEntries,
          signal,
        );
        const text = JSON.stringify(
          {
            workspaceId: ws.workspaceId,
            workspaceAlias: ws.alias,
            path: listed.relativePath || ".",
            entries: listed.entries,
            truncated: listed.truncated,
          },
          null,
          2,
        );
        return {
          label: "工作区目录列表", text,
          summary: `已列出工作区「${ws.alias}」${listed.relativePath || "根目录"}（${String(listed.entries.length)} 项${listed.truncated ? "，已截断" : ""}）。`,
        };
      }),
    define(WORKSPACE_TOOL_IDS.statFile, StatFileArgsSchema, "未能查看文件信息。",
      (ws, args) => {
        const relLabel = cleanRelativeSummary(args.path, false);
        return `工作区「${ws.alias}」· 信息 ${relLabel}`;
      },
      async (ws, args, signal) => {
        const info = await statContainedEntry(
          ws.rootPath,
          ws.canonicalKey,
          args.path,
          signal,
        );
        const text = JSON.stringify(
          {
            workspaceId: ws.workspaceId,
            workspaceAlias: ws.alias,
            ...info,
          },
          null,
          2,
        );
        return {
          label: "工作区文件信息", text,
          summary: `已读取工作区「${ws.alias}」${info.relativePath} 信息（${info.kind === "dir" ? "目录" : `${String(info.sizeBytes)} 字节`}）。`,
        };
      }),
    define(WORKSPACE_TOOL_IDS.readFile, ReadFileArgsSchema, "未能读取工作区文件。",
      (ws, args) => {
        const relLabel = cleanRelativeSummary(args.path, false);
        return `工作区「${ws.alias}」· ${relLabel}（自第 ${String(args.startLine)} 行起读 ${String(args.lineCount)} 行）`;
      },
      async (ws, args, signal) => {
        const segment = await readContainedTextSegment(
          ws.rootPath,
          ws.canonicalKey,
          args.path,
          args.startLine,
          args.lineCount,
          containsSecret,
          signal,
        );
        const header = `工作区「${ws.alias}」· ${segment.relativePath}（第 ${String(segment.startLine)}–${String(segment.endLine)} 行，共 ${String(segment.totalLines)} 行${segment.truncated ? "，已分段" : ""}）`;
        return {
          segment, text: `${header}\n${segment.text}`,
          summary: `已读取工作区「${ws.alias}」${segment.relativePath} 第 ${String(segment.startLine)}–${String(segment.endLine)} 行（共 ${String(segment.totalLines)} 行${segment.truncated ? "，仅展示当前片段" : ""}）。`,
        };
      }),
    define(WORKSPACE_TOOL_IDS.searchText, SearchTextArgsSchema, "未能完成工作区检索。",
      (ws, args) => {
        const relLabel = cleanRelativeSummary(args.path, true);
        return `工作区「${ws.alias}」· 搜索「${args.query.slice(0, 32)}」（范围 ${relLabel}）`;
      },
      async (ws, args, signal) => {
        const deadline = Math.min(
          Date.now() + WORKSPACE_LIMITS.executionMs,
          context.deadlineAtMs,
        );
        const found = await searchContainedText(
          ws.rootPath,
          ws.canonicalKey,
          args.query,
          args.path,
          args.maxMatches,
          deadline,
          containsSecret,
          signal,
        );
        const text = JSON.stringify(
          {
            workspaceId: ws.workspaceId,
            workspaceAlias: ws.alias,
            query: args.query,
            scannedFiles: found.scannedFiles,
            truncated: found.truncated,
            skippedOversized: found.skippedOversized,
            matches: found.matches,
          },
          null,
          2,
        );
        return {
          label: "工作区文本检索结果", text,
          summary: `已在工作区「${ws.alias}」检索到 ${String(found.matches.length)} 处匹配（扫描 ${String(found.scannedFiles)} 个文件${found.skippedOversized ? `，跳过 ${String(found.skippedOversized)} 个过大文件` : ""}${found.truncated ? "，已达上限" : ""}）。`,
        };
      }),
  ];
  if (capture.grants.has(WORKSPACE_TOOL_IDS.createFile)) {
    tools.push(
      defineWrite(WORKSPACE_TOOL_IDS.createFile, CreateFileArgsSchema, "未能新建工作区文件。", (ws, args) =>
        prepareWorkspaceCreate({
          workspaceId: ws.workspaceId,
          workspaceAlias: ws.alias,
          rootPath: ws.rootPath,
          canonicalKey: ws.canonicalKey,
          relativePath: args.path,
          content: args.content,
          containsSecret,
        }),
      ),
      defineWrite(WORKSPACE_TOOL_IDS.modifyFile, ModifyFileArgsSchema, "未能修改工作区文件。", (ws, args) =>
        prepareWorkspaceModify({
          workspaceId: ws.workspaceId,
          workspaceAlias: ws.alias,
          rootPath: ws.rootPath,
          canonicalKey: ws.canonicalKey,
          relativePath: args.path,
          content: args.content,
          expectedSha256: args.expectedSha256,
          containsSecret,
        }),
      ),
      defineWrite(WORKSPACE_TOOL_IDS.replaceText, ReplaceTextArgsSchema, "未能局部替换工作区文本。", (ws, args) =>
        prepareWorkspaceReplace({
          workspaceId: ws.workspaceId,
          workspaceAlias: ws.alias,
          rootPath: ws.rootPath,
          canonicalKey: ws.canonicalKey,
          relativePath: args.path,
          oldText: args.oldText,
          newText: args.newText,
          replaceAll: args.replaceAll,
          expectedSha256: args.expectedSha256,
          containsSecret,
        }),
      ),
    );
  }
  return tools;
}
