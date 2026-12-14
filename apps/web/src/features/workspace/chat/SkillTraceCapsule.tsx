import { Collapsible } from "@base-ui/react/collapsible";
import type { SkillTraceItem } from "@parallax/shared";
import { ChevronRight, Sparkles } from "lucide-react";
import { useState } from "react";

export interface SkillTraceCapsuleProps {
  readonly nodeId: string;
  readonly items: readonly SkillTraceItem[];
}

export function SkillTraceCapsule({ nodeId, items }: SkillTraceCapsuleProps) {
  const [open, setOpen] = useState(false);

  if (items.length === 0) {
    return null;
  }

  const firstTitle = items[0]!.title;
  const triggerLabel =
    items.length === 1
      ? `参考了技能 · ${firstTitle}`
      : `参考了 ${String(items.length)} 项技能 · ${firstTitle} 等`;

  return (
    <Collapsible.Root
      open={open}
      onOpenChange={setOpen}
      data-testid={`skill-trace-capsule-${nodeId}`}
      className="mb-2"
    >
      <Collapsible.Trigger
        data-testid={`skill-trace-trigger-${nodeId}`}
        className="group inline-flex items-center gap-1.5 py-0.5 text-oa-meta text-[var(--oa-ink-3)] transition-colors duration-[140ms] hover:text-[var(--oa-ink-1)]"
      >
        <ChevronRight
          aria-hidden="true"
          className={`size-3.5 shrink-0 transition-transform duration-[140ms] ${
            open ? "rotate-90" : "rotate-0"
          }`}
        />
        <Sparkles
          aria-hidden="true"
          className="size-3.5 shrink-0 text-[var(--oa-gold)]/80"
        />
        <span>{triggerLabel}</span>
      </Collapsible.Trigger>
      <Collapsible.Panel
        data-testid={`skill-trace-panel-${nodeId}`}
        className="oa-collapsible-panel mt-1.5 space-y-1.5 border-l border-[var(--oa-axis)] py-1 pl-3.5 text-oa-meta text-[var(--oa-ink-3)]"
      >
        {items.map((item, idx) => (
          <div
            key={`${item.name}-${item.reference ?? "main"}-${String(idx)}`}
            className="flex flex-wrap items-center gap-2"
          >
            <span className="font-medium text-[var(--oa-ink-2)]">
              {item.title}
            </span>
            <span className="rounded-full bg-[var(--oa-fill-soft)] px-2 py-0.5 text-oa-micro text-[var(--oa-ink-3)]">
              {item.source === "builtin" ? "内置" : "本地"}
            </span>
            <span className="text-oa-micro text-[var(--oa-ink-3)]">
              {item.mode === "explicit" ? "本轮指定" : "按需读取"}
            </span>
            {item.reference ? (
              <span className="font-mono text-oa-micro text-[var(--oa-ink-3)]">
                · {item.reference}
              </span>
            ) : null}
          </div>
        ))}
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}
