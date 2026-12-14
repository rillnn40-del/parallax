import { Children, type ReactNode, useEffect, useState } from "react";
import Markdown, {
  type Components,
  type Options as MarkdownOptions,
} from "react-markdown";
import { CopyableCodeBlock } from "../shared/CopyableCodeBlock.tsx";
import { replyReferences, type ReplySources } from "./ReplyReferences.tsx";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import {
  SAFE_MARKDOWN_SANITIZE_SCHEMA,
  isSafeImageSrc,
  isSafeLinkHref,
  safeMarkdownUrlTransform,
} from "../shared/safeMarkdownUtils.ts";

export { isSafeImageSrc, isSafeLinkHref };

export interface SafeRpMarkdownProps {
  readonly content: string;
  readonly className?: string;
  readonly streaming?: boolean;
  readonly sources?: ReplySources;
}

/**
 * Matches Chinese/ASCII dialogue quotes and full-width inner-thought parentheses
 * to render the three typographic voices without any raw HTML injection.
 */
const VOICE_SEGMENT_RE =
  /(「[^」\n]+」|『[^』\n]+』|“[^”\n]+”|"[^"\n]+"|（[^）\n]+）)/g;

const PAIRED_STRAIGHT_QUOTES_RE = /"([^"\n]+)"/g;

/**
 * Converts paired ASCII straight quotes (`"..."`) to Chinese curly quotes
 * (`“...”`) for display only without altering persisted message text.
 */
export function formatPairedStraightQuotes(text: string): string {
  if (!text.includes('"')) {
    return text;
  }
  return text.replace(PAIRED_STRAIGHT_QUOTES_RE, "“$1”");
}

const REMARK_PLUGINS: MarkdownOptions["remarkPlugins"] = [remarkGfm];

const REHYPE_PLUGINS: NonNullable<MarkdownOptions["rehypePlugins"]> = [
  [rehypeSanitize, SAFE_MARKDOWN_SANITIZE_SCHEMA],
];

function countUnpairedQuotesInText(text: string): number {
  if (!text.includes('"')) {
    return 0;
  }
  const stripped = text
    .replace(VOICE_SEGMENT_RE, "")
    .replace(PAIRED_STRAIGHT_QUOTES_RE, "");
  let count = 0;
  for (const ch of stripped) {
    if (ch === '"') {
      count += 1;
    }
  }
  return count;
}

