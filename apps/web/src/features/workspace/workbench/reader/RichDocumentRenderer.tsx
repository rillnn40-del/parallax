import "katex/dist/katex.min.css";
import { ImageOff, ZoomIn } from "lucide-react";
import {
  Children,
  type ReactElement,
  type ReactNode,
  cloneElement,
  isValidElement,
} from "react";
import Markdown, {
  type Components,
  type Options as MarkdownOptions,
} from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import rehypeKatex from "rehype-katex";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { CopyableCodeBlock } from "../../shared/CopyableCodeBlock.tsx";
import {
  SAFE_DOC_SANITIZE_SCHEMA,
  isSafeImageSrc,
  isSafeLinkHref,
  safeMarkdownUrlTransform,
} from "../../shared/safeMarkdownUtils.ts";

export interface RichDocumentRendererProps {
  readonly content: string;
  readonly isDocked?: boolean;
  readonly findQuery?: string;
  readonly activeMatchIndex?: number;
  readonly onOpenImageZoom?: (image: {
    readonly src: string;
    readonly alt: string;
  }) => void;
}

interface HastElementLike {
  readonly type?: string;
  readonly tagName?: string;
  properties?: Record<string, unknown>;
  readonly children?: readonly HastElementLike[];
}

function rehypeAssignHeadingIds() {
  return (tree: HastElementLike) => {
    let idx = 0;
    const visit = (node: HastElementLike) => {
      if (
        node.type === "element" &&
        (node.tagName === "h1" ||
          node.tagName === "h2" ||
          node.tagName === "h3" ||
          node.tagName === "h4")
      ) {
        if (!node.properties) {
          node.properties = {};
        }
        node.properties["id"] = `doc-h-${String(idx)}`;
        idx += 1;
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          visit(child);
        }
      }
    };
    visit(tree);
  };
}

const DOC_REMARK_PLUGINS: MarkdownOptions["remarkPlugins"] = [
  remarkGfm,
  remarkMath,
];

const DOC_REHYPE_PLUGINS: MarkdownOptions["rehypePlugins"] = [
  [rehypeSanitize, SAFE_DOC_SANITIZE_SCHEMA],
  rehypeAssignHeadingIds,
  [
    rehypeKatex,
    {
      strict: "ignore",
      throwOnError: false,
      trust: false,
      maxExpand: 200,
      maxSize: 10,
    },
  ],
  [
    rehypeHighlight,
    {
      detect: false,
      ignoreMissing: true,
    },
  ],
];

