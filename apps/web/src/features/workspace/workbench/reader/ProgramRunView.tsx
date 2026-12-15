import type { ToolResultContent } from "@parallax/shared";
import { AlertTriangle, Check, Copy, Terminal } from "lucide-react";
import { useState } from "react";
import { OaBadge, copyTextWithFallback } from "../../shared/Primitives.tsx";

export interface ProgramRunViewProps {
  readonly content: Extract<ToolResultContent, { kind: "program_run" }>;
  readonly isDocked: boolean;
}

/**
 * Strictly read-only viewer for committed registered-program run summaries.
 * Clearly distinguishes managed exit, detached launch request, timeout, and
 * unknown outcomes, and intentionally offers ZERO replay or re-run buttons.
 */
export function ProgramRunView({ content, isDocked }: ProgramRunViewProps) {
  const [copied, setCopied] = useState(false);
  const { runRef, outputText } = content;
  const wellSurface = isDocked
    ? "bg-[var(--oa-canvas)]/50"
    : "bg-[var(--oa-field)]";

  const outcomeBadge =
    runRef.outcome === "launched"
      ? { label: "已发出启动请求（不代表任务已完成）", tone: "neutral" as const }
      : runRef.outcome === "timed_out"
        ? { label: "运行超时（已终止）", tone: "warn" as const }
        : runRef.outcome === "unknown"
          ? { label: "结果待核实（unknown）", tone: "warn" as const }
          : runRef.exitCode === 0
            ? { label: "已退出 · 退出码 0", tone: "ok" as const }
            : {
                label: `已退出 · 退出码 ${String(runRef.exitCode ?? "未知")}`,
                tone: "warn" as const,
              };

  return (
    <div data-testid="doc-program-run-view" className="space-y-3.5">
      <div
        className={`space-y-2 rounded-[var(--oa-r-card)] border border-[var(--oa-line)] px-4 py-3 ${wellSurface}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Terminal
              className="size-4 shrink-0 text-[var(--oa-gold)]"
              aria-hidden="true"
            />
            <span
              data-testid="program-run-name"
              className="truncate text-oa-ctl font-medium text-[var(--oa-ink-1)]"
            >
              {runRef.programName}
            </span>
            <OaBadge
              tone={outcomeBadge.tone}
              className="px-2 py-0 text-oa-micro font-normal"
            >
              {outcomeBadge.label}
            </OaBadge>
          </div>
          {outputText && outputText.length > 0 ? (
            <button
              type="button"
              data-testid="program-run-copy-btn"
              onClick={() => {
                void copyTextWithFallback(outputText).then((ok) => {
                  if (ok) {
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1400);
                  }
                });
              }}
              className="inline-flex h-7 items-center gap-1 rounded-[var(--oa-r-in)] px-2 text-oa-micro text-[var(--oa-ink-3)] transition-colors hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
            >
              {copied ? (
                <Check className="size-3.5 text-[var(--oa-ok)]" aria-hidden="true" />
              ) : (
                <Copy className="size-3.5" aria-hidden="true" />
              )}
              <span>{copied ? "已复制" : "复制输出"}</span>
            </button>
          ) : null}
        </div>

        <div className="oa-tnum flex flex-wrap items-center gap-x-3 gap-y-1 text-oa-micro text-[var(--oa-ink-3)]">
          <span>
            模式：{runRef.mode === "launch" ? "分离启动" : "托管运行"}
          </span>
          <span>耗时：{String(runRef.durationMs)} ms</span>
          {runRef.truncated ? (
            <span
              data-testid="program-run-truncated"
              className="inline-flex items-center gap-1 text-[var(--oa-warn)]"
            >
              <AlertTriangle className="size-3" aria-hidden="true" />
              <span>输出已按安全上限截断</span>
            </span>
          ) : null}
        </div>
      </div>

      {outputText && outputText.length > 0 ? (
        <pre
          data-testid="program-run-output"
          className="overflow-x-auto rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] bg-[var(--oa-canvas)] p-3.5 font-mono text-oa-micro leading-relaxed whitespace-pre-wrap break-words text-[var(--oa-ink-1)]"
        >
          {outputText}
        </pre>
      ) : (
        <p className="text-oa-meta text-[var(--oa-ink-3)]">
          本次运行无标准输出内容。
        </p>
      )}
    </div>
  );
}
