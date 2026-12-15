import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import {
  WORKSPACE_LIMITS,
  type WorkspaceDiffPreview,
  type WorkspaceEditOperation,
} from "@parallax/shared";
import { AppError } from "../../lib/errors.ts";
import { buildUnifiedDiff } from "./diff.ts";
import {
  canonicalPathKey,
  isPathInsideOrEqual,
  normalizeRelativePathSegments,
  resolveContainedPath,
} from "./paths.ts";

const SHA256_RE = /^[a-f0-9]{64}$/;

export interface PreparedWorkspaceWrite {
  readonly operation: WorkspaceEditOperation;
  readonly relativePath: string;
  readonly baseSha256: string | null;
  readonly candidateContent: string;
  readonly preview: WorkspaceDiffPreview;
}

export interface CommittedWorkspaceWrite {
  readonly relativePath: string;
  readonly afterSha256: string;
  readonly bytesWritten: number;
}

export interface WorkspaceConflictRecheck {
  readonly conflictDetected: boolean;
  readonly fileExists: boolean;
  readonly currentSha256: string | null;
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function assertWritableText(
  content: string,
  containsSecret?: (text: string) => boolean,
): Buffer {
  if (content.includes("\u0000")) {
    throw new AppError(
      400,
      "WORKSPACE_BINARY_UNSUPPORTED",
      "工作区受控写入仅支持纯 UTF-8 文本文件，拒绝包含空字节的内容。",
    );
  }
  const buf = Buffer.from(content, "utf8");
  if (buf.byteLength > WORKSPACE_LIMITS.maxWriteBytes) {
    throw new AppError(
      400,
      "WORKSPACE_FILE_TOO_LARGE",
      `待写入文本超过单次安全上限（${String(Math.floor(WORKSPACE_LIMITS.maxWriteBytes / 1024))} KiB）。`,
    );
  }
  if (containsSecret?.(content)) {
    throw new AppError(
      403,
      "WORKSPACE_SECRET_BLOCKED",
      "检测到与已配置模型密钥匹配的内容，已拒绝写入工作区文件。",
    );
  }
  return buf;
}

async function verifyVerifiedRoot(
  rootPath: string,
  expectedCanonicalKey: string,
): Promise<string> {
  let stat;
  let realRoot: string;
  try {
    stat = await fs.lstat(rootPath, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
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
      "授权工作区目录真实路径已变更，已拒绝写入。",
    );
  }
  return realRoot;
}

async function readFullContainedText(
  rootPath: string,
  expectedCanonicalKey: string,
  relativePath: string,
): Promise<{ readonly relativePath: string; readonly realTarget: string; readonly content: string; readonly sha256: string }> {
  const target = await resolveContainedPath(rootPath, expectedCanonicalKey, relativePath);
  if (target.kind !== "file") {
    throw new AppError(400, "WORKSPACE_NOT_A_FILE", "目标路径是目录，无法作为文本文件修改。");
  }
  if (target.sizeBytes > WORKSPACE_LIMITS.maxWriteBytes) {
    throw new AppError(
      400,
      "WORKSPACE_FILE_TOO_LARGE",
      `目标文件超过受控文本修改大小上限（${String(Math.floor(WORKSPACE_LIMITS.maxWriteBytes / 1024))} KiB）。`,
    );
  }
  const buf = await fs.readFile(target.realTarget);
  if (buf.includes(0)) {
    throw new AppError(400, "WORKSPACE_BINARY_UNSUPPORTED", "目标文件疑似二进制内容，不支持文本修改。");
  }
  return {
    relativePath: target.relativePath,
    realTarget: target.realTarget,
    content: buf.toString("utf8"),
    sha256: sha256Buffer(buf),
  };
}

async function verifyCreateAncestors(
  realRoot: string,
  expectedCanonicalKey: string,
  segments: readonly string[],
  createMissingDirs: boolean,
): Promise<string> {
  let current = realRoot;
  const parentSegs = segments.slice(0, -1);
  for (const seg of parentSegs) {
    const next = join(current, seg);
    let exists = true;
    let stat;
    try {
      stat = await fs.lstat(next, { bigint: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        exists = false;
      } else {
        throw new AppError(403, "WORKSPACE_PATH_DENIED", "无法安全核验目标父目录。");
      }
    }
    if (!exists) {
      if (!createMissingDirs) {
        current = next;
        continue;
      }
      await fs.mkdir(next);
      stat = await fs.lstat(next, { bigint: true });
    }
    if (stat!.isSymbolicLink() || !stat!.isDirectory()) {
      throw new AppError(
        403,
        "WORKSPACE_PATH_DENIED",
        "目标路径包含符号链接或非目录父级，已拒绝写入。",
      );
    }
    const realNext = await fs.realpath(next);
    if (!isPathInsideOrEqual(expectedCanonicalKey, canonicalPathKey(realNext))) {
      throw new AppError(403, "WORKSPACE_PATH_DENIED", "目标父目录超出已授权工作区边界。");
    }
    current = realNext;
  }
  return current;
}

export async function prepareWorkspaceCreate(args: {
  readonly workspaceId: string;
  readonly workspaceAlias: string;
  readonly rootPath: string;
  readonly canonicalKey: string;
  readonly relativePath: string;
  readonly content: string;
  readonly containsSecret?: (text: string) => boolean;
}): Promise<PreparedWorkspaceWrite> {
  const segments = normalizeRelativePathSegments(args.relativePath, false);
  assertWritableText(args.content, args.containsSecret);
  const realRoot = await verifyVerifiedRoot(args.rootPath, args.canonicalKey);
  const parentDir = await verifyCreateAncestors(realRoot, args.canonicalKey, segments, false);
  const fullTarget = join(parentDir, segments.at(-1)!);

  let targetExists = false;
  try {
    await fs.lstat(fullTarget);
    targetExists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      throw new AppError(403, "WORKSPACE_PATH_DENIED", "无法核验目标文件状态。");
    }
  }
  if (targetExists) {
    throw new AppError(
      409,
      "WORKSPACE_VERSION_CONFLICT",
      "目标文件已存在，无法新建；如需修改请先读取并使用修改或局部替换工具。",
    );
  }

  const normalizedRel = segments.join("/");
  const diff = buildUnifiedDiff(null, args.content, normalizedRel);
  if (args.containsSecret?.(diff.diffText)) {
    throw new AppError(403, "WORKSPACE_SECRET_BLOCKED", "差异内容包含受保护凭据，已拦截。");
  }
  return {
    operation: "create",
    relativePath: normalizedRel,
    baseSha256: null,
    candidateContent: args.content,
    preview: {
      kind: "workspace_diff",
      operation: "create",
      workspaceId: args.workspaceId,
      workspaceAlias: args.workspaceAlias,
      relativePath: normalizedRel,
      baseSha256: null,
      addedLines: diff.addedLines,
      removedLines: diff.removedLines,
      diffText: diff.diffText,
      truncated: diff.truncated,
    },
  };
}

export async function prepareWorkspaceModify(args: {
  readonly workspaceId: string;
  readonly workspaceAlias: string;
  readonly rootPath: string;
  readonly canonicalKey: string;
  readonly relativePath: string;
  readonly content: string;
  readonly expectedSha256?: string;
  readonly containsSecret?: (text: string) => boolean;
}): Promise<PreparedWorkspaceWrite> {
  assertWritableText(args.content, args.containsSecret);
  const existing = await readFullContainedText(args.rootPath, args.canonicalKey, args.relativePath);
  if (args.expectedSha256 !== undefined) {
    if (!SHA256_RE.test(args.expectedSha256) || args.expectedSha256 !== existing.sha256) {
      throw new AppError(
        409,
        "WORKSPACE_VERSION_CONFLICT",
        "目标文件的基础版本与当前磁盘内容不一致，请先重新读取后再修改。",
      );
    }
  }
  if (args.containsSecret?.(existing.content)) {
    throw new AppError(403, "WORKSPACE_SECRET_BLOCKED", "目标文件包含受保护凭据，禁止生成差异预览或修改。");
  }
  const diff = buildUnifiedDiff(existing.content, args.content, existing.relativePath);
  return {
    operation: "modify",
    relativePath: existing.relativePath,
    baseSha256: existing.sha256,
    candidateContent: args.content,
    preview: {
      kind: "workspace_diff",
      operation: "modify",
      workspaceId: args.workspaceId,
      workspaceAlias: args.workspaceAlias,
      relativePath: existing.relativePath,
      baseSha256: existing.sha256,
      addedLines: diff.addedLines,
      removedLines: diff.removedLines,
      diffText: diff.diffText,
      truncated: diff.truncated,
    },
  };
}

export async function prepareWorkspaceReplace(args: {
  readonly workspaceId: string;
  readonly workspaceAlias: string;
  readonly rootPath: string;
  readonly canonicalKey: string;
  readonly relativePath: string;
  readonly oldText: string;
  readonly newText: string;
  readonly replaceAll?: boolean;
  readonly expectedSha256?: string;
  readonly containsSecret?: (text: string) => boolean;
}): Promise<PreparedWorkspaceWrite> {
  if (args.oldText.length === 0) {
    throw new AppError(400, "VALIDATION_FAILED", "局部替换的待匹配原文本不能为空。");
  }
  const existing = await readFullContainedText(args.rootPath, args.canonicalKey, args.relativePath);
  if (args.expectedSha256 !== undefined) {
    if (!SHA256_RE.test(args.expectedSha256) || args.expectedSha256 !== existing.sha256) {
      throw new AppError(
        409,
        "WORKSPACE_VERSION_CONFLICT",
        "目标文件的基础版本与当前磁盘内容不一致，请先重新读取后再替换。",
      );
    }
  }
  if (args.containsSecret?.(existing.content)) {
    throw new AppError(403, "WORKSPACE_SECRET_BLOCKED", "目标文件包含受保护凭据，禁止生成差异预览或修改。");
  }

  const parts = existing.content.split(args.oldText);
  const matchCount = parts.length - 1;
  if (matchCount === 0) {
    throw new AppError(
      409,
      "WORKSPACE_MATCH_NOT_FOUND",
      "未在目标文件中找到待替换的原文片段，请先重新读取最新内容。",
    );
  }
  if (matchCount > 1 && !args.replaceAll) {
    throw new AppError(
      409,
      "WORKSPACE_AMBIGUOUS_MATCH",
      `待替换原文在文件中出现了 ${String(matchCount)} 次，请补充更多上下文或显式开启全部替换。`,
    );
  }
  const candidateContent = args.replaceAll
    ? parts.join(args.newText)
    : `${parts[0]!}${args.newText}${parts.slice(1).join(args.oldText)}`;
  assertWritableText(candidateContent, args.containsSecret);

  const diff = buildUnifiedDiff(existing.content, candidateContent, existing.relativePath);
  return {
    operation: "replace",
    relativePath: existing.relativePath,
    baseSha256: existing.sha256,
    candidateContent,
    preview: {
      kind: "workspace_diff",
      operation: "replace",
      workspaceId: args.workspaceId,
      workspaceAlias: args.workspaceAlias,
      relativePath: existing.relativePath,
      baseSha256: existing.sha256,
      addedLines: diff.addedLines,
      removedLines: diff.removedLines,
      diffText: diff.diffText,
      truncated: diff.truncated,
    },
  };
}

/**
 * Commits a previously approved workspace text edit atomically.
 * Re-validates containment, symlink safety, and base SHA-256 right before
 * renaming the sibling temp file so concurrent external edits never get
 * silently overwritten and temp files are always cleaned up on failure.
 */
export async function commitWorkspaceWrite(args: {
  readonly rootPath: string;
  readonly canonicalKey: string;
  readonly relativePath: string;
  readonly operation: WorkspaceEditOperation;
  readonly baseSha256: string | null;
  readonly content: string;
  readonly signal?: AbortSignal;
  readonly containsSecret?: (text: string) => boolean;
}): Promise<CommittedWorkspaceWrite> {
  if (args.signal?.aborted) {
    throw new AppError(409, "WORKSPACE_WRITE_ABORTED", "写入操作已被取消。");
  }
  const segments = normalizeRelativePathSegments(args.relativePath, false);
  const bytes = assertWritableText(args.content, args.containsSecret);
  const realRoot = await verifyVerifiedRoot(args.rootPath, args.canonicalKey);

  let targetParentDir: string;
  let targetFullPath: string;
  const leafName = segments.at(-1)!;

  if (args.operation === "create") {
    targetParentDir = await verifyCreateAncestors(realRoot, args.canonicalKey, segments, true);
    targetFullPath = join(targetParentDir, leafName);
    try {
      await fs.lstat(targetFullPath);
      throw new AppError(
        409,
        "BASE_VERSION_CONFLICT",
        "审批期间目标文件已在磁盘上被创建，已中止写入，未覆盖外部文件。",
      );
    } catch (err) {
      if (err instanceof AppError) throw err;
      if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        throw new AppError(403, "WORKSPACE_PATH_DENIED", "无法核验目标文件位置。");
      }
    }
  } else {
    const live = await readFullContainedText(args.rootPath, args.canonicalKey, args.relativePath);
    if (!args.baseSha256 || live.sha256 !== args.baseSha256) {
      throw new AppError(
        409,
        "BASE_VERSION_CONFLICT",
        "目标文件在审批期间已被外部修改，已中止写入，请重新读取后再试。",
      );
    }
    targetFullPath = live.realTarget;
    targetParentDir = await verifyCreateAncestors(realRoot, args.canonicalKey, segments, false);
  }

