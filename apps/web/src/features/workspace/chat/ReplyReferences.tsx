import { expandNameMacros, WORKSPACE_LIMITS, type MessageNodeDto, type ToolResultSummary } from "@parallax/shared";
import type { ReactNode } from "react";
import type { Components } from "react-markdown";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import { formatCleanToolTitle } from "../tools/toolPresentation.ts";
import { ResultKindIcon } from "../workbench/ResultKindIcon.tsx";
import { TOOL_RESULT_KIND_LABELS, formatResultShortStatus } from "../workbench/resultPresentation.ts";

export interface ReplySources {
  readonly node: MessageNodeDto;
  readonly results: readonly ToolResultSummary[];
  readonly open: (summary: ToolResultSummary) => void;
  readonly characterName: string;
  readonly personaName: string;
  readonly disableNameMacros: boolean;
}

function visible({ node, results }: ReplySources) {
  const unique = new Map<string, ToolResultSummary>();
  for (const result of results) {
    if (node.role !== "assistant" || result.sessionId !== node.sessionId ||
        result.sourceNodeId !== node.id || result.kind === "unavailable") continue;
    unique.set(result.executionId, result);
  }
  return [...unique.values()];
}

export function ReplyFooter({ sources, used }: { sources: ReplySources; used?: ReadonlySet<string> }) {
  const { node, open: onOpenToolResult } = sources;
  const nodeToolResults = visible(sources).filter(item => !used?.has(item.executionId));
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
            onClick={() => onOpenToolResult(result)}
            className="group/ref -mx-1.5 inline-flex max-w-full items-center gap-1.5 rounded-[var(--oa-r-in)] px-1.5 py-0.5 text-left text-oa-meta text-[var(--oa-gold)] transition-[background-color,color] duration-[120ms] hover:bg-[var(--oa-gold-soft)]"
          >
            <ResultKindIcon kind={result.kind} />
            <span className="truncate font-medium group-hover/ref:underline group-hover/ref:decoration-[var(--oa-gold-line)] group-hover/ref:underline-offset-4">
              {formatCleanToolTitle(result.toolDisplayName)}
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

const marker = /\[\[ref:([1-9]\d*)\]\]/g;

// Match literal tokens in the committed prefix, not tokens introduced by name
// expansion, a continuation, or a later streaming partial. Offsets are UTF-16.
function eligibleOffsets(sources: ReplySources) {
  const { node, characterName, personaName, disableNameMacros } = sources;
  const bindings = new Map<number, ToolResultSummary | null>();
  for (const item of visible(sources)) {
    const { refNumber, refEnd } = item;
    if (!refNumber || !Number.isSafeInteger(refNumber) || refNumber < 1 || refNumber > WORKSPACE_LIMITS.maxReplyRefs ||
        refEnd === undefined || !Number.isSafeInteger(refEnd) || refEnd > node.content.length) continue;
    bindings.set(refNumber, bindings.has(refNumber) ? null : item);
  }
  const offsets = new Map<number, ToolResultSummary>();
  let raw = 0;
  let expanded = 0;
  for (const match of node.content.matchAll(marker)) {
    const prefix = node.content.slice(raw, match.index);
    expanded += disableNameMacros ? prefix.length : expandNameMacros(prefix, characterName, personaName).length;
    raw = match.index + match[0].length;
    const ref = bindings.get(Number(match[1]));
    if (ref?.refEnd !== undefined && raw <= ref.refEnd) offsets.set(expanded, ref);
    expanded += match[0].length;
  }
  return offsets;
}

interface MarkdownNode {
  type: string;
  value?: string;
  tagName?: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

// Entities and escape sequences can shorten a Markdown text node. Pair only
// literal occurrences in its source range, failing closed on ambiguous counts.
function textBindings(text: string, raw: string, start: number, offsets: ReadonlyMap<number, ToolResultSummary>) {
  const hits = new Map<number, ToolResultSummary>();
  for (let number = 1; number <= WORKSPACE_LIMITS.maxReplyRefs; number++) {
    const token = `[[ref:${number}]]`;
    if (!text.includes(token)) continue;
    const positions = (value: string) => {
      const indices: number[] = [];
      for (let i = value.indexOf(token); i >= 0; i = value.indexOf(token, i + token.length)) indices.push(i);
      return indices;
    };
    const before = positions(raw);
    const after = positions(text);
    if (before.length !== after.length) continue;
    before.forEach((index, i) => {
      const ref = offsets.get(start + index);
      if (ref?.refNumber === number) hits.set(after[i]!, ref);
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
  return formatCleanToolTitle(source.toolDisplayName);
}

function inlineSource(source: ToolResultSummary, open: ReplySources["open"], key: number) {
  const cleanTitle = formatCleanToolTitle(source.toolDisplayName);
  const shortLabel = formatInlineSourceLabel(source);
  const tooltipText =
    source.kind === "workspace_file" && source.fileRef
      ? `${source.fileRef.workspaceAlias} · ${source.fileRef.relativePath}（第 ${String(source.fileRef.startLine)}–${String(source.fileRef.endLine)} 行）`
      : cleanTitle;
  return (
    <ActionTooltip
      key={key}
      tooltip={tooltipText}
      aria-label={`查看来源 ${source.refNumber}：${tooltipText}`}
      data-testid={`reply-inline-ref-${String(source.refNumber)}`}
      onClick={() => open(source)}
      className="mx-0.5 inline-flex max-w-[16rem] items-center gap-1 rounded-[var(--oa-r-in)] border border-[var(--oa-line-soft)] bg-[var(--oa-fill-soft)] px-1.5 py-[1px] align-baseline font-sans text-oa-micro text-[var(--oa-gold)] transition-[background-color,border-color,color] duration-[120ms] hover:border-[var(--oa-gold-line)] hover:bg-[var(--oa-gold-soft)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--oa-gold)]"
    >
      <span className="shrink-0 opacity-90">
        <ResultKindIcon kind={source.kind} />
      </span>
      <span className="truncate">{shortLabel}</span>
    </ActionTooltip>
  );
}

type Decorate = (text: string, offset: number) => ReactNode;

// Stable component identities keep focused links and code blocks mounted on
// highlight completion and workbench state changes. Entries live with the AST.
const rendered = new WeakMap<object, ReactNode>();
const components: Components = {
  span: ({ node, children, className }) => node && rendered.has(node)
    ? <>{rendered.get(node)}</> : <span className={className}>{children}</span>,
  div: ({ node, children }) => node && rendered.has(node)
    ? <>{rendered.get(node)}</> : <div>{children}</div>,
};

// Run after sanitization. Only nodes created in this pass can become controls.
// Derive the fallback list in the same walk, without a second Markdown parse.
export function replyReferences(sources: ReplySources, content: string,
  formatText: (text: string, parentTag: string | undefined, decorate: Decorate) => ReactNode) {
  const offsets = eligibleOffsets(sources);
  const plugin = () => (tree: MarkdownNode) => {
    const used = new Set<string>();
    function visit(parent: MarkdownNode) {
      const children = parent.children;
      if (!children || ["a", "code", "pre"].includes(parent.tagName ?? "")) return;
      children.forEach((child, index) => {
        if (child.type !== "text") return visit(child);
        const text = child.value;
        const start = child.position?.start.offset;
        if (!text?.includes("[[ref:") || start === undefined) return;
        const end = child.position?.end.offset;
        if (end === undefined) return;
        const hits = textBindings(text, content.slice(start, end), start, offsets);
        if (!hits.size) return;
        const decorate: Decorate = (part, offset) => {
          const nodes: ReactNode[] = [];
          let cursor = 0;
          for (const match of part.matchAll(marker)) {
            const position = offset + match.index;
            const ref = hits.get(position);
            if (!ref) continue;
            used.add(ref.executionId);
            nodes.push(part.slice(cursor, match.index), inlineSource(ref, sources.open, position));
            cursor = match.index + match[0].length;
          }
          return cursor ? [...nodes, part.slice(cursor)] : part;
        };
        const element = { type: "element", tagName: "span", properties: {}, children: [child] };
        children[index] = element;
        rendered.set(element, formatText(text, parent.tagName, decorate));
      });
    }
    if (offsets.size) visit(tree);
    const footer = { type: "element", tagName: "div", properties: {}, children: [] };
    rendered.set(footer, <ReplyFooter sources={sources} used={used} />);
    tree.children?.push(footer);
  };
  return { plugin, components };
}
