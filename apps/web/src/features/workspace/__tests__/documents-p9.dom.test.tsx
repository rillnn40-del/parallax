import type {
  DocumentAttachment,
  SessionDocumentsResponse,
  ToolResultContent,
} from "@parallax/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerDock } from "../chat/ComposerDock.tsx";
import { resetDocumentDraftsForTests } from "../documents/documentDrafts.ts";
import { MessageDocumentChips } from "../documents/MessageDocumentChips.tsx";
import { ActionTooltipProvider } from "../shared/ActionTooltip.tsx";
import { DocumentSourceView } from "../workbench/reader/DocumentSourceView.tsx";

const NOW = 1_760_000_000_000;
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const DOC_ID_1 = "doc_0123456789abcdef0123456789abcdef";
const DOC_ID_2 = "doc_fedcba9876543210fedcba9876543210";

function makeDoc(overrides: Partial<DocumentAttachment> = {}): DocumentAttachment {
  return {
    id: DOC_ID_1,
    assetId: DOC_ID_1,
    filename: "季度报告.pdf",
    format: "pdf",
    bytes: 42_500,
    sha256: SHA_A,
    version: 1,
    status: "ready",
    mode: "short",
    unitKind: "page",
    totalUnits: 2,
    extractedUnits: 2,
    extractedChars: 1850,
    estimatedTokens: 620,
    truncated: false,
    errorCode: null,
    errorMessage: null,
    createdAtMs: NOW,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  resetDocumentDraftsForTests();
  vi.restoreAllMocks();
});

