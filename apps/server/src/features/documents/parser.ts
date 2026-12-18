import { createRequire } from "node:module";
import { extname } from "node:path";
import { inflateRawSync } from "node:zlib";
import {
  DOCUMENT_LIMITS,
  type DocumentErrorCode,
  type DocumentFormat,
  type DocumentMode,
  type DocumentUnitKind,
  estimateTokens,
} from "@parallax/shared";

export interface ParsedDocumentSegment {
  readonly index: number;
  readonly unitKind: DocumentUnitKind;
  readonly label: string;
  readonly text: string;
  readonly charCount: number;
}

export interface ParsedDocument {
  readonly filename: string;
  readonly format: DocumentFormat;
  readonly unitKind: DocumentUnitKind;
  readonly mode: DocumentMode;
  readonly totalUnits: number;
  readonly extractedUnits: number;
  readonly extractedChars: number;
  readonly estimatedTokens: number;
  readonly truncated: boolean;
  readonly segments: readonly ParsedDocumentSegment[];
}

export class DocumentParseError extends Error {
  readonly errorCode: DocumentErrorCode;
  readonly httpStatus: 408 | 413 | 415 | 422;

  constructor(
    errorCode: DocumentErrorCode,
    message: string,
    httpStatus: 408 | 413 | 415 | 422 = 422,
  ) {
    super(message);
    this.name = "DocumentParseError";
    this.errorCode = errorCode;
    this.httpStatus = httpStatus;
  }
}

export interface ParseDocumentOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxExtractedChars?: number;
  readonly maxPages?: number;
}

const MAX_PARAGRAPH_CHARS = 1_800;

const TXT_EXTENSIONS = new Set([".txt", ".log", ".csv", ".tsv"]);
const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown", ".mdx"]);
const JSON_EXTENSIONS = new Set([".json", ".jsonl", ".jsonc"]);
const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".sql",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".conf",
  ".xml",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".vue",
  ".svelte",
]);

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const PDF_MAGIC = Buffer.from("%PDF-", "ascii");
const ZIP_LOCAL_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

const require = createRequire(import.meta.url);
type MammothModule = {
  extractRawText: (input: { buffer: Buffer }) => Promise<{ value: string }>;
};
let cachedMammoth: MammothModule | null = null;
function loadMammoth(): MammothModule {
  if (!cachedMammoth) {
    cachedMammoth = require("mammoth") as MammothModule;
  }
  return cachedMammoth;
}

type PdfjsModule = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
let cachedPdfjsPromise: Promise<PdfjsModule> | null = null;
function loadPdfjs(): Promise<PdfjsModule> {
  if (!cachedPdfjsPromise) {
    cachedPdfjsPromise = import("pdfjs-dist/legacy/build/pdf.mjs");
  }
  return cachedPdfjsPromise;
}

export function sanitizeDocumentFilename(raw: string): string {
  const leaf = raw
    .replaceAll("\\", "/")
    .split("/")
    .filter((part) => part.length > 0)
    .at(-1) ?? "";
  const cleaned = leaf.replace(/[\p{Cc}\p{Cf}]+/gu, "").trim().slice(0, 255);
  return cleaned.length > 0 ? cleaned : "document.txt";
}

function hasPrefix(data: Uint8Array, prefix: Uint8Array): boolean {
  if (data.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (data[i] !== prefix[i]) return false;
  }
  return true;
}

