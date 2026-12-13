import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SafeRpMarkdown } from "../chat/SafeRpMarkdown.tsx";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("keeps partial chat text and code literal until finalized, highlights sanitized fences and copies original code", async () => {
  const copy = vi.fn().mockResolvedValue(undefined);
  const old = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
  try {
    const source = 'const marker = "[[ref:1]]";';
    const markdown = '正文 [[ref:1]]\n\n~~~js\n' + source;
    const { rerender, container } = render(<SafeRpMarkdown content={markdown} streaming />);
    const pre = container.querySelector("pre");
    expect(pre?.textContent).toContain(source);
    expect(pre?.querySelector(".hljs-keyword")).toBeNull();
    rerender(<SafeRpMarkdown content={markdown + "\n~~~"} streaming />);
    expect(container.querySelector("pre")).toBe(pre);
    rerender(<SafeRpMarkdown content={markdown + "\n~~~\n\n<script>bad()</script>"} />);
    await waitFor(() => expect(pre?.querySelector(".hljs-keyword")?.textContent).toBe("const"), { timeout: 5000 });
    const codeBlock = screen.getByTestId("doc-code-block");
    expect(codeBlock.className).toContain("oa-code-block");
    expect(codeBlock.textContent).toContain("js");
    expect(container.querySelector("script, pre button")).toBeNull();
    fireEvent.click(screen.getByTestId("doc-code-copy-btn"));
    await screen.findByText("已复制");
    expect(copy).toHaveBeenCalledWith(source);
    expect(container.querySelectorAll("button")).toHaveLength(1);
  } finally {
    if (old) Object.defineProperty(navigator, "clipboard", old);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("keeps pure RP prose without code fences free of code blocks and preserves three-voice typography", () => {
  const { container } = render(
    <SafeRpMarkdown content={'「海风正暖。」（她望向港口）"星图"已经收好。'} />,
  );
  expect(screen.queryByTestId("doc-code-block")).toBeNull();
  expect(container.querySelector(".oa-voice-dialogue")?.textContent).toBe("「海风正暖。」");
  expect(container.querySelector(".oa-voice-thought")?.textContent).toBe("（她望向港口）");
  expect(container.textContent).toContain("“星图”");
});
