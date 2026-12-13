import { Eye, EyeOff, RotateCcw, Trash2 } from "lucide-react";
import { useId, useState } from "react";

export interface MaskedSecretInputProps {
  readonly id?: string;
  readonly label: string;
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly maxLength?: number;
  readonly testId?: string;
  readonly toggleTestId?: string;
  readonly hasSavedSecret?: boolean;
  readonly savedMask?: string;
  /** Optional custom status text next to the label when a secret is already stored. */
  readonly savedSummaryText?: string;
  /** Enables toggling an explicit write-only clear flag (e.g. nullable MCP bearerToken). */
  readonly allowClear?: boolean;
  readonly cleared?: boolean;
  readonly onClearedChange?: (cleared: boolean) => void;
  readonly clearLabel?: string;
  readonly cancelClearLabel?: string;
  readonly clearedPlaceholder?: string;
  readonly clearTestId?: string;
  readonly hint?: string;
  readonly error?: string;
  readonly showLabel?: string;
  readonly hideLabel?: string;
  readonly className?: string;
}

/**
 * Shared write-only masked credential input (R-F).
 * Never displays or pre-fills plaintext stored secrets; shows only a server-provided mask
 * and keeps all draft edits strictly write-only in local component state.
 */
export function MaskedSecretInput({
  id,
  label,
  value,
  onChange,
  placeholder,
  disabled = false,
  maxLength = 4096,
  testId,
  toggleTestId,
  hasSavedSecret = false,
  savedMask = "",
  savedSummaryText,
  allowClear = false,
  cleared = false,
  onClearedChange,
  clearLabel = "清除已有凭据",
  cancelClearLabel = "取消清除",
  clearedPlaceholder = "保存后将清除已有凭据",
  clearTestId,
  hint,
  error,
  showLabel = "显示密钥",
  hideLabel = "隐藏密钥",
  className = "",
}: MaskedSecretInputProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const hintId = `${inputId}-hint`;
  const errorId = `${inputId}-error`;
  const [revealed, setRevealed] = useState(false);

  const isCleared = allowClear && hasSavedSecret && cleared;
  const effectiveDisabled = disabled || isCleared;
  const describedBy =
    [error ? errorId : null, hint ? hintId : null]
      .filter((item): item is string => item !== null)
      .join(" ") || undefined;

  const summary =
    savedSummaryText ??
    (hasSavedSecret && savedMask
      ? `已保存：${savedMask}（留空保持不变）`
      : hasSavedSecret
        ? "已保存凭据（留空保持不变）"
        : "");

  return (
    <div className={className}>
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-oa-meta text-[var(--oa-ink-3)]">
        <label htmlFor={inputId}>{label}</label>
        <div className="flex flex-wrap items-center gap-2">
          {summary ? (
            <span
              className={`font-mono text-oa-micro ${
                isCleared ? "line-through opacity-60" : ""
              }`}
            >
              {summary}
            </span>
          ) : null}
          {allowClear && hasSavedSecret && onClearedChange ? (
            <button
              type="button"
              data-testid={clearTestId}
              disabled={disabled}
              onClick={() => {
                const nextCleared = !isCleared;
                if (nextCleared && value.length > 0) {
                  onChange("");
                }
                onClearedChange(nextCleared);
              }}
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-oa-micro transition-colors duration-[120ms] disabled:cursor-not-allowed disabled:opacity-40 ${
                isCleared
                  ? "bg-[var(--oa-warn-soft)] text-[var(--oa-warn)] hover:bg-[var(--oa-fill)]"
                  : "text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-danger)]"
              }`}
            >
              {isCleared ? (
                <>
                  <RotateCcw className="size-3" aria-hidden="true" />
                  <span>{cancelClearLabel}</span>
                </>
              ) : (
                <>
                  <Trash2 className="size-3" aria-hidden="true" />
                  <span>{clearLabel}</span>
                </>
              )}
            </button>
          ) : null}
        </div>
      </div>

      <div
        className={`flex items-center rounded-[var(--oa-r-card)] border bg-[var(--oa-field)] transition-[border-color,background-color] duration-[140ms] focus-within:bg-[var(--oa-field-focus)] ${
          error
            ? "border-[var(--oa-danger-line)] focus-within:border-[var(--oa-danger)]"
            : "border-[var(--oa-line-soft)] hover:border-[var(--oa-line)] focus-within:border-[var(--oa-line-hover)]"
        }`}
      >
        <input
          id={inputId}
          data-testid={testId}
          type={revealed ? "text" : "password"}
          autoComplete="new-password"
          spellCheck={false}
          maxLength={maxLength}
          disabled={effectiveDisabled}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          value={value}
          placeholder={isCleared ? clearedPlaceholder : placeholder}
          onChange={(e) => onChange(e.target.value)}
          className="min-w-0 flex-1 bg-transparent px-3.5 py-2 font-mono text-oa-body text-[var(--oa-ink-1)] placeholder:font-sans placeholder:text-[var(--oa-ink-3)] focus:outline-none focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45"
        />
        <button
          type="button"
          data-testid={toggleTestId}
          disabled={effectiveDisabled}
          aria-label={revealed ? hideLabel : showLabel}
          onClick={() => setRevealed((prev) => !prev)}
          className="mr-1.5 inline-flex size-8 shrink-0 items-center justify-center rounded-[var(--oa-r-in)] text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          {revealed ? (
            <EyeOff className="size-4" aria-hidden="true" />
          ) : (
            <Eye className="size-4" aria-hidden="true" />
          )}
        </button>
      </div>

      {error ? (
        <p id={errorId} role="alert" className="mt-1.5 text-oa-micro text-[var(--oa-danger)]">
          {error}
        </p>
      ) : null}
      {hint ? (
        <p id={hintId} className="mt-1.5 text-oa-micro leading-relaxed text-[var(--oa-ink-3)]">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
