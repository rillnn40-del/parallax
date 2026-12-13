import { AlertTriangle, RotateCcw } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { OaButton } from "../../shared/Primitives.tsx";

export interface DocumentReaderErrorBoundaryProps {
  readonly fallbackText: string;
  readonly resetKey: string;
  readonly children: ReactNode;
}

interface DocumentReaderErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Panel-level error boundary isolating lazy-loaded rich Markdown/math/code
 * rendering from the rest of the workspace. On failure, falls back cleanly to
 * safe plain text with a manual retry button.
 */
export class DocumentReaderErrorBoundary extends Component<
  DocumentReaderErrorBoundaryProps,
  DocumentReaderErrorBoundaryState
> {
  constructor(props: DocumentReaderErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(): DocumentReaderErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Intentionally handled via fallback UI; avoid logging untrusted document bodies.
  }

  override componentDidUpdate(prevProps: DocumentReaderErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div
        data-testid="doc-reader-error-fallback"
        className="space-y-3"
        role="alert"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)]/50 px-3.5 py-2.5 text-oa-meta text-[var(--oa-ink-2)]">
          <div className="flex items-center gap-2">
            <AlertTriangle
              className="size-4 shrink-0 text-[var(--oa-warn)]"
              aria-hidden="true"
            />
            <span>文档渲染遇到异常，已自动回退为安全原文显示。</span>
          </div>
          <OaButton
            variant="ghost"
            size="sm"
            onClick={() => this.setState({ hasError: false })}
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            <span>重试渲染</span>
          </OaButton>
        </div>
        <pre className="overflow-x-auto rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] bg-[var(--oa-field)] p-3.5 font-mono text-oa-meta leading-[1.68] whitespace-pre-wrap text-[var(--oa-ink-1)]">
          {this.props.fallbackText}
        </pre>
      </div>
    );
  }
}