export function detectDocumentFormat(
  filename: string,
  data: Uint8Array,
): DocumentFormat {
  const ext = extname(filename).toLowerCase();

  if (hasPrefix(data, OLE2_MAGIC)) {
    if (ext === ".docx") {
      throw new DocumentParseError(
        "encrypted",
        "该 DOCX 文档受密码保护或已加密，暂无法提取正文内容。",
        422,
      );
    }
    throw new DocumentParseError(
      "unsupported_format",
      "暂不支持旧版二进制 Office 格式，请转换为 DOCX、PDF 或纯文本后再上传。",
      415,
    );
  }

  if (ext === ".pdf" || hasPrefix(data, PDF_MAGIC)) {
    if (!hasPrefix(data, PDF_MAGIC)) {
      throw new DocumentParseError(
        "corrupted",
        "PDF 文件头无效或文件已损坏，无法解析。",
        422,
      );
    }
    return "pdf";
  }

  if (ext === ".docx") {
    if (!hasPrefix(data, ZIP_LOCAL_MAGIC)) {
      throw new DocumentParseError(
        "corrupted",
        "DOCX 压缩结构损坏或不是有效的 Word 文档。",
        422,
      );
    }
    return "docx";
  }

  if (ext === ".docm" || ext === ".dotm" || ext === ".xlsm" || ext === ".pptm") {
    throw new DocumentParseError(
      "macro_blocked",
      "已阻止包含宏的文档格式，请另存为无宏的 DOCX 或纯文本。",
      422,
    );
  }

  if (TXT_EXTENSIONS.has(ext)) return "txt";
  if (MARKDOWN_EXTENSIONS.has(ext)) return "markdown";
  if (JSON_EXTENSIONS.has(ext)) return "json";
  if (CODE_EXTENSIONS.has(ext)) return "code";

  throw new DocumentParseError(
    "unsupported_format",
    "暂不支持该文档格式，仅支持 TXT、Markdown、JSON、常见代码文本、PDF 与 DOCX。",
    415,
  );
}

interface ZipCentralEntry {
  readonly name: string;
  readonly flags: number;
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

function readZipCentralDirectory(buf: Buffer): ZipCentralEntry[] {
  const minEocd = 22;
  if (buf.length < minEocd) {
    throw new DocumentParseError("corrupted", "DOCX 压缩包不完整或已损坏。", 422);
  }
  const searchStart = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - minEocd; i >= searchStart; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new DocumentParseError("corrupted", "DOCX 压缩目录缺失或已损坏。", 422);
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new DocumentParseError(
      "zip_bomb",
      "检测到异常 ZIP64 压缩结构，已拒绝解析。",
      422,
    );
  }
  if (totalEntries > DOCUMENT_LIMITS.maxZipEntries) {
    throw new DocumentParseError(
      "zip_bomb",
      `DOCX 内部条目过多（超过 ${DOCUMENT_LIMITS.maxZipEntries} 项），已阻止解压。`,
      422,
    );
  }
  if (cdOffset + cdSize > buf.length) {
    throw new DocumentParseError("corrupted", "DOCX 压缩目录越界或已损坏。", 422);
  }

  const entries: ZipCentralEntry[] = [];
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let totalUncompressed = 0;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > cdEnd || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new DocumentParseError("corrupted", "DOCX 内部条目损坏，无法解析。", 422);
    }
    const flags = buf.readUInt16LE(cursor + 8);
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nextCursor = nameStart + nameLen + extraLen + commentLen;
    if (nextCursor > cdEnd) {
      throw new DocumentParseError("corrupted", "DOCX 内部条目名称越界。", 422);
    }

    if ((flags & 0x0001) !== 0) {
      throw new DocumentParseError(
        "encrypted",
        "DOCX 内部条目已加密，暂无法读取。",
        422,
      );
    }

    const name = buf.subarray(nameStart, nameStart + nameLen).toString("utf8");
    if (
      uncompressedSize > DOCUMENT_LIMITS.maxUncompressedBytes ||
      totalUncompressed + uncompressedSize > DOCUMENT_LIMITS.maxUncompressedBytes
    ) {
      throw new DocumentParseError(
        "zip_bomb",
        "DOCX 解压后体积超过安全上限（25 MiB），已拒绝解析。",
        422,
      );
    }
    if (
      compressedSize > 0 &&
      uncompressedSize / compressedSize > DOCUMENT_LIMITS.maxCompressionRatio
    ) {
      throw new DocumentParseError(
        "zip_bomb",
        "检测到异常压缩率，疑似压缩包炸弹，已拒绝解析。",
        422,
      );
    }
    totalUncompressed += uncompressedSize;
    entries.push({
      name,
      flags,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor = nextCursor;
  }

  if (
    buf.length > 0 &&
    totalUncompressed / buf.length > DOCUMENT_LIMITS.maxCompressionRatio
  ) {
    throw new DocumentParseError(
      "zip_bomb",
      "文档整体解压倍率超过安全上限，已拒绝解析。",
      422,
    );
  }

  return entries;
}

