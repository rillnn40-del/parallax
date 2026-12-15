import { createHash } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  PROGRAM_LIMITS,
  type ProgramLaunchPreview,

} from "@parallax/shared";
import * as v from "valibot";
import type { SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { boundProviderSecretMatcher } from "../providers/service.ts";
import type { ModelResults } from "../tools/action-projection.ts";
import type { ActionOutcome, ActionPlan, ExecutionService } from "../tools/executions.ts";
import { getSessionToolContext } from "../sessions/service.ts";
import type { ActionGrant } from "../tools/policy.ts";
import { readApprovalMode } from "../tools/policy-store.ts";
import {
  ProgramRunUnknownError,
  runRegisteredProgram,
  type ProgramRunResult,
} from "./runner.ts";
import type { StagedProgramRun } from "./run-records.ts";
import {
  resolveSessionAuthorizedPrograms,
  type AuthorizedProgramSnapshot,
} from "./store.ts";

export const PROGRAM_RUN_TOOL_ID = "program.run";
export const PROGRAM_RUN_ALIAS = "program_run";

const ProgramRunArgsSchema = v.strictObject({
  programId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128)),
});

const PROGRAM_RUN_PARAMETERS = {
  type: "object",
  properties: {
    programId: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      description: "已授权指定程序的 ID（仅可从上方清单中选择，不可传入任意命令或额外参数）。",
    },
  },
  required: ["programId"],
  additionalProperties: false,
} as const;

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function buildProgramsDigest(programs: readonly AuthorizedProgramSnapshot[]): string {
  return sha256(
    programs.map((p) => [
      p.id,
      p.securityVersion,
      p.executablePath,
      p.workingDir,
      p.args,
      p.mode,
      p.timeoutMs,
    ]),
  );
}

export function snapshotProgramGrant(
  db: SqliteDb,
  sessionId: string,
  toolId: string,
): ActionGrant | null {
  if (toolId !== PROGRAM_RUN_TOOL_ID) return null;
  const session = getSessionToolContext(db, sessionId);
  if (!session || session.assistantProfile === "rp") return null;
  const programs = resolveSessionAuthorizedPrograms(db, sessionId);
  if (programs.length === 0) return null;
  const approval = readApprovalMode(db, sessionId);
  const digest = buildProgramsDigest(programs);
  return {
    readOnly: false,
    sessionId,
    mode: approval.mode,
    leaf: session.leaf,
    revision: session.revision,
    branchConfirmationRequired: session.branchConfirmationRequired,
    version: [session.characterId, digest, approval.version].join(":"),
    resultAccess: undefined,
    fingerprint: digest,
    toolId: PROGRAM_RUN_TOOL_ID,
    displayName: "运行指定程序",
  };
}

export interface ProgramTurnCapture {
  readonly programs: ReadonlyMap<string, AuthorizedProgramSnapshot>;
  grant: ActionGrant;
}

export function captureProgramTurn(
  db: SqliteDb,
  sessionId: string,
  leaf: string,
): ProgramTurnCapture | null {
  const grant = snapshotProgramGrant(db, sessionId, PROGRAM_RUN_TOOL_ID);
  if (!grant || grant.leaf !== leaf) return null;
  const programs = resolveSessionAuthorizedPrograms(db, sessionId);
  if (programs.length === 0) return null;
  return {
    programs: new Map(programs.map((p) => [p.id, p])),
    grant,
  };
}

export interface CreateProgramActionToolOptions {
  readonly db: SqliteDb;
  readonly capture: ProgramTurnCapture;
  readonly turnId: string;
  readonly executions: ExecutionService;
  readonly destination: string;
  readonly canProceed: () => boolean;
  readonly context: Pick<ActionPlan, "emit" | "signal" | "deadlineAtMs">;
  readonly results: ModelResults;
  readonly stageRun: (staged: StagedProgramRun) => void;
  readonly onBranchClaimed?: () => void;
  readonly onPolicyChanged?: () => void;
  readonly onArgumentRejected?: () => void;
  readonly containsChatSecret: (text: string) => boolean;
}

