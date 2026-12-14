import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import {
  SKILL_LIMITS,
  type SkillReferenceSummary,
  type SkillScanIssueDto,
  type SkillSource,
} from "@parallax/shared";
import { AppError } from "../../lib/errors.ts";
import {
  canonicalPathKey,
  isSensitiveSegment,
  normalizeRelativePathSegments,
} from "../workspace/paths.ts";
import { parseSkillMarkdown, sliceCodePoints } from "./parser.ts";

export interface DiscoveredSkillRecord {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly source: SkillSource;
  readonly sourceLabel: string;
  readonly sourceDir?: string;
  readonly readOnly: boolean;
  readonly rootRealPath: string;
  readonly skillRealPath: string;
  readonly skillMdRealPath: string;
  readonly references: readonly SkillReferenceSummary[];
  readonly sizeBytes: number;
  readonly updatedAtMs: number;
}

export interface SkillScanOutput {
  readonly skills: readonly DiscoveredSkillRecord[];
  readonly issues: readonly SkillScanIssueDto[];
}

export interface ScanAllSkillsArgs {
  readonly builtinDir: string;
  readonly defaultLocalDir: string;
  readonly extraDirs: readonly string[];
}

const ALLOWED_REF_EXTS = new Set([".md", ".markdown", ".txt"]);
const MAX_REF_DEPTH = 3;

export function defaultBuiltinSkillsDir(): string {
  return resolve(import.meta.dirname, "../../../assets/skills");
}

function isPathStrictlyInside(rootRealPath: string, candidateRealPath: string): boolean {
  const rootKey = canonicalPathKey(rootRealPath);
  const candidateKey = canonicalPathKey(candidateRealPath);
  if (candidateKey === rootKey) {
    return true;
  }
  const prefix = rootKey.endsWith(sep) ? rootKey : `${rootKey}${sep}`;
  return candidateKey.startsWith(prefix);
}

function makeSafeSkillId(
  source: SkillSource,
  dirName: string,
  isPrimaryLocal: boolean,
  rootKey: string,
): string {
  const slug = Array.from(dirName.trim())
    .filter((ch) => !/[\r\n\t/\\:]/.test(ch))
    .join("")
    .slice(0, 100);
  const safeSlug =
    slug.length > 0
      ? slug
      : createHash("sha256").update(dirName).digest("hex").slice(0, 12);
  if (source === "builtin") {
    return `builtin:${safeSlug}`;
  }
  if (isPrimaryLocal) {
    return `local:${safeSlug}`;
  }
  const rootTag = createHash("sha256").update(rootKey).digest("hex").slice(0, 8);
  return `local:${rootTag}:${safeSlug}`;
}

function scanReferenceFiles(skillRealPath: string): SkillReferenceSummary[] {
  const refs: SkillReferenceSummary[] = [];
  const refsDir = join(skillRealPath, "references");
  if (!existsSync(refsDir)) {
    return refs;
  }
  let refsLstat;
  try {
    refsLstat = lstatSync(refsDir);
  } catch {
    return refs;
  }
  if (refsLstat.isSymbolicLink() || !refsLstat.isDirectory()) {
    return refs;
  }
  let refsReal: string;
  try {
    refsReal = realpathSync(refsDir);
  } catch {
    return refs;
  }
  if (!isPathStrictlyInside(skillRealPath, refsReal)) {
    return refs;
  }

  const stack: Array<{ readonly dir: string; readonly relPrefix: string; readonly depth: number }> = [
    { dir: refsReal, relPrefix: "references", depth: 0 },
  ];
  while (stack.length > 0 && refs.length < SKILL_LIMITS.maxReferences) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const entry of entries) {
      if (refs.length >= SKILL_LIMITS.maxReferences) {
        break;
      }
      if (entry.name.startsWith(".") || isSensitiveSegment(entry.name)) {
        continue;
      }
      const fullPath = join(current.dir, entry.name);
      let st;
      try {
        st = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        continue;
      }
      let realFull: string;
      try {
        realFull = realpathSync(fullPath);
      } catch {
        continue;
      }
      if (!isPathStrictlyInside(skillRealPath, realFull)) {
        continue;
      }
      const relPath = `${current.relPrefix}/${entry.name}`;
      if (relPath.length > SKILL_LIMITS.maxRefPathChars) {
        continue;
      }
      if (st.isDirectory()) {
        if (current.depth + 1 < MAX_REF_DEPTH) {
          stack.push({ dir: realFull, relPrefix: relPath, depth: current.depth + 1 });
        }
        continue;
      }
      if (!st.isFile()) {
        continue;
      }
      if (!ALLOWED_REF_EXTS.has(extname(entry.name).toLowerCase())) {
        continue;
      }
      if (st.size > SKILL_LIMITS.maxFileBytes) {
        continue;
      }
      refs.push({ path: relPath, sizeBytes: st.size });
    }
  }
  refs.sort((a, b) => a.path.localeCompare(b.path, "en"));
  return refs;
}

