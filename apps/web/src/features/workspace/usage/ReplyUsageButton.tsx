import { Popover } from "@base-ui/react/popover";
import type { GenerationUsage, ReplyUsage } from "@parallax/shared";
import { useInfiniteQuery } from "@tanstack/react-query";
import { apiClient, readApiJson } from "../../../lib/api.ts";
import { compact, hitRate, number, prompt } from "./format.ts";

type Props = { item: GenerationUsage; sessionId: string; nodeId: string };
const statuses = { completed: "已完成", aborted: "已中止", failed: "失败" };
const modes = { turn: "回复", continue: "续写", swipe: "重新生成", impersonate: "代写" };

function UsageDetail({ item }: Pick<Props, "item">) {
  const estimated = item.source === "estimated";
  const rows = [["输入", prompt(item)], ["缓存读", item.cacheRead], ["缓存写", item.cacheWrite],
    ["输出", item.output], ["推理", item.reasoning]] as const;
  return <div className="space-y-1.5 border-t border-[var(--oa-rule)] py-2 first:border-0">
    <p className="truncate text-[var(--oa-ink-1)]">{modes[item.mode]} · {item.modelId}</p>
    <dl className="grid grid-cols-2 gap-x-3">
      {rows.map(([label, count]) => <div key={label} className="contents">
        <dt>{label}</dt><dd className="text-right font-mono text-[var(--oa-ink-1)]">
          {number(count, estimated)}
        </dd>
      </div>)}
    </dl>
    <p className="text-[var(--oa-ink-3)]">
      {estimated ? item.estimatedTokens < item.totalTokens ? "部分本地估算：服务商未返回完整用量" : "本地估算：服务商未返回用量" : "厂商返回"} · {statuses[item.status]}
    </p>
  </div>;
}

function EarlierGenerations({ item, sessionId, nodeId }: Props) {
  const query = useInfiniteQuery({
    queryKey: ["reply-usage", sessionId, nodeId, item.turnId],
    initialPageParam: null as number | null,
    queryFn: async ({ pageParam, signal }) => readApiJson<ReplyUsage>(
      await apiClient.api.sessions[":id"].messages[":nodeId"].usage.$get({
        param: { id: sessionId, nodeId }, query: pageParam ? { cursor: String(pageParam) } : {},
      }, { init: { signal } }),
    ),
    getNextPageParam: page => page.nextCursor,
    staleTime: 30_000,
  });
  return <>
    {query.data?.pages.flatMap(page => page.items).filter(row => row.turnId !== item.turnId)
      .map(row => <UsageDetail key={row.turnId} item={row} />)}
    {query.isError ? <button type="button" onClick={() => void query.refetch()}>加载历史用量失败，重试</button>
      : query.hasNextPage ? <button type="button" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>查看更早的记录</button>
      : query.isPending ? <p>正在读取历史用量…</p> : null}
  </>;
}

export function ReplyUsageButton(props: Props) {
  const { item } = props;
  const estimated = item.source === "estimated";
  return <Popover.Root>
    <Popover.Trigger className="oa-tnum text-oa-meta text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
      title="查看本次生成用量">
      ↑ {compact(prompt(item), estimated)} · ↓ {compact(item.output, estimated)} · 缓存 {hitRate(item)}
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner sideOffset={6} align="start" className="z-[var(--oa-z-popover)]">
        <Popover.Popup aria-label="回复用量" className="oa-menu-popup max-h-[min(60dvh,var(--available-height))] w-64 overflow-y-auto rounded-[var(--oa-r-panel)] border border-[var(--oa-line)] bg-[var(--oa-lift)] px-3 py-1 text-oa-meta text-[var(--oa-ink-2)] shadow-[var(--oa-shadow-float)]">
          <UsageDetail item={item} />
          {item.mode === "continue" ? <EarlierGenerations {...props} /> : null}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}
