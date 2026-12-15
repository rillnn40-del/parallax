import { createHash } from "node:crypto";
import { constants, type BigIntStats, type Dirent } from "node:fs";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  WORKSPACE_LIMITS,
  type WorkspacePreviewEntry,
} from "@parallax/shared";
import { AppError } from "../../lib/errors.ts";

const CONTROL_CHAR_RE = /[\p{Cc}\0]/u;
const WINDOWS_DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/;
const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:/;
const WINDOWS_RESERVED_NAME_RE =
  /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

const SENSITIVE_EXACT_NAMES = new Set([
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "credentials.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "master.key",
  "service-account.json",
]);

const SENSITIVE_EXT_RE =
  /\.(?:pem|key|p12|pfx|jks|kdbx|ovpn|db|db-wal|db-shm|sqlite|sqlite3)$/i;

const BLOCKED_HOME_SUBDIRS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  join(".config", "gcloud"),
];

export function canonicalPathKey(targetPath: string): string {
  const normalized = resolve(targetPath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isLocalAbsolutePath(input: string): boolean {
  if (input.startsWith("\\\\") || input.startsWith("//")) {
    return false;
  }
  if (process.platform === "win32") {
    return WINDOWS_DRIVE_ABS_RE.test(input);
  }
  return isAbsolute(input);
}

export function isPathInsideOrEqual(parentKey: string, childKey: string): boolean {
  if (childKey === parentKey) {
    return true;
  }
  const prefix = parentKey.endsWith(sep) ? parentKey : `${parentKey}${sep}`;
  return childKey.startsWith(prefix);
}

/**
 * Excludes dotfiles/dotdirs (unauthorized hidden resources including `.env`,
 * `.git`, `.ssh`, `.npmrc`), private key/certificate files, credential JSON/YAML,
 * and SQLite application databases.
 */
export function isSensitiveSegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (trimmed.length === 0) {
    return true;
  }
  if (trimmed.startsWith(".")) {
    return true;
  }
  const lower = trimmed.toLowerCase();
  if (SENSITIVE_EXACT_NAMES.has(lower)) {
    return true;
  }
  if (SENSITIVE_EXT_RE.test(lower)) {
    return true;
  }
  if (lower.startsWith("parallax.db")) {
    return true;
  }
  return false;
}

async function resolveProtectedDirs(protectedDbPath?: string): Promise<string[]> {
  const blocked: string[] = [];
  if (
    protectedDbPath &&
    protectedDbPath !== ":memory:" &&
    !protectedDbPath.startsWith("file:")
  ) {
    try {
      const dbDir = dirname(resolve(protectedDbPath));
      blocked.push(canonicalPathKey(await fs.realpath(dbDir)));
    } catch {
      blocked.push(canonicalPathKey(dirname(resolve(protectedDbPath))));
    }
  }
  try {
    const home = await fs.realpath(homedir());
    for (const sub of BLOCKED_HOME_SUBDIRS) {
      blocked.push(canonicalPathKey(join(home, sub)));
    }
  } catch {
    // Ignore unreadable home directory on restricted runners.
  }
  return blocked;
}

export interface ValidatedWorkspaceRoot {
  readonly rootPath: string;
  readonly canonicalKey: string;
  readonly suggestedAlias: string;
  readonly entryCountPreview: number;
  readonly truncated: boolean;
}

/**
 * Validates a user-supplied local directory path on the host server before
 * registering or updating an authorized workspace.
 */
export async function validateWorkspaceRoot(
  rawPath: string,
  protectedDbPath?: string,
): Promise<ValidatedWorkspaceRoot> {
  const trimmed = rawPath.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 1024 ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    throw new AppError(
      400,
      "WORKSPACE_PATH_INVALID",
      "请输入有效的本机绝对目录路径。",
    );
  }
  if (!isLocalAbsolutePath(trimmed)) {
    throw new AppError(
      400,
      "WORKSPACE_PATH_INVALID",
      "请使用本机绝对目录路径（不支持相对路径、网络共享或设备路径）。",
    );
  }

  let lstat;
  try {
    lstat = await fs.lstat(trimmed);
  } catch {
    throw new AppError(
      400,
      "WORKSPACE_PATH_NOT_FOUND",
      "目录不存在或当前无法访问，请检查路径是否正确。",
    );
  }
  if (lstat.isSymbolicLink()) {
    throw new AppError(
      400,
      "WORKSPACE_PATH_DENIED",
      "不支持直接授权符号链接或目录联接，请选择真实目录路径。",
    );
  }
  if (!lstat.isDirectory()) {
    throw new AppError(
      400,
      "WORKSPACE_PATH_INVALID",
      "目标路径不是文件夹，请选择一个目录。",
    );
  }

  let realRoot: string;
  try {
    realRoot = await fs.realpath(trimmed);
  } catch {
    throw new AppError(
      400,
      "WORKSPACE_PATH_NOT_FOUND",
      "无法解析目标目录的真实路径。",
    );
  }

  const parsed = parse(realRoot);
  if (canonicalPathKey(parsed.root) === canonicalPathKey(realRoot)) {
    throw new AppError(
      400,
      "WORKSPACE_PATH_DENIED",
      "不能将整个磁盘根目录或系统根目录授权为工作区。",
    );
  }

  const rootLeaf = basename(realRoot);
  if (isSensitiveSegment(rootLeaf)) {
    throw new AppError(
      400,
      "WORKSPACE_PATH_DENIED",
      "不能将隐藏目录或敏感配置目录授权为工作区。",
    );
  }

  const key = canonicalPathKey(realRoot);
  const protectedDirs = await resolveProtectedDirs(protectedDbPath);
  for (const blocked of protectedDirs) {
    if (isPathInsideOrEqual(blocked, key) || isPathInsideOrEqual(key, blocked)) {
      throw new AppError(
        400,
        "WORKSPACE_PATH_DENIED",
        "不能将应用数据库目录或敏感系统凭据目录纳入授权工作区。",
      );
    }
  }

  const preview = await listContainedDirectory(realRoot, key, "", 50);
  const suggestedAlias = rootLeaf.slice(0, 80) || "本地工作区";
  return {
    rootPath: realRoot,
    canonicalKey: key,
    suggestedAlias,
    entryCountPreview: preview.entries.length,
    truncated: preview.truncated,
  };
}

