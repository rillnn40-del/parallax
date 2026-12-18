import {
  DOCUMENT_LIMITS,
  type DocumentAttachment,
  type DocumentFormat,
  type SessionDocumentsResponse,
  parseDocumentAttachment,
  parseSessionDocumentsResponse,
} from "@parallax/shared";
import { useSyncExternalStore } from "react";
import { ApiHttpError, readApiJson } from "../../../lib/api.ts";

export const DOCUMENT_FILE_ACCEPT =
  ".txt,.log,.csv,.tsv,.md,.markdown,.mdx,.json,.jsonl,.jsonc,.pdf,.docx,.ts,.tsx,.js,.jsx,.mjs,.cjs,.py,.rs,.go,.java,.c,.cc,.cpp,.h,.hpp,.cs,.rb,.php,.sh,.bash,.ps1,.sql,.yaml,.yml,.toml,.ini,.conf,.xml,.html,.htm,.css,.scss,.vue,.svelte";

export const DOCUMENT_FORMAT_LABELS: Readonly<Record<DocumentFormat, string>> = {
  txt: "TXT",
  markdown: "Markdown",
  json: "JSON",
  code: "代码",
  pdf: "PDF",
  docx: "DOCX",
};

export function formatDocumentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${String(Math.max(0, Math.round(bytes)))} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatDocumentRangeSummary(
  doc: Pick<
    DocumentAttachment,
    "unitKind" | "extractedUnits" | "totalUnits" | "truncated"
  >,
): string {
  const unit = doc.unitKind === "page" ? "页" : "段";
  if (doc.truncated || doc.extractedUnits < doc.totalUnits) {
    return `可用第 1–${String(doc.extractedUnits)} ${unit}（原共 ${String(doc.totalUnits)} ${unit}，已截断）`;
  }
  return `共 ${String(doc.totalUnits)} ${unit}`;
}

export function formatDocumentModeLabel(
  mode: DocumentAttachment["mode"],
): string {
  return mode === "long" ? "长文档分段检索" : "短文档直入";
}