function readZipEntryBytes(buf: Buffer, entry: ZipCentralEntry): Buffer {
  const off = entry.localHeaderOffset;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) {
    throw new DocumentParseError("corrupted", "DOCX 本地条目头损坏。", 422);
  }
  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  const dataStart = off + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) {
    throw new DocumentParseError("corrupted", "DOCX 压缩数据截断或损坏。", 422);
  }
  const slice = buf.subarray(dataStart, dataEnd);
  if (entry.compressionMethod === 0) {
    return slice;
  }
  if (entry.compressionMethod === 8) {
    try {
      return inflateRawSync(slice, {
        maxOutputLength: Math.min(
          DOCUMENT_LIMITS.maxUncompressedBytes,
          Math.max(entry.uncompressedSize + 4096, 65_536),
        ),
      });
    } catch {
      throw new DocumentParseError(
        "zip_bomb",
        "DOCX 解压超出安全限制或压缩流损坏，已终止解析。",
        422,
      );
    }
  }
  throw new DocumentParseError("corrupted", "DOCX 使用了不支持的压缩算法。", 422);
}

function inspectDocxSecurity(buf: Buffer): void {
  const entries = readZipCentralDirectory(buf);
  let hasWordDocument = false;

  for (const entry of entries) {
    const normalized = entry.name.replaceAll("\\", "/");
    if (normalized.includes("..") || normalized.startsWith("/")) {
      throw new DocumentParseError("corrupted", "DOCX 包含非法路径条目，已拒绝解析。", 422);
    }
    if (
      /(^|\/)vbaProject\.bin$/i.test(normalized) ||
      /(^|\/)vbaData\.xml$/i.test(normalized) ||
      /^word\/activeX\//i.test(normalized)
    ) {
      throw new DocumentParseError(
        "macro_blocked",
        "检测到文档包含宏或 ActiveX 脚本，已拒绝解析以保障安全。",
        422,
      );
    }
    if (normalized === "word/document.xml") {
      hasWordDocument = true;
    }
  }

  if (!hasWordDocument) {
    throw new DocumentParseError(
      "corrupted",
      "DOCX 缺少正文结构（word/document.xml），无法解析。",
      422,
    );
  }

  const xmlTargets = entries.filter(
    (entry) =>
      entry.name === "[Content_Types].xml" ||
      entry.name === "word/document.xml" ||
      entry.name.endsWith(".rels"),
  );
  for (const entry of xmlTargets) {
    const content = readZipEntryBytes(buf, entry).toString("utf8");
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(content)) {
      throw new DocumentParseError(
        "corrupted",
        "检测到不安全的 XML 实体声明，已拒绝解析。",
        422,
      );
    }
    if (
      entry.name === "[Content_Types].xml" &&
      /macroEnabled|vbaProject/i.test(content)
    ) {
      throw new DocumentParseError(
        "macro_blocked",
        "检测到启用宏的 Word 文档结构，已拒绝解析。",
        422,
      );
    }
  }
}