export async function workspaceRootExists(
  rootPath: string,
  expectedCanonicalKey: string,
): Promise<boolean> {
  try {
    const lstat = await fs.lstat(rootPath);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
      return false;
    }
    const real = await fs.realpath(rootPath);
    return canonicalPathKey(real) === expectedCanonicalKey;
  } catch {
    return false;
  }
}

function unsupportedSegment(name: string): boolean {
  return name.endsWith(".") || name.endsWith(" ") ||
    (process.platform === "win32" && name.includes(":"));
}

export function normalizeRelativePathSegments(
  raw: string,
  allowEmpty: boolean,
): string[] {
  if (CONTROL_CHAR_RE.test(raw) || raw.length > 512) {
    throw new AppError(400, "WORKSPACE_PATH_INVALID", "相对路径格式无效。");
  }
  if (raw.length === 0) {
    if (allowEmpty) {
      return [];
    }
    throw new AppError(400, "WORKSPACE_PATH_INVALID", "请提供工作区内的相对路径。");
  }
  if (raw !== raw.trim()) {
    throw new AppError(
      403,
      "WORKSPACE_PATH_DENIED",
      "路径首尾不能包含空白字符，已拒绝访问。",
    );
  }
  const trimmed = raw;
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    WINDOWS_DRIVE_PREFIX_RE.test(trimmed)
  ) {
    throw new AppError(
      403,
      "WORKSPACE_PATH_DENIED",
      "仅允许工作区内的相对路径，不允许绝对路径或盘符路径。",
    );
  }
  const normalized = trimmed.replaceAll("\\", "/");
  const segments = normalized.split("/");
  const clean: string[] = [];
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      throw new AppError(
        403,
        "WORKSPACE_PATH_DENIED",
        "路径包含越界片段或空路径段，已拒绝访问。",
      );
    }
    // Windows silently strips trailing dots and spaces, which could bypass name rules.
    if (unsupportedSegment(seg)) {
      throw new AppError(
        403,
        "WORKSPACE_PATH_DENIED",
        "路径段包含不支持的字符或以点号、空格结尾。",
      );
    }
    if (WINDOWS_RESERVED_NAME_RE.test(seg)) {
      throw new AppError(
        403,
        "WORKSPACE_PATH_DENIED",
        "路径包含系统保留设备名称，已拒绝访问。",
      );
    }
    if (isSensitiveSegment(seg)) {
      throw new AppError(
        403,
        "WORKSPACE_PATH_DENIED",
        "该路径属于默认排除的隐藏或敏感资源，不可访问。",
      );
    }
    clean.push(seg);
  }
  return clean;
}

