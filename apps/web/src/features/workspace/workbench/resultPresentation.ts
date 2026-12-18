import {
  ORDINARY_TOOL_RESULT_LIMIT,
  PINNED_TOOL_RESULT_LIMIT,
  type ToolResultContent,
  type ToolResultSummary,
  type WorkspaceFileUnavailableReason,
} from "@parallax/shared";
import { formatCleanToolTitle } from "../tools/toolPresentation.ts";

export const TOOL_RESULT_KIND_LABELS: Readonly<
  Record<ToolResultSummary["kind"], string>
> = {
  text: "文档",
  json: "结构化数据",
  dice: "掷骰结果",
  unavailable: "仅摘要",
  workspace_file: "工作区文件",
  workspace_diff: "文件变更差异",
  program_run: "指定程序输出",
  document_excerpt: "引用文档",
};

export const WORKSPACE_FILE_UNAVAILABLE_REASONS: Readonly<
  Record<
    WorkspaceFileUnavailableReason,
    { readonly title: string; readonly detail: string }
  >
> = {
  workspace_revoked: {
    title: "工作区授权已撤销",
    detail: "该工作区已移除或取消授权，不再允许预览其文件内容。",
  },
  workspace_disabled: {
    title: "工作区当前已停用",
    detail: "该工作区在全局或当前会话中已关闭，重新开启后可按需核验查看。",
  },
  path_denied: {
    title: "目标路径已被安全策略拦截",
    detail: "文件可能位于排除目录、符号链接或包含当前本机敏感凭据，无法展示。",
  },
  file_missing: {
    title: "源文件已不存在",
    detail: "本机工作区中已找不到该文件，系统不会伪造历史原文。",
  },
  file_unreadable: {
    title: "无法读取该文件",
    detail: "文件当前不可读取或超出体积上限，请在本机检查文件状态。",
  },
  binary_file: {
    title: "文件已变更为非纯文本",
    detail: "当前目标不再是 UTF-8 文本文件，无法作为文本片段预览。",
  },
};

export const TOOL_RESULT_UNAVAILABLE_REASONS: Readonly<
  Record<
    Extract<ToolResultContent, { kind: "unavailable" }>["reason"],
    { readonly title: string; readonly detail: string }
  >
> = {
  limit: {
    title: "结果超出保留上限",
    detail: "该工具已执行完成，但返回内容超出长度上限，未保存正文；请勿重复触发外部操作。",
  },
  unsupported: {
    title: "暂不支持预览该结果类型",
    detail: "该工具已执行完成，但返回了非文本或暂不支持阅读的内容格式，未保存正文。",
  },
  hidden: {
    title: "结果正文已按策略隐藏",
    detail: "该工具已执行完成，返回正文已按当前策略隐藏，仅在执行记录中保留状态摘要。",
  },
};

export const TOOL_RESULT_RETENTION_NOTICE = `工具结果自动保存在本机，超出 ${String(ORDINARY_TOOL_RESULT_LIMIT)} 份普通容量时仅清理未收藏结果（收藏上限 ${String(PINNED_TOOL_RESULT_LIMIT)} 份）；工作区文件引用按需从本机只读核验，不复制正文入库。`;

export function formatResultShortStatus(
  item: Pick<ToolResultSummary, "saved" | "kind" | "fileRef" | "diffRef" | "runRef" | "docRef">,
): string {
  if (item.kind === "document_excerpt") {
    const doc = item.docRef;
    if (!doc) return "文档引用";
    const unit = doc.unitKind === "page" ? "页" : "段";
    return doc.startUnit === doc.endUnit
      ? `第 ${String(doc.startUnit)} ${unit}`
      : `第 ${String(doc.startUnit)}–${String(doc.endUnit)} ${unit}`;
  }
  if (item.kind === "workspace_file") {
    return item.fileRef
      ? `第 ${String(item.fileRef.startLine)}–${String(item.fileRef.endLine)} 行`
      : "本机文件";
  }
  if (item.kind === "workspace_diff") {
    return item.diffRef
      ? `+${String(item.diffRef.addedLines)} / -${String(item.diffRef.removedLines)} 行`
      : "变更差异";
  }
  if (item.kind === "program_run") {
    const run = item.runRef;
    if (!run) return "程序运行";
    if (run.outcome === "launched") return "已发出启动请求";
    if (run.outcome === "timed_out") return "已超时终止";
    if (run.outcome === "unknown") return "结果待核实";
    return `退出码 ${String(run.exitCode ?? "?")}`;
  }
  if (item.kind === "unavailable") {
    return "仅摘要";
  }
  return item.saved ? "已收藏" : "已保留";
}

export function formatResultDisplayTitle(
  item: Pick<ToolResultSummary, "title" | "toolDisplayName" | "kind" | "fileRef" | "diffRef" | "runRef" | "docRef">,
): string {
  const semantic = item.title?.trim();
  if (semantic && semantic.length > 0) {
    return semantic;
  }
  if (item.kind === "document_excerpt" && item.docRef) {
    return item.docRef.filename;
  }
  if (item.kind === "workspace_file" && item.fileRef) {
    return item.fileRef.relativePath.split("/").pop() || item.fileRef.relativePath;
  }
  if (item.kind === "workspace_diff" && item.diffRef) {
    return item.diffRef.relativePath.split("/").pop() || item.diffRef.relativePath;
  }
  if (item.kind === "program_run" && item.runRef) {
    return item.runRef.programName;
  }
  return formatCleanToolTitle(item.toolDisplayName);
}

export function formatResultAuthoritativeMeta(
  item: Pick<ToolResultSummary, "title" | "toolDisplayName" | "kind" | "fileRef" | "diffRef" | "runRef">,
): string | null {
  if (item.kind === "workspace_file" && item.fileRef) {
    return `${item.fileRef.workspaceAlias} · ${item.fileRef.relativePath}`;
  }
  if (item.kind === "workspace_diff" && item.diffRef) {
    return `${item.diffRef.workspaceAlias} · ${item.diffRef.relativePath}`;
  }
  if (item.kind === "program_run" && item.runRef) {
    return `${item.runRef.programName} · ${item.runRef.mode === "launch" ? "分离启动" : "托管运行"}`;
  }
  const displayTitle = formatResultDisplayTitle(item);
  const cleanTool = formatCleanToolTitle(item.toolDisplayName);
  return cleanTool && cleanTool !== displayTitle ? cleanTool : null;
}
