import { type ChildProcess, execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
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

const execFileAsync = promisify(execFile);

async function stopManagedTree(child: ChildProcess): Promise<void> {
  const { pid } = child;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      // Keep the parent alive until taskkill has enumerated its descendants.
      if (child.exitCode !== null || child.signalCode !== null) return;
      const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      await execFileAsync(taskkill, ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 1_500,
      });
    } else {
      // Managed children own a separate POSIX process group.
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    // The process may already be gone, or the OS tree helper may be unavailable.
    try { child.kill("SIGKILL"); } catch { /* best effort */ }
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
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;

    const child = spawn(program.executablePath, [...program.args], {
      cwd: program.workingDir,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const claimResult = () => {
      if (settled) return false;
      settled = true;
      clearTimeout(timeoutTimer);
      options.signal.removeEventListener("abort", onAbort);
      return true;
    };

    const interrupt = async (timedOut: boolean) => {
      if (!claimResult()) return;
      const started = spawned || child.pid !== undefined;
      const durationMs = Math.max(0, Date.now() - startedAt);
      const stopped = stopManagedTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
      await stopped;
      if (timedOut) {
        finish("timed_out", null, durationMs);
      } else if (started) {
        reject(new ProgramRunUnknownError("程序已启动但当前会话被中断，执行结果待核实。"));
      } else {
        reject(new AppError(409, "PROGRAM_ABORTED", "程序尚未启动即已取消。"));
      }
    };

    const onAbort = () => { void interrupt(false); };
    options.signal.addEventListener("abort", onAbort, { once: true });
    const timeoutTimer = setTimeout(() => { void interrupt(true); }, program.timeoutMs);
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
      if (!claimResult()) return;
      reject(
        new AppError(
          500,
          "PROGRAM_LAUNCH_FAILED",
          `无法运行程序「${program.name}」：${err.message}`,
        ),
      );
    });

    function finish(outcome: "timed_out" | "exited", exitCode: number | null, durationMs: number) {
      const rawOutput = decodeBoundedUtf8(chunks, truncated);
      const secretBlocked = rawOutput.length > 0 && options.secretMatcher(rawOutput);
      const outputText = secretBlocked
        ? "[程序输出包含敏感凭据片段，已脱敏拦截]"
        : rawOutput;

      resolve({
        outcome,
        exitCode,
        durationMs,
        outputText,
        truncated: secretBlocked ? false : truncated,
        secretBlocked,
      });
    }

    child.once("close", (code) => {
      if (claimResult()) finish("exited", code, Math.max(0, Date.now() - startedAt));
    });
  });
}