export interface ContainedTarget {
  readonly realRoot: string;
  readonly realTarget: string;
  readonly identity: BigIntStats;
  readonly relativePath: string;
  readonly kind: "file" | "dir";
  readonly sizeBytes: number;
  readonly modifiedAtMs: number;
}

function assertContainedRealPath(
  realRoot: string,
  expectedRootKey: string,
  realTarget: string,
): void {
  const rootKey = canonicalPathKey(realRoot);
  if (rootKey !== expectedRootKey) {
    throw new AppError(
      403,
      "WORKSPACE_PATH_DENIED",
      "授权工作区根目录已发生变化，已拒绝访问。",
    );
  }
  const targetKey = canonicalPathKey(realTarget);
  if (!isPathInsideOrEqual(rootKey, targetKey)) {
    throw new AppError(
      403,
      "WORKSPACE_PATH_DENIED",
      "目标路径超出已授权工作区范围，已拒绝访问。",
    );
  }
  const rel = relative(realRoot, realTarget);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new AppError(
      403,
      "WORKSPACE_PATH_DENIED",
      "目标路径超出已授权工作区范围，已拒绝访问。",
    );
  }
  normalizeRelativePathSegments(rel, true);
}

/**
 * Walks every path segment with `lstat` to reject symlinks, Windows NTFS
 * junctions, sibling-prefix escapes, drive/case tricks, and hidden/sensitive files.
 */
export async function resolveContainedPath(
  rootPath: string,
  expectedCanonicalKey: string,
  relativePath: string,
  options?: { readonly allowEmpty?: boolean },
): Promise<ContainedTarget> {
  const segments = normalizeRelativePathSegments(
    relativePath,
    options?.allowEmpty ?? false,
  );

  let realRoot: string;
  let lastStat: BigIntStats;
  try {
    lastStat = await fs.lstat(rootPath, { bigint: true });
    if (lastStat.isSymbolicLink() || !lastStat.isDirectory()) {
      throw new AppError(
        403,
        "WORKSPACE_PATH_DENIED",
        "授权工作区目录不可用或已被替换。",
      );
    }
    realRoot = await fs.realpath(rootPath);
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(
      404,
      "WORKSPACE_ROOT_UNAVAILABLE",
      "授权工作区目录当前不存在或无法访问。",
    );
  }
  if (canonicalPathKey(realRoot) !== expectedCanonicalKey) {
    throw new AppError(
      403,
      "WORKSPACE_PATH_DENIED",
      "授权工作区目录真实路径已变更，已拒绝访问。",
    );
  }

  let current = realRoot;
  for (const seg of segments) {
    const next = join(current, seg);
    try {
      lastStat = await fs.lstat(next, { bigint: true });
    } catch {
      throw new AppError(
        404,
        "WORKSPACE_FILE_NOT_FOUND",
        "目标文件或目录不存在。",
      );
    }
    if (lastStat.isSymbolicLink()) {
      throw new AppError(
        403,
        "WORKSPACE_PATH_DENIED",
        "工作区不允许通过符号链接或目录联接访问外部目标。",
      );
    }
    current = next;
  }

  let realTarget: string;
  try {
    realTarget = await fs.realpath(current);
  } catch {
    throw new AppError(404, "WORKSPACE_FILE_NOT_FOUND", "无法解析目标路径。");
  }
  assertContainedRealPath(realRoot, expectedCanonicalKey, realTarget);

  const kind: "file" | "dir" | null = lastStat.isDirectory()
    ? "dir"
    : lastStat.isFile()
      ? "file"
      : null;
  if (!kind) {
    throw new AppError(
      403,
      "WORKSPACE_PATH_DENIED",
      "不支持访问非常规文件或特殊系统对象。",
    );
  }

  return {
    realRoot,
    realTarget,
    relativePath: segments.join("/"),
    kind,
    identity: lastStat,
    sizeBytes: Number(lastStat.size),
    modifiedAtMs: Number(lastStat.mtimeMs),
  };
}