function decodeTextBuffer(data: Uint8Array): string {
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(data.subarray(2));
  }
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
    const swapped = Buffer.from(data.subarray(2));
    for (let i = 0; i + 1 < swapped.length; i += 2) {
      const tmp = swapped[i]!;
      swapped[i] = swapped[i + 1]!;
      swapped[i + 1] = tmp;
    }
    return new TextDecoder("utf-16le").decode(swapped);
  }
  for (let i = 0; i < data.length; i += 1) {
    if (data[i] === 0) {
      throw new DocumentParseError(
        "corrupted",
        "检测到二进制空字节，该文件不是有效的纯文本或代码文档。",
        422,
      );
    }
  }
  const offset =
    data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf
      ? 3
      : 0;
  return new TextDecoder("utf-8", { fatal: false }).decode(data.subarray(offset));
}

function splitLongParagraph(block: string, maxChars = MAX_PARAGRAPH_CHARS): string[] {
  if (block.length <= maxChars) return [block];
  const lines = block.split("\n");
  const chunks: string[] = [];
  let current = "";
  const flush = () => {
    const trimmed = current.trim();
    if (trimmed.length > 0) chunks.push(trimmed);
    current = "";
  };
  for (const line of lines) {
    if (line.length > maxChars) {
      flush();
      for (let i = 0; i < line.length; i += maxChars) {
        const piece = line.slice(i, i + maxChars).trim();
        if (piece.length > 0) chunks.push(piece);
      }
      continue;
    }
    const candidate = current.length > 0 ? `${current}\n${line}` : line;
    if (candidate.length > maxChars) {
      flush();
      current = line;
    } else {
      current = candidate;
    }
  }
  flush();
  return chunks;
}

function stripDisallowedControlChars(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      code >= 0x20
    ) {
      out += raw[i]!;
    }
  }
  return out;
}

function buildParagraphSegments(
  rawText: string,
  maxExtractedChars: number,
): {
  readonly segments: ParsedDocumentSegment[];
  readonly totalUnits: number;
  readonly extractedChars: number;
  readonly truncated: boolean;
} {
  const normalized = stripDisallowedControlChars(rawText).replace(
    /\r\n?/g,
    "\n",
  );
  const rawBlocks = normalized
    .split(/\n[ \t]*\n+/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);
  const allParagraphs: string[] = [];
  for (const block of rawBlocks) {
    allParagraphs.push(...splitLongParagraph(block));
  }

  if (allParagraphs.length === 0) {
    throw new DocumentParseError(
      "empty_document",
      "文档中没有可提取的文本内容。",
      422,
    );
  }

  const segments: ParsedDocumentSegment[] = [];
  let extractedChars = 0;
  let truncated = false;

  for (let i = 0; i < allParagraphs.length; i += 1) {
    const text = allParagraphs[i]!;
    const remaining = maxExtractedChars - extractedChars;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    let slice = text;
    if (slice.length > remaining) {
      slice = slice.slice(0, remaining).trimEnd();
      truncated = true;
    }
    if (slice.length > 0) {
      const index = segments.length + 1;
      segments.push({
        index,
        unitKind: "paragraph",
        label: `第 ${index} 段`,
        text: slice,
        charCount: slice.length,
      });
      extractedChars += slice.length;
    }
    if (truncated) break;
  }

  return {
    segments,
    totalUnits: allParagraphs.length,
    extractedChars,
    truncated,
  };
}

function isAbortLike(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "DocumentParseError")
  );
}

