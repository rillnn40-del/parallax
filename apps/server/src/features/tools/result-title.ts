import type { ToolResultContent } from "@parallax/shared";
import type { PrivateText } from "../mcp/privacy.ts";

function compact(value: string): string {
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, " ").replace(/\s+/gu, " ").trim();
  return text.length <= 80 ? text : text.slice(0, 79).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function candidate(value: unknown, blocked: PrivateText) {
  if (typeof value !== "string" || !value.trim() || blocked(value)) return;
  let text = value.trim();
  // URLs contribute only origin host and path, never userinfo, query or fragment.
  if (/^https?:\/\/\S+$/i.test(text)) {
    try {
      const url = new URL(text);
      text = url.host + (url.pathname === "/" ? "" : url.pathname);
      if (blocked(decodeURIComponent(text))) return;
    } catch { return; }
  } else if (text.includes("://") || /(?:[a-z]:[\\/]|(?:^|\s)[/\\]|data:|base64|[<>]|\[\[ref:)/i.test(text)) return;
  if (/\b(?:bearer|authorization|cookie|password|token|api[_-]?key|secret)\b/i.test(text)) return;
  const title = compact(text);
  return title && !blocked(title) ? title : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function fieldRecords(content: ToolResultContent): Record<string, unknown>[] {
  if (content.kind !== "json") return [];
  try {
    const data: unknown = JSON.parse(content.text);
    if (!isPlainRecord(data)) return [];
    const records: Record<string, unknown>[] = [data];
    for (const wrapper of ["output", "data", "result"]) {
      const nested = data[wrapper];
      if (isPlainRecord(nested)) records.push(nested);
    }
    return records;
  } catch { /* Fall back to the actual tool name. */ }
  return [];
}

function pickField(records: readonly Record<string, unknown>[], key: string): unknown {
  for (const record of records) {
    if (record[key] !== undefined) return record[key];
  }
  return undefined;
}

function stripClosingHashes(line: string): string {
  const trimmed = line.trimEnd();
  if (!trimmed.endsWith("#")) return trimmed;
  let i = trimmed.length;
  while (i > 0 && trimmed[i - 1] === "#") i--;
  if (i === 0) return "";
  return trimmed[i - 1] === " " || trimmed[i - 1] === "\t" ? trimmed.slice(0, i).trimEnd() : trimmed;
}

export function shortToolName(name: string) {
  return compact(name.replace(/^外部工具\s*·\s*/, "").replaceAll("_", " ")) || "外部工具";
}

// No generic first-line preview: ordinary prose and raw argument objects stay private.
export function resultTitle(content: ToolResultContent, name: string, args: Record<string, unknown>, blocked: PrivateText) {
  const fallback = shortToolName(name);
  if (content.kind === "unavailable" || content.kind === "workspace_file") return fallback;
  const records = fieldRecords(content);
  const label = candidate(args.label, blocked) ?? candidate(pickField(records, "label"), blocked);
  if (label) return label;
  const expression = content.kind === "dice" ? content.dice.expression : args.expression ?? pickField(records, "expression");
  if (typeof expression === "string" && expression.length <= 64 && /^\d{0,4}d\d{1,6}(?:\s*[+-]\s*\d{1,6})?$/i.test(expression.trim())) {
    const dice = candidate(expression, blocked);
    if (dice) return dice + " 掷骰";
  }
  for (const key of ["query", "q", "topic", "keyword", "url", "title"]) {
    const title = candidate(args[key], blocked) ?? candidate(pickField(records, key), blocked);
    if (title) return title;
  }
  const body = content.kind === "text"
    ? content.text
    : pickField(records, "markdown") ??
      pickField(records, "answer") ??
      pickField(records, "content") ??
      pickField(records, "text") ??
      pickField(records, "summary");
  if (typeof body === "string") {
    const rawHeading = /^ {0,3}#{1,6}[ \t]+([^\r\n]+)/m.exec(body)?.[1];
    const heading = rawHeading ? stripClosingHashes(rawHeading) : undefined;
    return candidate(heading, blocked) ?? fallback;
  }
  return fallback;
}