function visibleEntry(entry: Dirent): boolean {
  const name = entry.name;
  return (entry.isDirectory() || entry.isFile()) && !entry.isSymbolicLink() &&
    !isSensitiveSegment(name) && !WINDOWS_RESERVED_NAME_RE.test(name) &&
    !CONTROL_CHAR_RE.test(name) && !unsupportedSegment(name);
}

function byName(a: Dirent, b: Dirent): number {
  return a.name.localeCompare(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

function foldersFirst(a: Dirent, b: Dirent): number {
  return Number(b.isDirectory()) - Number(a.isDirectory()) || byName(a, b);
}

// Retain only the best candidates. Async directory iteration closes the handle on early exit.
async function directoryEntries(
  target: ContainedTarget, limit: number, compare: typeof byName,
  signal: AbortSignal | undefined, deadline: number,
) {
  const entries: Dirent[] = [];
  let truncated = false;
  signal?.throwIfAborted();
  try {
    const dir = await fs.opendir(target.realTarget);
    for await (const entry of dir) {
      signal?.throwIfAborted();
      if (Date.now() >= deadline) {
        truncated = true;
        break;
      }
      if (!visibleEntry(entry)) continue;
      entries.push(entry);
      if (entries.length >= limit * 2) {
        entries.sort(compare);
        entries.length = limit;
        truncated = true;
      }
    }
  } catch {
    signal?.throwIfAborted();
    throw new AppError(403, "WORKSPACE_PATH_DENIED", "无法读取目录内容。");
  }
  signal?.throwIfAborted();
  return { entries: entries.sort(compare).slice(0, limit), truncated: truncated || entries.length > limit };
}

export async function listContainedDirectory(
  rootPath: string,
  expectedCanonicalKey: string,
  relativePath: string,
  maxEntries: number = WORKSPACE_LIMITS.maxListEntries,
  signal?: AbortSignal,
) {
  const limit = Math.max(1, Math.min(maxEntries, WORKSPACE_LIMITS.maxListEntries));
  const target = await resolveContainedPath(rootPath, expectedCanonicalKey, relativePath, { allowEmpty: true });
  if (target.kind !== "dir") {
    throw new AppError(400, "WORKSPACE_NOT_DIRECTORY", "指定路径不是目录。");
  }
  const deadline = Date.now() + WORKSPACE_LIMITS.executionMs;
  const listed = await directoryEntries(target, limit, foldersFirst, signal, deadline);
  const entries: WorkspacePreviewEntry[] = [];
  for (const { name } of listed.entries) {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) return { relativePath: target.relativePath, entries, truncated: true };
    const rel = target.relativePath ? `${target.relativePath}/${name}` : name;
    const st = await fs.lstat(join(target.realTarget, name)).catch(() => null);
    if (st?.isDirectory()) entries.push({ name, relativePath: rel, kind: "dir" });
    if (st?.isFile()) entries.push({ name, relativePath: rel, kind: "file", sizeBytes: st.size });
  }
  signal?.throwIfAborted();
  return { relativePath: target.relativePath, entries, truncated: listed.truncated };
}

function sameFile(expected: BigIntStats, actual: BigIntStats): boolean {
  return actual.isFile() && actual.ino !== 0n && expected.dev === actual.dev && expected.ino === actual.ino;
}

async function readUtf8FileChecked(
  target: ContainedTarget,
  expectedCanonicalKey: string,
  maxBytes: number,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const { realTarget, realRoot } = target;
  let handle;
  try {
    handle = await fs.open(realTarget, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = await handle.stat({ bigint: true });
    const canonical = await fs.realpath(realTarget);
    assertContainedRealPath(realRoot, expectedCanonicalKey, canonical);
    if (!sameFile(target.identity, st) || !sameFile(st, await fs.lstat(canonical, { bigint: true }))) {
      throw new AppError(403, "WORKSPACE_PATH_DENIED", "文件已发生变化，请重新读取。");
    }
    if (st.size > maxBytes) {
      throw new AppError(
        400, "WORKSPACE_FILE_TOO_LARGE",
        `文件体积超出单次只读上限（最大 ${String(Math.round(maxBytes / 1024))} KiB）。`,
      );
    }
    const actual = Buffer.allocUnsafe(Number(st.size));
    let offset = 0;
    while (offset < actual.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(actual, offset, Math.min(65536, actual.length - offset), offset);
      if (!bytesRead) throw new AppError(403, "WORKSPACE_PATH_DENIED", "文件已发生变化，请重新读取。");
      offset += bytesRead;
    }
    signal?.throwIfAborted();
    if (actual.includes(0)) {
      throw new AppError(400, "WORKSPACE_BINARY_FILE", "该文件为二进制内容，仅支持读取 UTF-8 纯文本文件。");
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(actual);
    } catch {
      throw new AppError(
        400,
        "WORKSPACE_BINARY_FILE",
        "该文件不是有效的 UTF-8 文本，无法作为文本读取。",
      );
    }
    const contentSha256 = createHash("sha256").update(actual).digest("hex");
    return {
      text,
      contentSha256,
      fileSizeBytes: actual.length,
      fileMtimeMs: Number(st.mtimeMs),
    };
  } catch (err) {
    signal?.throwIfAborted();
    if (err instanceof AppError) throw err;
    throw new AppError(404, "WORKSPACE_FILE_NOT_FOUND", "无法读取目标文件。");
  } finally {
    await handle?.close();
  }
}

function trimUtf8ToBytes(value: string, maxBytes: number): {
  readonly text: string;
  readonly trimmed: boolean;
} {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return { text: value, trimmed: false };
  }
  let bytes = 0;
  let end = 0;
  for (const ch of value) {
    const len = Buffer.byteLength(ch, "utf8");
    if (bytes + len > maxBytes) {
      break;
    }
    bytes += len;
    end += ch.length;
  }
  return { text: value.slice(0, end), trimmed: true };
}

// Count without allocating one string per line for the entire bounded file.
function countLines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return Math.max(1, text.endsWith("\n") ? count : count + 1);
}

