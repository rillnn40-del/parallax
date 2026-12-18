import type { ResolveToolBindingsInput, ToolResultBindings, ToolResultSummary } from "@parallax/shared";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { SKIP, visit } from "unist-util-visit";
import { runImmediateTransaction, type SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { ACTIVE_PATH_CTE, activeResultSources } from "../sessions/branches.ts";
import { visibleWorkspaceCitationSummaries } from "../workspace/citations.ts";
import { visibleWorkspaceChangeSummaries } from "../workspace/change-records.ts";
import { visibleProgramRunSummaries } from "../programs/run-records.ts";
import { visibleDocumentCitationSummaries } from "../documents/citations.ts";
import { visibleResults } from "./result-visibility.ts";

// Existing rows (including temporarily inaccessible files) and permanent reservations
// both count. A sibling has no effect and a deletion cannot recycle a published number.
export function branchReferenceBase(db: SqliteDb, sessionId: string, leaf: string) {
  const row = db.prepare<[string, string, string, string, string, string, string, string, string], { last: number }>(`
    ${ACTIVE_PATH_CTE}
    SELECT max(
      coalesce((SELECT max(r.ref_number) FROM path p JOIN tool_results r ON r.source_node_id=p.id WHERE r.session_id=?),0),
      coalesce((SELECT max(c.ref_number) FROM path p JOIN workspace_file_citations c ON c.source_node_id=p.id WHERE c.session_id=?),0),
      coalesce((SELECT max(w.ref_number) FROM path p JOIN workspace_change_records w ON w.source_node_id=p.id WHERE w.session_id=?),0),
      coalesce((SELECT max(pr.ref_number) FROM path p JOIN program_run_records pr ON pr.source_node_id=p.id WHERE pr.session_id=?),0),
      coalesce((SELECT max(dc.ref_number) FROM path p JOIN document_citations dc ON dc.source_node_id=p.id WHERE dc.session_id=?),0),
      coalesce((SELECT max(s.last_ref) FROM path p JOIN reply_reference_scopes s ON s.node_id=p.id),0)
    ) AS last
    WHERE EXISTS (SELECT 1 FROM path WHERE parent IS NULL)
      AND EXISTS (SELECT 1 FROM sessions WHERE id=? AND active_leaf_id=?)`)
    .get(sessionId, sessionId, sessionId, sessionId, sessionId, sessionId, sessionId, sessionId, leaf);
  if (!row || !Number.isSafeInteger(row.last)) throw new AppError(409, "TOOL_RESULT_CONFLICT", "Invalid reference path.");
  return row.last;
}

export function commitReplyScope(db: SqliteDb, sessionId: string, leaf: string, nodeId: string,
  end: number, base: number, last: number) {
  if (!last) return;
  runImmediateTransaction(db, conn => {
    const inserted = conn.prepare(`INSERT INTO reply_reference_scopes(node_id,ref_end,first_ref,last_ref)
      SELECT n.id,?,?,? FROM message_nodes n JOIN sessions s ON s.id=n.session_id
      WHERE n.session_id=? AND n.id=? AND n.parent_id=? AND n.role='assistant' AND s.active_leaf_id=n.id`)
      .run(end, base + 1, last, sessionId, nodeId, leaf);
    if (!inserted.changes) throw new AppError(409, "TOOL_RESULT_CONFLICT", "Reply no longer active.");
  });
}

const markdown = unified().use(remarkParse).use(remarkGfm);
const marker = /\[\[ref:([1-9]\d{0,15})(?:\|[^[\]\r\n]+)?\]\]/g;

// Only literal markers in plain Markdown text are candidates. Parse the complete message
// (including Continue) so appended link definitions cannot leave stale clickable text.
function referenceOffsets(content: string, end: number, requested: Set<number>) {
  const offsets = new Map<number, number[]>();
  if (!content.includes("[[ref:") || end > content.length) return offsets;
  const tree = markdown.parse(content);
  visit(tree, node => {
    if (node.type === "link" || node.type === "linkReference" || node.type === "footnoteDefinition") return SKIP;
    if (node.type !== "text" || !node.position) return;
    const start = node.position.start.offset;
    const stop = node.position.end.offset;
    if (start === undefined || stop === undefined || start >= end) return;
    const raw = content.slice(start, Math.min(stop, end));
    for (const match of raw.matchAll(marker)) {
      const n = Number(match[1]);
      if (!requested.has(n) || !node.value.includes(match[0])) continue;
      let before = match.index;
      while (before && raw[before - 1] === "\\") before--;
      if ((match.index - before) % 2) continue;
      const list = offsets.get(n) ?? [];
      list.push(start + match.index);
      offsets.set(n, list);
    }
  });
  return offsets;
}

type Scope = { id: string; end: number | null; first: number; last: number; legacy: number };

export function resolveToolBindings(db: SqliteDb, sessionId: string, input: ResolveToolBindingsInput): ToolResultBindings {
  return db.transaction(() => {
    const wanted = new Map(input.messages.map(m => [m.nodeId, new Set(m.refNumbers)]));
    const numbers = new Set(input.messages.flatMap(m => m.refNumbers));
    const path = activeResultSources(db, sessionId);
    const refs = new Map<string, Map<number, ToolResultSummary>>();
    const index = (summary: ToolResultSummary) => {
      const n = summary.refNumber;
      if (!n || !numbers.has(n) || summary.kind === "unavailable") return;
      const group = refs.get(summary.sourceNodeId) ?? new Map();
      group.set(n, summary);
      refs.set(summary.sourceNodeId, group);
    };
    for (const { content, ...summary } of visibleResults(db, sessionId)) {
      if (content.kind !== "unavailable") index(summary);
    }
    for (const summary of visibleWorkspaceCitationSummaries(db, sessionId, [...numbers])) index(summary);
    for (const summary of visibleWorkspaceChangeSummaries(db, sessionId, [...numbers])) index(summary);
    for (const summary of visibleProgramRunSummaries(db, sessionId, [...numbers])) index(summary);
    for (const summary of visibleDocumentCitationSummaries(db, sessionId, [...numbers])) index(summary);

    const scopes = db.prepare<[string, string], Scope>(`
      ${ACTIVE_PATH_CTE}
      SELECT p.id, s.ref_end AS "end", s.first_ref AS "first", s.last_ref AS "last", s.legacy
      FROM path p JOIN reply_reference_scopes s ON s.node_id=p.id`).all(sessionId, sessionId);
    const byNode = new Map(scopes.map(scope => [scope.id, scope]));
    const read = db.prepare<[string, string], { content: string }>(
      "SELECT content FROM message_nodes WHERE id=? AND session_id=? AND role='assistant'");
    const inherited = new Map<number, ToolResultSummary | null>();
    const resolved = new Map<string, ToolResultBindings["bindings"]>();
    // Traverse root -> leaf, never using timestamps, sibling order or the overview window.
    for (const id of [...path.keys()].reverse()) {
      const scope = byNode.get(id);
      if (!scope) continue;
      const own = refs.get(id);
      for (let n = scope.first; n <= scope.last; n++) {
        if (!numbers.has(n)) continue;
        // Legacy reply-local numbers may collide. Even an edited/deleted duplicate
        // must not make a different historical target appear authoritative.
        inherited.set(n, inherited.has(n) ? null : own?.get(n) ?? null);
      }
      const requested = wanted.get(id);
      if (!requested || scope.end === null) continue;
      const message = read.get(id, sessionId);
      if (!message) continue;
      const matches = referenceOffsets(message.content, scope.end, requested);
      const entries: ToolResultBindings["bindings"] = [];
      for (const [n, offsets] of matches) {
        const source = scope.legacy ? own?.get(n) : inherited.get(n);
        if (source && n <= scope.last) entries.push({ nodeId: id, refEnd: scope.end, offsets, source });
      }
      resolved.set(id, entries);
    }
    return { sessionId, serverNowMs: Date.now(), bindings: input.messages.flatMap(m => resolved.get(m.nodeId) ?? []) };
  })();
}
