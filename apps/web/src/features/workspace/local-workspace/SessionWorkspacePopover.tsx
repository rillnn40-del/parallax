import { Popover } from "@base-ui/react/popover";
import { FolderOpen } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { SessionWorkspacesSection } from "./SessionWorkspacesSection.tsx";
import { useSessionWorkspaces } from "./useWorkspaces.ts";

export interface SessionWorkspacePopoverProps {
  readonly sessionId: string | null;
  readonly isStreaming: boolean;
  readonly onOpenWorkspaces: () => void;
}

export function SessionWorkspacePopover({
  sessionId,
  isStreaming,
  onOpenWorkspaces,
}: SessionWorkspacePopoverProps) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setOpen(false);
  }, [sessionId]);

  const query = useSessionWorkspaces(sessionId, {
    enabled: Boolean(sessionId),
  });
  const activeWorkspaces = query.activeWorkspaces;
  const scopeLabel = useMemo(() => {
    if (activeWorkspaces.length === 0) return null;
    const first = activeWorkspaces[0]!.alias;
    if (activeWorkspaces.length === 1) {
      return first;
    }
    return `${first} 等 ${String(activeWorkspaces.length)} 项`;
  }, [activeWorkspaces]);

  return (
    <Popover.Root
      modal={false}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!sessionId && nextOpen) return;
        setOpen(nextOpen);
      }}
    >
      <Popover.Trigger
        type="button"
        disabled={!sessionId}
        data-testid={
          scopeLabel
            ? "composer-workspace-scope-badge"
            : "composer-workspace-trigger"
        }
        aria-label={
          scopeLabel
            ? `当前授权工作区：${scopeLabel}`
            : "选择本会话工作区"
        }
        title={
          scopeLabel
            ? `本会话工作区：${activeWorkspaces.map((w) => w.alias).join("、")}`
            : "配置本会话工作区"
        }
        className={
          scopeLabel
            ? "inline-flex h-8 max-w-[136px] items-center gap-1.5 rounded-full border border-[var(--oa-gold-line)]/60 bg-[var(--oa-gold-soft)] px-2.5 text-oa-meta text-[var(--oa-gold)] transition-[background-color,border-color,color] duration-[140ms] hover:border-[var(--oa-gold-line)] hover:text-[var(--oa-ink-1)] disabled:cursor-not-allowed disabled:opacity-40"
            : `inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-oa-meta transition-[background-color,color] duration-[140ms] disabled:cursor-not-allowed disabled:opacity-40 ${
                open
                  ? "bg-[var(--oa-fill)] text-[var(--oa-ink-1)]"
                  : "text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
              }`
        }
      >
        <FolderOpen className="size-3 shrink-0" aria-hidden="true" />
        <span className="truncate">{scopeLabel ?? "工作区"}</span>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner
          side="top"
          align="start"
          sideOffset={8}
          className="z-[var(--oa-z-popover)] w-[min(22rem,calc(100vw-2rem))]"
        >
          <Popover.Popup
            aria-modal={false}
            data-testid="session-workspace-popover"
            className="oa-menu-popup max-h-[min(65vh,24rem)] overflow-y-auto rounded-[var(--oa-r-panel)] border border-[var(--oa-line)] bg-[var(--oa-lift)] p-3.5 text-[var(--oa-ink-1)] shadow-[var(--oa-shadow-float)] focus:outline-none"
          >
            <SessionWorkspacesSection
              sessionId={sessionId}
              enabled={open && Boolean(sessionId)}
              isStreaming={isStreaming}
              embedded
              onOpenWorkspaces={() => {
                setOpen(false);
                onOpenWorkspaces();
              }}
            />
            <div className="mt-3 border-t border-[var(--oa-rule)] pt-2.5 text-oa-micro text-[var(--oa-ink-3)]">
              工作区授权按会话隔离，仅向模型暴露目录别名。
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