export interface ContainedFileStat {
  readonly relativePath: string;
  readonly kind: "file" | "dir";
  readonly sizeBytes: number;
  readonly modifiedAtMs: number;
  readonly isText?: boolean;
  readonly lineCount?: number;
}

export async function statContainedEntry(
  rootPath: string,
  expectedCanonicalKey: string,
  relativePath: string,
  signal?: AbortSignal,
): Promise<ContainedFileStat> {
  const target = await resolveContainedPath(
    rootPath,
    expectedCanonicalKey,
    relativePath,
    { allowEmpty: false },
  );
  if (target.kind === "dir") {
    return {
      relativePath: target.relativePath,
      kind: "dir",
      sizeBytes: 0,
      modifiedAtMs: target.modifiedAtMs,
    };
  }
  if (target.sizeBytes <= WORKSPACE_LIMITS.maxSearchFileBytes) {
    try {
      const read = await readUtf8FileChecked(target, expectedCanonicalKey, WORKSPACE_LIMITS.maxSearchFileBytes, signal);
      const lineCount = countLines(read.text);
      return {
        relativePath: target.relativePath,
        kind: "file",
        sizeBytes: read.fileSizeBytes,
        modifiedAtMs: read.fileMtimeMs,
        isText: true,
        lineCount,
      };
    } catch (err) {
      if (err instanceof AppError && err.code === "WORKSPACE_BINARY_FILE") {
        return {
          relativePath: target.relativePath,
          kind: "file",
          sizeBytes: target.sizeBytes,
          modifiedAtMs: target.modifiedAtMs,
          isText: false,
        };
      }
      throw err;
    }
  }
  return {
    relativePath: target.relativePath,
    kind: "file",
    sizeBytes: target.sizeBytes,
    modifiedAtMs: target.modifiedAtMs,
  };
}

