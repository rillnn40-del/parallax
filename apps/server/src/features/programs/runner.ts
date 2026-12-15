import { spawn } from "node:child_process";
import { PROGRAM_LIMITS, type ProgramRunOutcome } from "@parallax/shared";
import { AppError } from "../../lib/errors.ts";
import type { AuthorizedProgramSnapshot } from "./store.ts";

export interface ProgramRunResult {
  readonly outcome: ProgramRunOutcome;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly outputText: string;
  readonly truncated: boolean;
  readonly secretBlocked: boolean;
}

export class ProgramRunUnknownError extends Error {
  readonly reason = "program_interrupted_unknown";
  constructor(message = "程序已启动但调用被中断，结果待核实。") {
    super(message);
    this.name = "ProgramRunUnknownError";
  }
}

function appendBounded(
  chunks: Buffer[],
  currentBytes: number,
  chunk: Buffer,
  maxBytes: number,
): { readonly bytes: number; readonly truncated: boolean } {
  if (currentBytes >= maxBytes) {
    return { bytes: currentBytes, truncated: true };
  }
  const remaining = maxBytes - currentBytes;
  if (chunk.length <= remaining) {
    chunks.push(chunk);
    return { bytes: currentBytes + chunk.length, truncated: false };
  }
  chunks.push(chunk.subarray(0, remaining));
  return { bytes: maxBytes, truncated: true };
}

function decodeBoundedUtf8(chunks: readonly Buffer[], truncated: boolean): string {
  if (chunks.length === 0) return "";
  const combined = Buffer.concat(chunks);
  // Decode cleanly replacing any trailing incomplete multi-byte sequence when truncated.
  const text = new TextDecoder("utf-8", { fatal: false }).decode(combined);
  return truncated ? `${text}\n…[输出已按安全上限截断]` : text;
}

function killChildBestEffort(pid: number | undefined, killFn: (sig?: NodeJS.Signals) => boolean): void {
  try {
    killFn("SIGTERM");
  } catch {
    // ignore already exited
  }
  if (pid !== undefined) {
    const force = setTimeout(() => {
      try {
        killFn("SIGKILL");
      } catch {
        // ignore
      }
    }, 400);
    force.unref();
  }
}

export async function runRegisteredProgram(
  program: AuthorizedProgramSnapshot,
  options: {
    readonly signal: AbortSignal;
    readonly secretMatcher: (text: string) => boolean;
  },
): Promise<ProgramRunResult> {
  if (options.signal.aborted) {
    throw new AppError(409, "PROGRAM_ABORTED", "程序启动前已取消。");
  }

  const startedAt = Date.now();

  if (program.mode === "launch") {
    return new Promise<ProgramRunResult>((resolve, reject) => {
      let settled = false;
      const child = spawn(program.executablePath, [...program.args], {
        cwd: program.workingDir,
        shell: false,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new ProgramRunUnknownError("等待程序启动确认超时，请核对本机状态。"));
      }, 3_000);
      timer.unref();

      child.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(
          new AppError(
            500,
            "PROGRAM_LAUNCH_FAILED",
            `无法启动程序「${program.name}」：${err.message}`,
          ),
        );
      });

      child.once("spawn", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.unref();
        resolve({
          outcome: "launched",
          exitCode: null,
          durationMs: Math.max(0, Date.now() - startedAt),
          outputText: "已发出启动请求（分离启动模式，不代表目标任务已完成）。",
          truncated: false,
          secretBlocked: false,
        });
      });
    });
  }

  // Managed mode: bounded stdout+stderr capture, explicit timeout, clean unknown on post-spawn abort.
  return new Promise<ProgramRunResult>((resolve, reject) => {
    let settled = false;
    let spawned = false;
    let timedOut = false;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;

    const child = spawn(program.executablePath, [...program.args], {
      cwd: program.workingDir,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      options.signal.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killChildBestEffort(child.pid, (sig) => child.kill(sig));
      if (spawned) {
        reject(new ProgramRunUnknownError("程序已启动但当前会话被中断，执行结果待核实。"));
      } else {
        reject(new AppError(409, "PROGRAM_ABORTED", "程序尚未启动即已取消。"));
      }
    };

    options.signal.addEventListener("abort", onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killChildBestEffort(child.pid, (sig) => child.kill(sig));
    }, program.timeoutMs);
    timeoutTimer.unref();

    const onData = (buf: Buffer) => {
      const next = appendBounded(chunks, totalBytes, buf, PROGRAM_LIMITS.maxOutputBytes);
      totalBytes = next.bytes;
      if (next.truncated) truncated = true;
    };

    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);

    child.once("spawn", () => {
      spawned = true;
    });

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new AppError(
          500,
          "PROGRAM_LAUNCH_FAILED",
          `无法运行程序「${program.name}」：${err.message}`,
        ),
      );
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();

      const rawOutput = decodeBoundedUtf8(chunks, truncated);
      const secretBlocked = rawOutput.length > 0 && options.secretMatcher(rawOutput);
      const outputText = secretBlocked
        ? "[程序输出包含敏感凭据片段，已脱敏拦截]"
        : rawOutput;

      resolve({
        outcome: timedOut ? "timed_out" : "exited",
        exitCode: timedOut ? null : (code ?? null),
        durationMs: Math.max(0, Date.now() - startedAt),
        outputText,
        truncated: secretBlocked ? false : truncated,
        secretBlocked,
      });
    });
  });
}