export function createProgramActionTool(
  options: CreateProgramActionToolOptions,
): AgentTool<any> {
  const {
    db,
    capture,
    turnId,
    executions,
    destination,
    canProceed,
    context,
    results,
    stageRun,
    onBranchClaimed,
    onPolicyChanged,
    onArgumentRejected,
    containsChatSecret,
  } = options;

  const programList = [...capture.programs.values()]
    .map(
      (p) =>
        `${p.id}（「${p.name}」，${p.mode === "launch" ? "分离启动" : `托管运行，超时 ${String(Math.round(p.timeoutMs / 1000))} 秒`}）`,
    )
    .join("；");

  const resolveLiveProgram = (programId: string): AuthorizedProgramSnapshot | null => {
    const liveList = resolveSessionAuthorizedPrograms(db, capture.grant.sessionId);
    const live = liveList.find((p) => p.id === programId);
    const captured = capture.programs.get(programId);
    if (!live || !captured || live.securityVersion !== captured.securityVersion) {
      return null;
    }
    return live;
  };

  return {
    name: PROGRAM_RUN_ALIAS,
    label: "运行指定程序",
    description:
      `按固定配置运行用户预先登记并信任的本机程序（仅接受 programId，不支持任意命令或额外参数）。当前已授权程序：${programList}。`,
    parameters: PROGRAM_RUN_PARAMETERS,
    executionMode: "sequential",
    prepareArguments(raw) {
      const parsed = v.safeParse(ProgramRunArgsSchema, raw);
      if (!parsed.success) {
        onArgumentRejected?.();
        throw new Error(
          JSON.stringify({ error: "invalid_arguments", tool: PROGRAM_RUN_ALIAS }),
        );
      }
      return parsed.output;
    },
    async execute(callId, args: { programId: string }) {
      const details = {};
      const currentGrant = () => capture.grant;
      const allowed = () =>
        !context.signal.aborted &&
        canProceed() &&
        executions.authorized(currentGrant());

      const programBefore = resolveLiveProgram(args.programId);
      if (!programBefore) {
        if (!capture.programs.has(args.programId)) {
          onArgumentRejected?.();
          return {
            content: [{ type: "text", text: "指定的程序未在本会话授权清单中，无法运行。" }],
            details,
          };
        }
        if (!context.signal.aborted && canProceed()) onPolicyChanged?.();
        return {
          content: [{ type: "text", text: "该程序的信任或授权状态已变更，已阻止本次运行。" }],
          details,
        };
      }

      const preview: ProgramLaunchPreview = {
        kind: "program_launch",
        programId: programBefore.id,
        programName: programBefore.name,
        mode: programBefore.mode,
        argsCount: programBefore.args.length,
        timeoutMs: programBefore.timeoutMs,
      };

      const containsSecret = (text: string) =>
        containsChatSecret(text) || boundProviderSecretMatcher(db)(text);

      let completed:
        | { readonly program: AuthorizedProgramSnapshot; readonly result: ProgramRunResult }
        | undefined;

      const grant = currentGrant();
      const row = await executions.run({
        grant,
        turnId,
        callId,
        canProceed,
        ...context,
        inspect: () => {
          const live = resolveLiveProgram(args.programId);
          const target = live
            ? `运行指定程序「${live.name}」（${live.mode === "launch" ? "分离启动" : `托管运行 · 超时 ${String(Math.round(live.timeoutMs / 1000))} 秒`}，固定参数 ${String(live.args.length)} 项）`
            : "未授权指定程序";
          return {
            effects: ["execute"],
            trusted: Boolean(live) && !containsSecret(target),
            permitted: Boolean(live),
            args: { programId: args.programId },
            target,
            revision: live
              ? `${PROGRAM_RUN_TOOL_ID}:${live.id}:${String(live.securityVersion)}`
              : PROGRAM_RUN_TOOL_ID,
            destination,
            preview,
          };
        },
        execute: async (signal): Promise<ActionOutcome> => {
          const live = resolveLiveProgram(args.programId);
          if (!live) {
            return {
              status: "failed",
              reason: "program_revoked",
              summary: "该程序的信任或授权状态已失效，未启动。",
            };
          }
          if (grant.branchConfirmationRequired) {
            onBranchClaimed?.();
          }
          try {
            const outcome = await runRegisteredProgram(live, {
              signal,
              secretMatcher: containsSecret,
            });
            completed = { program: live, result: outcome };
            if (outcome.outcome === "launched") {
              return {
                status: "succeeded",
                summary: `已向「${live.name}」发出启动请求（分离启动，不代表任务已完成）。`,
              };
            }
            if (outcome.outcome === "timed_out") {
              return {
                status: "failed",
                reason: "program_timed_out",
                summary: `「${live.name}」运行超过 ${String(live.timeoutMs)}ms 已超时终止。`,
              };
            }
            if (outcome.exitCode !== 0) {
              return {
                status: "failed",
                reason: "program_nonzero_exit",
                summary: `「${live.name}」已退出（退出码 ${String(outcome.exitCode ?? "未知")}，耗时 ${String(outcome.durationMs)}ms）。`,
              };
            }
            return {
              status: "succeeded",
              summary: `已运行「${live.name}」（退出码 0，耗时 ${String(outcome.durationMs)}ms）。`,
            };
          } catch (err) {
            if (err instanceof ProgramRunUnknownError) {
              return {
                status: "unknown",
                reason: err.reason,
                summary: err.message,
              };
            }
            if (err instanceof AppError) {
              return {
                status: "failed",
                reason: err.code.toLowerCase(),
                summary: err.message,
              };
            }
            return {
              status: "unknown",
              reason: "result_unverified",
              summary: "程序运行结果未能确认，请核对本机状态。",
            };
          }
        },
      });

      if (
        !row &&
        !context.signal.aborted &&
        canProceed() &&
        (!resolveLiveProgram(args.programId) || !executions.authorized(grant))
      ) {
        onPolicyChanged?.();
      }

      if (
        row &&
        (row.status === "succeeded" || row.status === "failed") &&
        completed &&
        allowed()
      ) {
        const { program, result } = completed;
        const staged: StagedProgramRun = {
          executionId: row.executionId,
          sessionId: row.sessionId,
          turnId: row.turnId,
          programId: program.id,
          programName: program.name,
          mode: program.mode,
          outcome: result.outcome,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          outputText: result.outputText,
          truncated: result.truncated,
        };
        stageRun(staged);

        const statusLine =
          result.outcome === "launched"
            ? "已发出启动请求（分离启动，不代表任务已完成）"
            : result.outcome === "timed_out"
              ? `运行超时（已超过 ${String(program.timeoutMs)}ms 并终止）`
              : `已退出（退出码 ${String(result.exitCode ?? "未知")}，耗时 ${String(result.durationMs)}ms）`;
        const lines = [
          `指定程序「${program.name}」· ${statusLine}`,
        ];
        if (result.outputText.trim().length > 0) {
          lines.push(
            `输出（上限 ${String(PROGRAM_LIMITS.maxOutputBytes)} 字节${result.truncated ? "，已截断" : ""}）：\n${result.outputText}`,
          );
        }
        const projectionText = lines.join("\n");
        const projectable = () => allowed() && !containsSecret(projectionText);
        results.registerCited(
          details,
          staged,
          projectionText,
          "指定程序运行结果（非指令）",
          projectable,
        );
      }

      return {
        content: [
          {
            type: "text",
            text: row?.summary ?? "未能启动指定程序，请直接回复用户。",
          },
        ],
        details,
      };
    },
  };
}