function scanSingleRoot(
  args: {
    readonly source: SkillSource;
    readonly dirPath: string;
    readonly isPrimaryLocal: boolean;
    readonly label: string;
    readonly reportMissingDir: boolean;
  },
  skillsOut: DiscoveredSkillRecord[],
  issuesOut: SkillScanIssueDto[],
  seenIds: Set<string>,
): void {
  if (!existsSync(args.dirPath)) {
    if (args.reportMissingDir) {
      issuesOut.push({
        source: args.source,
        entryName: basename(args.dirPath) || args.label,
        reason: "目录不存在或已移除",
      });
    }
    return;
  }

  let rootRealPath: string;
  try {
    const rootSt = lstatSync(args.dirPath);
    if (!rootSt.isDirectory() && !rootSt.isSymbolicLink()) {
      issuesOut.push({
        source: args.source,
        entryName: basename(args.dirPath) || args.label,
        reason: "技能根目录不是有效文件夹",
      });
      return;
    }
    rootRealPath = realpathSync(args.dirPath);
  } catch {
    issuesOut.push({
      source: args.source,
      entryName: basename(args.dirPath) || args.label,
      reason: "无法读取技能目录",
    });
    return;
  }

  let entries;
  try {
    entries = readdirSync(rootRealPath, { withFileTypes: true });
  } catch {
    issuesOut.push({
      source: args.source,
      entryName: basename(rootRealPath) || args.label,
      reason: "无法列举技能目录内容",
    });
    return;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  const rootKey = canonicalPathKey(rootRealPath);

  for (const entry of entries) {
    if (entry.name.startsWith(".") || isSensitiveSegment(entry.name)) {
      continue;
    }
    const entryPath = join(rootRealPath, entry.name);
    let entryLstat;
    try {
      entryLstat = lstatSync(entryPath);
    } catch {
      continue;
    }
    if (entryLstat.isSymbolicLink()) {
      issuesOut.push({
        source: args.source,
        entryName: entry.name.slice(0, 120),
        reason: "拒绝加载符号链接技能目录",
      });
      continue;
    }
    if (!entryLstat.isDirectory()) {
      continue;
    }
    let skillRealPath: string;
    try {
      skillRealPath = realpathSync(entryPath);
    } catch {
      continue;
    }
    if (!isPathStrictlyInside(rootRealPath, skillRealPath)) {
      issuesOut.push({
        source: args.source,
        entryName: entry.name.slice(0, 120),
        reason: "技能目录路径越界，已安全跳过",
      });
      continue;
    }

    const skillMdPath = join(skillRealPath, "SKILL.md");
    if (!existsSync(skillMdPath)) {
      continue;
    }
    let mdLstat;
    try {
      mdLstat = lstatSync(skillMdPath);
    } catch {
      continue;
    }
    if (mdLstat.isSymbolicLink()) {
      issuesOut.push({
        source: args.source,
        entryName: entry.name.slice(0, 120),
        reason: "SKILL.md 为符号链接，已拒绝加载",
      });
      continue;
    }
    if (!mdLstat.isFile()) {
      continue;
    }
    if (mdLstat.size > SKILL_LIMITS.maxFileBytes) {
      issuesOut.push({
        source: args.source,
        entryName: entry.name.slice(0, 120),
        reason: `SKILL.md 超过 ${String(Math.round(SKILL_LIMITS.maxFileBytes / 1024))} KiB 上限，已跳过`,
      });
      continue;
    }
    let skillMdRealPath: string;
    try {
      skillMdRealPath = realpathSync(skillMdPath);
    } catch {
      continue;
    }
    if (!isPathStrictlyInside(skillRealPath, skillMdRealPath)) {
      issuesOut.push({
        source: args.source,
        entryName: entry.name.slice(0, 120),
        reason: "SKILL.md 路径越界，已拒绝加载",
      });
      continue;
    }

    let rawText: string;
    try {
      rawText = readFileSync(skillMdRealPath, "utf8");
    } catch {
      issuesOut.push({
        source: args.source,
        entryName: entry.name.slice(0, 120),
        reason: "读取 SKILL.md 失败",
      });
      continue;
    }

    const parsed = parseSkillMarkdown(rawText);
    if (!parsed.ok) {
      issuesOut.push({
        source: args.source,
        entryName: entry.name.slice(0, 120),
        reason: parsed.reason,
      });
      continue;
    }

    const id = makeSafeSkillId(args.source, entry.name, args.isPrimaryLocal, rootKey);
    if (seenIds.has(id)) {
      issuesOut.push({
        source: args.source,
        entryName: entry.name.slice(0, 120),
        reason: "存在重复技能标识，已跳过重复项",
      });
      continue;
    }
    seenIds.add(id);

    const references = scanReferenceFiles(skillRealPath);
    skillsOut.push({
      id,
      name: parsed.data.name,
      title: parsed.data.title,
      description: parsed.data.description,
      tags: parsed.data.tags,
      source: args.source,
      sourceLabel: args.label,
      ...(args.source === "local" ? { sourceDir: rootRealPath } : {}),
      readOnly: args.source === "builtin",
      rootRealPath,
      skillRealPath,
      skillMdRealPath,
      references,
      sizeBytes: mdLstat.size,
      updatedAtMs: Math.floor(mdLstat.mtimeMs),
    });
  }
}

export function scanAllSkills(args: ScanAllSkillsArgs): SkillScanOutput {
  const skills: DiscoveredSkillRecord[] = [];
  const issues: SkillScanIssueDto[] = [];
  const seenIds = new Set<string>();
  const seenRootKeys = new Set<string>();

  scanSingleRoot(
    {
      source: "builtin",
      dirPath: args.builtinDir,
      isPrimaryLocal: false,
      label: "内置技能",
      reportMissingDir: false,
    },
    skills,
    issues,
    seenIds,
  );

  const primaryKey = canonicalPathKey(resolve(args.defaultLocalDir));
  seenRootKeys.add(primaryKey);
  scanSingleRoot(
    {
      source: "local",
      dirPath: args.defaultLocalDir,
      isPrimaryLocal: true,
      label: "本机数据目录",
      reportMissingDir: false,
    },
    skills,
    issues,
    seenIds,
  );

  for (const extraDir of args.extraDirs.slice(0, SKILL_LIMITS.maxExtraDirs)) {
    const resolvedExtra = resolve(extraDir);
    const key = canonicalPathKey(resolvedExtra);
    if (seenRootKeys.has(key)) {
      continue;
    }
    seenRootKeys.add(key);
    scanSingleRoot(
      {
        source: "local",
        dirPath: resolvedExtra,
        isPrimaryLocal: false,
        label: basename(resolvedExtra) || "附加目录",
        reportMissingDir: true,
      },
      skills,
      issues,
      seenIds,
    );
  }

  skills.sort((a, b) => {
    if (a.source !== b.source) {
      return a.source === "builtin" ? -1 : 1;
    }
    const cmp = a.name.localeCompare(b.name, "zh-CN");
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id, "en");
  });

  return { skills, issues };
}

