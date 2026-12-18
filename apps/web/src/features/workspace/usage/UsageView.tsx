import type { UsageRange, UsageSummary, UsageTotals } from "@parallax/shared";
import { useQuery } from "@tanstack/react-query";
import { ArrowDown } from "lucide-react";
import { useState } from "react";
import { apiClient, readApiJson } from "../../../lib/api.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import { CassiniArcs } from "../shared/Motifs.tsx";
import { DelayedSkeleton, OaButton, SegmentedControl } from "../shared/Primitives.tsx";
import { compact, hitRate, number, percent, prompt } from "./format.ts";
import { UsageTrend } from "./UsageTrend.tsx";

const ranges = [
  { value: "today", label: "今天" }, { value: "7d", label: "7 天" }, { value: "30d", label: "30 天" },
] as const;
const groupOptions = [{ value: "models", label: "按模型" }, { value: "sessions", label: "按会话" }] as const;
const counters = [
  ["generations", "次数"], ["input", "输入"],
  ["cacheRead", "缓存读"], ["output", "输出"], ["totalTokens", "总计"],
] as const;
const columns = [["name", "名称"], ...counters] as const;
type Column = (typeof columns)[number][0];

function UsageStats({ total }: { total: UsageTotals }) {
  const estimated = total.estimatedTokens > 0;
  const stats = [
    ["总计", compact(total.totalTokens, estimated), number(total.generations) + " 次生成"],
    ["输入 / 输出", compact(prompt(total), estimated) + " / " + compact(total.output, estimated), "输入含缓存读写"],
    ["缓存命中率", hitRate(total), "缓存读 " + compact(total.cacheRead)],
    ["估算占比", percent(total.estimatedTokens, total.totalTokens), "服务商未返回用量的部分"],
  ];
  return <dl className="grid grid-cols-2 gap-x-3 gap-y-4 lg:grid-cols-4">
    {stats.map(([label, value, hint]) => <div key={label} className="space-y-1 text-oa-meta text-[var(--oa-ink-3)]">
      <dt>{label}</dt>
      <dd className="font-mono text-lg tabular-nums text-[var(--oa-ink-1)] xl:text-xl">{value}</dd>
      <dd>{hint}</dd>
    </div>)}
  </dl>;
}

function UsageTable({ data }: { data: UsageSummary }) {
  const [group, setGroup] = useState<"models" | "sessions">("models");
  const [sort, setSort] = useState<Column>("totalTokens");
  const rows = [...data[group]].sort((a, b) => sort === "name"
    ? b.name.localeCompare(a.name, "zh-CN") : b[sort] - a[sort]);
  return <section aria-label="用量明细" className="rounded-[var(--oa-r-panel)] bg-[var(--oa-fill-soft)] p-4">
    <div className="mb-2 flex items-center justify-between gap-2">
      <SegmentedControl compact ariaLabel="明细分组" value={group} onChange={setGroup} options={groupOptions} />
      <span className="text-oa-micro text-[var(--oa-ink-3)]">点列名排序</span>
    </div>
    <div className="overflow-x-auto">
      <table className="w-full text-right text-oa-ctl tabular-nums text-[var(--oa-ink-2)]">
        <thead><tr>{columns.map(([key, label]) =>
          <th key={key} scope="col" className="whitespace-nowrap px-2 py-2 text-oa-meta font-normal first:text-left"
            title={key === "input" ? "不含缓存读写" : undefined}
            aria-sort={sort === key ? "descending" : "none"}>
            <button type="button" onClick={() => setSort(key)} className="inline-flex items-center gap-1 hover:text-[var(--oa-ink-1)]">
              {key === "name" ? group === "models" ? "模型" : "会话" : label}
              {sort === key ? <ArrowDown aria-hidden="true" className="size-3 text-[var(--oa-gold)]" /> : null}
            </button>
          </th>)}</tr></thead>
        <tbody>{rows.map(row => {
          const estimated = row.estimatedTokens > 0;
          const secondary = "models" in row ? row.models.join(" · ") : row.providerName ?? "已删除的服务商";
          return <tr key={row.id} className="border-t border-[var(--oa-rule)] hover:bg-[var(--oa-fill-soft)]">
            <th scope="row" className="min-w-36 max-w-64 px-2 py-2.5 text-left font-normal">
              <div className="flex items-center gap-1.5 text-[var(--oa-ink-1)]">
                <span title={row.name} className="truncate">{row.name}</span>
                {estimated ? <span className="shrink-0 rounded-full border border-[var(--oa-line-soft)] px-1.5 text-oa-micro text-[var(--oa-ink-3)]">估算</span> : null}
              </div>
              <div className="truncate text-oa-micro text-[var(--oa-ink-3)]" title={secondary}>{secondary}</div>
            </th>
            {counters.map(([field]) =>
              <td key={field} className="whitespace-nowrap px-2 py-2 font-mono">
                {number(row[field], estimated && field !== "generations")}
                {field === "totalTokens" ? <span aria-hidden="true" className="ml-2 inline-block h-1 w-12 overflow-hidden rounded-full bg-[var(--oa-fill)] align-middle">
                  <span className="block h-full bg-[var(--oa-ink-3)]" style={{ width: (100 * row.totalTokens / data.total.totalTokens) + "%" }} />
                </span> : null}
              </td>)}
          </tr>;
        })}</tbody>
      </table>
    </div>
  </section>;
}

export function UsageView() {
  const [range, setRange] = useState<UsageRange>("30d");
  const query = useQuery({
    queryKey: queryKeys.usage(range),
    queryFn: async ({ signal }) => readApiJson<UsageSummary>(
      await apiClient.api.usage.$get({ query: { range } }, { init: { signal } }),
    ),
    staleTime: 0,
    refetchInterval: ({ state: { data } }) => data ? Math.max(1000, data.nextChangeMs - data.serverNowMs) : false,
  });
  const data = query.data;
  return <div className="space-y-5 pt-2">
    <SegmentedControl compact value={range} options={ranges} onChange={setRange} ariaLabel="用量时间范围" />
    {data?.speech?.jobs ? <p className="text-oa-meta text-[var(--oa-ink-2)]">
      语音合成 · {number(data.speech.jobs)} 次 · {data.speech.seconds.toLocaleString("zh-CN")} 秒（含试听，缓存回放不重复计算）
    </p> : null}
    {query.isError ? <div role="alert" className="space-y-3 py-12 text-center text-oa-ctl">
      <p>无法加载用量统计</p><OaButton size="sm" variant="secondary" onClick={() => void query.refetch()}>重试</OaButton>
    </div> : !data ? <DelayedSkeleton className="h-56 w-full" /> : !data.total.generations ?
      <div className="flex flex-col items-center gap-2 py-14 text-oa-body text-[var(--oa-ink-2)]">
        <CassiniArcs className="mb-2 h-16 w-32" />
        <p>{data.speech?.jobs ? "这段时间还没有文字生成记录" : "这段时间还没有生成记录"}</p><p className="text-oa-meta text-[var(--oa-ink-3)]">用量会在生成结束时记录</p>
      </div> : <>
        <UsageStats total={data.total} />
        <UsageTrend key={range} data={data} />
        <UsageTable data={data} />
      </>}
  </div>;
}