describe("P9 — Frontend Document Input, Historical Picker & Workbench Source Reader", () => {
  it("uploads a document, displays format/size/range/mode, submits documentIds, and restores drafts on rollback", async () => {
    const uploadedDoc = makeDoc({
      mode: "long",
      totalUnits: 48,
      extractedUnits: 48,
      truncated: false,
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/documents?")) {
        return new Response(JSON.stringify(uploadedDoc), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    });

    const onSend = vi
      .fn()
      .mockResolvedValueOnce({ ok: false as const, rolledBack: true })
      .mockResolvedValueOnce({ ok: true as const });

    render(
      <ActionTooltipProvider>
        <ComposerDock
          sessionId="sess_doc_1"
          activeLeafId="leaf_1"
          assistantProfile="general"
          characterName="通用助手"
          isStreaming={false}
          isAssistStreaming={false}
          canSend={true}
          onSend={onSend}
          onStop={vi.fn()}
          onStartAssist={vi.fn(async () => ({ ok: true }))}
          onStopAssist={vi.fn()}
        />
      </ActionTooltipProvider>,
    );

    const fileInput = screen.getByTestId("attachment-file-input") as HTMLInputElement;
    const pdfFile = new File(["%PDF-1.4 sample"], "季度报告.pdf", {
      type: "application/pdf",
    });
    fireEvent.change(fileInput, { target: { files: [pdfFile] } });

    await waitFor(() => {
      expect(screen.getByTestId("document-draft-item-ready")).toBeTruthy();
    });
    expect(screen.getByText("季度报告.pdf")).toBeTruthy();
    expect(screen.getByText("PDF")).toBeTruthy();
    expect(screen.getByTestId("document-draft-range").textContent).toContain("共 48 页");
    expect(screen.getByTestId("document-draft-mode").textContent).toContain("长文档分段检索");

    // Document-only turn is allowed to submit even with empty text
    const sendBtn = screen.getByTestId("composer-send-btn");
    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
    });
    expect(onSend).toHaveBeenLastCalledWith("", "", undefined, [DOC_ID_1]);

    // Rollback restored the document draft!
    await waitFor(() => {
      expect(screen.getByTestId("document-draft-item-ready")).toBeTruthy();
    });

    // Retry submit succeeds and clears draft strip
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    await waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByTestId("document-draft-item-ready")).toBeNull();
  });

  it("shows explicit failure reasons for encrypted/oversized documents and blocks send until removed", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: "DOCUMENT_ENCRYPTED",
            message: "该 PDF 文档受密码保护或已加密，暂无法提取内容。",
            requestId: "req_1",
          },
          serverNowMs: NOW,
        }),
        { status: 422, headers: { "content-type": "application/json" } },
      ),
    );

    const onSend = vi.fn(async () => ({ ok: true as const }));
    render(
      <ActionTooltipProvider>
        <ComposerDock
          sessionId="sess_doc_err"
          activeLeafId="leaf_1"
          assistantProfile="general"
          characterName="通用助手"
          isStreaming={false}
          isAssistStreaming={false}
          canSend={true}
          onSend={onSend}
          onStop={vi.fn()}
          onStartAssist={vi.fn(async () => ({ ok: true }))}
          onStopAssist={vi.fn()}
        />
      </ActionTooltipProvider>,
    );

    const fileInput = screen.getByTestId("attachment-file-input") as HTMLInputElement;
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["%PDF-1.4"], "加密合同.pdf", { type: "application/pdf" })],
      },
    });

    await waitFor(() => {
      expect(screen.getByTestId("document-draft-item-failed")).toBeTruthy();
    });
    expect(screen.getByTestId("document-draft-error-reason").textContent).toContain(
      "受密码保护或已加密",
    );

    // Send is blocked while a failed document remains in the strip
    const sendBtn = screen.getByTestId("composer-send-btn");
    expect(sendBtn.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(sendBtn);
    expect(onSend).not.toHaveBeenCalled();

    // Removing the failed draft unblocks sending
    fireEvent.click(screen.getByTestId("document-draft-remove"));
    expect(screen.queryByTestId("document-draft-item-failed")).toBeNull();
  });

  it("lets users explicitly select branch-visible historical documents and distinguishes scope from local favorites/long-term knowledge", async () => {
    const histDoc = makeDoc({
      id: DOC_ID_2,
      assetId: DOC_ID_2,
      filename: "历史纪要.md",
      format: "markdown",
      unitKind: "paragraph",
      totalUnits: 6,
      extractedUnits: 6,
      sha256: SHA_B,
    });
    const listResponse: SessionDocumentsResponse = {
      sessionId: "sess_hist",
      documents: [
        {
          document: histDoc,
          sourceNodeId: "msg_old_1",
          attachedAtMs: NOW - 60_000,
        },
      ],
      serverNowMs: NOW,
    };

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(listResponse), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const onSend = vi.fn(async () => ({ ok: true as const }));
    render(
      <ActionTooltipProvider>
        <ComposerDock
          sessionId="sess_hist"
          activeLeafId="leaf_2"
          assistantProfile="general"
          characterName="通用助手"
          isStreaming={false}
          isAssistStreaming={false}
          canSend={true}
          onSend={onSend}
          onStop={vi.fn()}
          onStartAssist={vi.fn(async () => ({ ok: true }))}
          onStopAssist={vi.fn()}
        />
      </ActionTooltipProvider>,
    );

    fireEvent.click(screen.getByTestId("composer-attach-btn"));
    await waitFor(() => {
      expect(screen.getByTestId(`history-doc-option-${DOC_ID_2}`)).toBeTruthy();
    });

    // Clear scope distinction between current-turn reference, local favorites, and long-term knowledge
    const distinction = screen.getByTestId("documents-scope-distinction-note").textContent ?? "";
    expect(distinction).toContain("仅主动勾选");
    expect(distinction).toContain("本地收藏");
    expect(distinction).toContain("长期记忆/世界书");

    // Select historical document -> appears in draft strip with reuse badge
    fireEvent.click(screen.getByTestId(`history-doc-option-${DOC_ID_2}`));
    expect(screen.getByText("本轮复用历史")).toBeTruthy();

    fireEvent.change(screen.getByTestId("composer-textarea"), {
      target: { value: "请按历史纪要核对日期" },
    });
    fireEvent.click(screen.getByTestId("composer-send-btn"));
    await waitFor(() => {
      expect(onSend).toHaveBeenCalledWith(
        "请按历史纪要核对日期",
        "",
        undefined,
        [DOC_ID_2],
      );
    });
  });

  it("renders message document chips and Workbench DocumentSourceView with exact range and version-changed guard", () => {
    const doc = makeDoc({ reused: true });
    const excerptContent: Extract<ToolResultContent, { kind: "document_excerpt" }> = {
      kind: "document_excerpt",
      docRef: {
        documentId: DOC_ID_1,
        assetId: DOC_ID_1,
        filename: "季度报告.pdf",
        format: "pdf",
        sha256: SHA_A,
        version: 1,
        unitKind: "page",
        startUnit: 2,
        endUnit: 2,
        totalUnits: 12,
        truncated: false,
      },
      segments: [
        {
          index: 2,
          unitKind: "page",
          label: "第 2 页",
          text: "Q4 研发预算上限为 128 万元。",
          charCount: 16,
        },
      ],
      versionChanged: false,
    };

    const { rerender } = render(
      <div>
        <MessageDocumentChips documents={[doc]} hasText={true} />
        <DocumentSourceView content={excerptContent} isDocked={true} />
      </div>,
    );

    expect(screen.getByTestId(`message-doc-chip-${DOC_ID_1}`).textContent).toContain("复用历史");
    expect(screen.getByTestId("doc-excerpt-filename").textContent).toBe("季度报告.pdf");
    expect(screen.getByTestId("doc-excerpt-range").textContent).toContain("第 2 页");
    expect(screen.getByTestId("doc-excerpt-segment-2").textContent).toContain("128 万元");

    // Version changed guard renders explicit warning and never shows stale/other content
    rerender(
      <DocumentSourceView
        content={{
          ...excerptContent,
          segments: undefined,
          versionChanged: true,
          unavailableReason: "version_changed",
        }}
        isDocked={true}
      />,
    );
    expect(screen.getByTestId("doc-excerpt-unavailable").textContent).toContain(
      "原文档版本已变化",
    );
    expect(screen.queryByTestId("doc-excerpt-segments")).toBeNull();
  });

  it("auto-routes mixed dropped/pasted images and documents through the unified attachment flow", async () => {
    const uploadedDoc = makeDoc();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/media?")) {
        return new Response(
          JSON.stringify({
            id: `img_${"9".repeat(32)}`,
            kind: "image",
            mime: "image/png",
            bytes: 128,
            width: 32,
            height: 32,
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (url.startsWith("/api/documents?")) {
        return new Response(JSON.stringify(uploadedDoc), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    });

    const onSend = vi.fn(async () => ({ ok: true as const }));
    render(
      <ActionTooltipProvider>
        <ComposerDock
          sessionId="sess_mixed"
          activeLeafId="leaf_m"
          assistantProfile="general"
          characterName="通用助手"
          isStreaming={false}
          isAssistStreaming={false}
          canSend={true}
          chatSupportsImages={true}
          onSend={onSend}
          onStop={vi.fn()}
          onStartAssist={vi.fn(async () => ({ ok: true }))}
          onStopAssist={vi.fn()}
        />
      </ActionTooltipProvider>,
    );

    const pngFile = new File(["png"], "photo.png", { type: "image/png" });
    const pdfFile = new File(["%PDF-1.4"], "季度报告.pdf", {
      type: "application/pdf",
    });

    fireEvent.drop(screen.getByTestId("composer-dock"), {
      dataTransfer: { files: [pngFile, pdfFile] },
    });

    await waitFor(() => {
      expect(screen.getByAltText("待发送图片 1")).toBeTruthy();
      expect(screen.getByTestId("document-draft-item-ready")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("composer-send-btn"));
    await waitFor(() => {
      expect(onSend).toHaveBeenCalledWith(
        "",
        "",
        [`img_${"9".repeat(32)}`],
        [DOC_ID_1],
      );
    });
  });
});
