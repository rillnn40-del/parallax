import { SKILL_LIMITS } from "@parallax/shared";

export interface ParsedSkillDocument {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly body: string;
}

export type ParseSkillResult =
  | { readonly ok: true; readonly data: ParsedSkillDocument }
  | { readonly ok: false; readonly reason: string };

function hasDisallowedControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127
    ) {
      return true;
    }
  }
  return false;
}

export function sliceCodePoints(
  text: string,
  maxCodePoints: number,
): { readonly text: string; readonly truncated: boolean } {
  if (maxCodePoints <= 0) {
    return { text: "", truncated: text.length > 0 };
  }
  const points = Array.from(text);
  if (points.length <= maxCodePoints) {
    return { text, truncated: false };
  }
  return {
    text: points.slice(0, maxCodePoints).join(""),
    truncated: true,
  };
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === "\"" && last === "\"") || (first === "'" && last === "'")) {
      const inner = trimmed.slice(1, -1);
      if (first === "\"") {
        return inner
          .replace(/\\n/g, " ")
          .replace(/\\t/g, " ")
          .replace(/\\"/g, "\"")
          .replace(/\\\\/g, "\\");
      }
      return inner.replace(/''/g, "'");
    }
  }
  return trimmed;
}

function collapseInlineText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function parseInlineList(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    return null;
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) {
    return [];
  }
  const items: string[] = [];
  let current = "";
  let quote: "\"" | "'" | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === "\"" && i + 1 < inner.length) {
        current += inner[i + 1]!;
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ",") {
      const item = collapseInlineText(stripQuotes(current));
      if (item.length > 0) {
        items.push(item);
      }
      current = "";
      continue;
    }
    current += ch;
  }
  if (quote !== null) {
    return null;
  }
  const lastItem = collapseInlineText(stripQuotes(current));
  if (lastItem.length > 0) {
    items.push(lastItem);
  }
  return items;
}

function parseFrontmatterLines(
  lines: readonly string[],
): { readonly ok: true; readonly fields: Map<string, string | string[]> } | { readonly ok: false; readonly reason: string } {
  const fields = new Map<string, string | string[]>();
  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      i += 1;
      continue;
    }
    if (/^[ \t]/.test(rawLine)) {
      return { ok: false, reason: "frontmatter 缩进结构无效" };
    }
    const colonIdx = rawLine.indexOf(":");
    if (colonIdx <= 0) {
      return { ok: false, reason: "frontmatter 存在无法解析的字段行" };
    }
    const key = rawLine.slice(0, colonIdx).trim().toLowerCase();
    if (!/^[a-z0-9_-]+$/.test(key)) {
      return { ok: false, reason: `frontmatter 字段名不合法：${key.slice(0, 32)}` };
    }
    const rest = rawLine.slice(colonIdx + 1).trim();

    // Folded or literal YAML block scalar (> , >- , | , |-)
    if (rest === ">" || rest === ">-" || rest === "|" || rest === "|-") {
      const collected: string[] = [];
      i += 1;
      while (i < lines.length) {
        const next = lines[i]!;
        if (next.trim().length === 0) {
          collected.push("");
          i += 1;
          continue;
        }
        if (!/^[ \t]+/.test(next)) {
          break;
        }
        collected.push(next.trim());
        i += 1;
      }
      fields.set(key, collapseInlineText(collected.join(" ")));
      continue;
    }

    // Empty value followed by multiline YAML list or indented continuation
    if (rest.length === 0) {
      const listItems: string[] = [];
      const continuation: string[] = [];
      i += 1;
      while (i < lines.length) {
        const next = lines[i]!;
        if (next.trim().length === 0) {
          i += 1;
          continue;
        }
        if (!/^[ \t]+/.test(next)) {
          break;
        }
        const nextTrimmed = next.trim();
        if (nextTrimmed.startsWith("- ")) {
          const val = collapseInlineText(stripQuotes(nextTrimmed.slice(2)));
          if (val.length > 0) {
            listItems.push(val);
          }
        } else {
          continuation.push(nextTrimmed);
        }
        i += 1;
      }
      if (listItems.length > 0) {
        fields.set(key, listItems);
      } else if (continuation.length > 0) {
        fields.set(key, collapseInlineText(continuation.join(" ")));
      } else {
        fields.set(key, "");
      }
      continue;
    }

    if (rest.startsWith("[")) {
      const parsedList = parseInlineList(rest);
      if (parsedList === null) {
        return { ok: false, reason: `frontmatter 列表字段语法错误：${key}` };
      }
      fields.set(key, parsedList);
      i += 1;
      continue;
    }

    // Validate balanced outer quotes if quoted
    if (
      (rest.startsWith("\"") && !rest.endsWith("\"")) ||
      (rest.startsWith("'") && !rest.endsWith("'"))
    ) {
      return { ok: false, reason: `frontmatter 引号未闭合：${key}` };
    }
    fields.set(key, collapseInlineText(stripQuotes(rest)));
    i += 1;
  }
  return { ok: true, fields };
}

export function parseSkillMarkdown(raw: string): ParseSkillResult {
  if (hasDisallowedControlChars(raw)) {
    return { ok: false, reason: "SKILL.md 含二进制或非法控制字符" };
  }
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (lines[0]?.trim() !== "---") {
    return { ok: false, reason: "缺少标准 YAML frontmatter 开头（---）" };
  }

  let closeIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === "---") {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx < 0) {
    return { ok: false, reason: "YAML frontmatter 未闭合（缺少结束 ---）" };
  }

  const fmResult = parseFrontmatterLines(lines.slice(1, closeIdx));
  if (!fmResult.ok) {
    return fmResult;
  }

  const rawName = fmResult.fields.get("name");
  const rawTitle = fmResult.fields.get("title");
  const rawDescription = fmResult.fields.get("description");
  const rawTags = fmResult.fields.get("tags");

  if (typeof rawName !== "string" || rawName.trim().length === 0) {
    return { ok: false, reason: "frontmatter 缺少必填字段 name" };
  }
  if (typeof rawDescription !== "string" || rawDescription.trim().length === 0) {
    return { ok: false, reason: "frontmatter 缺少必填字段 description" };
  }

  const name = sliceCodePoints(collapseInlineText(rawName), SKILL_LIMITS.maxNameChars).text;
  const title =
    typeof rawTitle === "string" && rawTitle.trim().length > 0
      ? sliceCodePoints(collapseInlineText(rawTitle), SKILL_LIMITS.maxTitleChars).text
      : name;
  const description = sliceCodePoints(
    collapseInlineText(rawDescription),
    SKILL_LIMITS.maxDescriptionChars,
  ).text;

  const tagList: string[] = [];
  const seenTags = new Set<string>();
  const rawTagEntries = Array.isArray(rawTags)
    ? rawTags
    : typeof rawTags === "string" && rawTags.length > 0
      ? rawTags.split(",")
      : [];
  for (const item of rawTagEntries) {
    const clean = sliceCodePoints(collapseInlineText(item), SKILL_LIMITS.maxTagChars).text;
    if (clean.length === 0 || seenTags.has(clean)) {
      continue;
    }
    seenTags.add(clean);
    tagList.push(clean);
    if (tagList.length >= SKILL_LIMITS.maxTags) {
      break;
    }
  }

  const body = lines.slice(closeIdx + 1).join("\n").trim();
  if (body.length === 0) {
    return { ok: false, reason: "SKILL.md 正文为空" };
  }

  return {
    ok: true,
    data: {
      name,
      title,
      description,
      tags: tagList,
      body,
    },
  };
}