function renderThreeVoiceText(
  text: string,
  nextUnpairedQuote?: () => string,
  decorate: (text: string, offset: number) => ReactNode = text => text,
): ReactNode {
  if (text.length === 0) {
    return text;
  }

  const replaceUnmatched = (slice: string): string => {
    if (!slice.includes('"')) {
      return slice;
    }
    const withPairs = formatPairedStraightQuotes(slice);
    if (!nextUnpairedQuote || !withPairs.includes('"')) {
      return withPairs;
    }
    return withPairs.replace(/"/g, () => nextUnpairedQuote());
  };

  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let matchIndex = 0;

  for (const match of text.matchAll(VOICE_SEGMENT_RE)) {
    const matched = match[0];
    const start = match.index;
    if (start === undefined) {
      continue;
    }
    if (start > lastIndex) {
      parts.push(decorate(replaceUnmatched(text.slice(lastIndex, start)), lastIndex));
    }
    const isThought = matched.startsWith("（");
    parts.push(
      <span
        key={`v-${String(matchIndex)}-${String(start)}`}
        className={isThought ? "oa-voice-thought" : "oa-voice-dialogue"}
      >
        {decorate(formatPairedStraightQuotes(matched), start)}
      </span>,
    );
    lastIndex = start + matched.length;
    matchIndex += 1;
  }

  if (parts.length === 0) {
    return decorate(replaceUnmatched(text), 0);
  }
  if (lastIndex < text.length) {
    parts.push(decorate(replaceUnmatched(text.slice(lastIndex)), lastIndex));
  }
  return parts;
}

function mapVoiceChildren(children: ReactNode): ReactNode {
  const list = Children.toArray(children);
  let unpairedCount = 0;
  for (const child of list) {
    if (typeof child === "string") {
      unpairedCount += countUnpairedQuotesInText(child);
    }
  }
  let openQuote = true;
  const nextUnpairedQuote =
    unpairedCount >= 2 && unpairedCount % 2 === 0
      ? () => {
          const glyph = openQuote ? "“" : "”";
          openQuote = !openQuote;
          return glyph;
        }
      : undefined;

  return Children.map(children, (child) =>
    typeof child === "string"
      ? renderThreeVoiceText(child, nextUnpairedQuote)
      : child,
  );
}

function mapInlineQuotes(children: ReactNode): ReactNode {
  return Children.map(children, (child) =>
    typeof child === "string" ? formatPairedStraightQuotes(child) : child,
  );
}

const MARKDOWN_COMPONENTS: Components = {
  p: ({ children }) => (
    <p className="oa-voice-narration my-3.5 first:mt-0 last:mb-0">
      {mapVoiceChildren(children)}
    </p>
  ),
  em: ({ children }) => (
    <em className="oa-voice-thought not-italic">{mapInlineQuotes(children)}</em>
  ),
  strong: ({ children }) => (
    <strong className="font-medium text-[var(--oa-ink-1)]">
      {mapInlineQuotes(children)}
    </strong>
  ),
  del: ({ children }) => (
    <del className="text-[var(--oa-ink-3)] line-through">{children}</del>
  ),
  blockquote: ({ children }) => (
    <blockquote className="my-3.5 border-l-2 border-[var(--oa-gold-line)] pl-3.5 text-[var(--oa-ink-2)]">
      {children}
    </blockquote>
  ),
  pre: ({ children }) => <CopyableCodeBlock>{children}</CopyableCodeBlock>,
  code: ({ className, children }) => (
    <code className={className || "rounded-[var(--oa-r-in)] border border-[var(--oa-line-soft)] bg-[var(--oa-field)] px-1.5 py-0.5 font-mono text-oa-ctl text-[var(--oa-ink-1)]"}>
      {children}
    </code>
  ),
  ul: ({ children }) => (
    <ul className="oa-voice-narration my-3 list-disc space-y-1.5 pl-5">
      {children}
    </ul>
  ),
  ol: ({ children }) => (
    <ol className="oa-voice-narration my-3 list-decimal space-y-1.5 pl-5">
      {children}
    </ol>
  ),
  li: ({ children }) => (
    <li className="leading-[1.85]">{mapVoiceChildren(children)}</li>
  ),
  h1: ({ children }) => (
    <h1 className="mt-5 mb-2 font-sans text-oa-title font-semibold text-[var(--oa-ink-1)] first:mt-0">
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2 className="mt-4 mb-2 font-sans text-oa-prose font-semibold text-[var(--oa-ink-1)] first:mt-0">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="mt-3.5 mb-1.5 font-sans text-oa-input font-medium text-[var(--oa-ink-1)] first:mt-0">
      {children}
    </h3>
  ),
  h4: ({ children }) => (
    <h4 className="mt-3 mb-1 font-sans text-oa-body font-medium text-[var(--oa-ink-2)] first:mt-0">
      {children}
    </h4>
  ),
  hr: () => <hr className="my-5 border-[var(--oa-rule)]" />,
  a: ({ href, children }) => {
    if (!isSafeLinkHref(href)) {
      return (
        <span className="text-[var(--oa-ink-3)] underline decoration-[var(--oa-line)] underline-offset-3">
          {children}
        </span>
      );
    }
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer noopener"
        className="text-[var(--oa-ink-1)] underline decoration-[var(--oa-line-hover)] underline-offset-4 transition-colors duration-[140ms] hover:decoration-[var(--oa-ink-2)]"
      >
        {children}
      </a>
    );
  },
  img: ({ src, alt }) => {
    if (!isSafeImageSrc(src)) {
      return (
        <span className="inline-flex items-center rounded-full border border-[var(--oa-line)] px-2.5 py-0.5 font-sans text-oa-micro text-[var(--oa-ink-3)]">
          [已拦截外部图片{alt ? `：${alt}` : ""}]
        </span>
      );
    }
    return (
      <img
        src={src.trim()}
        alt={alt ?? ""}
        loading="lazy"
        className="my-3 max-h-80 rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)] object-contain"
      />
    );
  },
  table: ({ children }) => (
    <div className="my-3.5 overflow-x-auto rounded-[var(--oa-r-card)] border border-[var(--oa-line-soft)]">
      <table className="w-full border-collapse text-left font-sans text-oa-ctl">
        {children}
      </table>
    </div>
  ),
  thead: ({ children }) => (
    <thead className="border-b border-[var(--oa-rule)] bg-[var(--oa-fill-soft)] text-[var(--oa-ink-1)]">
      {children}
    </thead>
  ),
  tbody: ({ children }) => (
    <tbody className="divide-y divide-[var(--oa-rule)] text-[var(--oa-ink-2)]">
      {children}
    </tbody>
  ),
  th: ({ children }) => (
    <th className="px-3 py-2 font-medium text-[var(--oa-ink-1)]">{children}</th>
  ),
  td: ({ children }) => <td className="px-3 py-2">{children}</td>,
};

// Keep a plain, copyable block on screen while the optional highlighter loads.
// No Suspense boundary or async work on the common prose-only path.
type Highlight = typeof import("rehype-highlight").default;
let loadedHighlight: Highlight | undefined;
function useCodeHighlight(content: string, streaming: boolean) {
  const requested = !streaming && /(?:^|\n)[ \t>]*(?:\x60{3,}|~{3,})/.test(content);
  const [highlight, setHighlight] = useState(() => loadedHighlight);
  useEffect(() => {
    if (!requested || highlight) return;
    let current = true;
    void import("rehype-highlight").then(module => {
      loadedHighlight = module.default;
      if (current) setHighlight(() => module.default);
    }).catch(() => { /* Offline chunk unavailable: leave the sanitized plain code intact. */ });
    return () => { current = false; };
  }, [requested, highlight]);
  return requested ? highlight : undefined;
}

export function SafeRpMarkdown({
  content,
  className = "",
  streaming = false,
  sources,
}: SafeRpMarkdownProps) {
  const highlight = useCodeHighlight(content, streaming);
  const refs = sources && replyReferences(sources, content, (text, parentTag, decorate) =>
    parentTag === "p" || parentTag === "li"
      ? renderThreeVoiceText(text, undefined, decorate)
      : parentTag === "strong" || parentTag === "em"
        ? decorate(formatPairedStraightQuotes(text), 0)
        : decorate(text, 0));
  const plugins: MarkdownOptions["rehypePlugins"] = [...REHYPE_PLUGINS];
  if (highlight) plugins.push([highlight, { detect: false }]);
  if (refs) plugins.push(refs.plugin);
  return (
    <div className={`break-words ${className}`}>
      <Markdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={plugins}
        urlTransform={safeMarkdownUrlTransform}
        components={refs ? { ...MARKDOWN_COMPONENTS, ...refs.components } : MARKDOWN_COMPONENTS}
      >
        {content}
      </Markdown>
    </div>
  );
}
