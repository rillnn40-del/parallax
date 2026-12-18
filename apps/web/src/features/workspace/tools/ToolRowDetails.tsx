import type { ToolDisplayRow } from "./toolPresentation.ts";

export interface ToolRowDetailsProps {
  readonly row: ToolDisplayRow;
  readonly statusTestId: string;
  readonly metaSegments: readonly string[];
  readonly trailingNotice?: {
    readonly text: string;
    readonly tone?: "muted" | "warn";
  } | null;
}

/**
 * Shared row-body presentation for both the global Tools list and the
 * Character Capabilities tab so typography, tonal status pills, and meta
 * separators never drift visually.
 */
export function ToolRowDetails({
  row,
  statusTestId,
  metaSegments,
  trailingNotice = null,
}: ToolRowDetailsProps) {
  const { definition } = row;
  return (
    <div className="min-w-0 flex-1 space-y-1">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span
          className={`text-oa-body font-medium ${
            row.isMcp ? "font-mono" : ""
          } ${
            row.effective
              ? "text-[var(--oa-ink-1)]"
              : "text-[var(--oa-ink-2)]"
          }`}
        >
          {row.cleanDisplayName}
        </span>
        <span
          data-testid={statusTestId}
          className={`shrink-0 rounded-[var(--oa-r-in)] px-1.5 py-0.5 text-oa-micro ${
            row.statusTone === "warn"
              ? "bg-[var(--oa-warn-soft)] text-[var(--oa-warn)]"
              : row.effective && row.choice === "enabled"
                ? "bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
                : "bg-[var(--oa-fill-soft)] text-[var(--oa-ink-3)]"
          }`}
        >
          {row.statusLabel}
        </span>
        {row.isBuiltinManualOnly ? (
          <span className="shrink-0 rounded-[var(--oa-r-in)] bg-[var(--oa-warn-soft)] px-1.5 py-0.5 text-oa-micro text-[var(--oa-warn)]">
            暂不向模型开放
          </span>
        ) : null}
      </div>

      <p
        className={`text-oa-meta leading-relaxed ${
          row.isUnsupportedSchema
            ? "text-[var(--oa-warn)]"
            : "text-[var(--oa-ink-3)]"
        }`}
      >
        {row.isUnsupportedSchema
          ? (row.reasonLabel ?? definition.description)
          : definition.description}
      </p>

      <div className="oa-tnum flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-oa-micro text-[var(--oa-ink-3)]">
        {metaSegments.map((seg, idx) => (
          <span
            key={`${definition.toolId}-meta-${String(idx)}`}
            className="inline-flex items-center gap-1.5"
          >
            {idx > 0 ? (
              <span aria-hidden="true" className="text-[var(--oa-ink-4)]">
                ·
              </span>
            ) : null}
            <span>{seg}</span>
          </span>
        ))}
        {trailingNotice ? (
          <span
            className={`inline-flex items-center gap-1.5 ${
              trailingNotice.tone === "warn" ? "text-[var(--oa-warn)]" : ""
            }`}
          >
            <span aria-hidden="true" className="text-[var(--oa-ink-4)]">
              ·
            </span>
            <span>{trailingNotice.text}</span>
          </span>
        ) : null}
      </div>
    </div>
  );
}