  const tmpName = `.parallax-tmp-${randomBytes(8).toString("hex")}`;
  const tmpPath = join(targetParentDir, tmpName);
  let tmpCreated = false;
  try {
    const fh = await fs.open(tmpPath, "wx", 0o600);
    tmpCreated = true;
    try {
      await fh.writeFile(bytes);
      await fh.sync();
    } finally {
      await fh.close();
    }
    if (args.signal?.aborted) {
      throw new AppError(409, "WORKSPACE_WRITE_ABORTED", "写入操作在落盘前已取消。");
    }

    // Final pre-rename check to minimize TOCTOU window.
    if (args.operation === "create") {
      try {
        await fs.lstat(targetFullPath);
        throw new AppError(
          409,
          "BASE_VERSION_CONFLICT",
          "审批期间目标文件已在磁盘上出现，已中止写入。",
        );
      } catch (err) {
        if (err instanceof AppError) throw err;
        if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
          throw new AppError(403, "WORKSPACE_PATH_DENIED", "无法核验目标文件状态。");
        }
      }
    } else {
      const liveAgain = await readFullContainedText(args.rootPath, args.canonicalKey, args.relativePath);
      if (!args.baseSha256 || liveAgain.sha256 !== args.baseSha256) {
        throw new AppError(
          409,
          "BASE_VERSION_CONFLICT",
          "目标文件在写入前已被外部修改，已中止写入，请重新读取后再试。",
        );
      }
    }

