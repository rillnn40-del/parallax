import {
  expandNameMacros,
  type MessageNodeDto,
  type ToolResultSummary,
} from "@parallax/shared";
import { ImagePreview } from "./ChatImages.tsx";
import type { ReactNode } from "react";
import type { Components } from "react-markdown";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import { formatCleanToolTitle } from "../tools/toolPresentation.ts";
import { ResultKindIcon } from "../workbench/ResultKindIcon.tsx";
import {
  TOOL_RESULT_KIND_LABELS,
  formatResultDisplayTitle,
  formatResultShortStatus,
} from "../workbench/resultPresentation.ts";
import {
  INLINE_REF_MARKER_RE,
  type ToolResultBinding,
  isEscapedAt,
  sanitizeRefAnchor,
} from "./replyReferenceUtils.ts";

export interface ReplySources {
  readonly node: MessageNodeDto;
  readonly results: readonly ToolResultSummary[];
  readonly bindings?: readonly ToolResultBinding[];
  readonly open?: (summary: ToolResultSummary) => void;
  readonly characterName: string;
  readonly personaName: string;
  readonly disableNameMacros: boolean;
}

function visible({ node, results }: ReplySources) {
  const unique = new Map<string, ToolResultSummary>();
  for (const result of results) {
    if (
      node.role !== "assistant" ||
      result.sessionId !== node.sessionId ||
      result.sourceNodeId !== node.id ||
      result.kind === "unavailable"
    ) {
      continue;
    }
    unique.set(result.executionId, result);
  }
  return [...unique.values()];
}

export function ReplyFooter({
  sources,
  used,
}: {
  sources: ReplySources;
  used?: ReadonlySet<string>;
}) {
  const { node, open: onOpenToolResult } = sources;
  const nodeToolResults = visible(sources).filter(
    (item) => !used?.has(item.executionId),
  );
  if (!nodeToolResults.length) return null;
  return (
    <div
      data-testid={`turn-tool-results-${node.id}`}
      aria-label="本轮操作结果引用"
      className="mt-2.5 flex flex-col items-start gap-1"
    >
      {nodeToolResults.map((result) => (
        <button
          key={result.executionId}
          type="button"
          data-testid={`turn-tool-result-ref-${result.executionId}`}
          onClick={() => onOpenToolResult?.(result)}
          className="group/ref -mx-1.5 inline-flex max-w-full items-center gap-1.5 rounded-[var(--oa-r-in)] px-1.5 py-0.5 text-left text-oa-meta text-[var(--oa-gold)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-gold-soft)]"
        >
          <ResultKindIcon kind={result.kind} />
          <span className="truncate font-medium group-hover/ref:underline group-hover/ref:decoration-[var(--oa-gold-line)] group-hover/ref:underline-offset-4">
            {formatResultDisplayTitle(result)}
          </span>
          <span className="shrink-0 text-oa-micro text-[var(--oa-gold-dim)]">
            · {TOOL_RESULT_KIND_LABELS[result.kind]} ·{" "}
            {formatResultShortStatus(result)}
          </span>
        </button>
      ))}
    </div>
  );
}

interface ExpandedMarkerOffsets {
  readonly bound: ReadonlyMap<number, ToolResultSummary>;
  readonly literal: ReadonlySet<number>;
}

// Align authoritative server UTF-16 offsets (computed on stored raw node.content
// before name macro expansion and before any streaming continuation) to offsets
// inside the expanded Markdown string.
function eligibleExpandedOffsets(sources: ReplySources): ExpandedMarkerOffsets {
  const { node, bindings, characterName, personaName, disableNameMacros } =
    sources;
  const bound = new Map<number, ToolResultSummary>();
  const literal = new Set<number>();
  if (node.role !== "assistant" || !node.content.includes("[[ref:")) {
    return { bound, literal };
  }

  const serverByRawOffset = new Map<number, ToolResultSummary>();
  for (const binding of bindings ?? []) {
    if (
      binding.nodeId !== node.id ||
      binding.source.sessionId !== node.sessionId ||
      binding.source.kind === "unavailable" ||
      binding.refEnd > node.content.length
    ) {
      continue;
    }
    for (const rawOffset of binding.offsets) {
      if (rawOffset >= 0 && rawOffset < binding.refEnd) {
        serverByRawOffset.set(rawOffset, binding.source);
      }
    }
  }

  let raw = 0;
  let expanded = 0;
  for (const match of node.content.matchAll(INLINE_REF_MARKER_RE)) {
    const index = match.index;
    const prefix = node.content.slice(raw, index);
    expanded += disableNameMacros
      ? prefix.length
      : expandNameMacros(prefix, characterName, personaName).length;
    const token = match[0];
    const expandedTokenLen = disableNameMacros
      ? token.length
      : expandNameMacros(token, characterName, personaName).length;
    raw = index + token.length;
    if (!isEscapedAt(node.content, index)) {
      literal.add(expanded);
      const source = serverByRawOffset.get(index);
      if (source && source.refNumber === Number(match[1])) {
        bound.set(expanded, source);
      }
    }
    expanded += expandedTokenLen;
  }

  return { bound, literal };
}