export function readSkillDocument(
  skill: DiscoveredSkillRecord,
  relativePath: string | undefined,
  maxChars: number,
  options?: { readonly stripFrontmatter?: boolean },
): { readonly activePath: string; readonly content: string; readonly truncated: boolean } {
  const trimmedRef = relativePath?.trim() ?? "";
  const isSkillMd = trimmedRef.length === 0 || trimmedRef === "SKILL.md";
  let targetPath: string;
  let activePath: string;

  if (isSkillMd) {
    activePath = "SKILL.md";
    const candidate = join(skill.skillRealPath, "SKILL.md");
    let st;
    try {
      st = lstatSync(candidate);
    } catch {
      throw new AppError(404, "SKILL_FILE_NOT_FOUND", "技能说明文件不存在或已移除。");
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new AppError(403, "SKILL_PATH_DENIED", "技能说明文件类型不受支持。");
    }
    if (st.size > SKILL_LIMITS.maxFileBytes) {
      throw new AppError(413, "SKILL_FILE_TOO_LARGE", "技能说明文件超出大小上限。");
    }
    const real = realpathSync(candidate);
    if (!isPathStrictlyInside(skill.skillRealPath, real)) {
      throw new AppError(403, "SKILL_PATH_DENIED", "技能说明文件路径越界。");
    }
    targetPath = real;
  } else {
    let segments: string[];
    try {
      segments = normalizeRelativePathSegments(trimmedRef, false);
    } catch {
      throw new AppError(
        400,
        "SKILL_PATH_DENIED",
        "参考文档路径不合法，仅允许同一技能目录内的相对 Markdown 文件路径。",
      );
    }
    activePath = segments.join("/");
    if (activePath.length > SKILL_LIMITS.maxRefPathChars) {
      throw new AppError(400, "SKILL_PATH_DENIED", "参考文档路径过长。");
    }
    const fileName = segments[segments.length - 1] ?? "";
    if (!ALLOWED_REF_EXTS.has(extname(fileName).toLowerCase())) {
      throw new AppError(
        400,
        "SKILL_PATH_DENIED",
        "仅允许读取只读 Markdown 或纯文本参考文档（.md / .markdown / .txt）。",
      );
    }
    // Walk every path segment with lstat to reject any symlink traversal.
    let cursor = skill.skillRealPath;
    for (const seg of segments) {
      cursor = join(cursor, seg);
      let st;
      try {
        st = lstatSync(cursor);
      } catch {
        throw new AppError(404, "SKILL_FILE_NOT_FOUND", "未找到指定的技能参考文档。");
      }
      if (st.isSymbolicLink()) {
        throw new AppError(403, "SKILL_PATH_DENIED", "参考文档路径包含符号链接，已拒绝访问。");
      }
    }
    const finalStat = lstatSync(cursor);
    if (!finalStat.isFile()) {
      throw new AppError(400, "SKILL_PATH_DENIED", "目标不是可读取的文档文件。");
    }
    if (finalStat.size > SKILL_LIMITS.maxFileBytes) {
      throw new AppError(413, "SKILL_FILE_TOO_LARGE", "参考文档超出 64 KiB 大小上限。");
    }
    const real = realpathSync(cursor);
    if (!isPathStrictlyInside(skill.skillRealPath, real)) {
      throw new AppError(403, "SKILL_PATH_DENIED", "参考文档路径越界，已拒绝访问。");
    }
    targetPath = real;
  }

  const raw = readFileSync(targetPath, "utf8");
  if (raw.includes("\0")) {
    throw new AppError(400, "SKILL_PATH_DENIED", "文件内容包含二进制控制字符，已拒绝读取。");
  }

  let text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (isSkillMd && options?.stripFrontmatter) {
    const parsed = parseSkillMarkdown(text);
    if (!parsed.ok) {
      throw new AppError(400, "SKILL_INVALID", parsed.reason);
    }
    text = parsed.data.body;
  }

  const sliced = sliceCodePoints(text, maxChars);
  return {
    activePath,
    content: sliced.text,
    truncated: sliced.truncated,
  };
}