export interface ContainedTextSegment {
  readonly relativePath: string;
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly truncated: boolean;
  readonly contentSha256: string;
  readonly fileSizeBytes: number;
  readonly fileMtimeMs: number;
}

export async function readContainedTextSegment(
  rootPath: string,
  expectedCanonicalKey: string,
  relativePath: string,
  startLineInput = 1,
  lineCountInput = 120,
  containsSecret?: (text: string) => boolean,
  signal?: AbortSignal,
): Promise<ContainedTextSegment> {
  const target = await resolveContainedPath(
    rootPath,
    expectedCanonicalKey,
    relativePath,
    { allowEmpty: false },
  );
  if (target.kind !== "file") {
    throw new AppError(400, "WORKSPACE_NOT_FILE", "指定路径不是文件，无法分段读取。");
  }
  const file = await readUtf8FileChecked(target, expectedCanonicalKey, WORKSPACE_LIMITS.maxFileBytes, signal);
  const totalLines = countLines(file.text);
  const clampedStart = Math.max(1, Math.min(Math.trunc(startLineInput), totalLines));
  const maxLines = Math.max(
    1,
    Math.min(Math.trunc(lineCountInput), WORKSPACE_LIMITS.maxReadLines),
  );
  const rawEnd = Math.min(totalLines, clampedStart + maxLines - 1);

  const selectedLines: string[] = [];
  let bytesUsed = 0;
  let byteTruncated = false;
  let cursor = 0;
  for (let lineNo = 1; lineNo < clampedStart; lineNo++) {
    cursor = file.text.indexOf("\n", cursor) + 1;
  }
  for (let lineNo = clampedStart; lineNo <= rawEnd; lineNo += 1) {
    const end = file.text.indexOf("\n", cursor);
    const line = end < 0 ? file.text.slice(cursor)
      : file.text.slice(cursor, end > cursor && file.text[end - 1] === "\r" ? end - 1 : end);
    cursor = end + 1;
    const prefix = selectedLines.length > 0 ? "\n" : "";
    const candidate = `${prefix}${line}`;
    const candidateBytes = Buffer.byteLength(candidate, "utf8");
    if (bytesUsed + candidateBytes > WORKSPACE_LIMITS.maxReadBytes) {
      if (selectedLines.length === 0) {
        const { text: sliced } = trimUtf8ToBytes(line, WORKSPACE_LIMITS.maxReadBytes);
        selectedLines.push(sliced);
      }
      byteTruncated = true;
      break;
    }
    selectedLines.push(line);
    bytesUsed += candidateBytes;
  }

  const text = selectedLines.join("\n");
  if (containsSecret?.(text)) {
    throw new AppError(
      403,
      "WORKSPACE_PATH_DENIED",
      "该片段包含当前本机已配置的敏感凭据，已拦截读取。",
    );
  }

  const actualEnd = clampedStart + Math.max(0, selectedLines.length - 1);
  const truncated = byteTruncated || actualEnd < totalLines || clampedStart > 1;
  return {
    relativePath: target.relativePath,
    text,
    startLine: clampedStart,
    endLine: actualEnd,
    totalLines,
    truncated,
    contentSha256: file.contentSha256,
    fileSizeBytes: file.fileSizeBytes,
    fileMtimeMs: file.fileMtimeMs,
  };
}

export interface ContainedSearchMatch {
  readonly path: string;
  readonly line: number;
  readonly snippet: string;
}