interface MarkdownNode {
  type: string;
  value?: string;
  tagName?: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

type TextMarkerHit =
  | { readonly kind: "bound"; readonly source: ToolResultSummary }
  | { readonly kind: "degrade" };

// Entities and escape sequences can shorten a Markdown text node. Pair only
// exact literal occurrences in its source range, failing closed on ambiguity.
function textBindings(
  text: string,
  raw: string,
  start: number,
  { bound, literal }: ExpandedMarkerOffsets,
): Map<number, TextMarkerHit> {
  const hits = new Map<number, TextMarkerHit>();
  const rawTokens = new Map<string, number[]>();
  for (const match of raw.matchAll(INLINE_REF_MARKER_RE)) {
    if (isEscapedAt(raw, match.index)) {
      continue;
    }
    const token = match[0];
    const list = rawTokens.get(token);
    if (list) {
      list.push(match.index);
    } else {
      rawTokens.set(token, [match.index]);
    }
  }

  const textTokens = new Map<
    string,
    { indices: number[]; hasAnchor: boolean }
  >();
  for (const match of text.matchAll(INLINE_REF_MARKER_RE)) {
    const token = match[0];
    const entry = textTokens.get(token);
    if (entry) {
      entry.indices.push(match.index);
    } else {
      textTokens.set(token, {
        indices: [match.index],
        hasAnchor: match[2] !== undefined,
      });
    }
  }

  for (const [token, { indices: after, hasAnchor }] of textTokens) {
    const before = rawTokens.get(token);
    if (!before || before.length !== after.length) {
      continue;
    }
    before.forEach((rawIndex, i) => {
      const expandedPos = start + rawIndex;
      const textPos = after[i]!;
      const source = bound.get(expandedPos);
      if (source) {
        hits.set(textPos, { kind: "bound", source });
      } else if (hasAnchor && literal.has(expandedPos)) {
        hits.set(textPos, { kind: "degrade" });
      }
    });
  }

  return hits;
}

function formatInlineSourceLabel(source: ToolResultSummary): string {
  if (source.kind === "workspace_file" && source.fileRef) {
    const ref = source.fileRef;
    const fileName = ref.relativePath.split("/").pop() || ref.relativePath;
    const isWholeFile =
      !ref.truncated && ref.startLine === 1 && ref.endLine >= ref.totalLines;
    return isWholeFile
      ? fileName
      : `${fileName}:${String(ref.startLine)}-${String(ref.endLine)}`;
  }
  return formatResultDisplayTitle(source);
}

function inlineSource(
  source: ToolResultSummary,
  rawAnchor: string | undefined,
  open: ReplySources["open"],
  key: number,
) {
  const cleanToolName = formatCleanToolTitle(source.toolDisplayName);
  const anchorLabel = rawAnchor ? sanitizeRefAnchor(rawAnchor) : "";
  const shortLabel = anchorLabel || formatInlineSourceLabel(source);
  const tooltipText =
    source.kind === "workspace_file" && source.fileRef
      ? `${source.fileRef.workspaceAlias} · ${source.fileRef.relativePath}（第 ${String(source.fileRef.startLine)}–${String(source.fileRef.endLine)} 行）`
      : source.kind === "workspace_diff" && source.diffRef
        ? `${source.diffRef.workspaceAlias} · ${source.diffRef.relativePath}（+${String(source.diffRef.addedLines)} / -${String(source.diffRef.removedLines)} 行）`
        : source.kind === "program_run" && source.runRef
          ? `${source.runRef.programName}（${source.runRef.outcome === "launched" ? "已发出启动请求" : source.runRef.outcome === "timed_out" ? "运行超时" : `退出码 ${String(source.runRef.exitCode ?? "?")}`}）`
          : cleanToolName;
  return (
    <ActionTooltip
      key={key}
      tooltip={tooltipText}
      aria-label={`查看来源 ${String(source.refNumber)}：${tooltipText}`}
      data-testid={`reply-inline-ref-${String(source.refNumber)}`}
      onClick={() => open?.(source)}
      className="inline rounded-[2px] px-0.5 text-[var(--oa-gold)] underline decoration-[var(--oa-gold-line)] underline-offset-4 transition-[background-color,color,text-decoration-color] duration-[120ms] hover:bg-[var(--oa-gold-soft)] hover:decoration-[var(--oa-gold)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--oa-gold)]"
    >
      {shortLabel}
    </ActionTooltip>
  );
}

type Decorate = (text: string, offset: number) => ReactNode;

// Stable component identities keep focused links and code blocks mounted on
// highlight completion and workbench state changes. Entries live with the AST.
const rendered = new WeakMap<object, ReactNode>();
const components: Components = {
  span: ({ node, children, className }) =>
    node && rendered.has(node) ? (
      <>{rendered.get(node)}</>
    ) : (
      <span className={className}>{children}</span>
    ),
  div: ({ node, children }) =>
    node && rendered.has(node) ? (
      <>{rendered.get(node)}</>
    ) : (
      <div>{children}</div>
    ),
};

// Run after sanitization. Only nodes created in this pass can become controls.
// Derive the fallback list in the same walk, without a second Markdown parse.
export function replyReferences(
  sources: ReplySources,
  content: string,
  formatText: (
    text: string,
    parentTag: string | undefined,
    decorate: Decorate,
  ) => ReactNode,
) {
  const images = sources.node.role === "assistant" ? sources.node.metadata.imageSources : undefined;
  const markers = new RegExp(INLINE_REF_MARKER_RE.source + String.raw`|\[\[image:([1-9]\d?)\]\]`, "g");
  const expandedOffsets = eligibleExpandedOffsets(sources);
  const plugin = () => (tree: MarkdownNode) => {
    const used = new Set<string>();
    function visit(parent: MarkdownNode) {
      const children = parent.children;
      if (!children || ["a", "code", "pre"].includes(parent.tagName ?? "")) {
        return;
      }
      children.forEach((child, index) => {
        if (child.type !== "text") return visit(child);
        const text = child.value;
        const start = child.position?.start.offset;
        if (!text?.includes("[[") || start === undefined) return;
        const end = child.position?.end.offset;
        if (end === undefined) return;
        const hits = textBindings(
          text,
          content.slice(start, end),
          start,
          expandedOffsets,
        );
        if (!hits.size && !(images?.length && text.includes("[[image:"))) return;
        const decorate: Decorate = (part, offset) => {
          const nodes: ReactNode[] = [];
          let cursor = 0;
          for (const match of part.matchAll(markers)) {
            const position = offset + match.index;
            if (match[3] && images) {
              const source = images[Number(match[3]) - 1];
              if (!source || !sources.node.content.includes(match[0]) || isEscapedAt(text, position)) continue;
              nodes.push(part.slice(cursor, match.index), <ImagePreview key={position} inline
                sessionId={sources.node.sessionId} id={source.id} label={"引用图片 " + match[3]} />);
              cursor = match.index + match[0].length;
              continue;
            }
            const hit = hits.get(position);
            if (!hit) continue;
            const rawAnchor = match[2];
            if (hit.kind === "bound") {
              used.add(hit.source.executionId);
              nodes.push(
                part.slice(cursor, match.index),
                inlineSource(hit.source, rawAnchor, sources.open, position),
              );
              cursor = match.index + match[0].length;
            } else {
              const degraded = rawAnchor ? sanitizeRefAnchor(rawAnchor) : "";
              if (!degraded) continue;
              nodes.push(part.slice(cursor, match.index), degraded);
              cursor = match.index + match[0].length;
            }
          }
          return cursor ? [...nodes, part.slice(cursor)] : part;
        };
        const element = {
          type: "element",
          tagName: "span",
          properties: {},
          children: [child],
        };
        children[index] = element;
        rendered.set(element, formatText(text, parent.tagName, decorate));
      });
    }
    if (images?.length || expandedOffsets.bound.size || expandedOffsets.literal.size) {
      visit(tree);
    }
    const footer = {
      type: "element",
      tagName: "div",
      properties: {},
      children: [],
    };
    rendered.set(footer, <ReplyFooter sources={sources} used={used} />);
    tree.children?.push(footer);
  };
  return { plugin, components };
}
