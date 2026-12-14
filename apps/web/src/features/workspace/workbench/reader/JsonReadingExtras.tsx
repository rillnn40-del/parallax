import { Collapsible } from "@base-ui/react/collapsible";
import { ChevronDown, ChevronRight, ExternalLink } from "lucide-react";
import { useState } from "react";
import type { ExtractedJsonCitation, ExtractedJsonMetadataEntry } from "./jsonDocument.ts";

export function JsonCitationsList({
  citations,
  isDocked,
}: {
  readonly citations: readonly ExtractedJsonCitation[];
  readonly isDocked: boolean;
}) {
  const [limit, setLimit] = useState(50);
  const wellSurface = isDocked
    ? "bg-[var(--oa-canvas)]/50"
    : "bg-[var(--oa-field)]";
  return (
    <section
      aria-label="参考来源"
      data-testid="doc-json-citations"
      className="space-y-2 border-t border-[var(--oa-rule)] pt-4"
    >
      <h3 className="text-oa-micro font-medium text-[var(--oa-ink-3)]">
        参考来源（{String(citations.length)}）
      </h3>
      <ul className="space-y-2">
        {citations.slice(0, limit).map((item) => (
          <li
            key={item.url}
            className={`rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] px-3.5 py-2.5 ${wellSurface}`}
          >
            <a
              href={item.url}
              target="_blank"
              rel="noopener noreferrer"
              className="group/link inline-flex max-w-full items-center gap-1.5 text-oa-meta font-medium text-[var(--oa-gold)] hover:underline hover:decoration-[var(--oa-gold-line)] hover:underline-offset-4"
            >
              <span className="truncate">{item.title}</span>
              <ExternalLink
                className="size-3 shrink-0 opacity-75 group-hover/link:opacity-100"
                aria-hidden="true"
              />
            </a>
            <p className="mt-0.5 truncate font-mono text-oa-micro text-[var(--oa-ink-4)]">
              {item.host}
            </p>
            {item.snippet ? (
              <p className="mt-1 line-clamp-2 text-oa-micro leading-relaxed text-[var(--oa-ink-3)]">
                {item.snippet}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
      {limit < citations.length ? (
        <button
          type="button"
          onClick={() => setLimit(current => current + 50)}
          className="rounded-[var(--oa-r-ctl)] px-2 py-1 text-oa-meta text-[var(--oa-gold)] hover:bg-[var(--oa-fill)]"
        >
          显示更多来源（剩余 {String(citations.length - limit)} 条）
        </button>
      ) : null}
    </section>
  );
}

export function JsonMetadataCollapsible({
  metadata,
  isDocked,
}: {
  readonly metadata: readonly ExtractedJsonMetadataEntry[];
  readonly isDocked: boolean;
}) {
  const [open, setOpen] = useState(false);
  const wellSurface = isDocked
    ? "bg-[var(--oa-canvas)]/50"
    : "bg-[var(--oa-field)]";
  return (
    <Collapsible.Root
      open={open}
      onOpenChange={setOpen}
      className="border-t border-[var(--oa-rule)] pt-3"
    >
      <Collapsible.Trigger
        type="button"
        data-testid="doc-json-meta-toggle"
        className="inline-flex items-center gap-1 text-oa-micro text-[var(--oa-ink-3)] transition-colors hover:text-[var(--oa-ink-1)]"
      >
        {open ? (
          <ChevronDown className="size-3.5" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3.5" aria-hidden="true" />
        )}
        <span>
          {open
            ? "收起其余字段"
            : `查看其余字段（${String(metadata.length)} 项）`}
        </span>
      </Collapsible.Trigger>
      <Collapsible.Panel className="mt-2">
        <dl
          data-testid="doc-json-meta-panel"
          className={`space-y-1.5 rounded-[var(--oa-r-card)] border border-[var(--oa-rule)] p-3 text-oa-micro ${wellSurface}`}
        >
          {metadata.map((entry) => (
            <div
              key={entry.id}
              className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5"
            >
              <dt className="font-mono text-[var(--oa-ink-3)]">{entry.key}</dt>
              <dd className="min-w-0 break-all font-mono text-[var(--oa-ink-2)]">
                {entry.value}
              </dd>
            </div>
          ))}
        </dl>
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}