export async function searchContainedText(
  rootPath: string,
  expectedCanonicalKey: string,
  query: string,
  relativePath = "",
  maxMatchesInput: number = 20,
  deadlineAtMs: number = Date.now() + WORKSPACE_LIMITS.executionMs,
  containsSecret?: (text: string) => boolean,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const needle = query.trim();
  if (needle.length === 0 || needle.length > 120 || CONTROL_CHAR_RE.test(needle)) {
    throw new AppError(400, "VALIDATION_FAILED", "搜索关键词长度须在 1 至 120 字符之间。");
  }
  const needleLower = needle.toLowerCase();
  const maxMatches = Math.max(
    1,
    Math.min(Math.trunc(maxMatchesInput), WORKSPACE_LIMITS.maxSearchMatches),
  );
  const startTarget = await resolveContainedPath(
    rootPath,
    expectedCanonicalKey,
    relativePath,
    { allowEmpty: true },
  );

  const matches: ContainedSearchMatch[] = [];
  let scannedFiles = 0;
  let truncated = false;
  let skippedOversized = 0;
  const exhaustedByTimeOrMatches = () => Date.now() >= deadlineAtMs || matches.length >= maxMatches;
  const exhausted = () => exhaustedByTimeOrMatches() || scannedFiles >= WORKSPACE_LIMITS.maxSearchFiles;

  const scanFile = async (target: ContainedTarget) => {
    if (target.sizeBytes > WORKSPACE_LIMITS.maxSearchFileBytes) {
      skippedOversized++;
      return;
    }
    scannedFiles++;
    let file;
    try {
      file = await readUtf8FileChecked(target, expectedCanonicalKey, WORKSPACE_LIMITS.maxSearchFileBytes, signal);
    } catch {
      signal?.throwIfAborted();
      return;
    }
    if (!file.text.toLowerCase().includes(needleLower)) return;
    let lineNo = 0;
    for (const line of file.text.split(/\r?\n/)) {
      lineNo++;
      if (exhaustedByTimeOrMatches()) {
        truncated = true;
        return;
      }
      if (!line.toLowerCase().includes(needleLower) || containsSecret?.(line)) continue;
      const trimmed = line.trim();
      const snippet = trimmed.length > 200 ? `${trimmed.slice(0, 197)}...` : trimmed;
      matches.push({ path: target.relativePath, line: lineNo, snippet });
    }
  };

  // Bound pending directory names independently of file count (a tree can contain only folders).
  let remaining: number = WORKSPACE_LIMITS.maxSearchEntries;
  const queue = startTarget.kind === "dir" ? [{ path: startTarget.relativePath, depth: 0 }] : [];
  if (startTarget.kind === "file" && !exhausted()) await scanFile(startTarget);
  for (let i = 0; i < queue.length; i++) {
    signal?.throwIfAborted();
    if (exhausted() || remaining === 0) {
      truncated = true;
      break;
    }
    const current = queue[i]!;
    let listed;
    try {
      const dir = i === 0 ? startTarget : await resolveContainedPath(rootPath, expectedCanonicalKey, current.path);
      if (dir.kind !== "dir") continue;
      listed = await directoryEntries(dir, remaining, byName, signal, deadlineAtMs);
    } catch {
      signal?.throwIfAborted();
      continue;
    }
    remaining -= listed.entries.length;
    truncated ||= listed.truncated;
    for (const entry of listed.entries) {
      signal?.throwIfAborted();
      if (exhausted()) {
        truncated = true;
        break;
      }
      const path = current.path ? `${current.path}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (current.depth < WORKSPACE_LIMITS.maxSearchDepth) queue.push({ path, depth: current.depth + 1 });
        else truncated = true;
        continue;
      }
      const target = await resolveContainedPath(rootPath, expectedCanonicalKey, path).catch(() => null);
      if (target?.kind === "file") await scanFile(target);
    }
  }
  signal?.throwIfAborted();
  return { matches, scannedFiles, skippedOversized, truncated: truncated || exhaustedByTimeOrMatches() };
}
