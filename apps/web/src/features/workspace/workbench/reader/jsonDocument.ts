export interface ExtractedJsonCitation {
  readonly title: string;
  readonly url: string;
  readonly host: string;
  readonly snippet?: string;
}

export interface ExtractedJsonMetadataEntry {
  readonly id: string;
  readonly key: string;
  readonly value: string;
}

export interface ReadableJsonDocument {
  readonly hasReadableContent: boolean;
  readonly markdown: string;
  readonly citations: readonly ExtractedJsonCitation[];
  readonly metadata: readonly ExtractedJsonMetadataEntry[];
}

const PROSE_KEYS = [
  "markdown",
  "answer",
  "content",
  "text",
  "summary",
] as const;

const CITATION_LIST_KEYS = [
  "citations",
  "results",
  "sources",
  "references",
  "items",
] as const;

const WRAPPER_KEYS = ["output", "data", "result"] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function parseSafeExternalUrl(raw: unknown): {
  readonly url: string;
  readonly host: string;
} | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return {
      url: parsed.href,
      host: parsed.hostname.replace(/^www\./i, ""),
    };
  } catch {
    return null;
  }
}

function collectCitationsFromArray(
  arr: readonly unknown[],
  seenUrls: Set<string>,
  out: ExtractedJsonCitation[],
): void {
  for (const item of arr) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const safeUrl =
      parseSafeExternalUrl(item.url) ??
      parseSafeExternalUrl(item.link) ??
      parseSafeExternalUrl(item.href);
    if (!safeUrl || seenUrls.has(safeUrl.url)) {
      continue;
    }
    seenUrls.add(safeUrl.url);
    const rawTitle =
      typeof item.title === "string" && item.title.trim().length > 0
        ? item.title.trim()
        : typeof item.name === "string" && item.name.trim().length > 0
          ? item.name.trim()
          : safeUrl.host || safeUrl.url;
    const rawSnippet =
      typeof item.snippet === "string" && item.snippet.trim().length > 0
        ? item.snippet.trim()
        : typeof item.description === "string" &&
            item.description.trim().length > 0
          ? item.description.trim()
          : typeof item.text === "string" && item.text.trim().length > 0
            ? item.text.trim()
            : undefined;
    out.push({
      title: rawTitle,
      url: safeUrl.url,
      host: safeUrl.host,
      ...(rawSnippet
        ? {
            snippet:
              rawSnippet.length > 220
                ? `${rawSnippet.slice(0, 220).trimEnd()}…`
                : rawSnippet,
          }
        : {}),
    });
  }
}

function stringifyMetadataValue(value: unknown): string {
  if (value === null) return "null";
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    const str = String(value);
    return str.length > 180 ? `${str.slice(0, 180)}…` : str;
  }
  try {
    const compact = JSON.stringify(value);
    if (!compact) return "";
    return compact.length > 180 ? `${compact.slice(0, 180)}…` : compact;
  } catch {
    return "";
  }
}

/**
 * Unwraps common structured tool JSON payloads (such as web research or search
 * agents returning `{ answer/markdown/content/text/summary, citations/results/sources }`)
 * into readable Markdown prose, safe http(s) citation links, and collapsed leftover
 * metadata. Plain data-only JSON objects return `hasReadableContent: false` so the
 * caller falls back cleanly to syntax-highlighted JSON.
 */
export function extractReadableJsonDocument(raw: string): ReadableJsonDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      hasReadableContent: false,
      markdown: "",
      citations: [],
      metadata: [],
    };
  }

  if (!isPlainRecord(parsed)) {
    return {
      hasReadableContent: false,
      markdown: "",
      citations: [],
      metadata: [],
    };
  }

  const candidateRecords: Array<{
    readonly record: Record<string, unknown>;
    readonly prefix: string;
  }> = [{ record: parsed, prefix: "" }];

  for (const wrapperKey of WRAPPER_KEYS) {
    const nested = parsed[wrapperKey];
    if (isPlainRecord(nested)) {
      candidateRecords.push({ record: nested, prefix: wrapperKey });
    }
  }

  const consumedKeys = new Set<string>();
  const proseParts: string[] = [];
  const seenProse = new Set<string>();

  for (const { record, prefix } of candidateRecords) {
    for (const key of PROSE_KEYS) {
      const val = record[key];
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (trimmed.length > 0) {
          consumedKeys.add(`${prefix}:${key}`);
          if (!seenProse.has(trimmed)) {
            seenProse.add(trimmed);
            proseParts.push(trimmed);
          }
        }
      }
    }
  }

  const citations: ExtractedJsonCitation[] = [];
  const seenUrls = new Set<string>();
  for (const { record, prefix } of candidateRecords) {
    for (const key of CITATION_LIST_KEYS) {
      const val = record[key];
      if (Array.isArray(val)) {
        const beforeCount = citations.length;
        collectCitationsFromArray(val, seenUrls, citations);
        if (citations.length > beforeCount) {
          consumedKeys.add(`${prefix}:${key}`);
        }
      }
    }
  }

  const hasReadableContent = proseParts.length > 0 || citations.length > 0;
  if (!hasReadableContent) {
    return {
      hasReadableContent: false,
      markdown: "",
      citations: [],
      metadata: [],
    };
  }

  const metadata: ExtractedJsonMetadataEntry[] = [];
  for (const [key, val] of Object.entries(parsed)) {
    if (consumedKeys.has(`:${key}`)) {
      continue;
    }
    if (isPlainRecord(val) && WRAPPER_KEYS.includes(key as (typeof WRAPPER_KEYS)[number])) {
      for (const [nestedKey, nestedVal] of Object.entries(val)) {
        const fullKey = `${key}.${nestedKey}`;
        const id = `${key}:${nestedKey}`;
        if (consumedKeys.has(id) || nestedVal === undefined) {
          continue;
        }
        const formatted = stringifyMetadataValue(nestedVal);
        if (formatted.length > 0) {
          metadata.push({ id, key: fullKey, value: formatted });
        }
      }
      continue;
    }
    if (val === undefined) {
      continue;
    }
    const formatted = stringifyMetadataValue(val);
    if (formatted.length > 0) {
      metadata.push({ id: `:${key}`, key, value: formatted });
    }
  }

  return {
    hasReadableContent: true,
    markdown: proseParts.join("\n\n---\n\n"),
    citations,
    metadata,
  };
}
