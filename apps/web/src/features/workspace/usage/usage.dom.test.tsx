import type { UsageSummary } from "@parallax/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { UsageView } from "./UsageView.tsx";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("keeps cache inside input, switches area metrics and sorts model and session details", async () => {
  const totals = { generations: 2, input: 15, cacheRead: 80, cacheWrite: 5, output: 40,
    totalTokens: 140, estimatedTokens: 14, reasoning: 10 };
  const data: UsageSummary = {
    speech: { jobs: 3, seconds: 16.2 }, total: totals, range: "30d", serverNowMs: 20, nextChangeMs: 60020,
    buckets: Array.from({ length: 30 }, (_, i) => ({ ...totals, label: "5/" + (i + 1),
      current: i === 29, future: false })),
    models: [
      { ...totals, id: "a", name: "Atlas", providerId: "p", providerName: "路灯", totalTokens: 100, output: 5 },
      { ...totals, id: "b", name: "Beta", providerId: "q", providerName: null, totalTokens: 40, output: 35 },
    ],
    sessions: [{ ...totals, id: "x", name: "远行", models: ["Atlas", "Beta"] }],
  };
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(data));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><UsageView /></QueryClientProvider>);
  expect(await screen.findByText("≈100 / ≈40")).toBeTruthy();
  expect(screen.getByText(/语音合成 · 3 次 · 16.2 秒/)).toBeTruthy();
  expect(screen.getByText("≈80%")).toBeTruthy();
  expect(screen.getByText("10%")).toBeTruthy();
  const slider = screen.getByRole("slider");
  const trend = screen.getByRole("region", { name: "每日用量" });
  const line = trend.querySelector("path[stroke-dasharray]")!;
  expect(line.getAttribute("d")).toContain("C");
  expect(trend.querySelector("circle")).toBeNull();
  fireEvent.click(within(trend).getByRole("tab", { name: "缓存读" }));
  fireEvent.focus(slider);
  expect(within(screen.getByRole("tooltip")).getByText("≈14")).toBeTruthy();
  fireEvent.blur(slider);
  expect(screen.queryByRole("tooltip")).toBeNull();
  const firstName = () => screen.getAllByRole("rowheader")[0]!.textContent;
  expect(firstName()).toContain("Atlas");
  fireEvent.click(within(screen.getByRole("table")).getByRole("button", { name: "输出" }));
  expect(firstName()).toContain("Beta");
  fireEvent.click(screen.getByRole("tab", { name: "按会话" }));
  expect(firstName()).toContain("远行");
  expect(firstName()).toContain("Atlas · Beta");
  expect(firstName()).toContain("估算");
});