export interface DocumentDraftItem {
  readonly key: string;
  readonly source: "upload" | "history";
  readonly filename: string;
  readonly bytes: number;
  readonly status: "parsing" | "ready" | "failed";
  readonly file?: File;
  readonly controller?: AbortController;
  readonly document?: DocumentAttachment;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

const drafts = new Map<string, readonly DocumentDraftItem[]>();
const EMPTY_DRAFTS: readonly DocumentDraftItem[] = [];
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function update(scopeKey: string, items: readonly DocumentDraftItem[]) {
  if (items.length > 0) {
    drafts.set(scopeKey, items);
  } else {
    drafts.delete(scopeKey);
  }
  for (const listener of listeners) {
    listener();
  }
}

function cancelRemoteDraft(sessionId: string, id: string) {
  void fetch(
    `/api/documents/${encodeURIComponent(id)}?sessionId=${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
  ).catch(() => undefined);
}

function describeUploadError(err: unknown): {
  readonly code: string;
  readonly message: string;
} {
  if (err instanceof ApiHttpError) {
    return {
      code: err.code,
      message: err.message || "文档解析失败，请检查文件后重试。",
    };
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return { code: "DOCUMENT_UPLOAD_FAILED", message: err.message };
  }
  return {
    code: "DOCUMENT_UPLOAD_FAILED",
    message: "文档上传或解析失败，请检查格式、体积或网络连接。",
  };
}

async function uploadDocumentDraft(
  sessionId: string,
  scopeKey: string,
  item: DocumentDraftItem,
) {
  const file = item.file;
  if (!file) return;
  const controller = new AbortController();
  const replace = (next: DocumentDraftItem) => {
    const current = drafts.get(scopeKey) ?? EMPTY_DRAFTS;
    update(
      scopeKey,
      current.map((d) => (d.key === item.key ? next : d)),
    );
  };
  replace({
    ...item,
    status: "parsing",
    controller,
    errorCode: undefined,
    errorMessage: undefined,
  });

  try {
    const form = new FormData();
    form.append("file", file, file.name);
    const res = await fetch(
      `/api/documents?sessionId=${encodeURIComponent(sessionId)}`,
      {
        method: "POST",
        body: form,
        signal: controller.signal,
      },
    );
    const parsed = parseDocumentAttachment(await readApiJson(res));
    if (controller.signal.aborted) {
      cancelRemoteDraft(sessionId, parsed.id);
      return;
    }
    replace({
      key: item.key,
      source: "upload",
      filename: parsed.filename,
      bytes: parsed.bytes,
      status: "ready",
      document: parsed,
    });
  } catch (err) {
    if (controller.signal.aborted) return;
    const { code, message } = describeUploadError(err);
    replace({
      key: item.key,
      source: "upload",
      filename: item.filename,
      bytes: item.bytes,
      status: "failed",
      file,
      errorCode: code,
      errorMessage: message,
    });
  }
}

export function resetDocumentDraftsForTests() {
  drafts.clear();
  for (const listener of listeners) {
    listener();
  }
}

export function useDocumentDrafts(
  sessionId: string | null,
  activeLeafId: string | null,
  busy: boolean,
) {
  const session = sessionId ?? "";
  const scopeKey = session ? `${session}\0${activeLeafId ?? ""}` : "";
  const getCurrent = () => drafts.get(scopeKey) ?? EMPTY_DRAFTS;
  const items = useSyncExternalStore(subscribe, getCurrent);

  const readyIds = items.flatMap((item) =>
    item.status === "ready" && item.document ? [item.document.id] : [],
  );
  const selectedAssetIds = new Set(
    items.flatMap((item) => (item.document ? [item.document.assetId] : [])),
  );

  const reason = items.some((item) => item.status === "failed")
    ? "请重试或移除解析失败的文档"
    : items.some((item) => item.status === "parsing")
      ? "文档解析中，请稍候"
      : undefined;

  const addFiles = (files: FileList | readonly File[]): string | undefined => {
    if (!session || busy) return undefined;
    for (const file of Array.from(files)) {
      const current = getCurrent();
      if (current.length >= DOCUMENT_LIMITS.maxPerTurn) {
        return `单轮最多附加或引用 ${String(DOCUMENT_LIMITS.maxPerTurn)} 份文档`;
      }
      if (file.size > DOCUMENT_LIMITS.maxBytes) {
        const failedItem: DocumentDraftItem = {
          key: crypto.randomUUID(),
          source: "upload",
          filename: file.name || "未命名文档",
          bytes: file.size,
          status: "failed",
          file,
          errorCode: "DOCUMENT_OVERSIZED",
          errorMessage: `文档体积超过上限（最大支持 ${String(Math.round(DOCUMENT_LIMITS.maxBytes / (1024 * 1024)))} MiB）。`,
        };
        update(scopeKey, [...current, failedItem]);
        continue;
      }
      const nextItem: DocumentDraftItem = {
        key: crypto.randomUUID(),
        source: "upload",
        filename: file.name || "未命名文档",
        bytes: file.size,
        status: "parsing",
        file,
      };
      update(scopeKey, [...current, nextItem]);
      void uploadDocumentDraft(session, scopeKey, nextItem);
    }
    return undefined;
  };

  const toggleHistoricalDocument = (
    doc: DocumentAttachment,
  ): string | undefined => {
    if (!session || busy) return undefined;
    const current = getCurrent();
    const existing = current.find(
      (item) =>
        item.source === "history" && item.document?.assetId === doc.assetId,
    );
    if (existing) {
      update(
        scopeKey,
        current.filter((item) => item.key !== existing.key),
      );
      return undefined;
    }
    if (current.some((item) => item.document?.assetId === doc.assetId)) {
      return undefined;
    }
    if (current.length >= DOCUMENT_LIMITS.maxPerTurn) {
      return `单轮最多附加或引用 ${String(DOCUMENT_LIMITS.maxPerTurn)} 份文档`;
    }
    update(scopeKey, [
      ...current,
      {
        key: `hist-${doc.assetId}`,
        source: "history",
        filename: doc.filename,
        bytes: doc.bytes,
        status: "ready",
        document: { ...doc, reused: true },
      },
    ]);
    return undefined;
  };

  const remove = (item: DocumentDraftItem) => {
    item.controller?.abort();
    if (item.source === "upload" && item.document) {
      cancelRemoteDraft(session, item.document.id);
    }
    update(
      scopeKey,
      getCurrent().filter((d) => d.key !== item.key),
    );
  };

  const retry = (item: DocumentDraftItem) => {
    if (!session || busy || item.source !== "upload" || !item.file) return;
    if (item.file.size > DOCUMENT_LIMITS.maxBytes) return;
    void uploadDocumentDraft(session, scopeKey, item);
  };

  const take = () => {
    const snapshot = getCurrent();
    update(scopeKey, EMPTY_DRAFTS);
    return () => {
      if (snapshot.length > 0 && getCurrent().length === 0) {
        update(scopeKey, snapshot);
      }
    };
  };

  return {
    items,
    ids: readyIds,
    selectedAssetIds,
    reason,
    addFiles,
    toggleHistoricalDocument,
    remove,
    retry,
    take,
  };
}

export async function fetchSessionVisibleDocuments(
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionDocumentsResponse> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/documents`,
    { method: "GET", signal },
  );
  return parseSessionDocumentsResponse(await readApiJson(res));
}