    await fs.rename(tmpPath, targetFullPath);
    tmpCreated = false;
    return {
      relativePath: segments.join("/"),
      afterSha256: sha256Buffer(bytes),
      bytesWritten: bytes.byteLength,
    };
  } finally {
    if (tmpCreated) {
      await fs.unlink(tmpPath).catch(() => undefined);
    }
  }
}

export async function recheckWorkspaceDiffConflict(args: {
  readonly rootPath: string;
  readonly canonicalKey: string;
  readonly relativePath: string;
  readonly operation: WorkspaceEditOperation;
  readonly baseSha256: string | null;
}): Promise<WorkspaceConflictRecheck> {
  try {
    const live = await readFullContainedText(args.rootPath, args.canonicalKey, args.relativePath);
    if (args.operation === "create") {
      return { conflictDetected: true, fileExists: true, currentSha256: live.sha256 };
    }
    return {
      conflictDetected: args.baseSha256 !== live.sha256,
      fileExists: true,
      currentSha256: live.sha256,
    };
  } catch (err) {
    if (err instanceof AppError && err.code === "WORKSPACE_FILE_NOT_FOUND") {
      if (args.operation === "create") {
        return { conflictDetected: false, fileExists: false, currentSha256: null };
      }
      return { conflictDetected: true, fileExists: false, currentSha256: null };
    }
    return { conflictDetected: true, fileExists: false, currentSha256: null };
  }
}
