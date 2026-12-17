import type { UsageTotals } from "@parallax/shared";

type Counts = Pick<UsageTotals, "input" | "cacheRead" | "cacheWrite" | "estimatedTokens">;
const formatter = new Intl.NumberFormat("zh-CN");

export function number(value: number, estimated = false) {
  return (estimated ? "≈" : "") + formatter.format(value);
}

export function compact(value: number, estimated = false) {
  if (value < 1000) return number(value, estimated);
  const unit = value >= 1_000_000 ? 1_000_000 : 1000;
  return (estimated ? "≈" : "") + Number((value / unit).toFixed(1)) + (unit === 1000 ? "k" : "M");
}

export function percent(part: number, all: number) {
  if (!all) return "—";
  if (part > 0 && part * 100 < all) return "<1%";
  return Math.round(part / all * 100) + "%";
}

// Pi separates uncached input from both cache counters.
export function prompt(row: Counts) {
  return row.input + row.cacheRead + row.cacheWrite;
}

export function hitRate(row: Counts) {
  const total = prompt(row);
  if (!total || (row.estimatedTokens && !row.cacheRead && !row.cacheWrite)) return "—";
  return (row.estimatedTokens ? "≈" : "") + percent(row.cacheRead, total);
}