async function parsePdfBytes(
  data: Uint8Array,
  maxPages: number,
  maxExtractedChars: number,
  signal: AbortSignal,
): Promise<{
  readonly segments: ParsedDocumentSegment[];
  readonly totalUnits: number;
  readonly extractedChars: number;
  readonly truncated: boolean;
}> {
  const pdfjs = await loadPdfjs();
  signal.throwIfAborted();

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(data),
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: pdfjs.VerbosityLevel?.ERRORS ?? 0,
  });

  const onAbort = () => {
    void loadingTask.destroy().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    let pdfDoc: Awaited<typeof loadingTask.promise>;
    try {
      pdfDoc = await loadingTask.promise;
    } catch (err) {
      if (signal.aborted) {
        throw new DocumentParseError(
          "parse_timeout",
          "PDF 解析超时，请精简文件或分拆后重试。",
          408,
        );
      }
      const name = err instanceof Error ? err.name : "";
      const msg = err instanceof Error ? err.message : "";
      if (name === "PasswordException" || /password/i.test(msg)) {
        throw new DocumentParseError(
          "encrypted",
          "该 PDF 文档受密码保护或已加密，暂无法提取内容。",
          422,
        );
      }
      throw new DocumentParseError(
        "corrupted",
        "PDF 结构损坏或不受支持，无法提取文本。",
        422,
      );
    }

    if (pdfDoc.numPages <= 0) {
      throw new DocumentParseError("empty_document", "PDF 不包含任何页面。", 422);
    }
    if (pdfDoc.numPages > maxPages) {
      throw new DocumentParseError(
        "too_many_pages",
        `PDF 页数超过上限（共 ${pdfDoc.numPages} 页，最多支持 ${maxPages} 页），请分拆后上传。`,
        422,
      );
    }

    const hasJs = await pdfDoc.hasJSActions().catch(() => false);
    if (hasJs) {
      throw new DocumentParseError(
        "macro_blocked",
        "检测到 PDF 内嵌脚本动作，已拒绝解析以保障安全。",
        422,
      );
    }

    const segments: ParsedDocumentSegment[] = [];
    let extractedChars = 0;
    let truncated = false;
    let nonEmptyPages = 0;

    for (let pageNumber = 1; pageNumber <= pdfDoc.numPages; pageNumber += 1) {
      if (signal.aborted) {
        throw new DocumentParseError(
          "parse_timeout",
          "PDF 解析超时，请精简文件或分拆后重试。",
          408,
        );
      }
      const remaining = maxExtractedChars - extractedChars;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const page = await pdfDoc.getPage(pageNumber);
      const textContent = await page.getTextContent();
      const parts: string[] = [];
      for (const item of textContent.items) {
        if ("str" in item && typeof item.str === "string") {
          parts.push(item.str);
          if ("hasEOL" in item && item.hasEOL) {
            parts.push("\n");
          } else {
            parts.push(" ");
          }
        }
      }
      const cleaned = parts
        .join("")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .replace(/[ \t]{2,}/g, " ")
        .trim();

      if (cleaned.length > 0) {
        nonEmptyPages += 1;
      }

      let slice = cleaned;
      if (slice.length > remaining) {
        slice = slice.slice(0, remaining).trimEnd();
        truncated = true;
      }
      segments.push({
        index: pageNumber,
        unitKind: "page",
        label: `第 ${pageNumber} 页`,
        text: slice,
        charCount: slice.length,
      });
      extractedChars += slice.length;
      page.cleanup();
      if (truncated) break;
    }

    if (nonEmptyPages === 0 || extractedChars === 0) {
      throw new DocumentParseError(
        "scanned_pdf",
        "未检测到可提取文字，该 PDF 可能是扫描件或纯图片页面，暂不支持 OCR。",
        422,
      );
    }

    return {
      segments,
      totalUnits: pdfDoc.numPages,
      extractedChars,
      truncated,
    };
  } finally {
    signal.removeEventListener("abort", onAbort);
    await loadingTask.destroy().catch(() => undefined);
  }
}

async function parseDocxBytes(
  data: Uint8Array,
  maxExtractedChars: number,
  signal: AbortSignal,
): Promise<{
  readonly segments: ParsedDocumentSegment[];
  readonly totalUnits: number;
  readonly extractedChars: number;
  readonly truncated: boolean;
}> {
  const buf = Buffer.from(data);
  inspectDocxSecurity(buf);
  signal.throwIfAborted();
  let rawText: string;
  try {
    const result = await loadMammoth().extractRawText({ buffer: buf });
    rawText = result.value ?? "";
  } catch (err) {
    if (err instanceof DocumentParseError) throw err;
    throw new DocumentParseError(
      "corrupted",
      "DOCX 正文解析失败，文件可能已损坏。",
      422,
    );
  }
  signal.throwIfAborted();
  return buildParagraphSegments(rawText, maxExtractedChars);
}