function splitHighlightedText(
  text: string,
  needleLower: string,
  counter: { count: number },
  activeIndex: number,
): ReactNode {
  if (!needleLower || text.length === 0) {
    return text;
  }
  const lower = text.toLowerCase();
  const firstIdx = lower.indexOf(needleLower);
  if (firstIdx < 0) {
    return text;
  }
  const parts: ReactNode[] = [];
  let cursor = 0;
  let pos = firstIdx;
  while (pos >= 0) {
    if (pos > cursor) {
      parts.push(text.slice(cursor, pos));
    }
    const matchIndex = counter.count;
    counter.count += 1;
    const isActive = matchIndex === activeIndex;
    parts.push(
      <mark
        key={`m-${String(matchIndex)}`}
        data-doc-find-idx={matchIndex}
        data-active-match={isActive ? "true" : undefined}
        className={
          isActive
            ? "rounded-[2px] bg-[var(--oa-gold)] px-0.5 text-[var(--oa-canvas)]"
            : "rounded-[2px] bg-[var(--oa-gold-soft)] px-0.5 text-[var(--oa-gold)]"
        }
      >
        {text.slice(pos, pos + needleLower.length)}
      </mark>,
    );
    cursor = pos + needleLower.length;
    pos = lower.indexOf(needleLower, cursor);
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts;
}

function applyFindHighlight(
  children: ReactNode,
  needleLower: string,
  counter: { count: number },
  activeIndex: number,
): ReactNode {
  if (!needleLower) {
    return children;
  }
  return Children.map(children, (child) => {
    if (typeof child === "string") {
      return splitHighlightedText(child, needleLower, counter, activeIndex);
    }
    if (isValidElement<{ readonly className?: string; readonly children?: ReactNode }>(child)) {
      const cls = child.props.className ?? "";
      // Never tamper with KaTeX internal DOM structure.
      if (cls.includes("katex")) {
        return child;
      }
      if (child.props.children !== undefined) {
        return cloneElement(
          child as ReactElement<{ readonly children?: ReactNode }>,
          undefined,
          applyFindHighlight(
            child.props.children,
            needleLower,
            counter,
            activeIndex,
          ),
        );
      }
    }
    return child;
  });
}

/**
 * Lazy-loaded read-only document renderer with independent sans-serif typography.
 * Supports Markdown, GFM tables, offline KaTeX inline/block formulas, offline
 * syntax-highlighted copyable code blocks, and strictly controlled image preview.
 * Never executes HTML, never applies RP serif typography or curly-quote conversion,
 * and never fetches remote http/https images.
 */
export function RichDocumentRenderer({
  content,
  isDocked = false,
  findQuery = "",
  activeMatchIndex = 0,
  onOpenImageZoom,
}: RichDocumentRendererProps) {
  const needleLower = findQuery.trim().toLowerCase();
  const findCounter = { count: 0 };

  const decorate = (nodes: ReactNode): ReactNode =>
    needleLower
      ? applyFindHighlight(nodes, needleLower, findCounter, activeMatchIndex)
      : nodes;

  const components: Components = {
    h1: ({ id, children }) => (
      <h1
        id={id}
        className="mt-5 mb-2.5 scroll-mt-4 border-b border-[var(--oa-rule)] pb-1.5 text-oa-title font-semibold tracking-tight text-[var(--oa-ink-1)] first:mt-0"
      >
        {decorate(children)}
      </h1>
    ),
    h2: ({ id, children }) => (
      <h2
        id={id}
        className="mt-5 mb-2 scroll-mt-4 text-oa-lead font-semibold tracking-tight text-[var(--oa-ink-1)] first:mt-0"
      >
        {decorate(children)}
      </h2>
    ),
    h3: ({ id, children }) => (
      <h3
        id={id}
        className="mt-4 mb-1.5 scroll-mt-4 text-oa-body font-semibold text-[var(--oa-ink-1)] first:mt-0"
      >
        {decorate(children)}
      </h3>
    ),
    h4: ({ id, children }) => (
      <h4
        id={id}
        className="mt-3.5 mb-1 scroll-mt-4 text-oa-ctl font-semibold text-[var(--oa-ink-2)] first:mt-0"
      >
        {decorate(children)}
      </h4>
    ),
    p: ({ children }) => (
      <p className="mb-3 text-[var(--oa-ink-1)] last:mb-0">
        {decorate(children)}
      </p>
    ),
    strong: ({ children }) => (
      <strong className="font-semibold text-[var(--oa-ink-1)]">
        {children}
      </strong>
    ),
    em: ({ children }) => (
      <em className="italic text-[var(--oa-ink-2)]">{children}</em>
    ),
    blockquote: ({ children }) => (
      <blockquote className="my-3 border-l-2 border-[var(--oa-gold-line)] pl-3.5 text-[var(--oa-ink-2)]">
        {decorate(children)}
      </blockquote>
    ),
    ul: ({ children }) => (
      <ul className="my-2.5 list-disc space-y-1 pl-5 text-[var(--oa-ink-1)]">
        {children}
      </ul>
    ),
    ol: ({ children }) => (
      <ol className="my-2.5 list-decimal space-y-1 pl-5 text-[var(--oa-ink-1)]">
        {children}
      </ol>
    ),
    li: ({ children }) => <li>{decorate(children)}</li>,
    hr: () => <hr className="my-4 border-0 border-t border-[var(--oa-rule)]" />,
    a: ({ href, children }) => {
      if (!isSafeLinkHref(href)) {
        return <span className="text-[var(--oa-ink-2)]">{decorate(children)}</span>;
      }
      const isExternal = /^https?:\/\//i.test(href);
      return (
        <a
          href={href}
          target={isExternal ? "_blank" : undefined}
          rel={isExternal ? "noopener noreferrer nofollow" : undefined}
          className="text-[var(--oa-gold)] underline decoration-[var(--oa-gold-line)] underline-offset-4 transition-colors hover:text-[var(--oa-ink-1)]"
        >
          {decorate(children)}
        </a>
      );
    },
    img: ({ src, alt }) => {
      if (!isSafeImageSrc(src)) {
        return (
          <span
            data-testid="doc-blocked-image"
            className="my-2 inline-flex items-center gap-1.5 rounded-[var(--oa-r-ctl)] border border-[var(--oa-rule)] bg-[var(--oa-field)] px-2.5 py-1 text-oa-micro text-[var(--oa-ink-3)]"
          >
            <ImageOff className="size-3.5 shrink-0" aria-hidden="true" />
            <span>已拦截外部图片{alt ? `：${alt}` : ""}</span>
          </span>
        );
      }
      const cleanAlt = alt?.trim() || "结果图片预览";
      return (
        <span className="my-3 block">
          <button
            type="button"
            data-testid="doc-safe-image-trigger"
            aria-label={`放大查看图片：${cleanAlt}`}
            onClick={() =>
              onOpenImageZoom?.({
                src: src.trim(),
                alt: cleanAlt,
              })
            }
            className={`group/img relative block max-w-full overflow-hidden rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] text-left focus-visible:outline-none ${
              isDocked ? "bg-[var(--oa-canvas)]/50" : "bg-[var(--oa-rail)]/50"
            }`}
          >
            <img
              src={src.trim()}
              alt={cleanAlt}
              loading="lazy"
              className="block max-h-[360px] max-w-full object-contain"
            />
            <span className="pointer-events-none absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-full bg-[var(--oa-canvas)]/85 px-2 py-0.5 text-oa-micro text-[var(--oa-ink-2)] opacity-0 transition-opacity duration-[120ms] group-hover/img:opacity-100">
              <ZoomIn className="size-3" aria-hidden="true" />
              <span>缩放</span>
            </span>
          </button>
          {alt ? (
            <span className="mt-1 block text-oa-micro text-[var(--oa-ink-3)]">
              {alt}
            </span>
          ) : null}
        </span>
      );
    },
    pre: ({ children }) => (
      <CopyableCodeBlock isDocked={isDocked}>{children}</CopyableCodeBlock>
    ),
    code: ({ className, children }) => {
      const isFencedOrHighlighted =
        Boolean(className) &&
        (/\blanguage-/.test(className ?? "") || /\bhljs\b/.test(className ?? ""));
      if (isFencedOrHighlighted) {
        return <code className={className}>{decorate(children)}</code>;
      }
      return (
        <code className="rounded-[4px] bg-[var(--oa-fill)] px-1.5 py-0.5 font-mono text-[0.88em] text-[var(--oa-ink-1)]">
          {decorate(children)}
        </code>
      );
    },
    table: ({ children }) => (
      <div className="my-3 overflow-x-auto rounded-[var(--oa-r-card)] border border-[var(--oa-rule)]">
        <table className="w-full border-collapse text-left text-oa-meta">
          {children}
        </table>
      </div>
    ),
    thead: ({ children }) => (
      <thead className="bg-[var(--oa-field)] text-[var(--oa-ink-2)]">
        {children}
      </thead>
    ),
    th: ({ children }) => (
      <th className="border-b border-[var(--oa-rule)] px-3 py-2 font-medium">
        {decorate(children)}
      </th>
    ),
    td: ({ children }) => (
      <td className="border-t border-[var(--oa-rule)] px-3 py-2 align-top text-[var(--oa-ink-1)]">
        {decorate(children)}
      </td>
    ),
  };

  return (
    <div data-testid="doc-rich-content" className="oa-doc-prose">
      <Markdown
        remarkPlugins={DOC_REMARK_PLUGINS}
        rehypePlugins={DOC_REHYPE_PLUGINS}
        urlTransform={safeMarkdownUrlTransform}
        components={components}
      >
        {content}
      </Markdown>
    </div>
  );
}

export default RichDocumentRenderer;
