import type { MemoryItemDto } from "@parallax/shared";
import { useState } from "react";
import { EclipseGlyph, getMemoryPhaseMeta } from "../shared/Motifs.tsx";

function MarginNoteCard({
  memory,
}: {
  readonly memory: MemoryItemDto;
}) {
  const [expanded, setExpanded] = useState(false);
  const meta = getMemoryPhaseMeta(memory);

  return (
    <div
      data-testid={`margin-note-${memory.id}`}
      className="border-l-2 border-[var(--oa-gold-line)] py-0.5 pl-3.5"
    >
      <div className="flex items-center gap-1.5 text-oa-meta">
        <span
          className={
            meta.isGoldAccent
              ? "inline-flex items-center gap-1 font-medium text-[var(--oa-gold)]"
              : "inline-flex items-center gap-1 font-medium text-[var(--oa-ink-2)]"
          }
        >
          <EclipseGlyph phase={meta.phase} />
          <span>{meta.label}</span>
        </span>
        <span className="text-[var(--oa-ink-3)]">· {meta.holderLabel}</span>
      </div>
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className={`mt-1 block w-full text-left font-serif text-oa-note leading-[1.82] text-[var(--oa-ink-2)] transition-colors hover:text-[var(--oa-ink-1)] ${
          expanded ? "" : "line-clamp-2"
        }`}
      >
        {memory.content}
      </button>
    </div>
  );
}

export interface TurnMarginNotesProps {
  readonly nodeId: string;
  readonly primaryNote: MemoryItemDto;
  readonly hiddenNotes: readonly MemoryItemDto[];
}

export function TurnMarginNotes({
  nodeId,
  primaryNote,
  hiddenNotes,
}: TurnMarginNotesProps) {
  const [extraNotesOpen, setExtraNotesOpen] = useState(false);
  return (
    <div
      data-testid={`margin-notes-${nodeId}`}
      className="mt-3.5 space-y-2.5"
    >
      <MarginNoteCard memory={primaryNote} />
      {hiddenNotes.length > 0 ? (
        <div>
          <button
            type="button"
            data-testid={`expand-margin-notes-${nodeId}`}
            aria-expanded={extraNotesOpen}
            onClick={() => setExtraNotesOpen((prev) => !prev)}
            className="inline-flex items-center gap-1 text-oa-meta text-[var(--oa-ink-3)] transition-colors duration-[140ms] hover:text-[var(--oa-gold)]"
          >
            <span>
              {extraNotesOpen
                ? "收起其余视差记忆 ▾"
                : `+ 另有 ${String(hiddenNotes.length)} 条视差记忆 ▸`}
            </span>
          </button>
          {extraNotesOpen ? (
            <div className="mt-2.5 space-y-2.5">
              {hiddenNotes.map((mem) => (
                <MarginNoteCard key={mem.id} memory={mem} />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