export async function parseDocumentBytes(
  rawFilename: string,
  data: Uint8Array,
  options: ParseDocumentOptions = {},
): Promise<ParsedDocument> {
  const filename = sanitizeDocumentFilename(rawFilename);
  if (data.length === 0) {
    throw new DocumentParseError("empty_document", "文档为空，无法解析。", 422);
  }
  if (data.length > DOCUMENT_LIMITS.maxBytes) {
    throw new DocumentParseError(
      "oversized",
      `文档体积超过上限（最大支持 ${Math.round(DOCUMENT_LIMITS.maxBytes / (1024 * 1024))} MiB）。`,
      413,
    );
  }

  const format = detectDocumentFormat(filename, data);
  const timeoutMs = Math.max(
    100,
    Math.floor(options.timeoutMs ?? DOCUMENT_LIMITS.parseTimeoutMs),
  );
  const maxExtractedChars = Math.max(
    100,
    Math.floor(options.maxExtractedChars ?? DOCUMENT_LIMITS.maxExtractedChars),
  );
  const maxPages = Math.max(
    1,
    Math.floor(options.maxPages ?? DOCUMENT_LIMITS.maxPages),
  );

  const timeoutController = new AbortController();
  const timer = setTimeout(() => {
    timeoutController.abort(new Error("Document parse timed out"));
  }, timeoutMs);
  timer.unref();

  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutController.signal])
    : timeoutController.signal;

  const runParse = async () => {
    if (format === "pdf") {
      return parsePdfBytes(data, maxPages, maxExtractedChars, combinedSignal);
    }
    if (format === "docx") {
      return parseDocxBytes(data, maxExtractedChars, combinedSignal);
    }
    const text = decodeTextBuffer(data);
    return buildParagraphSegments(text, maxExtractedChars);
  };

  let onTimeoutReject: (() => void) | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    onTimeoutReject = () => {
      reject(
        new DocumentParseError(
          "parse_timeout",
          "文档解析超时，请缩小体积或分拆后再试。",
          408,
        ),
      );
    };
    combinedSignal.addEventListener("abort", onTimeoutReject, { once: true });
  });

  try {
    const extracted = await Promise.race([runParse(), timeoutPromise]);
    const joined = extracted.segments.map((segment) => segment.text).join("\n\n");
    const estimatedTokens = estimateTokens(joined);
    const mode: DocumentMode =
      !extracted.truncated &&
      extracted.extractedChars <= DOCUMENT_LIMITS.shortMaxChars &&
      estimatedTokens <= DOCUMENT_LIMITS.shortMaxTokens
        ? "short"
        : "long";
    const unitKind: DocumentUnitKind = format === "pdf" ? "page" : "paragraph";

    return {
      filename,
      format,
      unitKind,
      mode,
      totalUnits: extracted.totalUnits,
      extractedUnits: extracted.segments.length,
      extractedChars: extracted.extractedChars,
      estimatedTokens,
      truncated: extracted.truncated,
      segments: extracted.segments,
    };
  } catch (err) {
    if (err instanceof DocumentParseError) throw err;
    if (combinedSignal.aborted || isAbortLike(err)) {
      throw new DocumentParseError(
        "parse_timeout",
        "文档解析已取消或超时。",
        408,
      );
    }
    throw new DocumentParseError(
      "parse_failed",
      "文档解析失败，请确认文件未损坏后重试。",
      422,
    );
  } finally {
    clearTimeout(timer);
    if (onTimeoutReject) {
      combinedSignal.removeEventListener("abort", onTimeoutReject);
    }
  }
}
