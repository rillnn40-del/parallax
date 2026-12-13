import { Check, Copy } from "lucide-react";
import { Children, isValidElement, type ReactNode, useEffect, useState } from "react";
import { copyTextWithFallback } from "./Primitives.tsx";

function extractPlainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractPlainText).join("");
  }
  if (isValidElement<{ readonly children?: ReactNode }>(node)) {
    return extractPlainText(node.props.children);
  }
  return "";
}

function extractLanguageFromPre(children: ReactNode): string | null {
  const first = Children.toArray(children)[0];
  if (!isValidElement<{ readonly className?: string }>(first)) {
    return null;
  }
  const cls = first.props.className ?? "";
  const match = /\blanguage-([a-z0-9_+-]+)\b/i.exec(cls);
  if (!match?.[1]) {
    return null;
  }
  const lang = match[1].toLowerCase();
  if (lang === "math") {
    return null;
  }
  return lang;
}

export function CopyableCodeBlock({
  children,
  isDocked = false,
}: {
  readonly children: ReactNode;
  readonly isDocked?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const language = extractLanguageFromPre(children);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const handleCopy = async () => {
    const codeText = extractPlainText(children).replace(/\n$/, "");
    if (await copyTextWithFallback(codeText)) setCopied(true);
  };

  return (
    <div
      data-testid="doc-code-block"
      className={`oa-code-block my-3 overflow-hidden rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] ${
        isDocked ? "bg-[var(--oa-canvas)]/55" : "bg-[var(--oa-rail)]/80"
      }`}
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--oa-rule)] px-3 py-1.5 text-oa-micro text-[var(--oa-ink-3)]">
        <span className="font-mono uppercase tracking-wider">
          {language ?? "代码"}
        </span>
        <button
          type="button"
          data-testid="doc-code-copy-btn"
          onClick={() => {
            void handleCopy();
          }}
          className="inline-flex items-center gap-1 rounded-[var(--oa-r-in)] px-1.5 py-0.5 text-oa-micro text-[var(--oa-ink-3)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
        >
          {copied ? (
            <>
              <Check
                className="size-3 text-[var(--oa-ok)]"
                aria-hidden="true"
              />
              <span className="text-[var(--oa-ok)]">已复制</span>
            </>
          ) : (
            <>
              <Copy className="size-3" aria-hidden="true" />
              <span>复制</span>
            </>
          )}
        </button>
      </div>
      <pre className="[&>code]:border-0 [&>code]:bg-transparent [&>code]:p-0 [&>code]:text-inherit overflow-x-auto px-3.5 py-3 font-mono text-oa-meta leading-[1.65] text-[var(--oa-ink-1)]">
        {children}
      </pre>
    </div>
  );
}
