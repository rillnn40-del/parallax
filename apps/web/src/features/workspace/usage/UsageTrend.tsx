import type { UsageSummary } from "@parallax/shared";
import { area, curveMonotoneX, line } from "d3-shape";
import { useId, useState } from "react";
import { SegmentedControl } from "../shared/Primitives.tsx";
import { compact, hitRate, number, prompt } from "./format.ts";

const metrics = [
  { value: "totalTokens", label: "总计" },
  { value: "cacheRead", label: "缓存读" },
  { value: "input", label: "输入" },
  { value: "output", label: "输出" },
] as const;
type Metric = (typeof metrics)[number]["value"];
type Bucket = UsageSummary["buckets"][number];

function grid(peak: number) {
  const candidates = [4, 3, 2].map(lines => {
    const step = Math.max(1, Math.ceil(peak / lines));
    return { step, lines, max: step * lines };
  });
  return candidates.sort((a, b) => a.max - b.max)[0]!;
}

function HoverInfo({ point }: { point: Bucket }) {
  const estimated = point.estimatedTokens > 0;
  const values = [
    ["输入", number(prompt(point), estimated)], ["缓存读", number(point.cacheRead)],
    ["输出", number(point.output, estimated)], ["缓存命中率", hitRate(point)],
    ...(estimated ? [["其中估算", number(point.estimatedTokens, true)]] : []),
    ["生成次数", number(point.generations)],
  ];
  return <>
    <strong className="text-[var(--oa-ink-1)]">{point.label}</strong>
    <dl className="mt-1 grid grid-cols-[1fr_auto] gap-x-4 tabular-nums">
      {values.map(([name, value]) => <div key={name} className="contents">
        <dt>{name}</dt><dd className="text-right text-[var(--oa-ink-1)]">{value}</dd>
      </div>)}
    </dl>
  </>;
}

export function UsageTrend({ data }: { data: UsageSummary }) {
  const [metric, setMetric] = useState<Metric>("totalTokens");
  const [hover, setHover] = useState<number | null>(null);
  const uid = useId();
  const { buckets, range } = data;
  const shown = buckets.filter(b => !b.future);
  const values = shown.map(b => metric === "input" ? prompt(b) : b[metric]);
  const { step, lines, max } = grid(Math.max(...values));
  const color = metric === "input" ? "var(--oa-cyan)" : metric === "output" ? "var(--oa-ink-1)" : "var(--oa-gold)";
  const x = (i: number) => (i + 0.5) * 1000 / buckets.length;
  const y = (value: number) => 160 - (value / max) * 160;
  const path = line<number>().x((_, i) => x(i)).y(y).curve(curveMonotoneX)(values);
  const fill = area<number>().x((_, i) => x(i)).y0(160).y1(y).curve(curveMonotoneX)(values);
  const last = shown.length - 1;
  const boundary = x(last - 1);
  const selected = hover === null ? null : shown[hover];
  const interval = range === "30d" ? 5 : range === "today" ? 4 : 1;
  const title = range === "today" ? "今日每小时用量" : "每日用量";
  return (
    <section aria-label={title} className="rounded-[var(--oa-r-panel)] bg-[var(--oa-fill-soft)] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-oa-body font-medium text-[var(--oa-ink-2)]">{title}</h2>
        <SegmentedControl compact ariaLabel="趋势指标" options={metrics} value={metric} onChange={setMetric} />
      </div>
      <div className="relative mt-6 mr-2 mb-7 ml-14 h-40 text-oa-micro tabular-nums text-[var(--oa-ink-3)]">
        {Array.from({ length: lines + 1 }, (_, i) => (
          <div key={i} className="absolute inset-x-0 border-t border-[var(--oa-axis)]" style={{ bottom: i * 100 / lines + "%" }}>
            <span className="absolute right-full -translate-y-1/2 pr-2 font-mono">{compact(step * i)}</span>
          </div>
        ))}
        {buckets.map((b, i) => i % interval === 0 && (
          <span key={b.label} className="absolute top-full mt-2 -translate-x-1/2 whitespace-nowrap"
            style={{ left: x(i) / 10 + "%" }}>{b.label}</span>
        ))}
        <svg aria-hidden="true" viewBox="0 0 1000 160" preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible">
          <defs>
            <linearGradient id={uid} x1="0" y1="0" x2="0" y2="1">
              <stop stopColor={color} stopOpacity=".28" /><stop offset="1" stopColor={color} stopOpacity=".01" />
            </linearGradient>
            <clipPath id={uid + "-past"}><rect x="0" y="-2" width={Math.max(0, boundary)} height="164" /></clipPath>
            <clipPath id={uid + "-now"}><rect x={Math.max(0, boundary)} y="-2" width="1000" height="164" /></clipPath>
          </defs>
          {last > 0 ? <>
            <path d={fill ?? ""} fill={`url(#${uid})`} />
            <g fill="none" stroke={color} strokeWidth="2">
              <path d={path ?? ""} vectorEffect="non-scaling-stroke" clipPath={`url(#${uid}-past)`} />
              <path d={path ?? ""} vectorEffect="non-scaling-stroke" clipPath={`url(#${uid}-now)`} strokeDasharray="5 4" />
            </g>
          </> : <line x1={x(0) - 15} x2={x(0) + 15} y1={y(values[0]!)} y2={y(values[0]!)} stroke={color} strokeWidth="2" strokeDasharray="5 4" />}
        </svg>
        <input type="range" aria-label={title + "，选择时段"} min={0} max={last}
          value={hover ?? last} aria-valuetext={(selected ?? shown[last])?.label}
          className="absolute inset-y-0 left-0 m-0 h-full cursor-crosshair opacity-0"
          style={{ width: shown.length * 100 / buckets.length + "%" }}
          onFocus={() => setHover(h => h ?? last)} onBlur={() => setHover(null)}
          onChange={event => setHover(Number(event.target.value))}
          onPointerLeave={() => setHover(null)}
          onPointerMove={event => {
            const box = event.currentTarget.getBoundingClientRect();
            const index = Math.floor((event.clientX - box.left) * shown.length / box.width);
            setHover(shown[index] ? index : null);
          }} />
        {selected && hover !== null ? <div className="pointer-events-none absolute inset-0">
          <div className="absolute inset-y-0 border-l border-dashed border-[var(--oa-tick)]" style={{ left: x(hover) / 10 + "%" }}>
            <span className="absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 bg-[var(--oa-lift)]"
              style={{ top: y(values[hover]!) / 1.6 + "%", borderColor: color }} />
          </div>
          <div role="tooltip" aria-live="polite" className="absolute top-0 z-10 w-44 rounded-[var(--oa-r-ctl)] border border-[var(--oa-line)] bg-[var(--oa-lift)] px-3 py-2 text-[var(--oa-ink-2)] shadow-[var(--oa-shadow-float)]"
            style={{ left: `clamp(-2rem, calc(${x(hover) / 10}% ${hover < buckets.length / 2 ? "+ 12px" : "- 11.75rem"}), 100% - 11rem)` }}>
            <HoverInfo point={selected} />
          </div>
        </div> : null}
      </div>
    </section>
  );
}
